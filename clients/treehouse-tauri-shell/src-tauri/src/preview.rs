//! Bounded local persistence. Retained signatures are verified by the TS consumer;
//! this boundary enforces identity, monotonic storage and immutable acknowledged frames.
use crate::key_store::{thread_key_alias, KEY_ALIAS};
use base64::{
    engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD},
    Engine as _,
};
use ed25519_dalek::{Signer as _, SigningKey};
use fs2::FileExt as _;
use lattice_mobile_core::{
    CarrierKeySeedStore, NativeCarrierSigner, ProductDatabase, ProductManifest,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{File, OpenOptions},
    path::Path,
    sync::{Arc, LazyLock},
};
pub const HISTORY_KEY: &str = "treehouse:preview:history";
pub const HISTORY_BYTES: usize = 1_048_576;
pub const DRAFT_BYTES: usize = 16_384;
const THREAD_CREATION_RESERVE_BYTES: usize = 131_072;
const MAX_THREAD_WITNESSES: usize = 16;
/// One Space route plus at most three Thread routes.
const MAX_ROUTES: usize = 4;
/// The join intent carries no user text; this constant satisfies the non-empty name rule.
const JOIN_INTENT_NAME: &str = "join";
const MAX_REVISION: u64 = 9_007_199_254_740_991;
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    version: u32,
    product: String,
    revision: u64,
    public_key: Option<String>,
    profiles: Vec<Profile>,
    active: Option<String>,
    intent: Option<Intent>,
    cleared_drafts: BTreeMap<String, u64>,
    relay: Option<Relay>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    product: String,
    replica: String,
    frames: Vec<Value>,
    /// Ids this device authored. Never shrinks.
    outbox: Vec<String>,
    /// Ids known durable on the relay. Grows only; a subset of the retained frame ids.
    acked: Vec<String>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Relay {
    local_realm: String,
    routes: Vec<Route>,
}
#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    replica: String,
    url: String,
    expected_peer_realm: String,
    expected_peer_pubkey: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    kind: String,
    name: String,
    nonce: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    setup: Option<ThreadSetup>,
}
#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadSetup {
    nominee: String,
    witnesses: Vec<String>,
    threshold: u32,
    max_lease_epochs: u32,
}
impl ThreadSetup {
    fn valid(&self) -> bool {
        public_key_text(&self.nominee)
            && !self.witnesses.is_empty()
            && self.witnesses.len() <= MAX_THREAD_WITNESSES
            && self
                .witnesses
                .iter()
                .all(|key| public_key_text(key) && key != &self.nominee)
            && self.witnesses.iter().collect::<HashSet<_>>().len() == self.witnesses.len()
            && self.threshold > 0
            && self.threshold as usize <= self.witnesses.len()
            && self.max_lease_epochs > 0
            && self.max_lease_epochs <= 65_535
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub version: u32,
    pub revision: u64,
    pub text: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub record: Option<String>,
    pub public_key: Option<String>,
    pub key_status: String,
}
fn empty() -> Record {
    Record {
        version: 2,
        product: "treehouse".into(),
        revision: 0,
        public_key: None,
        profiles: vec![],
        active: None,
        intent: None,
        cleared_drafts: BTreeMap::new(),
        relay: None,
    }
}
fn token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
/// Row 232 and plan 245 Design E: the bounded-continuation grammar, `<nonce>#authority:bounded-continuation-v1#root:<tag>`.
/// A Space or Thread replica is exactly the legacy grammar OR this one of its own kind. The shell's
/// `isProfileReplica` (treehouse_routes.ts) states the same two grammars.
const BOUNDED_MARK: &str = "#authority:bounded-continuation-v1#root:";
/// A 43-character token is canonical base64url for 32 bytes only when its last character has two zero low bits (one of AEIMQUYcgkosw048).
/// The bounded grammar requires that of both tokens; the legacy grammar keeps accepting any token.
fn canonical_token(value: &str) -> bool {
    token(value)
        && matches!(
            value.as_bytes()[42],
            b'A' | b'E'
                | b'I'
                | b'M'
                | b'Q'
                | b'U'
                | b'Y'
                | b'c'
                | b'g'
                | b'k'
                | b'o'
                | b's'
                | b'w'
                | b'0'
                | b'4'
                | b'8'
        )
}
/// `tail` is what follows `replica:treehouse:<kind>:`.
fn replica_tail(tail: &str) -> bool {
    tail.split_once("#root:")
        .is_some_and(|(nonce, root)| token(nonce) && token(root))
        || tail
            .split_once(BOUNDED_MARK)
            .is_some_and(|(nonce, root)| canonical_token(nonce) && canonical_token(root))
}
fn replica(value: &str, kind: &str) -> bool {
    value
        .strip_prefix(&format!("replica:treehouse:{kind}:"))
        .is_some_and(replica_tail)
}
fn public_key_text(value: &str) -> bool {
    BASE64
        .decode(value)
        .is_ok_and(|bytes| bytes.len() == 32 && BASE64.encode(bytes) == value)
}
/// The route and realm alphabet (plan 198), shared with the shell's `treehouse_routes.ts`. A malformed
/// table is a build defect, so it fails loudly on first use rather than loosening a rule.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)]
struct AlphabetFile {
    #[serde(rename = "$comment")]
    comment: String,
    version: u32,
    realm: AlphabetRealm,
    route_url: AlphabetRoute,
    csp: AlphabetCsp,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)]
struct AlphabetRealm {
    #[serde(rename = "$comment")]
    comment: String,
    max_utf8_bytes: usize,
    edge_whitespace: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)]
struct AlphabetRoute {
    #[serde(rename = "$comment")]
    comment: String,
    max_length: usize,
    text_byte_min: u8,
    text_byte_max: u8,
    /// scheme -> `any-host` or `loopback-only`; a scheme the table does not list is refused.
    schemes: HashMap<String, String>,
    loopback_hosts: Vec<String>,
    host_alphabet: String,
    port_min: u32,
    port_max: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[allow(dead_code)]
struct AlphabetCsp {
    #[serde(rename = "$comment")]
    comment: String,
    ordinary_connect_src: String,
}
struct Alphabet {
    realm_max_bytes: usize,
    edge: HashSet<char>,
    route: AlphabetRoute,
}
static ALPHABET: LazyLock<Alphabet> = LazyLock::new(|| {
    let file: AlphabetFile = serde_json::from_str(include_str!("../../route_alphabet.json"))
        .expect("route_alphabet.json is a build input and must parse");
    assert_eq!(
        file.version, 1,
        "route_alphabet.json version is unsupported"
    );
    let edge = file
        .realm
        .edge_whitespace
        .iter()
        .map(|entry| {
            entry
                .strip_prefix("U+")
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .and_then(char::from_u32)
                .unwrap_or_else(|| panic!("route_alphabet.json edge entry {entry} is not U+XXXX"))
        })
        .collect();
    Alphabet {
        realm_max_bytes: file.realm.max_utf8_bytes,
        edge,
        route: file.route_url,
    }
});
/// A realm is pinned for good, so neither end may be an edge code point from the table (treehouse_routes.ts
/// `realmText`). No `trim()`: each runtime's Unicode tables would otherwise decide.
fn realm_text(value: &str) -> bool {
    let table = &*ALPHABET;
    match (value.chars().next(), value.chars().next_back()) {
        (Some(first), Some(last)) => {
            !table.edge.contains(&first)
                && !table.edge.contains(&last)
                && value.len() <= table.realm_max_bytes
        }
        _ => false,
    }
}
/// Pure verdicts for the differential test against the shell's validators (tests/route_alphabet.rs).
pub fn valid_realm_text(value: &str) -> bool {
    realm_text(value)
}
pub fn valid_route_url(value: &str) -> bool {
    route_url(value)
}
/// Row 232 differential verdicts: the persisted-profile and route replica grammars.
pub fn valid_profile_replica(value: &str, kind: &str) -> bool {
    replica(value, kind)
}
pub fn valid_route_replica(value: &str) -> bool {
    route_replica(value)
}
/// `replica:treehouse:<kind>:<43>#root:<43>` or the bounded
/// `replica:treehouse:<kind>:<43>#authority:bounded-continuation-v1#root:<43>` for a Space or a Thread, as the
/// shell's SPACE_REPLICA/THREAD_REPLICA (plan 245 Design E).
fn route_replica(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix("replica:treehouse:space:") {
        return replica_tail(rest);
    }
    value
        .strip_prefix("replica:treehouse:thread:")
        .is_some_and(replica_tail)
}
/// wss to any host, or ws to a loopback host only; no credentials and no fragment (`validRouteUrl`).
fn route_url(value: &str) -> bool {
    // Printable ASCII only, as the shell's `validRouteUrl` requires, so a persisted route always reloads.
    let table = &ALPHABET.route;
    if value.len() > table.max_length
        || value.contains('#')
        || value
            .bytes()
            .any(|b| !(table.text_byte_min..=table.text_byte_max).contains(&b))
    {
        return false;
    }
    // The shell parses with WHATWG URL, which lowercases the scheme and host.
    let scheme_end = value.find("://").unwrap_or(0);
    let rest = &value[(scheme_end + 3).min(value.len())..];
    let any_host = match table
        .schemes
        .get(&value[..scheme_end].to_ascii_lowercase())
        .map(String::as_str)
    {
        Some("any-host") => true,
        Some("loopback-only") => false,
        _ => return false,
    };
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    // Every host accepted here is one the shell's URL parser also accepts, so a persisted route can
    // always be reloaded; anything outside these forms is refused.
    let loopback = match authority.strip_prefix('[') {
        Some(v6) => match v6.split_once(']') {
            Some((inner, port)) if port.is_empty() || valid_port(port) => {
                // Only the canonical text WHATWG serializes to, so both sides accept the same hosts.
                match inner.parse::<std::net::Ipv6Addr>() {
                    // Never loopback: a CSP host-source cannot name an IPv6 literal (plan 198).
                    Ok(address) if whatwg_ipv6(address) == inner.to_ascii_lowercase() => false,
                    _ => return false,
                }
            }
            _ => return false,
        },
        None => {
            let host = match authority.split_once(':') {
                Some((host, port)) if valid_port(&format!(":{port}")) => host,
                Some(_) => return false,
                None => authority,
            };
            match route_host(host) {
                Some(loopback) => loopback,
                None => return false,
            }
        }
    };
    any_host || loopback
}
/// The WHATWG URL serializer for an IPv6 address: lowercase hex without leading zeros, the first longest run
/// of two or more zero pieces compressed to `::`, and never a dotted tail. `Ipv6Addr`'s own Display renders
/// `::ffff:x:y` as dotted, which would refuse hosts the shell's URL parser keeps as written.
fn whatwg_ipv6(address: std::net::Ipv6Addr) -> String {
    let pieces = address.segments();
    let (mut best, mut best_len, mut at) = (usize::MAX, 1, 0);
    while at < 8 {
        if pieces[at] != 0 {
            at += 1;
            continue;
        }
        let start = at;
        while at < 8 && pieces[at] == 0 {
            at += 1;
        }
        if at - start > best_len {
            (best, best_len) = (start, at - start);
        }
    }
    let mut out = String::new();
    let mut index = 0;
    while index < 8 {
        if index == best {
            out.push_str(if index == 0 { "::" } else { ":" });
            index += best_len;
            continue;
        }
        out.push_str(&format!("{:x}", pieces[index]));
        if index != 7 {
            out.push(':');
        }
        index += 1;
    }
    out
}
/// A name of ASCII letters, digits, `.`, `-` and `_`, or a dotted IPv4 address when the last label is
/// numeric (WHATWG parses such a host as IPv4). Returns whether it is the loopback name or address.
fn route_host(host: &str) -> Option<bool> {
    let loopback_hosts = &ALPHABET.route.loopback_hosts;
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return None;
    }
    // The shell's URL parser (IDNA) throws on a malformed `xn--` label and the native store has no IDNA
    // implementation to judge the same way, so an `xn--` label is refused outright (as in `validRouteUrl`).
    if host.split('.').any(|label| {
        label
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case("xn--"))
    }) {
        return None;
    }
    // WHATWG drops a single trailing empty label before its "ends in a number" test, never more than one.
    let last = host
        .strip_suffix('.')
        .unwrap_or(host)
        .rsplit('.')
        .next()
        .unwrap_or("");
    // WHATWG's "ends in a number": all decimal digits, or 0x followed only by hex digits. A DNS label
    // that merely starts with 0x (service.0xcorp) is a name.
    let lower = last.to_ascii_lowercase();
    let numeric = !last.is_empty()
        && (last.bytes().all(|b| b.is_ascii_digit())
            || lower
                .strip_prefix("0x")
                .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit())));
    if numeric {
        return host.parse::<std::net::Ipv4Addr>().ok().map(|address| {
            loopback_hosts
                .iter()
                .filter_map(|entry| entry.parse::<std::net::Ipv4Addr>().ok())
                .any(|entry| entry == address)
        });
    }
    Some(
        loopback_hosts
            .iter()
            .any(|entry| host.eq_ignore_ascii_case(entry)),
    )
}
/// `:` followed by an optional canonical decimal port (no leading zeros, in the table's range, which
/// excludes 0 since it names no listening endpoint); WHATWG treats an empty port as the scheme
/// default. The shell applies the same rule, so both accept the same text.
fn valid_port(suffix: &str) -> bool {
    let table = &ALPHABET.route;
    suffix.strip_prefix(':').is_some_and(|port| {
        port.is_empty()
            || (!port.starts_with('0')
                && port.len() <= table.port_max.to_string().len()
                && port.bytes().all(|b| b.is_ascii_digit())
                && port
                    .parse::<u32>()
                    .is_ok_and(|n| (table.port_min..=table.port_max).contains(&n)))
    })
}
fn valid_relay(relay: &Relay) -> bool {
    let mut replicas = HashSet::new();
    realm_text(&relay.local_realm)
        && relay.routes.len() <= MAX_ROUTES
        // Exactly one Space route, so at most three Threads: a pinned set lacking its Space could never
        // be repaired, since saved routes are only ever extended.
        && relay
            .routes
            .iter()
            .filter(|r| r.replica.starts_with("replica:treehouse:space:"))
            .count()
            == 1
        && relay.routes.iter().all(|r| {
            route_replica(&r.replica)
                && route_url(&r.url)
                && realm_text(&r.expected_peer_realm)
                && public_key_text(&r.expected_peer_pubkey)
                && replicas.insert(r.replica.clone())
        })
}
fn parse(raw: Option<&str>) -> Result<Record, String> {
    let Some(raw) = raw else { return Ok(empty()) };
    if raw.len() > HISTORY_BYTES {
        return Err("preview_storage_limit".into());
    }
    let mut value: Value =
        serde_json::from_str(raw).map_err(|_| "invalid_preview_record".to_string())?;
    if value["intent"]
        .as_object()
        .is_some_and(|intent| intent.get("setup").is_some_and(Value::is_null))
    {
        return Err("invalid_creation_intent".into());
    }
    if value["version"] == 0 {
        let preceding = [
            "version",
            "product",
            "revision",
            "publicKey",
            "profiles",
            "active",
            "intent",
        ];
        let map = value.as_object_mut().ok_or("invalid_preview_record")?;
        if map.len() != preceding.len() || !preceding.iter().all(|key| map.contains_key(*key)) {
            return Err("invalid_preview_record".into());
        }
        map.insert("version".into(), Value::from(1));
        map.insert("clearedDrafts".into(), Value::Object(Default::default()));
    }
    // Closed v1 envelope: migrates in memory only. Opening never writes; the next
    // explicit commit persists v2.
    if value["version"] == 1 {
        let v1 = [
            "version",
            "product",
            "revision",
            "publicKey",
            "profiles",
            "active",
            "intent",
            "clearedDrafts",
        ];
        let map = value.as_object_mut().ok_or("invalid_preview_record")?;
        if map.len() == v1.len() && v1.iter().all(|key| map.contains_key(*key)) {
            if let Some(profiles) = map.get_mut("profiles").and_then(Value::as_array_mut) {
                for profile in profiles {
                    if let Some(profile) = profile.as_object_mut() {
                        if profile.len() == 4 {
                            profile.insert("acked".into(), Value::Array(vec![]));
                        }
                    }
                }
            }
            map.insert("version".into(), Value::from(2));
            map.insert("relay".into(), Value::Null);
        }
    }
    // Option fields default to None when absent, but a v2 envelope names relay explicitly.
    if !value
        .as_object()
        .is_some_and(|map| map.contains_key("relay"))
    {
        return Err("invalid_preview_record".into());
    }
    let r: Record =
        serde_json::from_value(value).map_err(|_| "invalid_preview_record".to_string())?;
    let mut names = HashSet::new();
    if r.version != 2
        || r.product != "treehouse"
        || r.revision > MAX_REVISION
        || r.profiles.len() > 13
        || r.cleared_drafts.values().any(|v| *v > MAX_REVISION)
    {
        return Err("invalid_preview_record".into());
    }
    if r.public_key
        .as_deref()
        .is_some_and(|key| !public_key_text(key))
    {
        return Err("invalid_public_identity".into());
    }
    if r.relay.as_ref().is_some_and(|relay| !valid_relay(relay)) {
        return Err("invalid_relay".into());
    }
    // A held Space and the relay's Space route name the same replica, so a route set pinned for another
    // group can never be saved beside this one.
    if let (Some(relay), Some(space)) = (
        &r.relay,
        r.profiles.iter().find(|p| p.product == "Treehouse.Space"),
    ) {
        if !relay
            .routes
            .iter()
            .any(|route| route.replica == space.replica)
        {
            return Err("invalid_relay".into());
        }
    }
    if let Some(i) = &r.intent {
        if !matches!(i.kind.as_str(), "space" | "thread" | "join")
            || i.name.trim().is_empty()
            || i.name.len() > DRAFT_BYTES
            || (i.kind == "join" && i.name != JOIN_INTENT_NAME)
            || !token(&i.nonce)
            || i.setup.as_ref().is_some_and(|setup| {
                i.kind != "thread"
                    || !canonical_token(&i.nonce)
                    || !setup.valid()
                    || r.public_key.as_ref().is_some_and(|owner| {
                        &setup.nominee == owner || setup.witnesses.contains(owner)
                    })
            })
        {
            return Err("invalid_creation_intent".into());
        }
    }
    for p in &r.profiles {
        let kind = match p.product.as_str() {
            "Treehouse.Space" => "space",
            "Treehouse.Thread" => "thread",
            _ => return Err("invalid_local_profile".into()),
        };
        if !replica(&p.replica, kind) || !names.insert(p.replica.clone()) || p.frames.is_empty() {
            return Err("invalid_local_profile".into());
        }
        let mut ids = HashSet::new();
        for f in &p.frames {
            let map = f.as_object().ok_or("invalid_retained_frame")?;
            let required = [
                "v", "id", "replica", "author", "deps", "kind", "body", "cap", "sig",
            ];
            let id = f["id"].as_str().ok_or("invalid_retained_frame")?;
            if map.len() != required.len()
                || !required.iter().all(|k| map.contains_key(*k))
                || !token(id)
                || f["v"] != 1
                || f["replica"] != p.replica
                || !ids.insert(id.to_string())
                || !f["deps"]
                    .as_array()
                    .is_some_and(|deps| deps.iter().all(|d| d.as_str().is_some_and(token)))
            {
                return Err("invalid_retained_frame".into());
            }
        }
        if p.frames.iter().any(|f| {
            f["deps"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| !ids.contains(d.as_str().unwrap()))
        }) || p.outbox.iter().collect::<HashSet<_>>().len() != p.outbox.len()
            || p.outbox.iter().any(|id| !ids.contains(id))
        {
            return Err("incomplete_retained_history".into());
        }
        if p.acked.iter().collect::<HashSet<_>>().len() != p.acked.len()
            || p.acked.iter().any(|id| !ids.contains(id))
        {
            return Err("invalid_local_profile".into());
        }
    }
    if r.profiles
        .iter()
        .filter(|p| p.product == "Treehouse.Space")
        .count()
        != usize::from(!r.profiles.is_empty())
        || (r.public_key.is_none() && !r.profiles.is_empty())
        || r.active.as_ref().is_some_and(|a| !names.contains(a))
        || r.cleared_drafts.keys().any(|a| !names.contains(a))
    {
        return Err("invalid_preview_record".into());
    }
    Ok(r)
}
fn storage_error(_: impl std::fmt::Display) -> String {
    "local_store_unavailable".into()
}
pub struct PreviewStore {
    db: ProductDatabase,
    keys: Arc<dyn CarrierKeySeedStore>,
    identity_lock: File,
    /// Plan 181 5b: one fixed test key for the dev-trace packaged variant. Absent from the
    /// ordinary build, where the key always comes from the platform key store.
    #[cfg(feature = "treehouse-dev-trace")]
    fixed_key: Option<SigningKey>,
    /// Command-name lines for the packaged harness. Never a payload.
    #[cfg(feature = "treehouse-dev-trace")]
    trace_file: Option<std::path::PathBuf>,
}
impl PreviewStore {
    /// The native app supplies its platform data directory; it is never an IPC argument.
    /// Tests supply an isolated directory and seed-store implementation through this seam.
    pub fn at_directory(
        directory: &Path,
        keys: Arc<dyn CarrierKeySeedStore>,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(directory).map_err(storage_error)?;
        let manifest = ProductManifest::for_product("treehouse").map_err(storage_error)?;
        let db = ProductDatabase::open_path("treehouse", &directory.join(manifest.database_file))
            .map_err(storage_error)?;
        let identity_lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("treehouse-identity.lock"))
            .map_err(storage_error)?;
        Ok(Self {
            db,
            keys,
            identity_lock,
            #[cfg(feature = "treehouse-dev-trace")]
            fixed_key: None,
            #[cfg(feature = "treehouse-dev-trace")]
            trace_file: None,
        })
    }
    /// Dev-trace seam: a store whose identity is one fixed test key. Nothing is generated and
    /// nothing is written to a key store, so two instances in two directories never share a
    /// Keychain alias.
    #[cfg(feature = "treehouse-dev-trace")]
    pub fn at_directory_dev(directory: &Path, seed: [u8; 32]) -> Result<Self, String> {
        Self::at_directory_dev_with(
            directory,
            seed,
            Arc::new(lattice_mobile_core::InMemoryCarrierKeySeedStore::default()),
        )
    }
    /// As `at_directory_dev`, with the (never consulted) key store supplied so tests can prove it.
    #[cfg(feature = "treehouse-dev-trace")]
    pub fn at_directory_dev_with(
        directory: &Path,
        seed: [u8; 32],
        keys: Arc<dyn CarrierKeySeedStore>,
    ) -> Result<Self, String> {
        let mut store = Self::at_directory(directory, keys)?;
        store.fixed_key = Some(SigningKey::from_bytes(&seed));
        Ok(store)
    }
    #[cfg(feature = "treehouse-dev-trace")]
    pub fn with_dev_trace(mut self, file: std::path::PathBuf) -> Self {
        self.trace_file = Some(file);
        self
    }
    #[cfg(feature = "treehouse-dev-trace")]
    fn note(&self, command: &str) {
        use std::io::Write as _;
        if let Some(file) = &self.trace_file {
            if let Ok(mut out) = OpenOptions::new().create(true).append(true).open(file) {
                let _ = writeln!(out, "{command}");
            }
        }
    }
    fn captured(&self) -> Result<(Option<String>, Record), String> {
        let raw = self.db.kv_get(HISTORY_KEY).map_err(storage_error)?;
        let record = parse(raw.as_deref())?;
        Ok((raw, record))
    }
    fn loaded_key(&self) -> Result<Option<SigningKey>, String> {
        // The fixed key appears under the same condition `open` uses for `missing_local_history`:
        // only once the record holds a public key or an intent, so first launch reports absent.
        #[cfg(feature = "treehouse-dev-trace")]
        if let Some(fixed) = &self.fixed_key {
            let (_, r) = self.captured()?;
            return Ok((r.public_key.is_some() || r.intent.is_some()).then(|| fixed.clone()));
        }
        self.keys
            .load_seed(KEY_ALIAS)
            .map(|seed| seed.map(|bytes| SigningKey::from_bytes(&bytes)))
            .map_err(|_| "key_store_unavailable".into())
    }
    pub fn open(&self) -> Result<OpenResult, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_open");
        let (raw, r) = self.captured()?;
        let key = self
            .loaded_key()?
            .map(|k| BASE64.encode(k.verifying_key().as_bytes()));
        let status = match (&r.public_key, &key) {
            (Some(expected), Some(actual)) if expected != actual => "mismatch",
            (_, Some(_)) => "available",
            (Some(_), None) => "missing",
            (None, None) => "absent",
        };
        if r.public_key.is_none() && r.intent.is_none() && key.is_some() {
            return Err("missing_local_history".into());
        }
        Ok(OpenResult {
            record: raw,
            public_key: key,
            key_status: status.into(),
        })
    }
    pub fn initialize(&mut self) -> Result<String, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_initialize_identity");
        self.identity_lock.lock_exclusive().map_err(storage_error)?;
        let result = (|| {
            let (_, r) = self.captured()?;
            if r.public_key.is_some()
                || !r.profiles.is_empty()
                || !r
                    .intent
                    .is_some_and(|i| matches!(i.kind.as_str(), "space" | "join"))
            {
                return Err("identity_creation_not_allowed".into());
            }
            #[cfg(feature = "treehouse-dev-trace")]
            if let Some(fixed) = &self.fixed_key {
                return Ok(BASE64.encode(fixed.verifying_key().as_bytes()));
            }
            NativeCarrierSigner::new(self.keys.clone())
                .ensure_key(KEY_ALIAS)
                .map_err(|_| "key_store_unavailable".into())
        })();
        self.identity_lock.unlock().map_err(storage_error)?;
        result
    }
    // Only native code derives aliases. The public binding is durable before the key is returned.
    fn thread_context(&self, nonce: &str) -> Result<(String, String, Record), String> {
        if !canonical_token(nonce) {
            return Err("invalid_thread_nonce".into());
        }
        let (_, record) = self.captured()?;
        let key = self.loaded_key()?.ok_or("identity_unavailable")?;
        let owner = BASE64.encode(key.verifying_key().as_bytes());
        if record.public_key.as_deref() != Some(&owner) {
            return Err("identity_mismatch".into());
        }
        let alias = thread_key_alias(
            &URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()),
            nonce,
        );
        let binding = format!(
            "treehouse:preview:child:{:x}",
            Sha256::digest(alias.as_bytes())
        );
        Ok((alias, binding, record))
    }
    // Hash of the bound per-Thread public key for a pending Thread intent with setup, if bound.
    // The binding is derived from the record's identity public key, so the key store is read once,
    // by `sign`'s final check; storage failures are returned as themselves, not as a refusal.
    fn pending_thread_root(
        &self,
        record: &Record,
        identity: &[u8],
    ) -> Result<Option<String>, String> {
        let Some(intent) = record
            .intent
            .as_ref()
            .filter(|intent| intent.kind == "thread" && intent.setup.is_some())
        else {
            return Ok(None);
        };
        if !canonical_token(&intent.nonce) {
            return Err("invalid_thread_nonce".into());
        }
        let alias = thread_key_alias(&URL_SAFE_NO_PAD.encode(identity), &intent.nonce);
        let binding = format!(
            "treehouse:preview:child:{:x}",
            Sha256::digest(alias.as_bytes())
        );
        let Some(public) = self.db.kv_get(&binding).map_err(storage_error)? else {
            return Ok(None);
        };
        let bytes = BASE64.decode(public).map_err(|_| "thread_key_mismatch")?;
        Ok(Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes))))
    }
    pub fn initialize_thread(&mut self, nonce: &str) -> Result<String, String> {
        self.identity_lock.lock_exclusive().map_err(storage_error)?;
        let result = (|| {
            let (alias, binding, record) = self.thread_context(nonce)?;
            let pending = record.intent.as_ref().is_some_and(|intent| {
                intent.kind == "thread" && intent.nonce == nonce && intent.setup.is_some()
            });
            let expected = self.db.kv_get(&binding).map_err(storage_error)?;
            if !pending {
                let public = expected.as_ref().ok_or("thread_key_unbound")?;
                let bytes = BASE64.decode(public).map_err(|_| "thread_key_mismatch")?;
                let replica = format!(
                    "replica:treehouse:thread:{nonce}{BOUNDED_MARK}{}",
                    URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes))
                );
                if !record.profiles.iter().any(|profile| {
                    profile.product == "Treehouse.Thread" && profile.replica == replica
                }) {
                    return Err("thread_key_not_in_scope".into());
                }
            }
            let existing = self
                .keys
                .load_seed(&alias)
                .map_err(|_| "key_store_unavailable")?;
            if expected.is_some() && existing.is_none() {
                return Err("thread_key_missing".into());
            }
            let key = match existing {
                Some(seed) => SigningKey::from_bytes(&seed),
                None => {
                    let seed = crate::witness_entropy::nonce32()?;
                    let key = SigningKey::from_bytes(&seed.0);
                    self.keys
                        .save_seed(&alias, key.to_bytes())
                        .map_err(|_| "key_store_unavailable")?;
                    key
                }
            };
            let public_key = BASE64.encode(key.verifying_key().as_bytes());
            if record.public_key.as_ref() == Some(&public_key) {
                return Err("thread_root_reused".into());
            }
            if expected
                .as_ref()
                .is_some_and(|expected| expected != &public_key)
            {
                return Err("thread_key_mismatch".into());
            }
            // A save failure after Keychain insertion leaves the same key available for retry.
            if expected.is_none() {
                self.db
                    .kv_set(&binding, &public_key)
                    .map_err(storage_error)?;
            }
            Ok(public_key)
        })();
        self.identity_lock.unlock().map_err(storage_error)?;
        result
    }
    /// Read-only ownership lookup for reopen; this method never creates a key or binding.
    pub fn thread_identity(&self, nonce: &str) -> Result<String, String> {
        self.identity_lock.lock_exclusive().map_err(storage_error)?;
        let result =
            (|| {
                let (alias, binding, record) = self.thread_context(nonce)?;
                let expected = self
                    .db
                    .kv_get(&binding)
                    .map_err(storage_error)?
                    .ok_or("thread_key_unbound")?;
                let seed = self
                    .keys
                    .load_seed(&alias)
                    .map_err(|_| "key_store_unavailable")?
                    .ok_or("thread_key_missing")?;
                let key = SigningKey::from_bytes(&seed);
                if expected != BASE64.encode(key.verifying_key().as_bytes()) {
                    return Err("thread_key_mismatch".into());
                }
                let replica = format!(
                    "replica:treehouse:thread:{nonce}{BOUNDED_MARK}{}",
                    URL_SAFE_NO_PAD.encode(Sha256::digest(key.verifying_key().as_bytes()))
                );
                if !record.profiles.iter().any(|profile| {
                    profile.product == "Treehouse.Thread" && profile.replica == replica
                }) {
                    return Err("thread_key_not_in_scope".into());
                }
                Ok(expected)
            })();
        self.identity_lock.unlock().map_err(storage_error)?;
        result
    }
    pub fn sign_thread(&self, nonce: &str, encoded: &str) -> Result<String, String> {
        self.identity_lock.lock_exclusive().map_err(storage_error)?;
        let result = (|| {
            let (alias, binding, record) = self.thread_context(nonce)?;
            let expected = self
                .db
                .kv_get(&binding)
                .map_err(storage_error)?
                .ok_or("thread_key_unbound")?;
            let key = self
                .keys
                .load_seed(&alias)
                .map_err(|_| "key_store_unavailable")?
                .map(|seed| SigningKey::from_bytes(&seed))
                .ok_or("thread_key_missing")?;
            if expected != BASE64.encode(key.verifying_key().as_bytes()) {
                return Err("thread_key_mismatch".into());
            }
            let replica = format!(
                "replica:treehouse:thread:{nonce}{BOUNDED_MARK}{}",
                URL_SAFE_NO_PAD.encode(Sha256::digest(key.verifying_key().as_bytes()))
            );
            let pending = record.intent.as_ref().is_some_and(|intent| {
                intent.kind == "thread" && intent.nonce == nonce && intent.setup.is_some()
            });
            if !pending
                && !record.profiles.iter().any(|profile| {
                    profile.product == "Treehouse.Thread" && profile.replica == replica
                })
            {
                return Err("thread_key_not_in_scope".into());
            }
            if encoded.len() > 85_336 {
                return Err("signing_limit".into());
            }
            let bytes = BASE64
                .decode(encoded)
                .map_err(|_| "invalid_signing_bytes")?;
            if bytes.is_empty() || bytes.len() > 64_000 {
                return Err("signing_limit".into());
            }
            if !thread_signing_prefix(&bytes, &replica, key.verifying_key().as_bytes()) {
                return Err("thread_signing_scope_mismatch".into());
            }
            Ok(BASE64.encode(key.sign(&bytes).to_bytes()))
        })();
        self.identity_lock.unlock().map_err(storage_error)?;
        result
    }
    pub fn sign(&self, bytes: &str) -> Result<String, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_sign_carrier");
        if bytes.len() > 85_336 {
            return Err("signing_limit".into());
        }
        let bytes = BASE64
            .decode(bytes)
            .map_err(|_| "invalid_signing_bytes".to_string())?;
        if bytes.is_empty() || bytes.len() > 64_000 {
            return Err("signing_limit".into());
        }
        let (_, r) = self.captured()?;
        if !recognized_identity_signing_payload(&bytes, &r, &|key| self.pending_thread_root(&r, key))? {
            return Err("unrecognized_signing_payload".into());
        }
        let key = self.loaded_key()?.ok_or("identity_unavailable")?;
        if r.public_key.as_deref() != Some(BASE64.encode(key.verifying_key().as_bytes()).as_str()) {
            return Err("identity_mismatch".into());
        }
        Ok(BASE64.encode(key.sign(&bytes).to_bytes()))
    }
    pub fn commit(&mut self, expected_revision: u64, next: &str) -> Result<bool, String> {
        self.identity_lock.lock_exclusive().map_err(storage_error)?;
        let result = self.commit_inner(expected_revision, next);
        self.identity_lock.unlock().map_err(storage_error)?;
        result
    }
    fn commit_inner(&mut self, expected_revision: u64, next: &str) -> Result<bool, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_commit");
        let (raw, old) = self.captured()?;
        if expected_revision != old.revision {
            return Ok(false);
        }
        let next_record = parse(Some(next))?;
        if next_record
            .intent
            .as_ref()
            .is_some_and(|intent| intent.setup.is_some())
            && next.len() + THREAD_CREATION_RESERVE_BYTES > HISTORY_BYTES
        {
            return Err("preview_storage_limit".into());
        }
        if serde_json::from_str::<Value>(next).map_err(|_| "invalid_preview_record")?["version"]
            != 2
        {
            return Err("invalid_preview_record".into());
        }
        if expected_revision >= MAX_REVISION || next_record.revision != expected_revision + 1 {
            return Err("invalid_revision".into());
        }
        if let Some(expected) = &next_record.public_key {
            let key = self.loaded_key()?.ok_or("identity_unavailable")?;
            if BASE64.encode(key.verifying_key().as_bytes()) != *expected {
                return Err("identity_mismatch".into());
            }
        }
        if old.public_key.is_some() && old.public_key != next_record.public_key {
            return Err("identity_mismatch".into());
        }
        if old.public_key.is_none()
            && next_record.public_key.is_some()
            && (!old.profiles.is_empty()
                || !old
                    .intent
                    .as_ref()
                    .is_some_and(|i| matches!(i.kind.as_str(), "space" | "join")))
        {
            return Err("identity_creation_not_allowed".into());
        }
        // A join intent is only ever created on a record with no identity and no history.
        if old.intent.is_none()
            && next_record
                .intent
                .as_ref()
                .is_some_and(|i| i.kind == "join")
            && (old.public_key.is_some()
                || !old.profiles.is_empty()
                || next_record.public_key.is_some()
                || !next_record.profiles.is_empty())
        {
            return Err("identity_creation_not_allowed".into());
        }
        if old.public_key.is_none() && old.intent.is_none() && self.loaded_key()?.is_some() {
            return Err("missing_local_history".into());
        }
        for previous in &old.profiles {
            let retained = next_record
                .profiles
                .iter()
                .find(|p| p.replica == previous.replica)
                .ok_or("retained_history_changed")?;
            if retained.product != previous.product
                || previous
                    .outbox
                    .iter()
                    .any(|id| !retained.outbox.contains(id))
                || previous.acked.iter().any(|id| !retained.acked.contains(id))
                || previous
                    .frames
                    .iter()
                    .any(|frame| !retained.frames.iter().any(|candidate| candidate == frame))
            {
                return Err("retained_history_changed".into());
            }
        }
        // A saved relay set is never replaced: the local realm and every saved route stay exactly as
        // they were, and only new routes may be added.
        if let Some(previous) = &old.relay {
            let kept = next_record.relay.as_ref().is_some_and(|next| {
                next.local_realm == previous.local_realm
                    && previous
                        .routes
                        .iter()
                        .all(|route| next.routes.contains(route))
            });
            if !kept {
                return Err("relay_already_configured".into());
            }
        }
        if let (Some(previous), Some(pending)) = (&old.intent, &next_record.intent) {
            if previous.kind != pending.kind
                || previous.nonce != pending.nonce
                || previous.name != pending.name
                || previous.setup != pending.setup
            {
                return Err("creation_intent_changed".into());
            }
        }
        // Explicitly discard only an unpublished local setup whose bound key is lost.
        // The public binding remains, so this nonce cannot generate a replacement key.
        let mut abandon_thread = false;
        if let Some(intent) = old
            .intent
            .as_ref()
            .filter(|intent| intent.kind == "thread" && intent.setup.is_some())
        {
            if next_record.intent.is_none() {
                let mut only_clear = old.clone();
                only_clear.revision = next_record.revision;
                only_clear.intent = None;
                if serde_json::to_value(&only_clear).map_err(storage_error)?
                    == serde_json::to_value(&next_record).map_err(storage_error)?
                {
                    let (alias, binding, _) = self.thread_context(&intent.nonce)?;
                    let bound = self.db.kv_get(&binding).map_err(storage_error)?.is_some();
                    let missing = self
                        .keys
                        .load_seed(&alias)
                        .map_err(|_| "key_store_unavailable")?
                        .is_none();
                    let prefix = format!("replica:treehouse:thread:{}#", intent.nonce);
                    if !bound
                        || !missing
                        || old
                            .profiles
                            .iter()
                            .any(|profile| profile.replica.starts_with(&prefix))
                    {
                        return Err("thread_abandon_not_allowed".into());
                    }
                    abandon_thread = true;
                }
            }
        }
        if old.intent.as_ref().is_some_and(|i| i.kind == "join") {
            // The join intent is spent by the commit that persists the key: the identity is
            // present, the intent is gone and no profile exists yet (the first dependency-closed
            // pulled batch arrives later). The replica strings are the founder's, so the
            // creation-nonce match used for Space and Thread intents cannot apply.
            let spent = next_record.intent.is_none();
            if (spent && (next_record.public_key.is_none() || !next_record.profiles.is_empty()))
                || (!spent && next_record.public_key.is_some())
            {
                return Err("creation_incomplete".into());
            }
        } else if let Some(pending) = &old.intent {
            if next_record.intent.is_none()
                && !abandon_thread
                && !next_record.profiles.iter().any(|p| {
                    (p.replica.starts_with(&format!(
                        "replica:treehouse:{}:{}#root:",
                        pending.kind, pending.nonce
                    )) || (matches!(pending.kind.as_str(), "space" | "thread")
                        && p.replica.starts_with(&format!(
                            "replica:treehouse:{}:{}{}",
                            pending.kind, pending.nonce, BOUNDED_MARK
                        ))))
                        && !old.profiles.iter().any(|old| old.replica == p.replica)
                })
            {
                return Err("creation_incomplete".into());
            }
        }
        if let Some(intent) = old
            .intent
            .as_ref()
            .filter(|intent| intent.kind == "thread" && intent.setup.is_some())
        {
            if next_record.intent.is_none() && !abandon_thread {
                let (alias, binding, _) = self.thread_context(&intent.nonce)?;
                let expected = self
                    .db
                    .kv_get(&binding)
                    .map_err(storage_error)?
                    .ok_or("thread_key_unbound")?;
                let seed = self
                    .keys
                    .load_seed(&alias)
                    .map_err(|_| "key_store_unavailable")?
                    .ok_or("thread_key_missing")?;
                let key = SigningKey::from_bytes(&seed);
                if expected != BASE64.encode(key.verifying_key().as_bytes()) {
                    return Err("thread_key_mismatch".into());
                }
                let replica = format!(
                    "replica:treehouse:thread:{}{}{}",
                    intent.nonce,
                    BOUNDED_MARK,
                    URL_SAFE_NO_PAD.encode(Sha256::digest(key.verifying_key().as_bytes()))
                );
                if !next_record
                    .profiles
                    .iter()
                    .any(|profile| profile.replica == replica)
                {
                    return Err("thread_key_mismatch".into());
                }
            }
        }
        for (replica, revision) in &old.cleared_drafts {
            if next_record
                .cleared_drafts
                .get(replica)
                .is_none_or(|next| next < revision)
            {
                return Err("draft_watermark_changed".into());
            }
        }
        for (replica, revision) in &next_record.cleared_drafts {
            if old.cleared_drafts.get(replica) != Some(revision) {
                let current = self.read_draft(replica)?.ok_or("draft_unavailable")?;
                let old_count = old
                    .profiles
                    .iter()
                    .find(|p| p.replica == *replica)
                    .map_or(0, |p| p.frames.len());
                let new_count = next_record
                    .profiles
                    .iter()
                    .find(|p| p.replica == *replica)
                    .map_or(0, |p| p.frames.len());
                if *revision > current.revision || new_count <= old_count {
                    return Err("invalid_draft_watermark".into());
                }
            }
        }
        self.db
            .kv_compare_and_set(HISTORY_KEY, raw.as_deref(), next)
            .map_err(storage_error)
    }
    fn captured_draft(&self, replica: &str) -> Result<(String, Option<String>), String> {
        let (_, r) = self.captured()?;
        if !r
            .profiles
            .iter()
            .any(|p| p.product == "Treehouse.Thread" && p.replica == replica)
        {
            return Err("thread_unavailable".into());
        }
        // Existing drafts retain their original CAS key and revision. New rows use
        // lowercase hex so random public replica tokens cannot trip the secret guard.
        let legacy_key = format!("treehouse:preview:draft:{replica}");
        let key = format!(
            "treehouse:preview:draft:{:x}",
            Sha256::digest(replica.as_bytes())
        );
        let legacy = self.db.kv_get(&legacy_key).map_err(storage_error)?;
        let current = self.db.kv_get(&key).map_err(storage_error)?;
        match (legacy, current) {
            (Some(_), Some(_)) => Err("draft_storage_conflict".into()),
            (Some(raw), None) => Ok((legacy_key, Some(raw))),
            (None, raw) => Ok((key, raw)),
        }
    }
    fn parse_draft(raw: Option<&str>) -> Result<Option<Draft>, String> {
        let Some(raw) = raw else { return Ok(None) };
        if raw.len() > 6 * DRAFT_BYTES + 128 {
            return Err("invalid_draft".into());
        }
        let draft: Draft = serde_json::from_str(raw).map_err(|_| "invalid_draft".to_string())?;
        if draft.version != 1 || draft.revision > MAX_REVISION || draft.text.len() > DRAFT_BYTES {
            return Err("invalid_draft".into());
        }
        Ok(Some(draft))
    }
    pub fn load_draft(&self, replica: &str) -> Result<Option<Draft>, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_load_draft");
        self.read_draft(replica)
    }
    fn read_draft(&self, replica: &str) -> Result<Option<Draft>, String> {
        let (_, raw) = self.captured_draft(replica)?;
        Self::parse_draft(raw.as_deref())
    }
    pub fn save_draft(
        &mut self,
        replica: &str,
        expected_revision: u64,
        text: &str,
    ) -> Result<Option<Draft>, String> {
        #[cfg(feature = "treehouse-dev-trace")]
        self.note("treehouse_save_draft");
        if text.len() > DRAFT_BYTES || expected_revision >= MAX_REVISION {
            return Err("draft_too_large".into());
        }
        let (key, raw) = self.captured_draft(replica)?;
        if Self::parse_draft(raw.as_deref())?.map_or(0, |d| d.revision) != expected_revision {
            return Ok(None);
        }
        let draft = Draft {
            version: 1,
            revision: expected_revision + 1,
            text: text.into(),
        };
        let next = serde_json::to_string(&draft).map_err(storage_error)?;
        if self
            .db
            .kv_compare_and_set(&key, raw.as_deref(), &next)
            .map_err(storage_error)?
        {
            Ok(Some(draft))
        } else {
            Ok(None)
        }
    }
}

/// Canonical byte-string header plus bytes, as `Lattice.Canonical` encodes a binary.
fn cbor_binary(out: &mut Vec<u8>, value: &[u8]) {
    match value.len() {
        0..=23 => out.push(0x40 | value.len() as u8),
        24..=255 => out.extend([0x58, value.len() as u8]),
        _ => {
            out.push(0x59);
            out.extend((value.len() as u16).to_be_bytes());
        }
    }
    out.extend(value);
}

/// Payloads the identity key signs that bind no replica: the carrier session transcript and the
/// Treehouse invitation acceptance. Each is a canonical array header, then the tag as a binary.
const TREEHOUSE_IDENTITY_UNBOUND_PAYLOADS: [(u8, &str); 2] = [
    (0x89, "carrier-session-v2"),
    (0x85, "treehouse-invitation-acceptance-v1"),
];
/// Payloads that name a replica and a signer after the tag: ops and delegations.
const TREEHOUSE_IDENTITY_BOUND_PAYLOADS: [(u8, &str); 3] = [
    (0x87, "lattice-op-v2"),
    (0x88, "lattice-delegation-v2"),
    (0x89, "lattice-delegation-v3"),
];

fn cbor_binary_at<'a>(bytes: &'a [u8], at: &mut usize) -> Option<&'a [u8]> {
    let head = *bytes.get(*at)?;
    let (len, used) = match head {
        0x40..=0x57 => ((head & 0x1f) as usize, 1),
        0x58 => (*bytes.get(*at + 1)? as usize, 2),
        0x59 => (
            u16::from_be_bytes([*bytes.get(*at + 1)?, *bytes.get(*at + 2)?]) as usize,
            3,
        ),
        _ => return None,
    };
    let start = *at + used;
    let value = bytes.get(start..start.checked_add(len)?)?;
    *at = start + len;
    Some(value)
}

/// The replicas this install may sign ops or delegations for: every held profile, plus the replica
/// a pending creation intent is about to mint, always in its rooted form (every TypeScript builder
/// binds the root before signing, so the bare nonce name is never signed). A Space intent is the
/// bounded form under this identity key. A Thread intent with setup is the bounded form rooted at
/// the bound Thread key's hash (`thread_root`, read from the store's binding only when needed);
/// without setup it is the legacy `#root:` form under this identity key.
///
/// Held profiles are whatever `commit` accepted; native code does not check that a held Space
/// references a held Thread (ledger row 714 owns per-flow native signing).
fn identity_known_replica(
    replica: &str,
    record: &Record,
    key: &[u8],
    thread_root: &dyn Fn(&[u8]) -> Result<Option<String>, String>,
) -> Result<bool, String> {
    if record.profiles.iter().any(|p| p.replica == replica) {
        return Ok(true);
    }
    let Some(intent) = record.intent.as_ref() else { return Ok(false) };
    let name = match intent.kind.as_str() {
        "space" | "thread" => format!("replica:treehouse:{}:{}", intent.kind, intent.nonce),
        _ => return Ok(false),
    };
    let identity_root = URL_SAFE_NO_PAD.encode(Sha256::digest(key));
    let expected = match (intent.kind.as_str(), intent.setup.is_some()) {
        // The bounded grammar requires a canonical nonce; a merely legal intent token is refused.
        // A record holds at most one Space, so a Space intent beside a held Space can never
        // complete; only a record without a Space may sign for the intent's replica.
        ("space", _)
            if canonical_token(&intent.nonce)
                && !record.profiles.iter().any(|p| p.product == "Treehouse.Space") =>
        {
            format!("{name}{BOUNDED_MARK}{identity_root}")
        }
        ("space", _) => return Ok(false),
        ("thread", true) => {
            if !replica.starts_with(&format!("{name}{BOUNDED_MARK}")) {
                return Ok(false);
            }
            match thread_root(key)? {
                Some(root) => format!("{name}{BOUNDED_MARK}{root}"),
                None => return Ok(false),
            }
        }
        _ => format!("{name}#root:{identity_root}"),
    };
    Ok(replica == expected)
}

/// Allow only recognized Lattice payloads; ops and delegations must also name this identity key as
/// signer and a replica this install holds. Fixed domain tags, not an Authority evaluator.
fn recognized_identity_signing_payload(
    bytes: &[u8],
    record: &Record,
    thread_root: &dyn Fn(&[u8]) -> Result<Option<String>, String>,
) -> Result<bool, String> {
    let encoded_prefix = |array: u8, tag: &str| {
        let mut prefix = vec![array];
        cbor_binary(&mut prefix, tag.as_bytes());
        prefix
    };
    if TREEHOUSE_IDENTITY_UNBOUND_PAYLOADS
        .iter()
        .any(|(array, tag)| {
            let prefix = encoded_prefix(*array, tag);
            bytes.len() > prefix.len() && bytes.starts_with(&prefix)
        })
    {
        return Ok(true);
    }
    let Some(key) = record
        .public_key
        .as_deref()
        .and_then(|k| BASE64.decode(k).ok())
        .filter(|k| k.len() == 32)
    else {
        return Ok(false);
    };
    for (array, tag) in TREEHOUSE_IDENTITY_BOUND_PAYLOADS {
        let prefix = encoded_prefix(array, tag);
        if !bytes.starts_with(&prefix) {
            continue;
        }
        let mut at = prefix.len();
        let Some(replica) = cbor_binary_at(bytes, &mut at).and_then(|r| std::str::from_utf8(r).ok())
        else {
            return Ok(false);
        };
        // The signer field must be complete and followed by more of the payload, and the tag,
        // replica and signer must use canonical (minimal) headers.
        if cbor_binary_at(bytes, &mut at) != Some(key.as_slice()) || bytes.len() <= at {
            return Ok(false);
        }
        let mut canonical = prefix;
        cbor_binary(&mut canonical, replica.as_bytes());
        cbor_binary(&mut canonical, &key);
        if canonical.len() != at || !bytes.starts_with(&canonical) {
            return Ok(false);
        }
        return identity_known_replica(replica, record, &key, thread_root);
    }
    Ok(false)
}

// Match the canonical domain, replica and signer prefix; this is not an Authority evaluator.
fn thread_signing_prefix(bytes: &[u8], replica: &str, key: &[u8; 32]) -> bool {
    [
        (0x87, "lattice-op-v2"),
        (0x88, "lattice-delegation-v2"),
        (0x89, "lattice-delegation-v3"),
    ]
    .iter()
    .any(|(array, tag)| {
        let mut prefix = vec![*array];
        cbor_binary(&mut prefix, tag.as_bytes());
        cbor_binary(&mut prefix, replica.as_bytes());
        cbor_binary(&mut prefix, key);
        bytes.len() > prefix.len() && bytes.starts_with(&prefix)
    })
}
