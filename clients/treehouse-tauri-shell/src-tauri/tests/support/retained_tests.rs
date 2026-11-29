use super::super::histories::AuthenticatedHistories;
use super::*;
use serde_json::json;

pub(super) static CAPACITY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Run alone for RSS and CPU accounting. The pure value fits the logical node
// budget but its serialized representation exceeds the transport byte limit.
#[test]
#[ignore = "isolated profile allocates 64 Mi logical JSON nodes"]
fn pure_value_node_limit_resource_profile() {
    use super::super::canonical::MAX_OBSERVATION_INPUT;
    let mut page = json!({"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]});
    // The root, four keys, and four arrays account for nine nodes.
    let mut proofs = Vec::with_capacity(MAX_OBSERVATION_INPUT - 8);
    proofs.resize(MAX_OBSERVATION_INPUT - 9, Value::Null);
    page["cutoffProofs"] = Value::Array(proofs);
    let started = std::time::Instant::now();
    let mut page = page_observation::observe(page).expect("exact logical maximum");
    let at = started.elapsed();
    page["cutoffProofs"]
        .as_array_mut()
        .unwrap()
        .push(Value::Null);
    let started = std::time::Instant::now();
    assert_eq!(
        page_observation::observe(page),
        Err("invalid_verified_history")
    );
    println!(
        "NODE_RESOURCE {}",
        json!({"nodesAt":MAX_OBSERVATION_INPUT,"nodesOver":MAX_OBSERVATION_INPUT+1,
            "bytesPerValue":std::mem::size_of::<Value>(),"atMicros":at.as_micros(),
            "overMicros":started.elapsed().as_micros()})
    );
}

#[test]
fn genuine_logical_capacity_matches_both_public_owners() {
    assert_genuine_capacity(false);
}

#[test]
fn genuine_frozen_capacity_matches_both_public_owners() {
    assert_genuine_capacity(true);
}

fn assert_genuine_capacity(frozen: bool) {
    // Keep full-size native contexts serial without weakening their bounds.
    let _capacity = CAPACITY_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let directory = tempfile::TempDir::new().unwrap();
    let isolated = std::env::var_os(if frozen {
        "LATTICE_NATIVE_FROZEN_CAPACITY_MANIFEST"
    } else {
        "LATTICE_NATIVE_CAPACITY_MANIFEST"
    });
    let manifest: Value = if let Some(path) = &isolated {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    } else {
        let request = json!({"directory":directory.path(), "frozen":frozen});
        let manifest: Value = serde_json::from_slice(&catalog_peer::output(
            "ts",
            "capacity-produce",
            Some(&request),
            16 * 1024,
        ))
        .unwrap();
        let beam: Value = serde_json::from_slice(&catalog_peer::output(
            "beam",
            "capacity-consume",
            Some(&manifest),
            16 * 1024,
        ))
        .unwrap();
        assert_eq!(
            manifest["cases"], beam["cases"],
            "full source decisions at the genuine logical maximum"
        );
        manifest
    };
    assert_eq!(manifest["frozen"].as_bool().unwrap_or(false), frozen);
    let mut names = vec![
        "accepted",
        "reopened",
        "proposedOver",
        "savedOver",
        "modelReopened",
    ];
    if frozen {
        names.extend([
            "catalogFallbackAt",
            "catalogFallbackOver",
            "proofFallbackAt",
            "proofFallbackOver",
            "savedCatalogFallbackAt",
            "savedProofFallbackAt",
        ]);
    }
    assert_eq!(manifest["cases"].as_array().unwrap().len(), names.len());
    for (row, name) in manifest["cases"].as_array().unwrap().iter().zip(names) {
        assert_eq!(row["name"], name);
    }
    let path = manifest["path"].as_str().unwrap();
    assert!(std::fs::metadata(path).unwrap().len() <= 128 * 1024 * 1024);
    let bytes = std::fs::read(path).unwrap();
    assert!(bytes.len() <= 128 * 1024 * 1024);
    assert_eq!(
        format!("{:x}", Sha256::digest(&bytes)),
        manifest["bundleSha256"].as_str().expect(
            "capacity manifest predates bundle pinning; regenerate it with the current source peer"
        ),
        "capacity corpus bytes must match the source-verified manifest"
    );
    let raw: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(raw["frozen"].as_bool().unwrap_or(false), frozen);
    let expected = json!({"trustRevision":0,"historyGeneration":0});
    let empty = json!({"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]});
    let check = |index: usize, decision: &Value| {
        let row = &manifest["cases"][index];
        println!(
            "CAPACITY_CASE {}",
            json!({"name":row["name"],"kind":decision["kind"],"reason":decision["reason"],"detail":decision["detail"],"decisionSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(decision))})
        );
        assert_eq!(decision["kind"], row["kind"], "{}", row["name"]);
        assert_eq!(decision["reason"], row["reason"], "{}", row["name"]);
        assert_eq!(
            URL_SAFE_NO_PAD.encode(proof_row_digest(decision)),
            row["decisionSha256"].as_str().unwrap(),
            "{}",
            row["name"]
        );
    };
    let mut page = empty.clone();
    page["histories"] = json!([raw["at"]]);
    assert!(super::super::json::within_observation(&page, 205));
    // The unchanged byte adapter is exercised by the ordinary maximum;
    // frozen mode targets the distinct witness and saved-block paths.
    if !frozen {
        let encoded_page = serde_json::to_vec(&page).unwrap();
        assert!(encoded_page.len() > 64 * 1024 * 1024);
        let transport_refusal = incoming::evaluate(
            &serde_json::to_vec(&raw["initial"]).unwrap(),
            &expected,
            &encoded_page,
        );
        assert_eq!(
            transport_refusal["reason"], "invalid_verified_history",
            "transport byte admission stays separate"
        );
        drop(encoded_page);
    }
    let started = std::time::Instant::now();
    let mut accepted = incoming::evaluate_observation(raw["initial"].clone(), &expected, page);
    check(0, &accepted);
    assert_eq!(
        accepted["kind"],
        if frozen { "retain_blocked" } else { "propose" }
    );
    assert_eq!(
        accepted["routes"].as_array().unwrap().len(),
        if frozen { 0 } else { 1 }
    );
    if frozen {
        assert_eq!(accepted["reason"], "authority_changed");
    }
    assert_eq!(
        accepted["next"]["histories"][0]["frames"]
            .as_array()
            .unwrap()
            .len() as u64,
        manifest["frameCount"].as_u64().unwrap()
    );
    assert_eq!(accepted["next"]["accepted"], raw["initial"]["accepted"]);
    assert_eq!(
        accepted["next"]["cutoffProofs"].as_array().unwrap().len(),
        1
    );
    let accepted_next_digest = proof_row_digest(&accepted["next"]);
    let saved_bytes = serde_json::to_vec(&accepted["next"]).unwrap();
    assert!(saved_bytes.len() > 32 * 1024 * 1024);
    assert_eq!(
        super::super::snapshot::UnverifiedSnapshot::parse(&saved_bytes).unwrap_err(),
        "trust_recovery_required",
        "store admission stays separate"
    );
    let mut reopened =
        incoming::evaluate_observation(accepted["next"].take(), &expected, empty.clone());
    check(1, &reopened);
    assert_eq!(
        reopened["kind"],
        if frozen {
            "retain_blocked"
        } else {
            "unchanged"
        }
    );
    assert_eq!(
        reopened["routes"].as_array().unwrap().len(),
        if frozen { 0 } else { 1 }
    );
    assert_eq!(reopened["next"]["accepted"], raw["initial"]["accepted"]);
    drop(reopened["next"].take());
    let mut modeled = raw["initial"].clone();
    modeled["histories"] = json!([raw["at"]]);
    if frozen {
        modeled["blocked"] = raw["blockedAt"].clone();
    }
    let mut model_page = empty.clone();
    model_page["histories"] = json!([raw["baseline"]]);
    println!(
        "CAPACITY_MODEL_INPUT {}",
        json!({"frozen":frozen,"originalSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(&modeled)),"expectedSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(&expected)),"pageSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(&model_page))})
    );
    let modeled = incoming::evaluate_observation(modeled, &expected, model_page);
    check(4, &modeled);
    assert_ne!(modeled["kind"], "reject");
    assert_eq!(proof_row_digest(&modeled["next"]), accepted_next_digest);
    drop(modeled);
    let mut over = raw["at"].clone();
    *over["frames"].as_array_mut().unwrap().last_mut().unwrap() = raw["overFrame"].clone();
    let mut page = empty.clone();
    page["histories"] = json!([over]);
    drop(over);
    assert!(
        super::super::json::within_observation(&page, 205),
        "candidate aggregate, not page admission, must refuse the extra byte"
    );
    let proposed_over = incoming::evaluate_observation(raw["initial"].clone(), &expected, page);
    check(2, &proposed_over);
    assert_eq!(proposed_over["reason"], "invalid_verified_history");
    let mut original_over = raw["initial"].clone();
    original_over["histories"] = json!([raw["at"]]);
    *original_over["histories"][0]["frames"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap() = raw["overFrame"].clone();
    if frozen {
        original_over["blocked"] = raw["blockedOver"].clone();
    }
    assert!(!super::super::json::within_observation(&original_over, 205));
    let mut saved_over_page = empty.clone();
    saved_over_page["histories"] = json!([raw["baseline"]]);
    let saved_over = incoming::evaluate_observation(original_over, &expected, saved_over_page);
    check(3, &saved_over);
    assert_eq!(saved_over["reason"], "trust_recovery_required");
    if frozen {
        for (offset, (proof, over_limit)) in
            [(false, false), (false, true), (true, false), (true, true)]
                .into_iter()
                .enumerate()
        {
            let mut history = raw["at"].clone();
            if over_limit {
                *history["frames"]
                    .as_array_mut()
                    .unwrap()
                    .last_mut()
                    .unwrap() = raw["overFrame"].clone();
            }
            let mut page = empty.clone();
            page["histories"] = Value::Array(vec![history]);
            if proof {
                page["cutoffProofs"] = json!([{}]);
            } else {
                page["catalogs"] = json!(["not JSON"]);
            }
            let decision = incoming::evaluate_observation(raw["initial"].clone(), &expected, page);
            check(5 + offset, &decision);
            if over_limit {
                assert_eq!(decision["reason"], "invalid_verified_history");
            } else {
                assert_eq!(decision["kind"], "retain_blocked");
                assert_eq!(decision["reason"], "authority_changed");
                assert!(decision["routes"].as_array().unwrap().is_empty());
                assert_eq!(decision["next"]["accepted"], raw["initial"]["accepted"]);
                assert!(super::super::json::within_observation(
                    &decision["next"],
                    205
                ));
            }
            // Each completed decision is checked whole, then dropped before
            // the next context; do not measure four artificial result copies.
            drop(decision);
        }
        for (offset, proof) in [false, true].into_iter().enumerate() {
            // This is this test's own serialized successful candidate, not
            // persisted-byte admission or a caller assertion of trust.
            let original: Value = serde_json::from_slice(&saved_bytes).unwrap();
            let mut page = empty.clone();
            if proof {
                page["cutoffProofs"] = json!([{}]);
            } else {
                page["catalogs"] = json!(["not JSON"]);
            }
            let decision = incoming::evaluate_observation(original, &expected, page);
            check(9 + offset, &decision);
            assert_eq!(decision["kind"], "retain_blocked");
            assert_eq!(decision["reason"], "authority_changed");
            assert!(decision["routes"].as_array().unwrap().is_empty());
            assert_eq!(proof_row_digest(&decision["next"]), accepted_next_digest);
            drop(decision);
        }
    }
    println!(
        "CAPACITY_RESOURCE {}",
        json!({"fixtureMode":if isolated.is_some() {"isolated-input"} else {"live-owners"},
        "frozen":frozen,"bundleBytes":bytes.len(),"savedBytes":saved_bytes.len(),"frames":manifest["frameCount"],
        "evaluateMicros":started.elapsed().as_micros(),"cases":manifest["cases"]})
    );
    std::hint::black_box((
        &raw,
        &bytes,
        &saved_bytes,
        &accepted,
        &reopened,
        &proposed_over,
        &saved_over,
    ));
}

#[test]
fn owned_snapshot_matches_byte_shape_and_source_depth_edges() {
    use super::super::snapshot::UnverifiedSnapshot;
    use serde::Deserialize;
    let corpus: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "snapshot-shapes",
        None,
        4 * 1024 * 1024,
    ))
    .unwrap();
    for row in corpus["depthCases"].as_array().unwrap() {
        let bytes = row["json"].as_str().unwrap().as_bytes();
        let mut decoder = serde_json::Deserializer::from_slice(bytes);
        decoder.disable_recursion_limit();
        let raw = Value::deserialize(&mut decoder).unwrap();
        decoder.end().unwrap();
        let stored = UnverifiedSnapshot::parse(bytes);
        let observed = UnverifiedSnapshot::observe(raw);
        assert_eq!(
            stored.is_ok(),
            row["withinSourceBounds"].as_bool().unwrap(),
            "{}",
            row["name"]
        );
        assert_eq!(
            stored.map(|v| v.raw().clone()),
            observed.map(|v| v.raw().clone()),
            "{}",
            row["name"]
        );
    }
    for raw in corpus["states"].as_array().unwrap() {
        let bytes = serde_json::to_vec(raw).unwrap();
        assert_eq!(
            UnverifiedSnapshot::parse(&bytes).map(|v| v.raw().clone()),
            UnverifiedSnapshot::observe(raw.clone()).map(|v| v.raw().clone())
        );
    }
}

#[test]
fn malformed_proof_resource_process_envelope() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let path = std::env::var_os("LATTICE_NATIVE_REFUSAL_INPUT");
    let isolated = path.is_some();
    let case: Value = if let Some(path) = path {
        let bytes = std::fs::read(path).unwrap();
        assert!(bytes.len() <= 64 * 1024 * 1024);
        serde_json::from_slice(&bytes).unwrap()
    } else {
        let table: Value = serde_json::from_slice(&catalog_peer::output(
            "ts",
            "refusal-resource-produce",
            None,
            8 * 1024 * 1024,
        ))
        .unwrap();
        let cases = table["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 37);
        assert_full_decisions(cases, 8 * 1024 * 1024);
        cases[0].clone()
    };
    let input = &case["input"];
    let saved = serde_json::to_vec(&input["installed"]).unwrap();
    let page = serde_json::to_vec(&input["incoming"]).unwrap();
    let started = std::time::Instant::now();
    let decision = incoming::evaluate(&saved, &input["expected"], &page);
    let elapsed = started.elapsed();
    assert_eq!(decision, case["decision"], "{}", case["name"]);
    println!(
        "REFUSAL_RESOURCE {}",
        json!({
            "fixtureMode":if isolated {"isolated-input"} else {"live-owners"},
            "name":case["name"],"incomingBytes":page.len(),"savedBytes":saved.len(),
            "kind":decision["kind"],"reason":decision["reason"],
            "evaluateMicros":elapsed.as_micros(),
            "decisionSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(&decision))
        })
    );
    std::hint::black_box((&case, &saved, &page, &decision));
}

#[test]
fn authenticated_resource_process_envelope() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    // The explicit fixture path keeps Node/BEAM producers outside a measured
    // child process. Ordinary test runs still exercise a fresh real input.
    let fixture = std::env::var_os("LATTICE_NATIVE_RESOURCE_INPUT");
    let isolated = fixture.is_some();
    let input: Value = if let Some(path) = fixture {
        let bytes = std::fs::read(path).unwrap();
        assert!(bytes.len() <= 64 * 1024 * 1024);
        serde_json::from_slice(&bytes).unwrap()
    } else {
        let table: Value = serde_json::from_slice(&catalog_peer::output(
            "ts",
            "resource-produce",
            None,
            8 * 1024 * 1024,
        ))
        .unwrap();
        let requests = table["cases"].as_array().unwrap();
        assert_eq!(requests.len(), 5);
        assert_full_decisions(requests, 8 * 1024 * 1024);
        requests[0]["input"].clone()
    };
    let saved = serde_json::to_vec(&input["installed"]).unwrap();
    let page = serde_json::to_vec(&input["incoming"]).unwrap();
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let started = std::time::Instant::now();
    let decision = incoming::evaluate(&saved, &input["expected"], &page);
    let elapsed = started.elapsed();
    assert!(matches!(
        decision["kind"].as_str(),
        Some("propose" | "unchanged" | "retain_blocked")
    ));
    if decision["kind"] == "retain_blocked" {
        assert_eq!(decision["reason"], "authority_changed");
        assert!(decision["routes"].as_array().unwrap().is_empty());
    } else {
        assert!(decision["reason"].is_null());
        assert_eq!(decision["routes"].as_array().unwrap().len(), 1);
    }
    assert_eq!(decision["next"]["accepted"], input["installed"]["accepted"]);
    let copies = input["incoming"]["cutoffProofs"].as_array().unwrap().len();
    let saved_proofs = input["installed"]["cutoffProofs"].as_array().unwrap().len();
    assert_eq!(
        decision["next"]["cutoffProofs"].as_array().unwrap().len(),
        usize::from(copies + saved_proofs > 0)
    );
    let output = serde_json::to_vec(&decision["next"]).unwrap();
    assert!(output.len() <= 32 * 1024 * 1024);
    println!(
        "RESOURCE {}",
        json!({"fixtureMode":if isolated {"isolated-input"} else {"live-owners"},
        "kind":decision["kind"],"savedBytes":saved.len(),"incomingBytes":page.len(),"nextBytes":output.len(),
        "frames":input["incoming"]["histories"].as_array().unwrap().first().or_else(|| input["installed"]["histories"].as_array().unwrap().first()).unwrap()["frames"].as_array().unwrap().len(),
        "proofCopies":copies,"savedProofs":saved_proofs,"proofDerivations":PROOF_DERIVATIONS.with(|count| count.get()),
        "evaluateMicros":elapsed.as_micros(),"nextSha256":format!("{:x}",Sha256::digest(&output)),
        "decisionSha256":URL_SAFE_NO_PAD.encode(proof_row_digest(&decision))})
    );
    std::hint::black_box((&input, &saved, &page, &decision, &output));
}

#[test]
fn exact_proof_reuse_is_bounded_to_one_immutable_observation_context() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "beam",
        "full-input-produce",
        None,
        16 * 1024 * 1024,
    ))
    .unwrap();
    let input = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "beam-complete-rotation")
        .unwrap()["orders"][0]["input"]
        .clone();
    let original_proofs = input["incoming"]["cutoffProofs"].as_array().unwrap();
    assert_eq!(original_proofs.len(), 2);
    let proof = original_proofs[0].clone();
    let other = original_proofs[1].clone();
    let mut alias = proof.clone();
    let frame = alias["history"]["frames"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|f| !f["deps"].as_array().unwrap().is_empty())
        .unwrap();
    let dep = frame["deps"][0].clone();
    frame["deps"].as_array_mut().unwrap().push(dep);
    let mut invalid = proof.clone();
    invalid["history"]["frames"][0]["sig"] = json!(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="
    );
    let mut requests = Vec::new();
    for (name, extra, kind, reason) in [
        (
            "resource-exact-proof-repeat",
            vec![proof.clone(); 3],
            "propose",
            Value::Null,
        ),
        (
            "resource-same-cutoff-different-raw",
            vec![alias.clone()],
            "propose",
            Value::Null,
        ),
        (
            "resource-tampered-proof-lookalike",
            vec![invalid.clone()],
            "reject",
            json!("recovery_incomplete"),
        ),
    ] {
        let mut request = input.clone();
        request["incoming"]["cutoffProofs"]
            .as_array_mut()
            .unwrap()
            .extend(extra);
        requests
            .push(json!({"name":name,"input":request,"expectedKind":kind,"expectedReason":reason}));
    }
    let mut alias_first = input.clone();
    alias_first["incoming"]["cutoffProofs"]
        .as_array_mut()
        .unwrap()
        .insert(0, alias.clone());
    requests.push(json!({"name":"resource-alias-first","input":alias_first,"expectedKind":"propose","expectedReason":null}));
    let mut alias_repeats = input.clone();
    alias_repeats["incoming"]["cutoffProofs"]
        .as_array_mut()
        .unwrap()
        .extend(vec![alias.clone(); 3]);
    requests.push(json!({"name":"resource-nonfirst-variant-repeats","input":alias_repeats,"expectedKind":"propose","expectedReason":null}));
    assert_full_decisions(&requests, 16 * 1024 * 1024);
    let histories = AuthenticatedHistories::authenticate_union(
        &input["installed"]["histories"],
        &input["incoming"]["histories"],
    )
    .unwrap();
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed = Proofs::observe(&[], &vec![proof.clone(); 4], &histories).unwrap();
    assert_eq!(observed.rows, vec![proof.clone()]);
    assert_eq!(
        PROOF_DERIVATIONS.with(|count| count.get()),
        1,
        "exact duplicates must not repeat cutoff derivation"
    );
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed =
        Proofs::observe(&[], &[proof.clone(), other, proof.clone()], &histories).unwrap();
    assert_eq!(observed.rows.len(), 2);
    assert_eq!(PROOF_DERIVATIONS.with(|count| count.get()), 2);
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed = Proofs::observe(&[proof.clone()], &[proof.clone()], &histories).unwrap();
    assert_eq!(observed.rows, vec![proof.clone()]);
    assert_eq!(PROOF_DERIVATIONS.with(|count| count.get()), 1);
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed = Proofs::observe(&[], &[alias.clone(), proof.clone()], &histories).unwrap();
    assert_eq!(observed.rows, vec![alias.clone()]);
    assert_eq!(PROOF_DERIVATIONS.with(|count| count.get()), 2);
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed = Proofs::observe(
        &[],
        &[proof.clone(), alias.clone(), alias.clone(), alias.clone()],
        &histories,
    )
    .unwrap();
    assert_eq!(observed.rows, vec![proof.clone()]);
    assert_eq!(
        PROOF_DERIVATIONS.with(|count| count.get()),
        2,
        "each previously validated raw variant must be reused"
    );
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let observed = Proofs::observe(&[], &[proof.clone(), alias], &histories).unwrap();
    assert_eq!(observed.rows, vec![proof.clone()]);
    assert_eq!(
        PROOF_DERIVATIONS.with(|count| count.get()),
        2,
        "raw aliases must be independently validated"
    );
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let error = Proofs::observe(&[], &[proof.clone(), invalid], &histories)
        .err()
        .unwrap();
    assert_eq!(error.reason, "recovery_incomplete");
    assert_eq!(PROOF_DERIVATIONS.with(|count| count.get()), 2);
    for claimed_replica in [
        original_proofs[1]["cutoff"]["replica"]
            .as_str()
            .unwrap()
            .to_owned(),
        "z".repeat(4 * 1024 * 1024),
    ] {
        let mut mismatch = proof.clone();
        mismatch["cutoff"]["replica"] = json!(claimed_replica);
        PROOF_DERIVATIONS.with(|count| count.set(0));
        let error = Proofs::observe(&[], &[proof.clone(), mismatch], &histories)
            .err()
            .unwrap();
        assert_eq!(error.reason, "recovery_incomplete");
        assert_eq!(
            error.ids,
            vec![proof["cutoff"]["logDigest"].as_str().unwrap().to_owned()]
        );
        assert_eq!(PROOF_DERIVATIONS.with(|count| count.get()), 2);
    }
    let empty = AuthenticatedHistories::authenticate_union(&json!([]), &json!([])).unwrap();
    PROOF_DERIVATIONS.with(|count| count.set(0));
    let error = Proofs::observe(&[], &[proof], &empty).err().unwrap();
    assert_eq!(error.reason, "recovery_incomplete");
    assert_eq!(
        PROOF_DERIVATIONS.with(|count| count.get()),
        1,
        "a new history context cannot inherit proof validation"
    );
}

#[test]
fn incoming_full_decisions_match_both_actual_public_owners() {
    let mut requests = Vec::new();
    for mode in ["resolver-produce", "witness-produce", "incoming-produce"] {
        let table: Value =
            serde_json::from_slice(&catalog_peer::output("ts", mode, None, 128 * 1024 * 1024))
                .unwrap();
        for case in table["cases"].as_array().unwrap() {
            for (order, row) in case["orders"].as_array().unwrap().iter().enumerate() {
                requests.push(serde_json::json!({"name":format!("{}:{order}",case["name"].as_str().unwrap()),"input":row["input"]}));
            }
        }
    }
    assert_eq!(requests.len(), 108);
    assert_full_decisions(&requests, 128 * 1024 * 1024);
}

#[test]
fn catalog_number_values_match_both_public_owners_without_rewriting_saved_frames() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "number-values-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let mut requests = Vec::new();
    for case in table["cases"].as_array().unwrap() {
        for (index, row) in case["orders"].as_array().unwrap().iter().enumerate() {
            let input: Value = serde_json::from_str(row["requestJson"].as_str().unwrap()).unwrap();
            requests.push(json!({"name": format!("{}:{index}", case["name"].as_str().unwrap()), "input": input}));
        }
    }
    assert_eq!(requests.len(), 94);
    let beam: Value = serde_json::from_slice(&catalog_peer::output(
        "beam",
        "number-input-produce",
        None,
        8 * 1024 * 1024,
    ))
    .unwrap();
    assert_eq!(beam["cases"].as_array().unwrap().len(), 4);
    requests.extend(beam["cases"].as_array().unwrap().iter().cloned());
    // These authentic observation aliases must remain refused by the
    // ordinary strict frame decoder, even though catalog replay accepts them.
    for request in &requests {
        let name = request["name"].as_str().unwrap();
        if name.starts_with("saved-version-") || name.starts_with("beam-saved-version") {
            let frame = request["input"]["installed"]["histories"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|h| h["frames"].as_array().unwrap())
                .find(|f| f["v"].is_f64())
                .unwrap();
            assert!(
                super::super::frame::verify(&serde_json::to_vec(frame).unwrap()).is_err(),
                "ordinary wire accepted alias: {name}"
            );
        }
        if name.starts_with("incoming-int-zero:")
            || name.starts_with("incoming-int-negative-zero:")
            || name.starts_with("incoming-int-safe-edge:")
            || name.starts_with("delegation-expiry-alias:")
        {
            let frame = &request["input"]["incoming"]["histories"][0]["frames"][0];
            assert!(
                super::super::frame::inspect_value(frame)
                    .unwrap()
                    .authentic(),
                "control must be authentic: {name}"
            );
            assert!(
                super::super::frame::verify(&serde_json::to_vec(frame).unwrap()).is_err(),
                "ordinary wire accepted payload alias: {name}"
            );
        }
    }
    assert!(!json_number_values_equal(
        &json!(9_007_199_254_740_992u64),
        &json!(9_007_199_254_740_993u64)
    ));
    assert!(!json_number_values_equal(&json!("1"), &json!(1)));
    assert_eq!(requests.len(), 98);
    assert_full_decisions_by(&requests, 32 * 1024 * 1024, json_number_values_equal);
}

// JavaScript JSON numbers have value semantics. Keep every other JSON type,
// string (including opaque artifact text), field and array position exact.
fn json_number_values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => {
            let safe = |n: &serde_json::Number| {
                n.as_f64().filter(|n| {
                    n.is_finite() && *n >= 0.0 && *n <= 9_007_199_254_740_991.0 && n.fract() == 0.0
                })
            };
            match (safe(a), safe(b)) {
                (Some(a), Some(b)) => a == b,
                _ => a == b,
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| json_number_values_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| json_number_values_equal(a, b)))
        }
        _ => a == b,
    }
}

fn assert_full_decisions(requests: &[Value], max_bytes: usize) {
    assert_full_decisions_by(requests, max_bytes, |a, b| a == b);
}

fn assert_full_decisions_by(
    requests: &[Value],
    max_bytes: usize,
    equal: fn(&Value, &Value) -> bool,
) {
    let request = serde_json::json!({"cases":&requests});
    let ts: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "resolver-consume",
        Some(&request),
        max_bytes,
    ))
    .unwrap();
    let beam: Value = serde_json::from_slice(&catalog_peer::output(
        "beam",
        "resolver-consume",
        Some(&request),
        max_bytes,
    ))
    .unwrap();
    let ts = ts["results"].as_array().unwrap();
    let beam = beam["results"].as_array().unwrap();
    assert_eq!(ts.len(), requests.len());
    assert_eq!(beam.len(), requests.len());
    let mut source_mismatches = Vec::new();
    for ((request, ts), beam) in requests.iter().zip(ts).zip(beam) {
        if !equal(&ts["decision"], &beam["decision"]) {
            source_mismatches.push(request["name"].clone());
            let label = request["name"].as_str().unwrap().replace(':', "-");
            for (name, value) in [
                ("request", request),
                ("ts", &ts["decision"]),
                ("beam", &beam["decision"]),
            ] {
                std::fs::write(
                    format!("/tmp/lattice-native-source-{label}-{name}.json"),
                    serde_json::to_vec(value).unwrap(),
                )
                .unwrap();
            }
        }
    }
    assert!(
        source_mismatches.is_empty(),
        "full source decisions differ: {source_mismatches:?}"
    );
    for ((request, ts), _beam) in requests.iter().zip(ts).zip(beam) {
        if let Some(kind) = request["expectedKind"].as_str() {
            assert_eq!(ts["decision"]["kind"], kind, "{}", request["name"]);
        }
        if let Some(reason) = request.get("expectedReason") {
            assert_eq!(&ts["decision"]["reason"], reason, "{}", request["name"]);
        }
        if request["name"] == "native-signed-catalog-advance" {
            assert_eq!(ts["decision"]["next"]["accepted"]["revision"], 1);
            assert_eq!(ts["decision"]["routes"].as_array().unwrap().len(), 2);
        }
        let input = &request["input"];
        let encoded = serde_json::to_vec(&input["incoming"]).unwrap();
        let incoming_bytes = if let Some(raw) = request["incomingJson"].as_str() {
            let actual: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(actual, input["incoming"]);
            raw.as_bytes()
        } else {
            encoded.as_slice()
        };
        let native = incoming::evaluate(
            &serde_json::to_vec(&input["installed"]).unwrap(),
            &input["expected"],
            incoming_bytes,
        );
        // A Value cannot express duplicate keys or a caller's numeric/escape
        // spelling. Those incomingJson controls intentionally stay byte-only.
        if request.get("incomingJson").is_none() {
            let observed = incoming::evaluate_observation(
                input["installed"].clone(),
                &input["expected"],
                input["incoming"].clone(),
            );
            assert!(
                equal(&native, &observed),
                "byte/value planes disagree: {}",
                request["name"]
            );
        }
        if native.get("next").is_some() {
            for history in input["installed"]["histories"].as_array().unwrap() {
                let retained = native["next"]["histories"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["replica"] == history["replica"])
                    .unwrap();
                for frame in history["frames"].as_array().unwrap() {
                    let kept = retained["frames"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|row| row["id"] == frame["id"])
                        .unwrap();
                    assert_eq!(
                        kept, frame,
                        "saved frame representation changed: {}",
                        request["name"]
                    );
                }
            }
        }
        let name = request["name"].as_str().unwrap();
        if native.get("next").is_some()
            && (name.starts_with("incoming-version-decimal:")
                || name.starts_with("incoming-int-")
                || name.starts_with("delegation-expiry-alias:"))
        {
            for history in input["incoming"]["histories"].as_array().unwrap() {
                let kept = native["next"]["histories"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["replica"] == history["replica"])
                    .unwrap();
                for frame in history["frames"].as_array().unwrap() {
                    let retained = kept["frames"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|row| row["id"] == frame["id"])
                        .unwrap();
                    assert_eq!(
                        retained, frame,
                        "incoming frame representation changed: {name}"
                    );
                }
            }
        }
        if native.get("next").is_some() && name.starts_with("rejected-signature-version-alias:") {
            for history in input["incoming"]["histories"].as_array().unwrap() {
                let kept = native["next"]["histories"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["replica"] == history["replica"])
                    .unwrap();
                for row in history["rejected"].as_array().unwrap() {
                    let retained = kept["rejected"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|r| {
                            r["frame"]["id"] == row["frame"]["id"]
                                && r["frame"]["sig"] == row["frame"]["sig"]
                        })
                        .unwrap();
                    assert_eq!(
                        retained, row,
                        "rejected frame representation changed: {name}"
                    );
                }
            }
        }
        if native.get("next").is_some()
            && (name.starts_with("cutoff-proof-version-alias:")
                || name.starts_with("cutoff-proof-integer-alias:"))
        {
            for proof in input["incoming"]["cutoffProofs"].as_array().unwrap() {
                let kept = native["next"]["cutoffProofs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|row| row["cutoff"] == proof["cutoff"])
                    .unwrap();
                assert_eq!(kept, proof, "proof frame representation changed: {name}");
            }
        }
        if !equal(&native, &ts["decision"]) {
            for (name, value) in [
                ("request", request),
                ("native", &native),
                ("expected", &ts["decision"]),
            ] {
                std::fs::write(
                    format!("/tmp/lattice-native-incoming-mismatch-{name}.json"),
                    serde_json::to_vec(value).unwrap(),
                )
                .unwrap();
            }
            panic!("full native decision differs: {}", request["name"]);
        }
    }
}

#[test]
fn source_catalog_decision_order_requires_agreement() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "decision-order-produce",
        None,
        16 * 1024 * 1024,
    ))
    .unwrap();
    assert_eq!(table["cases"].as_array().unwrap().len(), 18);
    let mut requests = Vec::new();
    for case in table["cases"].as_array().unwrap() {
        for (order, row) in case["orders"].as_array().unwrap().iter().enumerate() {
            requests.push(json!({"name":format!("{}:{order}",case["name"].as_str().unwrap()),"input":row["input"]}));
        }
    }
    assert_eq!(requests.len(), 36);
    assert_full_decisions(&requests, 16 * 1024 * 1024);
}

#[test]
fn supplied_saved_witness_lists_match_both_actual_public_owners() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "saved-witness-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let cases = table["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 51);
    let mut requests = Vec::new();
    for case in cases {
        let orders = case["orders"].as_array().unwrap();
        assert_eq!(orders.len(), 2);
        for (order, row) in orders.iter().enumerate() {
            requests.push(json!({"name":format!("{}:{order}",case["name"].as_str().unwrap()),"input":row["input"]}));
        }
    }
    assert_eq!(requests.len(), 102);
    assert_full_decisions(&requests, 32 * 1024 * 1024);
}

#[test]
fn incoming_headers_precede_limits_and_limits_precede_row_diagnostics() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "resolver-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let input = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "accepted-reopen")
        .unwrap()["orders"][0]["input"]
        .clone();
    let mut deep = Value::Null;
    for _ in 0..206 {
        deep = json!([deep]);
    }
    let mut requests = Vec::new();
    for (name, reason, over, replica) in [
        (
            "deep-proof-wrong-family",
            "invalid_verified_history",
            true,
            "foreign",
        ),
        (
            "deep-proof-malformed-history",
            "invalid_verified_history",
            true,
            "",
        ),
        (
            "within-wrong-family",
            "wrong_catalog_scope",
            false,
            "foreign",
        ),
        ("within-malformed-history", "malformed_catalog", false, ""),
    ] {
        let mut input = input.clone();
        if over {
            input["incoming"]["cutoffProofs"] = json!([deep]);
        }
        input["incoming"]["histories"] = json!([{"replica":replica,"frames":[],"rejected":[]}]);
        requests.push(
            json!({"name":name,"input":input,"expectedKind":"reject","expectedReason":reason}),
        );
    }
    for (name, reason) in [
        ("deep-proof-page-limit", "control_history_limit"),
        ("deep-proof-malformed-token", "malformed_catalog"),
        ("deep-proof-saved-corrupt", "trust_recovery_required"),
    ] {
        let mut input = input.clone();
        input["incoming"]["cutoffProofs"] = json!([deep]);
        match name {
            "deep-proof-page-limit" => {
                input["incoming"]["catalogs"] = json!(vec!["not JSON"; 33]);
            }
            "deep-proof-malformed-token" => input["expected"]["trustRevision"] = json!(-1),
            _ => input["installed"]["histories"] = json!([]),
        }
        requests.push(
            json!({"name":name,"input":input,"expectedKind":"reject","expectedReason":reason}),
        );
    }
    let space = input["installed"]["review"]["space"].as_str().unwrap();
    let replica_escaped = format!(
        r#"{{"catalogs":[],"rotations":[],"histories":[{{"replica":"\u0072{}","frames":[],"rejected":[]}}],"cutoffProofs":[]}}"#,
        &space[1..]
    );
    for (name,raw) in [("escaped-root-field",r#"{"\u0063atalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]}"#.to_owned()),
        ("whitespace-array-headers","{ \n \"catalogs\": [ ], \"rotations\": [ ], \"histories\": [ ], \"cutoffProofs\": [ ] }".replace("\\n","\n").replace("\\\"","\"")),
        ("escaped-replica-header",replica_escaped)] {
        let mut input=input.clone();input["incoming"]=serde_json::from_str(&raw).unwrap();
        requests.push(json!({"name":name,"input":input,"incomingJson":raw,"expectedKind":"unchanged","expectedReason":null}));
    }
    assert_eq!(requests.len(), 10);
    assert_full_decisions(&requests, 16 * 1024 * 1024);
}

#[test]
fn incoming_beam_authored_full_inputs_match_all_three_owners() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "beam",
        "full-input-produce",
        None,
        16 * 1024 * 1024,
    ))
    .unwrap();
    assert_eq!(table["cases"].as_array().unwrap().len(), 8);
    let mut requests = Vec::new();
    for case in table["cases"].as_array().unwrap() {
        for (order, row) in case["orders"].as_array().unwrap().iter().enumerate() {
            requests.push(serde_json::json!({"name":format!("{}:{order}",case["name"].as_str().unwrap()),"input":row["input"]}));
        }
    }
    assert_eq!(requests.len(), 16);
    assert_full_decisions(&requests, 16 * 1024 * 1024);
}

#[test]
fn incoming_rust_authored_frames_and_catalog_match_both_public_owners() {
    use super::super::canonical::{encode, Term};
    use base64::{
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
        Engine,
    };
    use ed25519_dalek::{Signer, SigningKey};
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "resolver-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let input = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "accepted-reopen")
        .unwrap()["orders"][0]["input"]
        .clone();
    let original = &input["installed"];
    let space = original["review"]["space"].as_str().unwrap();
    let histories =
        AuthenticatedHistories::authenticate_union(&original["histories"], &json!([])).unwrap();
    let key = SigningKey::from_bytes(&Sha256::digest(b"r11a-trust-ts:space-root").into());
    assert_eq!(
        STANDARD.encode(key.verifying_key().to_bytes()),
        original["review"]["spaceRoot"]
    );
    let author = |deps: Vec<String>, key: &SigningKey| {
        let body = json!(["tuple", [["atom", "beacon"], ["int", 17]]]);
        let payload = encode(&Term::List(vec![
            bin("lattice-op-v2"),
            bin(space),
            Term::Binary(key.verifying_key().to_bytes().to_vec()),
            Term::List(deps.iter().map(|id| bin(id)).collect()),
            Term::Atom("authority".into()),
            Term::from_carrier(&body).unwrap(),
            Term::Nil,
        ]))
        .unwrap();
        json!({"v":1,"id":URL_SAFE_NO_PAD.encode(Sha256::digest(&payload)),"replica":space,"author":STANDARD.encode(key.verifying_key().to_bytes()),
            "deps":deps,"kind":"authority","body":body,"cap":["nil"],"sig":STANDARD.encode(key.sign(&payload).to_bytes())})
    };
    let beacon = author(
        histories.get(space).unwrap().dag().frontier().to_vec(),
        &key,
    );
    let partial = author(
        vec![URL_SAFE_NO_PAD.encode(Sha256::digest(b"native-incoming-missing"))],
        &key,
    );
    let mut forged = beacon.clone();
    forged["sig"] = json!(STANDARD.encode([0u8; 64]));
    let mut duplicated = beacon.clone();
    let dep = duplicated["deps"][0].clone();
    duplicated["deps"].as_array_mut().unwrap().push(dep);
    let stranger = SigningKey::from_bytes(&[151u8; 32]);
    let foreign = author(
        histories.get(space).unwrap().dag().frontier().to_vec(),
        &stranger,
    );
    let mut requests = Vec::new();
    for (name, frame, rejected) in [
        ("native-complete-beacon", beacon.clone(), false),
        ("native-authentic-partial", partial, false),
        ("native-forged-accepted", forged.clone(), false),
        ("native-bad-signature-rejected", forged, true),
        ("native-authentic-cannot-be-rejected", beacon, true),
        ("native-signed-identity-duplicate-header", duplicated, false),
        ("native-authentic-foreign-author", foreign, false),
    ] {
        let mut input = input.clone();
        input["incoming"]["histories"] = if rejected {
            json!([{"replica":space,"frames":[],"rejected":[{"frame":frame,"reason":"bad_signature"}]}])
        } else {
            json!([{"replica":space,"frames":[frame],"rejected":[]}])
        };
        let kind = if [
            "native-authentic-partial",
            "native-forged-accepted",
            "native-authentic-cannot-be-rejected",
        ]
        .contains(&name)
        {
            "reject"
        } else {
            "propose"
        };
        requests.push(json!({"name":name,"input":input,"expectedKind":kind}));
    }
    let mut envelope: Value =
        serde_json::from_str(original["catalogs"][0]["json"].as_str().unwrap()).unwrap();
    let catalog = envelope[1]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|pair| pair[0] == json!(["atom", "catalog"]))
        .unwrap();
    for pair in catalog[1][1].as_array_mut().unwrap() {
        if pair[0] == json!(["atom", "revision"]) {
            pair[1] = json!(["int", 1]);
        }
        if pair[0] == json!(["atom", "previous"]) {
            pair[1] = json!([
                "bin",
                STANDARD.encode(original["accepted"]["catalog"].as_str().unwrap())
            ]);
        }
    }
    let artifact = super::super::artifact::parse(&serde_json::to_vec(&envelope).unwrap()).unwrap();
    let payload =
        super::super::envelope::signing_bytes(field(artifact.term(), "catalog").unwrap()).unwrap();
    let catalog_key = SigningKey::from_bytes(&Sha256::digest(b"r11a-trust-ts:catalog").into());
    let signature = STANDARD.encode(catalog_key.sign(&payload).to_bytes());
    envelope[1]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|pair| pair[0] == json!(["atom", "signature"]))
        .unwrap()[1] = json!(["bin", signature]);
    let mut input = input.clone();
    input["incoming"]["catalogs"] = json!([serde_json::to_string(&envelope).unwrap()]);
    requests.push(
        json!({"name":"native-signed-catalog-advance","input":input,"expectedKind":"propose"}),
    );
    assert_eq!(requests.len(), 8);
    assert_full_decisions(&requests, 16 * 1024 * 1024);
}

#[test]
fn integrated_graph_entry_and_cutoff_stages_match_fresh_full_source_requests() {
    for (mode, count) in [("resolver-produce", 11), ("witness-produce", 14)] {
        let table: Value =
            serde_json::from_slice(&catalog_peer::output("ts", mode, None, 32 * 1024 * 1024))
                .unwrap();
        assert_eq!(table["cases"].as_array().unwrap().len(), count);
        let mut compared = 0;
        for case in table["cases"].as_array().unwrap() {
            for row in case["orders"].as_array().unwrap() {
                let decision = &row["decision"];
                if decision["kind"] == "reject"
                    && case["name"] != "available-invalid-before-missing"
                {
                    continue;
                }
                let input = &row["input"];
                let original = &input["installed"];
                let incoming = &input["incoming"];
                let histories = AuthenticatedHistories::authenticate_union(
                    &original["histories"],
                    &incoming["histories"],
                )
                .unwrap();
                let bootstrap = BootstrapObservation::observe(
                    &histories,
                    original["review"]["space"].as_str().unwrap(),
                    original["review"]["bootstrapId"].as_str().unwrap(),
                )
                .unwrap();
                let parse = |name: &str| {
                    original[name]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v["json"].as_str().unwrap())
                        .chain(
                            incoming[name]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|v| v.as_str().unwrap()),
                        )
                        .map(|s| super::super::artifact::parse(s.as_bytes()).unwrap())
                        .collect::<Vec<_>>()
                };
                let catalogs = parse("catalogs");
                let rotations = parse("rotations");
                let graph_result = Graph::observe(&bootstrap, &catalogs, &rotations, original);
                if decision["kind"] == "reject" {
                    let error = match graph_result {
                        Ok(_) => panic!("invalid entry accepted"),
                        Err(error) => error,
                    };
                    assert_eq!(
                        error.reason,
                        decision["reason"].as_str().unwrap(),
                        "{}",
                        case["name"]
                    );
                    assert_eq!(
                        json!(error.ids),
                        decision["detail"]["ids"],
                        "{}",
                        case["name"]
                    );
                    continue;
                }
                let mut graph =
                    graph_result.unwrap_or_else(|error| panic!("{}: {error:?}", case["name"]));
                if !original["catalogs"].as_array().unwrap().is_empty() {
                    let mut mislabeled = original.clone();
                    mislabeled["catalogs"][0]["id"] = original["review"]["bootstrapId"].clone();
                    let error = match Graph::observe(&bootstrap, &catalogs, &rotations, &mislabeled)
                    {
                        Ok(_) => {
                            panic!("unchecked saved label supplied diagnostic membership")
                        }
                        Err(error) => error,
                    };
                    assert_eq!(error.reason, "trust_recovery_required");
                }
                let proofs = Proofs::observe(
                    original["cutoffProofs"].as_array().unwrap(),
                    incoming["cutoffProofs"].as_array().unwrap(),
                    &histories,
                )
                .unwrap();
                graph.complete_cutoffs(&proofs);
                if case["name"] == "genuine-pending-entry" {
                    let entry = catalogs
                        .iter()
                        .filter_map(|a| field(a.term(), "catalog"))
                        .flat_map(|c| list(field(c, "entries").unwrap()).unwrap())
                        .find(|e| field(e, "kind").and_then(atom) == Some("thread"))
                        .unwrap();
                    let expected: BTreeSet<String> = ["genesis", "creation", "reference"]
                        .map(|name| field(entry, name).and_then(text).unwrap().into())
                        .into();
                    assert_eq!(expected.len(), 3);
                    assert_eq!(
                        graph
                            .catalog_pending
                            .values()
                            .find(|ids| !ids.is_empty())
                            .unwrap(),
                        &expected
                    );
                    assert_eq!(decision["reason"], "trust_pending");
                }
                if case["name"] == "rotation-missing-proof"
                    || case["name"] == "rotation-descendant-missing-proof"
                {
                    let expected: BTreeSet<String> = rotations
                        .iter()
                        .flat_map(|artifact| {
                            rotation::Envelope::decode(artifact.term())
                                .unwrap()
                                .rotation
                                .cutoffs
                                .into_iter()
                                .map(|c| c.log_digest.to_owned())
                        })
                        .collect();
                    assert_eq!(expected.len(), if rotations.len() == 2 { 4 } else { 2 });
                    let head = &graph.links.binding_heads[0];
                    assert_eq!(graph.binding_pending[head], expected, "{}", case["name"]);
                    assert_eq!(decision["reason"], "recovery_incomplete");
                }

                assert_eq!(
                    json!(graph.links.binding_heads),
                    decision["observed"]["bindingHeads"],
                    "{}",
                    case["name"]
                );
                let heads: Vec<_> = graph
                    .links
                    .catalog_heads
                    .iter()
                    .map(|(binding, catalogs)| json!({"binding":binding,"catalogs":catalogs}))
                    .collect();
                assert_eq!(
                    json!(heads),
                    decision["observed"]["catalogHeads"],
                    "{}",
                    case["name"]
                );
                assert_eq!(
                    json!(proofs.rows),
                    decision["next"]["cutoffProofs"],
                    "{}",
                    case["name"]
                );
                if !decision["next"]["accepted"].is_null()
                    && decision["next"]["blocked"].is_null()
                    && decision["reason"].is_null()
                {
                    let watermark = &decision["next"]["accepted"];
                    assert!(
                        graph.catalog_pending[watermark["catalog"].as_str().unwrap()].is_empty()
                    );
                    assert!(
                        graph.binding_pending[watermark["binding"].as_str().unwrap()].is_empty()
                    );
                }
                compared += 1;
            }
        }
        assert!(
            compared >= 4,
            "{mode} has insufficient positive graph coverage"
        );
    }
}
#[test]
fn original_authority_witnesses_replay_historical_refusal_after_real_current_rehonor() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "witness-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let mut valid = 0;
    let mut rejected = 0;
    for case in table["cases"].as_array().unwrap() {
        for row in case["orders"].as_array().unwrap() {
            let original = &row["input"]["installed"];
            if original["blocked"]["reason"] != "authority_changed" {
                continue;
            }
            let result = OriginalEvidence::read(&serde_json::to_vec(original).unwrap())
                .and_then(|owner| owner.validate_authority_witnesses());
            if row["decision"]["kind"] == "reject" {
                assert_eq!(
                    result.unwrap_err().reason,
                    "trust_recovery_required",
                    "{}",
                    case["name"]
                );
                rejected += 1;
            } else {
                result.unwrap_or_else(|error| panic!("{}: {error:?}", case["name"]));
                if !original["accepted"].is_null() {
                    let mut missing = original.clone();
                    missing["catalogs"] = json!([]);
                    let error = OriginalEvidence::read(&serde_json::to_vec(&missing).unwrap())
                        .and_then(|owner| owner.validate_authority_witnesses())
                        .unwrap_err();
                    assert_eq!(error.reason, "trust_recovery_required");
                }
                valid += 1;
            }
        }
    }
    assert!(
        valid >= 6,
        "historical freeze/reopen/re-honor controls missing"
    );
    assert!(rejected >= 14, "false witness controls missing");
}
#[test]
fn original_witness_catalog_schema_failure_requires_recovery_without_panicking() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "witness-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let original = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|case| case["orders"].as_array().unwrap())
        .map(|row| &row["input"]["installed"])
        .find(|original| {
            original["blocked"]["reason"] == "authority_changed" && !original["accepted"].is_null()
        })
        .unwrap();
    let mut original = original.clone();
    let malformed = json!([
        "map",
        [[
            ["atom", "catalog"],
            [
                "map",
                [[
                    ["atom", "entries"],
                    [
                        "list",
                        [[
                            "map",
                            [[
                                ["atom", "replica"],
                                [
                                    "bin",
                                    STANDARD.encode(original["review"]["space"].as_str().unwrap())
                                ]
                            ]]
                        ]]
                    ]
                ]]
            ]
        ]]
    ]);
    let bytes = serde_json::to_vec(&malformed).unwrap();
    let artifact = super::super::artifact::parse(&bytes).unwrap();
    let id = digest(
        "lattice-treehouse-transport-catalog-v1",
        field(artifact.term(), "catalog").unwrap(),
    )
    .unwrap();
    original["catalogs"] = json!([{"id":id,"json":String::from_utf8(bytes).unwrap()}]);
    original["accepted"]["catalog"] = json!(id);
    let error = OriginalEvidence::read(&serde_json::to_vec(&original).unwrap())
        .and_then(|owner| owner.validate_authority_witnesses())
        .unwrap_err();
    assert_eq!(error.reason, "trust_recovery_required");
}
#[test]
fn complete_original_replay_matches_both_actual_public_owners_before_incoming() {
    let mut requests = Vec::new();
    for mode in ["resolver-produce", "witness-produce"] {
        let table: Value =
            serde_json::from_slice(&catalog_peer::output("ts", mode, None, 32 * 1024 * 1024))
                .unwrap();
        for case in table["cases"].as_array().unwrap() {
            for (order, row) in case["orders"].as_array().unwrap().iter().enumerate() {
                requests.push(json!({"name":format!("{}:{order}",case["name"].as_str().unwrap()),"input":{
                    "installed":row["input"]["installed"],"expected":{"trustRevision":0,"historyGeneration":0},
                    "incoming":{"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]}
                }}));
            }
        }
    }
    assert_eq!(requests.len(), 50);
    let accepted_input = requests
        .iter()
        .find(|row| row["name"] == "accepted-reopen:0")
        .unwrap()["input"]
        .clone();
    let blocked_input = requests
        .iter()
        .find(|row| row["name"] == "blocked-reopen:0")
        .unwrap()["input"]
        .clone();
    for name in [
        "watermark-revision",
        "watermark-generation",
        "watermark-binding",
        "watermark-catalog",
        "missing-accepted-catalog",
        "saved-catalog-signature",
        "saved-row-label",
        "review-root",
        "observed-non-command",
        "unproved-overflow-trigger",
    ] {
        let mut input = accepted_input.clone();
        let original = &mut input["installed"];
        match name {
            "watermark-revision" => original["accepted"]["revision"] = json!(99),
            "watermark-generation" => original["accepted"]["generation"] = json!(99),
            "watermark-binding" => {
                original["accepted"]["binding"] = original["accepted"]["catalog"].clone()
            }
            "watermark-catalog" => {
                original["accepted"]["catalog"] = original["review"]["bootstrapId"].clone()
            }
            "missing-accepted-catalog" => original["catalogs"] = json!([]),
            "saved-catalog-signature" => {
                let mut artifact: Value =
                    serde_json::from_str(original["catalogs"][0]["json"].as_str().unwrap())
                        .unwrap();
                let pair = artifact[1]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|p| p[0] == json!(["atom", "signature"]))
                    .unwrap();
                pair[1] = json!(["bin","AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="]);
                original["catalogs"][0]["json"] = json!(serde_json::to_string(&artifact).unwrap());
            }
            "saved-row-label" => {
                original["catalogs"][0]["id"] = original["review"]["bootstrapId"].clone()
            }
            "review-root" => {
                original["review"]["spaceRoot"] =
                    json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
            }
            "observed-non-command" => {
                let authority = original["histories"][0]["frames"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|frame| frame["kind"] == "authority")
                    .unwrap()["id"]
                    .clone();
                let mut ids = vec![original["review"]["bootstrapId"].clone(), authority];
                ids.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
                original["review"]["observedBootstrapIds"] = json!(ids);
            }
            "unproved-overflow-trigger" => {
                original["blocked"] = json!({"reason":"control_history_limit","bindings":[],"catalogs":[],"bootstrapIds":[],"opIds":[],"pendingProofIds":[],"authorityWitnesses":[],
                    "triggers":[{"kind":"catalog","id":original["review"]["bootstrapId"],"digest":original["review"]["bootstrapId"],"bytes":1}]});
            }
            _ => unreachable!(),
        }
        requests.push(json!({"name":name,"input":input}));
    }
    for name in [
        "proof-index-order",
        "cutoff-digest",
        "duplicate-fork-index",
        "singleton-fork-witness",
        "reviewed-bootstrap-is-not-fork",
        "unknown-pending-index",
        "false-control-head-limit",
    ] {
        let mut input = blocked_input.clone();
        let original = &mut input["installed"];
        match name {
            "proof-index-order" => {
                assert_eq!(original["cutoffProofs"].as_array().unwrap().len(), 2);
                original["cutoffProofs"].as_array_mut().unwrap().reverse();
            }
            "cutoff-digest" => {
                original["cutoffProofs"][0]["cutoff"]["logDigest"] =
                    original["review"]["bootstrapId"].clone()
            }
            "duplicate-fork-index" => {
                let id = original["blocked"]["catalogs"][0].clone();
                original["blocked"]["catalogs"]
                    .as_array_mut()
                    .unwrap()
                    .push(id);
            }
            "singleton-fork-witness" => {
                original["blocked"]["catalogs"] = json!([original["blocked"]["catalogs"][0]])
            }
            "reviewed-bootstrap-is-not-fork" => {
                original["blocked"]["bootstrapIds"] = json!([original["review"]["bootstrapId"]])
            }
            "unknown-pending-index" => {
                original["blocked"]["pendingProofIds"] = json!([original["review"]["bootstrapId"]])
            }
            "false-control-head-limit" => {
                original["blocked"]["reason"] = json!("control_history_limit")
            }
            _ => unreachable!(),
        }
        requests.push(json!({"name":name,"input":input}));
    }
    assert_eq!(requests.len(), 67);
    let input = json!({"cases":&requests});
    let ts: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "resolver-consume",
        Some(&input),
        32 * 1024 * 1024,
    ))
    .unwrap();
    let beam: Value = serde_json::from_slice(&catalog_peer::output(
        "beam",
        "resolver-consume",
        Some(&input),
        32 * 1024 * 1024,
    ))
    .unwrap();
    let ts_rows = ts["results"].as_array().unwrap();
    let beam_rows = beam["results"].as_array().unwrap();
    assert_eq!(ts_rows.len(), requests.len());
    assert_eq!(beam_rows.len(), requests.len());
    for ((request, ts), beam) in requests.iter().zip(ts_rows).zip(beam_rows) {
        if ts["decision"] != beam["decision"] {
            std::fs::write(
                "/tmp/lattice-native-original-source-mismatch-request.json",
                serde_json::to_vec(&json!({"cases":[request]})).unwrap(),
            )
            .unwrap();
            std::fs::write(
                "/tmp/lattice-native-original-source-mismatch-ts.json",
                serde_json::to_vec(ts).unwrap(),
            )
            .unwrap();
            std::fs::write(
                "/tmp/lattice-native-original-source-mismatch-beam.json",
                serde_json::to_vec(beam).unwrap(),
            )
            .unwrap();
            panic!(
                "actual owners disagree for {}: TS {}/{}; BEAM {}/{}",
                request["name"],
                ts["decision"]["kind"],
                ts["decision"]["reason"],
                beam["decision"]["kind"],
                beam["decision"]["reason"]
            );
        }
    }
    let mut accepted = 0;
    let mut rejected = 0;
    for (request, row) in requests.iter().zip(ts["results"].as_array().unwrap()) {
        let result =
            OriginalEvidence::read(&serde_json::to_vec(&request["input"]["installed"]).unwrap())
                .and_then(OriginalEvidence::validate);
        if row["decision"]["kind"] == "reject" {
            assert_eq!(
                row["decision"]["reason"], "trust_recovery_required",
                "{}",
                request["name"]
            );
            let error = match result {
                Ok(_) => panic!("corrupt original accepted: {}", request["name"]),
                Err(error) => error,
            };
            assert_eq!(
                error.reason, "trust_recovery_required",
                "{}",
                request["name"]
            );
            rejected += 1;
        } else {
            let valid = result.unwrap_or_else(|error| panic!("{}: {error:?}", request["name"]));
            assert_eq!(
                valid.evidence.snapshot.raw(),
                &request["input"]["installed"]
            );
            accepted += 1;
        }
    }
    assert!(accepted >= 20);
    assert!(rejected >= 16);
}

// Row 614: a blocked fallback is issued only when its checkpoint replays
// original-only; otherwise the candidate refusal is returned and nothing is
// persisted, so the step's own original state still reopens.
#[test]
fn row614_unreplayable_sticky_fallback_rejects_in_all_three_owners() {
    let table: Value = serde_json::from_slice(&catalog_peer::output(
        "ts",
        "sticky-fallback-produce",
        None,
        32 * 1024 * 1024,
    ))
    .unwrap();
    let requests: Vec<Value> = table["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            let mut case = case.clone();
            case.as_object_mut().unwrap().remove("decision");
            case
        })
        .collect();
    assert_eq!(requests.len(), 18);
    assert_full_decisions(&requests, 32 * 1024 * 1024);
    let empty = br#"{"catalogs":[],"rotations":[],"histories":[],"cutoffProofs":[]}"#;
    let evaluate = |installed: &Value, expected: &Value, incoming: &[u8]| {
        incoming::evaluate(&serde_json::to_vec(installed).unwrap(), expected, incoming)
    };
    let (mut sticky, mut refused) = (0, 0);
    for (index, request) in requests.iter().enumerate() {
        let name = request["name"].as_str().unwrap();
        let Some(case) = name.strip_suffix(":step") else {
            continue;
        };
        let input = &request["input"];
        let step = evaluate(
            &input["installed"],
            &input["expected"],
            &serde_json::to_vec(&input["incoming"]).unwrap(),
        );
        assert_eq!(step["kind"], request["expectedKind"], "{name}");
        assert_eq!(step["reason"], request["expectedReason"], "{name}");
        let after = &requests[index + 1];
        if step["kind"] == "retain_blocked" {
            assert_eq!(after["name"], format!("{case}:reopen"));
            assert_eq!(step["next"], after["input"]["installed"], "{name}");
            let own = evaluate(&step["next"], &input["expected"], empty);
            assert_eq!(own["kind"], after["expectedKind"], "{name} own reopen");
            assert_eq!(own["reason"], after["expectedReason"], "{name} own reopen");
            sticky += 1;
        } else {
            assert_eq!(step["kind"], "reject", "{name}");
            assert_eq!(after["name"], format!("{case}:original"));
            assert_eq!(after["input"]["installed"], input["installed"], "{name}");
            let original = evaluate(&input["installed"], &input["expected"], empty);
            assert_eq!(original["kind"], "retain_blocked", "{name} original");
            assert_eq!(
                original["reason"], after["expectedReason"],
                "{name} original"
            );
            refused += 1;
        }
    }
    assert_eq!((sticky, refused), (1, 3));
    let recovery: Vec<&str> = requests
        .iter()
        .filter(|r| r["expectedReason"] == "trust_recovery_required")
        .map(|r| r["name"].as_str().unwrap())
        .collect();
    assert!(recovery.is_empty(), "{recovery:?}");
}

#[path = "retained_review_findings_tests.rs"]
mod review_findings;
