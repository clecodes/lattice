use base64::{
    engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD},
    Engine as _,
};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use lattice_mobile_core::CarrierKeySeedStore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use treehouse_tauri_shell::preview::PreviewStore;

#[derive(Default)]
struct Keys {
    seeds: Mutex<HashMap<String, [u8; 32]>>,
    writes: AtomicUsize,
    fail_after_save: AtomicBool,
    disappear_on_load: AtomicBool,
    identity_unavailable: AtomicBool,
    identity_loads: AtomicUsize,
}
impl CarrierKeySeedStore for Keys {
    fn load_seed(&self, alias: &str) -> Result<Option<[u8; 32]>, String> {
        if !alias.starts_with("thread-root-v1:") {
            self.identity_loads.fetch_add(1, Ordering::SeqCst);
        }
        if !alias.starts_with("thread-root-v1:") && self.identity_unavailable.load(Ordering::SeqCst) {
            return Err("injected_identity_unavailable".into());
        }
        let mut seeds = self.seeds.lock().unwrap();
        if alias.starts_with("thread-root-v1:")
            && self.disappear_on_load.swap(false, Ordering::SeqCst)
        {
            return Ok(seeds.remove(alias));
        }
        Ok(seeds.get(alias).copied())
    }
    fn save_seed(&self, alias: &str, seed: [u8; 32]) -> Result<(), String> {
        self.seeds.lock().unwrap().insert(alias.into(), seed);
        self.writes.fetch_add(1, Ordering::SeqCst);
        if self.fail_after_save.swap(false, Ordering::SeqCst) {
            return Err("injected_after_save".into());
        }
        Ok(())
    }
}
fn pending(store: &mut PreviewStore) -> Value {
    let nonce = "A".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    let replica = format!("replica:treehouse:space:{nonce}#root:{}", "B".repeat(43));
    let id = "C".repeat(43);
    r["publicKey"] = json!(public);
    r["profiles"] = json!([{"product":"Treehouse.Space","replica":replica,"frames":[{"v":1,"id":id,"replica":replica,
      "author":public,"deps":[],"kind":"authority","body":["nil"],"cap":["nil"],"sig":"retention-test-sentinel"}],"outbox":[id],"acked":[]}]);
    r["active"] = json!(replica);
    r["intent"] = Value::Null;
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    r["revision"] = json!(3);
    r["intent"] = json!({"kind":"thread","name":"General","nonce":nonce,"setup":{
        "nominee":BASE64.encode([2;32]),"witnesses":[BASE64.encode([3;32]),BASE64.encode([4;32])],"threshold":2,"maxLeaseEpochs":7}});
    assert!(store.commit(2, &r.to_string()).unwrap());
    r
}
fn alias(r: &Value) -> String {
    format!(
        "thread-root-v1:{}:{}",
        URL_SAFE_NO_PAD.encode(BASE64.decode(r["publicKey"].as_str().unwrap()).unwrap()),
        "A".repeat(43)
    )
}
fn replica(public: &str) -> String {
    format!(
        "replica:treehouse:thread:{}#authority:bounded-continuation-v1#root:{}",
        "A".repeat(43),
        URL_SAFE_NO_PAD.encode(Sha256::digest(BASE64.decode(public).unwrap()))
    )
}
/// An allowed prefix (array header, tag as binary) plus one extra byte; binds no replica.
fn unbound(tag: &[u8], array: u8) -> Vec<u8> {
    let mut bytes = vec![array];
    bytes.push(if tag.len() < 24 { 0x40 + tag.len() as u8 } else { 0x58 });
    if tag.len() >= 24 {
        bytes.push(tag.len() as u8);
    }
    bytes.extend(tag);
    bytes.push(1);
    bytes
}
fn payload(replica: &str, public: &str) -> Vec<u8> {
    fn bin(out: &mut Vec<u8>, value: &[u8]) {
        if value.len() < 24 {
            out.push(0x40 + value.len() as u8);
        } else {
            out.extend([0x58, value.len() as u8]);
        }
        out.extend(value);
    }
    let mut bytes = vec![0x87];
    bin(&mut bytes, b"lattice-op-v2");
    bin(&mut bytes, replica.as_bytes());
    bin(&mut bytes, &BASE64.decode(public).unwrap());
    // Remaining canonical slots: deps [], kind atom(command), body nil, cap nil.
    bytes.extend([0x80, 0xd9, 0xea, 0x60, 0x47]);
    bytes.extend(b"command");
    bytes.extend([0xf6, 0xf6]);
    bytes
}
#[test]
fn separate_key_reopens_retries_and_refuses_missing_or_substituted_custody() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    assert!(store.initialize_thread(&"A".repeat(43)).is_err());
    let r = pending(&mut store);
    let first = store.initialize_thread(&"A".repeat(43)).unwrap();
    assert_ne!(first, r["publicKey"]);
    drop(store);
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    assert_eq!(store.initialize_thread(&"A".repeat(43)).unwrap(), first);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
    let original = keys.seeds.lock().unwrap().remove(&alias(&r)).unwrap();
    assert_eq!(
        store.initialize_thread(&"A".repeat(43)),
        Err("thread_key_missing".into())
    );
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
    keys.seeds.lock().unwrap().insert(alias(&r), [99; 32]);
    assert_eq!(
        store.initialize_thread(&"A".repeat(43)),
        Err("thread_key_mismatch".into())
    );
    keys.seeds.lock().unwrap().insert(alias(&r), original);
    assert_eq!(store.initialize_thread(&"A".repeat(43)).unwrap(), first);
    assert!(store.initialize_thread(&"E".repeat(43)).is_err());
    assert!(store.initialize_thread("not-an-alias").is_err());
    let mut completed = r.clone();
    completed["revision"] = json!(4);
    completed["intent"] = Value::Null;
    let name = replica(&first);
    let mut child = completed["profiles"][0].clone();
    child["product"] = json!("Treehouse.Thread");
    child["replica"] = json!(name);
    child["frames"][0]["replica"] = json!(name);
    child["frames"][0]["author"] = json!(first);
    child["frames"][0]["id"] = json!("E".repeat(43));
    child["outbox"] = json!(["E".repeat(43)]);
    completed["profiles"].as_array_mut().unwrap().push(child);
    completed["active"] = json!(name);
    assert!(store.commit(3, &completed.to_string()).unwrap());
    drop(store);
    let mut reopened = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    assert_eq!(reopened.thread_identity(&"A".repeat(43)).unwrap(), first);
    assert_eq!(reopened.initialize_thread(&"A".repeat(43)).unwrap(), first);
    keys.seeds.lock().unwrap().remove(&alias(&r));
    assert_eq!(
        reopened.thread_identity(&"A".repeat(43)),
        Err("thread_key_missing".into())
    );
    assert_eq!(
        reopened.initialize_thread(&"A".repeat(43)),
        Err("thread_key_missing".into())
    );
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
}
#[test]
fn interrupted_keychain_save_reuses_the_orphan_and_signing_is_replica_and_owner_bound() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    keys.fail_after_save.store(true, Ordering::SeqCst);
    assert!(store.initialize_thread(&"A".repeat(43)).is_err());
    let public = store.initialize_thread(&"A".repeat(43)).unwrap();
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
    let bytes = payload(&replica(&public), &public);
    let signature = store
        .sign_thread(&"A".repeat(43), &BASE64.encode(&bytes))
        .unwrap();
    let key =
        VerifyingKey::from_bytes(&BASE64.decode(&public).unwrap().try_into().unwrap()).unwrap();
    key.verify(
        &bytes,
        &Signature::from_slice(&BASE64.decode(signature).unwrap()).unwrap(),
    )
    .unwrap();
    for bytes in [
        payload("other-replica", &public),
        payload(&replica(&public), r["publicKey"].as_str().unwrap()),
        b"arbitrary bytes".to_vec(),
    ] {
        assert_eq!(
            store.sign_thread(&"A".repeat(43), &BASE64.encode(bytes)),
            Err("thread_signing_scope_mismatch".into())
        );
    }
    assert!(store.sign_thread(&"E".repeat(43), "YQ==").is_err());
    let mut changed = r.clone();
    changed["revision"] = json!(4);
    changed["intent"]["setup"]["threshold"] = json!(1);
    assert_eq!(
        store.commit(3, &changed.to_string()),
        Err("creation_intent_changed".into())
    );
}
#[test]
fn concurrent_windows_generate_one_child_and_cannot_spend_a_different_key() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let path = dir.path().to_owned();
            let keys = keys.clone();
            std::thread::spawn(move || {
                PreviewStore::at_directory(&path, keys)
                    .unwrap()
                    .initialize_thread(&"A".repeat(43))
                    .unwrap()
            })
        })
        .collect();
    let returned: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    assert_eq!(returned[0], returned[1]);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
    let mut wrong = r.clone();
    wrong["revision"] = json!(4);
    wrong["intent"] = Value::Null;
    let mut child = r["profiles"][0].clone();
    child["product"] = json!("Treehouse.Thread");
    let name = format!(
        "replica:treehouse:thread:{}#authority:bounded-continuation-v1#root:{}",
        "A".repeat(43),
        "E".repeat(43)
    );
    child["replica"] = json!(name);
    child["frames"][0]["replica"] = json!(name);
    wrong["profiles"].as_array_mut().unwrap().push(child);
    assert_eq!(
        store.commit(3, &wrong.to_string()),
        Err("thread_key_mismatch".into())
    );
    assert_eq!(store.open().unwrap().record.unwrap(), r.to_string());
}

#[test]
fn bound_key_is_never_regenerated_between_reads_and_existing_binding_is_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    let first = store.initialize_thread(&"A".repeat(43)).unwrap();
    let db = rusqlite::Connection::open(dir.path().join("treehouse-v1.sqlite3")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_child_update BEFORE UPDATE ON kv WHEN old.key LIKE 'treehouse:preview:child:%' BEGIN SELECT RAISE(ABORT, 'read-only-binding'); END;").unwrap();
    assert_eq!(store.initialize_thread(&"A".repeat(43)).unwrap(), first);
    keys.disappear_on_load.store(true, Ordering::SeqCst);
    assert_eq!(store.initialize_thread(&"A".repeat(43)).unwrap(), first);
    assert_eq!(keys.writes.load(Ordering::SeqCst), 2);
    assert!(!keys.seeds.lock().unwrap().contains_key(&alias(&r)));
    assert_eq!(
        store.initialize_thread(&"A".repeat(43)),
        Err("thread_key_missing".into())
    );
    let mut malformed = r;
    malformed["revision"] = json!(4);
    malformed["intent"]["setup"] = Value::Null;
    assert_eq!(
        store.commit(3, &malformed.to_string()),
        Err("invalid_creation_intent".into())
    );
}

#[test]
fn oversized_setup_and_capacity_fail_before_key_creation_or_intent_progress() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    let mut oversized = r.clone();
    oversized["revision"] = json!(4);
    oversized["intent"]["setup"]["witnesses"] =
        json!((20..37).map(|n| BASE64.encode([n; 32])).collect::<Vec<_>>());
    assert_eq!(
        store.commit(3, &oversized.to_string()),
        Err("invalid_creation_intent".into())
    );
    let mut full = r.clone();
    full["revision"] = json!(4);
    let mut extra = full["profiles"][0]["frames"][0].clone();
    extra["id"] = json!("D".repeat(43));
    extra["deps"] = json!(["C".repeat(43)]);
    extra["body"] = json!(["bin", "A".repeat(920_000)]);
    full["profiles"][0]["frames"]
        .as_array_mut()
        .unwrap()
        .push(extra);
    assert_eq!(
        store.commit(3, &full.to_string()),
        Err("preview_storage_limit".into())
    );
    assert_eq!(store.open().unwrap().record.unwrap(), r.to_string());
    assert_eq!(
        keys.writes.load(Ordering::SeqCst),
        1,
        "no child key was generated"
    );
    assert_eq!(
        store.thread_identity(&"A".repeat(43)),
        Err("thread_key_unbound".into())
    );
}

#[test]
fn lost_pending_child_can_be_explicitly_abandoned_without_losing_history_or_binding() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    store.initialize_thread(&"A".repeat(43)).unwrap();
    let mut cleared = r.clone();
    cleared["revision"] = json!(4);
    cleared["intent"] = Value::Null;
    assert_eq!(
        store.commit(3, &cleared.to_string()),
        Err("thread_abandon_not_allowed".into())
    );
    keys.seeds.lock().unwrap().remove(&alias(&r));
    let mut altered = cleared.clone();
    altered["profiles"][0]["frames"][0]["sig"] = json!("changed");
    assert!(store.commit(3, &altered.to_string()).is_err());
    assert!(store.commit(3, &cleared.to_string()).unwrap());
    assert_eq!(store.open().unwrap().record.unwrap(), cleared.to_string());
    assert!(
        store.sign(&BASE64.encode(unbound(b"carrier-session-v2", 0x89))).is_ok(),
        "the participant identity still works"
    );
    let mut reuse = cleared;
    reuse["revision"] = json!(5);
    reuse["intent"] = r["intent"].clone();
    assert!(store.commit(4, &reuse.to_string()).unwrap());
    assert_eq!(
        store.initialize_thread(&"A".repeat(43)),
        Err("thread_key_missing".into())
    );
    assert_eq!(
        keys.writes.load(Ordering::SeqCst),
        2,
        "abandoned nonce never gets a new key"
    );
}

#[test]
fn real_typescript_authoring_uses_native_op_and_v2_v3_delegation_signatures() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys).unwrap();
    let r = pending(&mut store);
    let child_public = store.initialize_thread(&"A".repeat(43)).unwrap();
    let client = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../lattice-client");
    let mut child = Command::new(client.join("node_modules/.bin/tsx"))
        .arg(client.join("test/support/native_thread_signing.ts"))
        .arg(&child_public)
        .arg(r["publicKey"].as_str().unwrap())
        .arg("A".repeat(43))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("prepare lattice-client npm dependencies before native reciprocal tests");
    let mut sink = child.stdin.take().unwrap();
    let lines = BufReader::new(child.stdout.take().unwrap());
    let mut domains = std::collections::HashSet::new();
    let mut done = false;
    let mut signed = 0;
    for line in lines.lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if let Some(encoded) = message["sign"].as_str() {
            let bytes = BASE64.decode(encoded).unwrap();
            domains.insert(bytes[0]);
            let signature = store.sign_thread(&"A".repeat(43), encoded).unwrap();
            writeln!(sink, "{signature}").unwrap();
            sink.flush().unwrap();
            signed += 1;
        } else {
            assert_eq!(message["done"], true);
            assert_eq!(message["frames"].as_array().unwrap().len(), 4);
            done = true;
        }
    }
    assert!(child.wait().unwrap().success());
    assert!(done);
    assert!(signed >= 7);
    assert_eq!(
        domains,
        std::collections::HashSet::from([0x87, 0x88, 0x89]),
        "real op-v2, delegation-v2 and delegation-v3 bytes all pass the native scope filter"
    );
}

fn delegation(array: u8, tag: &[u8], replica: &str, signer: &[u8]) -> Vec<u8> {
    fn bin(out: &mut Vec<u8>, value: &[u8]) {
        if value.len() < 24 {
            out.push(0x40 + value.len() as u8);
        } else {
            out.extend([0x58, value.len() as u8]);
        }
        out.extend(value);
    }
    let mut bytes = vec![array];
    bin(&mut bytes, tag);
    bin(&mut bytes, replica.as_bytes());
    bin(&mut bytes, signer);
    bytes.push(1);
    bytes
}

#[test]
fn identity_key_refuses_unrecognized_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys).unwrap();
    let r = pending(&mut store);
    let public = r["publicKey"].as_str().unwrap().to_string();
    let key = BASE64.decode(&public).unwrap();
    let held = r["profiles"][0]["replica"].as_str().unwrap().to_string();
    let sign = |bytes: Vec<u8>| store.sign(&BASE64.encode(bytes));
    let refusal = Err("unrecognized_signing_payload".to_string());
    assert_eq!(sign(vec![b'a']), refusal);
    assert_eq!(sign(vec![0; 32]), refusal);
    assert_eq!(sign(unbound(b"carrier-session-v3", 0x89)), refusal);
    assert_eq!(sign(unbound(b"carrier-session-v2", 0x88)), refusal);
    assert_eq!(
        sign(delegation(0x87, b"lattice-op-v2", "replica:treehouse:space:elsewhere", &key)),
        refusal,
        "an op naming a replica the install does not hold"
    );
    let foreign = format!("replica:treehouse:space:{}#root:{}", "D".repeat(43), "E".repeat(43));
    assert_eq!(
        sign(delegation(0x87, b"lattice-op-v2", &foreign, &key)),
        refusal,
        "a well-formed Space replica other than the held one"
    );
    assert_eq!(
        sign(delegation(0x89, b"lattice-delegation-v3", &held, &[9; 32])),
        refusal,
        "a delegation whose signer is a different key"
    );
    assert_eq!(
        sign(delegation(0x88, b"lattice-delegation-v2", &held, &key[..31])),
        refusal,
        "a truncated signer field"
    );
    let whole = delegation(0x87, b"lattice-op-v2", &held, &key);
    assert_eq!(
        sign(whole[..whole.len() - 2].to_vec()),
        refusal,
        "a signer field that declares 32 bytes and ends after 31"
    );
    assert_eq!(
        sign(whole[..whole.len() - 1].to_vec()),
        refusal,
        "a complete signer field with nothing after it"
    );
    // Non-minimal headers: the signer as 0x59 0x00 0x20, then the replica in 0x59 form.
    let mut wide_signer = vec![0x87];
    wide_signer.extend([0x4d]);
    wide_signer.extend(b"lattice-op-v2");
    wide_signer.extend([0x58, held.len() as u8]);
    wide_signer.extend(held.as_bytes());
    wide_signer.extend([0x59, 0x00, 0x20]);
    wide_signer.extend(&key);
    wide_signer.push(1);
    assert_eq!(sign(wide_signer), refusal, "a non-minimal signer header");
    let mut wide_replica = vec![0x87, 0x4d];
    wide_replica.extend(b"lattice-op-v2");
    wide_replica.extend([0x59, 0x00, held.len() as u8]);
    wide_replica.extend(held.as_bytes());
    wide_replica.extend([0x58, 0x20]);
    wide_replica.extend(&key);
    wide_replica.push(1);
    assert_eq!(sign(wide_replica), refusal, "a non-minimal replica header");
    // One positive case per allowed prefix.
    assert!(sign(unbound(b"carrier-session-v2", 0x89)).is_ok());
    assert!(sign(unbound(b"treehouse-invitation-acceptance-v1", 0x85)).is_ok());
    assert!(sign(payload(&held, &public)).is_ok());
    assert!(sign(delegation(0x88, b"lattice-delegation-v2", &held, &key)).is_ok());
    assert!(sign(delegation(0x89, b"lattice-delegation-v3", &held, &key)).is_ok());
    // A pending bounded Thread: unbound until its key exists, then only the exact root.
    let nonce_replica = format!("replica:treehouse:thread:{}", "A".repeat(43));
    let rooted = |root: &str| format!("{nonce_replica}#authority:bounded-continuation-v1#root:{root}");
    assert_eq!(sign(payload(&replica(&public), &public)), refusal, "no bound Thread key yet");
    assert_eq!(sign(payload(&nonce_replica, &public)), refusal, "the bare nonce name has no root");
    let thread_public = store.initialize_thread(&"A".repeat(43)).unwrap();
    let sign = |bytes: Vec<u8>| store.sign(&BASE64.encode(bytes));
    assert!(sign(payload(&replica(&thread_public), &public)).is_ok());
    assert_eq!(
        sign(payload(&replica(&public), &public)),
        refusal,
        "same nonce, the identity key's root instead of the Thread key's"
    );
    assert_eq!(sign(payload(&rooted(&"B".repeat(43)), &public)), refusal);
    let mut wrong_nonce = replica(&thread_public);
    wrong_nonce.replace_range(25..26, "B");
    assert_eq!(sign(payload(&wrong_nonce, &public)), refusal);
}

#[test]
fn pending_legacy_thread_signs_only_its_identity_rooted_replica() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PreviewStore::at_directory(dir.path(), Arc::new(Keys::default())).unwrap();
    let nonce = "A".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    let held = format!("replica:treehouse:space:{nonce}#root:{}", "B".repeat(43));
    let id = "C".repeat(43);
    r["publicKey"] = json!(public);
    r["profiles"] = json!([{"product":"Treehouse.Space","replica":held,"frames":[{"v":1,"id":id,"replica":held,
      "author":public,"deps":[],"kind":"authority","body":["nil"],"cap":["nil"],"sig":"retention-test-sentinel"}],"outbox":[id],"acked":[]}]);
    r["active"] = json!(held);
    r["intent"] = Value::Null;
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    r["revision"] = json!(3);
    r["intent"] = json!({"kind":"thread","name":"General","nonce":nonce});
    assert!(store.commit(2, &r.to_string()).unwrap());
    let name = format!("replica:treehouse:thread:{}", "A".repeat(43));
    let legacy = |root: &str| format!("{name}#root:{root}");
    let own = URL_SAFE_NO_PAD.encode(Sha256::digest(BASE64.decode(&public).unwrap()));
    let sign = |replica: &str| store.sign(&BASE64.encode(payload(replica, &public)));
    let refusal = Err("unrecognized_signing_payload".to_string());
    assert!(sign(&legacy(&own)).is_ok());
    assert_eq!(sign(&name), refusal, "the bare nonce name has no root");
    assert_eq!(sign(&legacy(&"B".repeat(43))), refusal, "same nonce, different root");
    assert_eq!(sign(&replica(&public)), refusal, "bounded form is not the legacy flow");
}

#[test]
fn pending_space_creation_signs_only_its_own_bounded_replica() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PreviewStore::at_directory(dir.path(), Arc::new(Keys::default())).unwrap();
    let nonce = "A".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    r["publicKey"] = json!(public);
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    let key = BASE64.decode(&public).unwrap();
    let name = format!("replica:treehouse:space:{nonce}");
    let bounded = format!(
        "{name}#authority:bounded-continuation-v1#root:{}",
        URL_SAFE_NO_PAD.encode(Sha256::digest(&key))
    );
    let sign = |replica: &str, signer: &[u8]| {
        store.sign(&BASE64.encode(delegation(0x87, b"lattice-op-v2", replica, signer)))
    };
    assert!(sign(&bounded, &key).is_ok());
    let refusal = Err("unrecognized_signing_payload".to_string());
    assert_eq!(sign(&name, &key), refusal, "the bare nonce name has no root");
    // Same nonce, a different valid root: the root of another 32-byte key.
    let foreign = format!(
        "{name}#authority:bounded-continuation-v1#root:{}",
        URL_SAFE_NO_PAD.encode(Sha256::digest([9u8; 32]))
    );
    assert_eq!(sign(&foreign, &key), refusal);
}

#[test]
fn pending_space_with_a_noncanonical_nonce_signs_no_bounded_replica() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PreviewStore::at_directory(dir.path(), Arc::new(Keys::default())).unwrap();
    // A legal intent token whose last character has nonzero unused base64url bits.
    let nonce = "a".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    r["publicKey"] = json!(public);
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    let key = BASE64.decode(&public).unwrap();
    let bounded = format!(
        "replica:treehouse:space:{nonce}#authority:bounded-continuation-v1#root:{}",
        URL_SAFE_NO_PAD.encode(Sha256::digest(&key))
    );
    assert_eq!(
        store.sign(&BASE64.encode(delegation(0x87, b"lattice-op-v2", &bounded, &key))),
        Err("unrecognized_signing_payload".to_string())
    );
}

#[test]
fn a_second_space_intent_beside_a_held_space_signs_no_new_replica() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PreviewStore::at_directory(dir.path(), Arc::new(Keys::default())).unwrap();
    let nonce = "A".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    let held = format!("replica:treehouse:space:{nonce}#root:{}", "B".repeat(43));
    let id = "C".repeat(43);
    r["publicKey"] = json!(public);
    r["profiles"] = json!([{"product":"Treehouse.Space","replica":held,"frames":[{"v":1,"id":id,"replica":held,
      "author":public,"deps":[],"kind":"authority","body":["nil"],"cap":["nil"],"sig":"retention-test-sentinel"}],"outbox":[id],"acked":[]}]);
    r["active"] = json!(held);
    r["intent"] = Value::Null;
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    // A second Space intent with a different canonical nonce: it can never complete, because a
    // record holds exactly one Space, so it must not widen what the identity key signs.
    let second = "Q".repeat(43);
    r["revision"] = json!(3);
    r["intent"] = json!({"kind":"space","name":"Grove","nonce":second});
    assert!(store.commit(2, &r.to_string()).unwrap());
    let key = BASE64.decode(&public).unwrap();
    let bounded = format!(
        "replica:treehouse:space:{second}#authority:bounded-continuation-v1#root:{}",
        URL_SAFE_NO_PAD.encode(Sha256::digest(&key))
    );
    assert_eq!(
        store.sign(&BASE64.encode(delegation(0x87, b"lattice-op-v2", &bounded, &key))),
        Err("unrecognized_signing_payload".to_string())
    );
    assert!(store.sign(&BASE64.encode(payload(&held, &public))).is_ok());
}

#[test]
fn key_store_failure_on_an_in_scope_payload_is_reported_as_itself() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let r = pending(&mut store);
    let public = r["publicKey"].as_str().unwrap().to_string();
    let thread_public = store.initialize_thread(&"A".repeat(43)).unwrap();
    keys.identity_unavailable.store(true, Ordering::SeqCst);
    let sign = |bytes: Vec<u8>| store.sign(&BASE64.encode(bytes));
    assert_eq!(
        sign(payload(&replica(&thread_public), &public)),
        Err("key_store_unavailable".into()),
        "the exact bound replica of the pending Thread, authored by the participant key"
    );
    assert_eq!(
        sign(payload(&r["profiles"][0]["replica"].as_str().unwrap().to_string(), &public)),
        Err("key_store_unavailable".into())
    );
    assert_eq!(sign(vec![b'a']), Err("unrecognized_signing_payload".into()));
    keys.identity_unavailable.store(false, Ordering::SeqCst);
    let before = keys.identity_loads.load(Ordering::SeqCst);
    assert!(sign(payload(&replica(&thread_public), &public)).is_ok());
    assert_eq!(
        keys.identity_loads.load(Ordering::SeqCst) - before,
        1,
        "a pending Thread signature reads the identity key exactly once"
    );
}

#[test]
fn real_typescript_participant_v3_delegation_signs_through_the_identity_key() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let mut store = PreviewStore::at_directory(dir.path(), Arc::new(Keys::default())).unwrap();
    let r = pending(&mut store);
    let public = r["publicKey"].as_str().unwrap().to_string();
    let thread = replica(&store.initialize_thread(&"A".repeat(43)).unwrap());
    let client = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../lattice-client");
    // The participant identity key issues a leased (v3) delegation on the pending Thread's exact
    // bound replica; every signature comes from `PreviewStore::sign` and is verified by the codec.
    let script = r#"
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { ed25519 } from "@noble/curves/ed25519.js";
import { authorTownshipDelegation, canonicalBytesForCarrierDelegation, carrierDelegationsFromFrames,
  verifyCarrierOp } from "./src/index";
const [issuer, replica] = process.argv.slice(1);
const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
const signer = { publicKey: Buffer.from(issuer, "base64"), sign: async (bytes) => {
  process.stdout.write(JSON.stringify({ sign: Buffer.from(bytes).toString("base64") }) + "\n");
  const reply = await input.next();
  assert(!reply.done, "native signer must answer");
  return Buffer.from(reply.value, "base64");
} };
(async () => {
  const frame = await authorTownshipDelegation({ replica, signer, deps: [],
    audiencePubkey: ed25519.getPublicKey(new Uint8Array(32).fill(105)),
    ops: ["post"], roles: [], live: false, expiresEpoch: 7 });
  const verified = await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) =>
    ed25519.verify(sig, bytes, Buffer.from(pub, "base64"), { zip215: false }) });
  assert(verified.valid, "the native identity signature must verify through the client codec");
  // verifyCarrierOp checks only the outer op signature; check the embedded v3 delegation's too.
  const delegations = carrierDelegationsFromFrames([frame]);
  assert.equal(delegations.length, 1, "the frame embeds exactly one delegation");
  const [delegation] = delegations;
  assert.equal(delegation.expires_epoch, 7, "a leased (v3) delegation");
  assert.equal(delegation.issuer, issuer, "issued by the identity key");
  const canonical = canonicalBytesForCarrierDelegation(delegation);
  assert.equal(canonical[0], 0x89, "v3 canonical delegation bytes");
  assert(ed25519.verify(Buffer.from(delegation.sig, "base64"), canonical, Buffer.from(issuer, "base64"),
    { zip215: false }), "the embedded delegation signature must verify over its canonical bytes");
  process.stdout.write(JSON.stringify({ done: true }) + "\n", () => { lines.close(); process.stdin.destroy(); });
})();
"#;
    let mut child = Command::new(client.join("node_modules/.bin/tsx"))
        .current_dir(&client)
        .arg("-e")
        .arg(script)
        .arg(&public)
        .arg(&thread)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("prepare lattice-client npm dependencies before native reciprocal tests");
    let mut sink = child.stdin.take().unwrap();
    let lines = BufReader::new(child.stdout.take().unwrap());
    let mut domains = std::collections::HashSet::new();
    let mut done = false;
    for line in lines.lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if let Some(encoded) = message["sign"].as_str() {
            domains.insert(BASE64.decode(encoded).unwrap()[0]);
            let signature = store.sign(encoded).unwrap();
            writeln!(sink, "{signature}").unwrap();
            sink.flush().unwrap();
        } else {
            assert_eq!(message["done"], true);
            done = true;
        }
    }
    assert!(child.wait().unwrap().success());
    assert!(done);
    assert_eq!(
        domains,
        std::collections::HashSet::from([0x87, 0x89]),
        "a real delegation-v3 and its authority op-v2 both pass the identity filter"
    );
}

/// Documented acceptance (finding round 1, deferred to ledger row 714): native `commit` checks
/// retained-history structure, not that the held Space references a new Thread, so a committed
/// Thread profile the Space never names is in the identity key's signing scope. The TypeScript
/// workflow refuses such a profile, but a compromised webview can also have the identity key sign
/// a held-Space `create_thread` op naming that Thread, so a native reference check alone would not
/// close the gap; only per-flow native authoring does.
#[test]
fn committed_thread_profile_is_in_scope_without_a_space_reference() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(Keys::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys).unwrap();
    let nonce = "A".repeat(43);
    let mut r = json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,
      "intent":{"kind":"space","name":"Canopy","nonce":nonce},"clearedDrafts":{},"relay":null});
    assert!(store.commit(0, &r.to_string()).unwrap());
    let public = store.initialize().unwrap();
    let held = format!("replica:treehouse:space:{nonce}#root:{}", "B".repeat(43));
    let orchard = format!("replica:treehouse:thread:{}#root:{}", "D".repeat(43), "E".repeat(43));
    let frame = |replica: &str, id: &str| json!({"v":1,"id":id,"replica":replica,"author":public,"deps":[],
      "kind":"authority","body":["nil"],"cap":["nil"],"sig":"retention-test-sentinel"});
    let (space_id, thread_id) = ("C".repeat(43), "F".repeat(43));
    r["publicKey"] = json!(public);
    r["profiles"] = json!([
      {"product":"Treehouse.Space","replica":held,"frames":[frame(&held, &space_id)],"outbox":[space_id],"acked":[]},
      {"product":"Treehouse.Thread","replica":orchard,"frames":[frame(&orchard, &thread_id)],"outbox":[thread_id],"acked":[]}]);
    r["active"] = json!(held);
    r["intent"] = Value::Null;
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    assert!(store.sign(&BASE64.encode(payload(&orchard, &public))).is_ok());
}
