//! Plan 267 step 7: independent native review findings as executable checks.
//! A findings are native-only defects fixed against both source owners. B
//! findings are open source/native disagreements pinned exactly as observed.
use super::super::super::{canonical, cutoff};
use super::super::{catalog_peer, incoming};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const D800: &str = "lattice-test-unpaired-surrogate-d800";
const DC00: &str = "lattice-test-unpaired-surrogate-dc00";
const PAIR: &str = "\u{1F600}";
fn empty_page() -> Value {
    json!({"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]})
}

/// Raw JSON text spelling: each reserved marker becomes the escape a JavaScript
/// or serde caller reads, and the valid pair is spelled as escaped UTF-16.
fn escaped(text: String) -> Vec<u8> {
    text.replace(D800, "\\ud800")
        .replace(DC00, "\\udc00")
        .replace(PAIR, "\\ud83d\\ude00")
        .into_bytes()
}
/// Peer output may echo an unpaired escape that serde refuses; read it back as
/// the reserved marker instead of failing to parse.
fn read_output(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap_or_else(|_| {
        let text = String::from_utf8_lossy(bytes)
            .replace("\\ud800", D800)
            .replace("\\udc00", DC00);
        serde_json::from_str(&text).expect("peer output is JSON after marker substitution")
    })
}
fn summary(decision: &Value) -> Value {
    let mut row = json!({"kind": decision["kind"], "reason": decision["reason"]});
    if let Some(detail) = decision.get("detail") {
        row["detail"] = detail.clone();
    }
    if let Some(routes) = decision.get("routes").and_then(Value::as_array) {
        row["routes"] = json!(routes.len());
    }
    row
}

/// One actual TS and BEAM public-owner run plus the native byte evaluator.
/// It never asserts that TS equals BEAM; callers pin each owner explicitly.
fn three_decisions(
    ts_request_bytes: &[u8],
    beam_request_bytes: &[u8],
    native_inputs: &[(Vec<u8>, Value, Vec<u8>)],
) -> Vec<[Value; 3]> {
    let max = 64 * 1024 * 1024;
    let ts = read_output(&catalog_peer::output_bytes(
        "ts",
        "resolver-consume",
        Some(ts_request_bytes),
        max,
    ));
    let beam = read_output(&catalog_peer::output_bytes(
        "beam",
        "resolver-consume",
        Some(beam_request_bytes),
        max,
    ));
    let ts = ts["results"].as_array().unwrap();
    let beam = beam["results"].as_array().unwrap();
    assert_eq!(ts.len(), native_inputs.len());
    assert_eq!(beam.len(), native_inputs.len());
    native_inputs
        .iter()
        .zip(ts.iter().zip(beam))
        .map(|((installed, expected, incoming), (ts, beam))| {
            [
                ts["decision"].clone(),
                beam["decision"].clone(),
                incoming::evaluate(installed, expected, incoming),
            ]
        })
        .collect()
}

/// One case per peer process, so a BEAM raise on one probe stays attributable.
/// TS and native read the escape spelling; BEAM receives the term-level marker.
fn probe(name: &str, input: &Value) -> [Value; 3] {
    let request = serde_json::to_string(&json!({"cases":[{"name":name,"input":input}]})).unwrap();
    let native = (
        escaped(serde_json::to_string(&input["installed"]).unwrap()),
        input["expected"].clone(),
        escaped(serde_json::to_string(&input["incoming"]).unwrap()),
    );
    let [row] = three_decisions(&escaped(request.clone()), request.as_bytes(), &[native])
        .try_into()
        .unwrap();
    println!(
        "REVIEW_FINDING {name} ts={} beam={} native={}",
        summary(&row[0]),
        summary(&row[1]),
        summary(&row[2])
    );
    row
}
fn number_case(name: &str) -> Value {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "number-values-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let row = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("number-values case {name}"));
    serde_json::from_str(row["orders"][0]["requestJson"].as_str().unwrap()).unwrap()
}
fn space_root() -> SigningKey {
    SigningKey::from_bytes(&Sha256::digest(b"r11a-trust-ts:space-root").into())
}
fn disposable(label: &str) -> SigningKey {
    SigningKey::from_bytes(&Sha256::digest(format!("review-finding:{label}")).into())
}
fn bin(text: &str) -> canonical::Term {
    canonical::Term::Binary(text.as_bytes().to_vec())
}

/// Observation-plane signer. `payload_deps` is the exact signed order; the
/// frame lists `deps` as given.
fn author(
    replica: &str,
    key: &SigningKey,
    deps: &[&str],
    payload_deps: &[&str],
    kind: &str,
    body: Value,
) -> Value {
    use canonical::Term;
    let fields = [
        bin("lattice-op-v2"),
        bin(replica),
        Term::Binary(key.verifying_key().to_bytes().to_vec()),
        Term::List(payload_deps.iter().map(|id| bin(id)).collect()),
        Term::Atom(kind.into()),
        Term::from_observation(&body).unwrap(),
        Term::Nil,
    ];
    let payload = canonical::encode_op_payload(&fields, true).unwrap();
    json!({"v":1,"id":URL_SAFE_NO_PAD.encode(Sha256::digest(&payload)),"replica":replica,
        "author":STANDARD.encode(key.verifying_key().to_bytes()),"deps":deps,"kind":kind,
        "body":body,"cap":["nil"],"sig":STANDARD.encode(key.sign(&payload).to_bytes())})
}
fn history(replica: &str, frames: Vec<Value>, rejected: Vec<Value>) -> Value {
    json!({"replica":replica,"frames":frames,"rejected":rejected})
}
fn with_incoming(base: &Value, installed: &Value, incoming: Value) -> Value {
    json!({"installed":installed,"expected":base["expected"],"incoming":incoming})
}
fn print_native(name: &str, input: &Value) -> Value {
    let native = incoming::evaluate(
        &serde_json::to_vec(&input["installed"]).unwrap(),
        &input["expected"],
        &serde_json::to_vec(&input["incoming"]).unwrap(),
    );
    println!("REVIEW_FINDING {name} ts=beam=native={}", summary(&native));
    native
}
fn assert_same(name: &str, row: &[Value; 3], reason: &str) {
    assert_eq!(row[0], row[1], "{name}: TS and BEAM");
    assert_eq!(row[2], row[0], "{name}: native and source");
    assert_eq!(row[0]["reason"], reason, "{name}");
}
fn space_history_page(space: &str, frames: Vec<Value>, rejected: Vec<Value>) -> Value {
    let mut page = empty_page();
    page["histories"] = json!([history(space, frames, rejected)]);
    page
}

// A1: a delegation expires_epoch spelled as decimal text. Both source raw
// bounds refuse it before authentication; native previously read it as the
// signed integer, so (i) gave unsupported_cutoff and the overlap (ii) gave
// unchanged with routes. (vi) gave invalid_verified_history, because the text
// frame counted as authentic and could not be relabelled bad_signature.
#[test]
#[ignore = "row 267: red until the native A1/A2 fix commit"]
fn review_finding_a1_delegation_expiry_text_matches_both_source_owners() {
    let base = number_case("delegation-expiry-alias");
    let mut grant = base["incoming"]["histories"][0]["frames"][0].clone();
    grant["body"][1][1][1]["expires_epoch"] = json!(1);
    let installed = base["installed"].clone();
    let space = base["incoming"]["histories"][0]["replica"]
        .as_str()
        .unwrap()
        .to_owned();
    let page = |frames, rejected| space_history_page(&space, frames, rejected);
    let control = with_incoming(&base, &installed, page(vec![grant.clone()], vec![]));
    super::assert_full_decisions(
        &[json!({"name":"a1-numeric-control","input":control,"expectedKind":"propose"})],
        32 * 1024 * 1024,
    );
    let saved = print_native("a1-numeric-control", &control)["next"].clone();
    let text = |value: Value| {
        let mut frame = grant.clone();
        frame["body"][1][1][1]["expires_epoch"] = value;
        frame
    };
    let mut saved_text = saved.clone();
    let mut edited = 0;
    for row in saved_text["histories"].as_array_mut().unwrap() {
        for frame in row["frames"].as_array_mut().unwrap() {
            if frame["id"] == grant["id"] {
                frame["body"][1][1][1]["expires_epoch"] = json!("1");
                edited += 1;
            }
        }
    }
    assert_eq!(edited, 1);
    let mut proof = number_case("cutoff-proof-version-alias");
    let frames = proof["incoming"]["cutoffProofs"][0]["history"]["frames"]
        .as_array_mut()
        .unwrap();
    for frame in frames.iter_mut() {
        frame["v"] = json!(1);
    }
    frames.push(text(json!("1")));
    let rejected = vec![json!({"frame":text(json!("1")),"reason":"bad_signature"})];
    let cases = [
        (
            "a1-i-fresh-text",
            with_incoming(&base, &installed, page(vec![text(json!("1"))], vec![])),
            "invalid_verified_history",
        ),
        (
            "a1-ii-overlap-text",
            with_incoming(&base, &saved, page(vec![text(json!("1"))], vec![])),
            "invalid_verified_history",
        ),
        (
            "a1-iii-fresh-high-text",
            with_incoming(
                &base,
                &installed,
                page(vec![text(json!("9007199254740992"))], vec![]),
            ),
            "invalid_verified_history",
        ),
        (
            "a1-iv-saved-text",
            with_incoming(&base, &saved_text, empty_page()),
            "trust_recovery_required",
        ),
        (
            "a1-v-saved-text-numeric-incoming",
            with_incoming(&base, &saved_text, page(vec![grant.clone()], vec![])),
            "trust_recovery_required",
        ),
        (
            "a1-vi-text-rejected-record",
            with_incoming(&base, &installed, page(vec![], rejected)),
            "unsupported_cutoff",
        ),
        ("a1-vii-text-in-cutoff-proof", proof, "recovery_incomplete"),
    ];
    let requests: Vec<Value> = cases
        .iter()
        .map(|(name, input, reason)| {
            json!({"name":name,"input":input,"expectedKind":"reject","expectedReason":reason})
        })
        .collect();
    super::assert_full_decisions(&requests, 32 * 1024 * 1024);
    for (name, input, _) in &cases {
        let native = print_native(name, input);
        assert_eq!(native["detail"]["ids"], json!([]), "{name}");
    }
}

// A2: an unpaired UTF-16 surrogate escape in an opaque page string. JSON.parse
// reads it and the raw evidence bound refuses it; Elixir refuses the invalid
// binary as unreadable. Both are invalid_verified_history after the page row
// checks. Native serde refused the grammar, which gave malformed_catalog.
// The BEAM leg receives an invalid binary injected at term level by the peer
// script (JSON transport cannot carry one to Jason), not a JSON escape.
#[test]
#[ignore = "row 267: red until the native A1/A2 fix commit"]
fn review_finding_a2_unpaired_surrogate_matches_both_source_owners() {
    // The native value plane cannot represent the case at all: serde strings
    // are UTF-8, so incoming::evaluate_observation never receives one.
    assert!(serde_json::from_str::<Value>(r#""\ud800""#).is_err());
    let base = number_case("delegation-expiry-alias");
    let installed = base["installed"].clone();
    let space = installed["review"]["space"].as_str().unwrap().to_owned();
    let saved_frame = installed["histories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["replica"] == space.as_str())
        .unwrap()["frames"][0]
        .clone();
    let page = |field: &str, value: Value| {
        let mut page = empty_page();
        page[field] = value;
        page
    };
    let digest = "A".repeat(43);
    let mut frame = saved_frame.clone();
    frame["kind"] = json!(D800);
    let mut saved = installed.clone();
    for row in saved["histories"].as_array_mut().unwrap() {
        if row["replica"] == space.as_str() {
            row["frames"][0]["kind"] = json!(D800);
        }
    }
    let mut scoped = page("catalogs", json!([D800]));
    scoped["histories"] = json!([history("foreign", vec![], vec![])]);
    let invalid = "invalid_verified_history";
    let cases = [
        // The reviewer's page.
        (
            "a2-reviewer-catalog",
            page("catalogs", json!([D800])),
            &installed,
            invalid,
        ),
        (
            "a2-a-rotation",
            page("rotations", json!([D800])),
            &installed,
            invalid,
        ),
        (
            "a2-a-history-frame-field",
            page("histories", json!([history(&space, vec![frame], vec![])])),
            &installed,
            invalid,
        ),
        (
            "a2-a-cutoff-replica",
            page(
                "cutoffProofs",
                json!([{"cutoff":{"replica":D800,"frontier":[],"logDigest":digest},
                    "history":history(&space, vec![], vec![])}]),
            ),
            &installed,
            invalid,
        ),
        (
            "a2-b-lone-trailing",
            page("catalogs", json!([DC00])),
            &installed,
            invalid,
        ),
        (
            "a2-b-reversed-pair",
            page("catalogs", json!([format!("{DC00}{D800}")])),
            &installed,
            invalid,
        ),
        (
            "a2-c-scope-precedence",
            scoped,
            &installed,
            "wrong_catalog_scope",
        ),
        (
            "a2-d-valid-pair-control",
            page("catalogs", json!([PAIR])),
            &installed,
            "malformed_catalog",
        ),
        // A malformed history replica keeps its row diagnostic in all three.
        (
            "a2-e-history-replica",
            page("histories", json!([history(D800, vec![], vec![])])),
            &installed,
            "malformed_catalog",
        ),
        (
            "a2-f-saved-state",
            empty_page(),
            &saved,
            "trust_recovery_required",
        ),
        // Source owners also read object keys, so the native scan may refuse
        // the escape wherever it occurs.
        (
            "a2-g-object-key",
            page("cutoffProofs", json!([{D800: 0}])),
            &installed,
            invalid,
        ),
    ];
    for (name, incoming, installed, reason) in &cases {
        let row = probe(name, &with_incoming(&base, installed, incoming.clone()));
        assert_same(name, &row, reason);
    }
}

// B4 (open, pinned): an unpaired surrogate escape together with a byte-only
// strictness fault (a duplicate key or an overflowing number) inside opaque
// proof rows. TS JSON.parse collapses the duplicate key and reads 1e999 as
// Infinity, so its raw evidence bound refuses the surrogate in either order.
// The native scan classifies the first fault it meets, so the surrogate wins
// only when it comes first. Jason cannot receive the escape and collapses the
// duplicate key itself, so no BEAM leg exists. Every row is a refusal in both
// owners; before the A2 fix native gave malformed_catalog for all of them.
#[test]
#[ignore = "row 267: red until the native A1/A2 fix commit"]
fn review_finding_b4_open_mixed_byte_fault_classification_pinned() {
    let base = number_case("delegation-expiry-alias");
    let installed = serde_json::to_string(&base["installed"]).unwrap();
    let (dup, overflow) = (r#"{"x":0,"x":1}"#, r#"{"x":1e999}"#);
    let surrogate = r#"{"x":"\ud800"}"#;
    let (invalid, malformed) = ("invalid_verified_history", "malformed_catalog");
    let cases = [
        (
            "b4-dup-key-alone",
            format!("[{dup}]"),
            [malformed, malformed],
        ),
        (
            "b4-overflow-alone",
            format!("[{overflow}]"),
            [malformed, malformed],
        ),
        (
            "b4-surrogate-alone",
            format!("[{surrogate}]"),
            [invalid, invalid],
        ),
        (
            "b4-surrogate-then-dup-key",
            format!("[{surrogate},{dup}]"),
            [invalid, invalid],
        ),
        (
            "b4-dup-key-then-surrogate",
            format!("[{dup},{surrogate}]"),
            [invalid, malformed],
        ),
        (
            "b4-surrogate-then-overflow",
            format!("[{surrogate},{overflow}]"),
            [invalid, invalid],
        ),
        (
            "b4-overflow-then-surrogate",
            format!("[{overflow},{surrogate}]"),
            [invalid, malformed],
        ),
    ];
    let incoming = |proofs: &str| {
        format!(r#"{{"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":{proofs}}}"#)
    };
    let requests: Vec<String> = cases
        .iter()
        .map(|(name, proofs, _)| {
            format!(
                r#"{{"name":"{name}","input":{{"installed":{installed},"expected":{},"incoming":{}}}}}"#,
                base["expected"],
                incoming(proofs)
            )
        })
        .collect();
    let request = format!(r#"{{"cases":[{}]}}"#, requests.join(","));
    let ts = read_output(&catalog_peer::output_bytes(
        "ts",
        "resolver-consume",
        Some(request.as_bytes()),
        64 * 1024 * 1024,
    ));
    let ts = ts["results"].as_array().unwrap();
    assert_eq!(ts.len(), cases.len());
    for ((name, proofs, expected), ts) in cases.iter().zip(ts) {
        let native = incoming::evaluate(
            installed.as_bytes(),
            &base["expected"],
            incoming(proofs).as_bytes(),
        );
        let ts = &ts["decision"];
        println!(
            "REVIEW_FINDING {name} ts={} native={}",
            summary(ts),
            summary(&native)
        );
        for decision in [ts, &native] {
            assert_eq!(decision["kind"], "reject", "{name}");
            assert_eq!(decision["detail"]["ids"], json!([]), "{name}");
        }
        assert_eq!(
            [&ts["reason"], &native["reason"]],
            expected.map(Value::from).each_ref(),
            "{name}"
        );
    }
}

// B1 (open, pinned): a dependency or delegation name sort with non-ASCII
// text. Native and BEAM sort UTF-8 bytes; TS codec sorts UTF-16 code units,
// and U+E000 / U+10000 order differently in the two. This is unreachable for
// well-formed ids: a complete history needs every dependency to equal an
// authentic frame id, and ids are 43-character ASCII base64url, where both
// orders agree. The divergence is only a refusal-reason difference on
// permanently missing non-ASCII dependencies (or unknown-vocabulary
// delegation names, which are never product-readable). It never yields routes.
#[test]
fn review_finding_b1_open_dependency_sort_disagreement_pinned() {
    let base = number_case("delegation-expiry-alias");
    let installed = base["installed"].clone();
    let space = installed["review"]["space"].as_str().unwrap().to_owned();
    let bootstrap = installed["review"]["bootstrapId"]
        .as_str()
        .unwrap()
        .to_owned();
    let root = space_root();
    assert_eq!(
        STANDARD.encode(root.verifying_key().to_bytes()),
        installed["review"]["spaceRoot"]
    );
    let (low, high) = ("\u{E000}", "\u{10000}");
    assert!(low.as_bytes() < high.as_bytes());
    assert!(low.encode_utf16().gt(high.encode_utf16()));
    let body = json!(["list", [["int", 0]]]);
    let utf8 = author(
        &space,
        &root,
        &[low, high],
        &[low, high],
        "command",
        body.clone(),
    );
    let utf16 = author(&space, &root, &[low, high], &[high, low], "command", body);
    let delegation = json!(["delegation", {
        "id": "review-finding-b1", "replica": space,
        "issuer": STANDARD.encode(root.verifying_key().to_bytes()),
        "audience": STANDARD.encode(disposable("b1-audience").verifying_key().to_bytes()),
        "parent_id": null, "ops": [low, high], "roles": [], "live": false,
        "sig": STANDARD.encode([0u8; 64]),
    }]);
    let grant = author(
        &space,
        &root,
        &[&bootstrap],
        &[&bootstrap],
        "authority",
        json!(["tuple", [["atom", "grant"], delegation]]),
    );
    let mut observed = Vec::new();
    for (name, frame) in [
        ("b1-utf8-signed-dependencies", utf8),
        ("b1-utf16-signed-dependencies", utf16),
        ("b1-utf8-signed-delegation-ops", grant),
    ] {
        let input = with_incoming(
            &base,
            &installed,
            space_history_page(&space, vec![frame], vec![]),
        );
        let row = probe(name, &input);
        observed.push(row.map(|decision| summary(&decision)));
    }
    let reject = |reason: &str, ids: Value| json!({"kind":"reject","reason":reason,"detail":{"coreReason":null,"ids":ids,"pendingProofIds":[]}});
    let pending = reject("trust_pending", json!([low, high]));
    let invalid = reject("invalid_verified_history", json!([]));
    assert_eq!(
        observed[0],
        [invalid.clone(), pending.clone(), pending.clone()]
    );
    assert_eq!(observed[1], [pending, invalid.clone(), invalid.clone()]);
    // Delegation names: TS computes a different payload id; native and BEAM
    // authenticate the op and refuse the unknown vocabulary as non-portable.
    let unsupported = reject("unsupported_cutoff", json!([]));
    assert_eq!(observed[2], [invalid, unsupported.clone(), unsupported]);
}

fn reject_summary(reason: &str, ids: Value) -> Value {
    json!({"kind":"reject","reason":reason,"detail":{"coreReason":null,"ids":ids,"pendingProofIds":[]}})
}

// B2 (open, pinned): a cutoff proof whose complete one-frame history is
// readable to the cutoff derivation but whose frame body carries high decimal
// text. Native and TS
// report the proof's digest among the incomplete ids; BEAM reports none.
#[test]
fn review_finding_b2_open_proof_readability_detail_disagreement_pinned() {
    let mut base = number_case("cutoff-proof-version-alias");
    let space = base["installed"]["review"]["space"]
        .as_str()
        .unwrap()
        .to_owned();
    let frame = author(
        &space,
        &space_root(),
        &[],
        &[],
        "command",
        json!(["int", "9007199254740992"]),
    );
    let proof_history = history(&space, vec![frame], vec![]);
    let derived = cutoff::derive(&serde_json::to_vec(&proof_history).unwrap()).unwrap();
    let digest = derived.log_digest().to_owned();
    base["incoming"]["cutoffProofs"] = json!([{
        "cutoff": {"replica": derived.replica(), "frontier": derived.frontier(), "logDigest": digest},
        "history": proof_history,
    }]);
    let row = probe("b2-proof-high-text-body", &base).map(|decision| summary(&decision));
    let with_digest = reject_summary("recovery_incomplete", json!([digest]));
    let without = reject_summary("recovery_incomplete", json!([]));
    assert_eq!(row, [with_digest.clone(), without, with_digest]);
}

// B3 (pinned, unreachable in the full evaluator): the standalone native
// cutoff derivation checks portability before authenticity, so a forged
// frame with a depth-65 body or a null expiry reports unsupported_cutoff.
// The standalone source APIs order the other way (TS
// treehouse_catalog_cutoff.ts:219-228 reads the term before verify; Elixir
// catalog_cutoff.ex:43-48 authenticates first). No standalone source harness
// is added: the full evaluator authenticates incoming frames and refuses
// relabelled authentic frames first, so all three agree there. The frames are
// dependency-free so the standalone history is complete.
#[test]
fn review_finding_b3_standalone_cutoff_order_pinned_unreachable_in_full_evaluator() {
    let base = number_case("delegation-expiry-alias");
    let installed = base["installed"].clone();
    let space = installed["review"]["space"].as_str().unwrap().to_owned();
    let root = space_root();
    let mut deep = json!(["nil"]);
    for _ in 0..canonical::MAX_DEPTH + 1 {
        deep = json!(["list", [deep]]);
    }
    let delegation = json!(["delegation", {
        "id": "review-finding-b3", "replica": space,
        "issuer": STANDARD.encode(root.verifying_key().to_bytes()),
        "audience": STANDARD.encode(disposable("b3-audience").verifying_key().to_bytes()),
        "parent_id": null, "ops": [], "roles": [], "live": false,
        "sig": STANDARD.encode([0u8; 64]), "expires_epoch": null,
    }]);
    let genuine = [
        (
            "deep-body",
            author(&space, &root, &[], &[], "command", deep),
        ),
        (
            "null-expiry",
            author(
                &space,
                &root,
                &[],
                &[],
                "authority",
                json!(["tuple", [["atom", "grant"], delegation]]),
            ),
        ),
    ];
    let invalid = reject_summary("invalid_verified_history", json!([]));
    for (label, frame) in genuine {
        let mut forged = frame.clone();
        forged["sig"] = json!(STANDARD.encode([0u8; 64]));
        let standalone = cutoff::derive(
            &serde_json::to_vec(&history(&space, vec![forged.clone()], vec![])).unwrap(),
        )
        .unwrap_err();
        println!(
            "REVIEW_FINDING b3-standalone-{label} native={}",
            standalone.reason
        );
        assert_eq!(standalone.reason, "unsupported_cutoff", "{label}");
        let accepted = space_history_page(&space, vec![forged], vec![]);
        let relabelled = space_history_page(
            &space,
            vec![],
            vec![json!({"frame":frame,"reason":"bad_signature"})],
        );
        for (name, incoming) in [("forged-accepted", accepted), ("relabelled", relabelled)] {
            let name = format!("b3-{label}-{name}");
            let row = probe(&name, &with_incoming(&base, &installed, incoming));
            assert_eq!(
                row.map(|decision| summary(&decision)),
                [invalid.clone(), invalid.clone(), invalid.clone()],
                "{name}"
            );
        }
    }
}

// Row 619 (open, pinned): the byte API can propose a saved state whose
// serialization exceeds the 32 MiB store bound, and its own reader then
// refuses that state. The value plane is pinned by assert_genuine_capacity;
// this adds the byte plane with natively authored, genuine Space evidence.
#[test]
fn row619_byte_api_issues_snapshot_its_reader_refuses_pinned() {
    let _capacity = super::CAPACITY_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let started = std::time::Instant::now();
    let base = number_case("delegation-expiry-alias");
    let installed = base["installed"].clone();
    let space = installed["review"]["space"].as_str().unwrap().to_owned();
    let bootstrap = installed["review"]["bootstrapId"]
        .as_str()
        .unwrap()
        .to_owned();
    let root = space_root();
    let mut h = installed["histories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["replica"] == space.as_str())
        .unwrap()
        .clone();
    let target = 16 * 1024 * 1024;
    let mut size = serde_json::to_vec(&h).unwrap().len();
    let mut index = 0;
    while size < target {
        let text = format!("{index}:{}", "x".repeat(44_000));
        let body = json!([
            "tuple",
            [
                ["atom", "create_space"],
                ["list", [["bin", STANDARD.encode(text)]]]
            ]
        ]);
        let frame = author(&space, &root, &[&bootstrap], &[&bootstrap], "command", body);
        let push = serde_json::to_vec(&json!({"type":"push","ops":[frame]})).unwrap();
        assert!(push.len() <= 64_000);
        size += serde_json::to_vec(&frame).unwrap().len() + 1;
        h["frames"].as_array_mut().unwrap().push(frame);
        index += 1;
    }
    let derived = cutoff::derive(&serde_json::to_vec(&h).unwrap()).unwrap();
    let cutoff = json!({"replica":derived.replica(),"frontier":derived.frontier(),"logDigest":derived.log_digest()});
    let page = json!({"catalogs":[],"rotations":[],"histories":[h.clone()],
        "cutoffProofs":[{"cutoff":cutoff,"history":h}]});
    let page = serde_json::to_vec(&page).unwrap();
    assert!(page.len() <= canonical::MAX_OBSERVATION_INPUT);
    let installed_bytes = serde_json::to_vec(&installed).unwrap();
    let decision = incoming::evaluate(&installed_bytes, &base["expected"], &page);
    assert_eq!(decision["kind"], "propose", "{}", summary(&decision));
    // This fixture's accepted catalog routes its Space and one Thread.
    assert_eq!(decision["routes"].as_array().unwrap().len(), 2);
    let next = serde_json::to_vec(&decision["next"]).unwrap();
    assert!(next.len() > 32 * 1024 * 1024, "{}", next.len());
    assert_eq!(
        super::super::super::snapshot::UnverifiedSnapshot::parse(&next).unwrap_err(),
        "trust_recovery_required"
    );
    let reopened = incoming::evaluate(
        &next,
        &base["expected"],
        &serde_json::to_vec(&empty_page()).unwrap(),
    );
    assert_eq!(reopened["kind"], "reject");
    assert_eq!(reopened["reason"], "trust_recovery_required");
    println!(
        "REVIEW_FINDING row619 frames={index} page_bytes={} next_bytes={} reopen={} elapsed={:?}",
        page.len(),
        next.len(),
        summary(&reopened),
        started.elapsed()
    );
}
