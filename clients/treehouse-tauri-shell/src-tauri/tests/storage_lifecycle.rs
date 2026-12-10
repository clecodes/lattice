use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use lattice_mobile_core::{InMemoryCarrierKeySeedStore, ProductDatabase};
use serde_json::{json, Value};
use std::sync::Arc;
use treehouse_tauri_shell::preview::{PreviewStore, HISTORY_KEY};
fn pending() -> Value {
    json!({"version":2,"product":"treehouse","revision":1,"publicKey":null,"profiles":[],"active":null,"intent":{"kind":"space","name":"Canopy","nonce":"a".repeat(43)},"clearedDrafts":{},"relay":null})
}
#[test]
fn failed_write_and_unknown_envelope_preserve_original_storage() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(InMemoryCarrierKeySeedStore::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    let initial = pending();
    assert!(store.commit(0, &initial.to_string()).unwrap());
    let conn = rusqlite::Connection::open(dir.path().join("treehouse-v1.sqlite3")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER refuse_update BEFORE UPDATE ON kv BEGIN SELECT RAISE(ABORT,'refused');END;",
    )
    .unwrap();
    let key = store.initialize().unwrap();
    let mut next = initial.clone();
    next["publicKey"] = json!(key);
    next["revision"] = json!(2);
    assert!(store.commit(1, &next.to_string()).is_err());
    assert_eq!(store.open().unwrap().record, Some(initial.to_string()));
    conn.execute_batch("DROP TRIGGER refuse_update;").unwrap();
    assert!(store.commit(1, &next.to_string()).unwrap());
    let saved = store.open().unwrap().record;
    let mut future = next.clone();
    future["version"] = json!(900);
    future["revision"] = json!(3);
    assert!(store.commit(2, &future.to_string()).is_err());
    assert_eq!(store.open().unwrap().record, saved);
    drop(store);
    let missing =
        PreviewStore::at_directory(dir.path(), Arc::new(InMemoryCarrierKeySeedStore::default()))
            .unwrap();
    assert_eq!(missing.open().unwrap().key_status, "missing");
    // An allowed carrier-session-v2 payload passes the guard, so the refusal is the missing key.
    let mut session = vec![0x89, 0x52];
    session.extend(b"carrier-session-v2");
    session.push(1);
    assert_eq!(
        missing.sign(&BASE64.encode(session)),
        Err("identity_unavailable".to_string())
    );
}
#[test]
fn native_boundary_reads_only_the_closed_n_minus_one_envelope_and_requires_current_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("treehouse-v1.sqlite3");
    let mut db = ProductDatabase::open_path("treehouse", &path).unwrap();
    let mut preceding = pending();
    preceding["version"] = json!(0);
    preceding.as_object_mut().unwrap().remove("clearedDrafts");
    preceding.as_object_mut().unwrap().remove("relay");
    db.kv_set(HISTORY_KEY, &preceding.to_string()).unwrap();
    drop(db);
    let mut store =
        PreviewStore::at_directory(dir.path(), Arc::new(InMemoryCarrierKeySeedStore::default()))
            .unwrap();
    assert_eq!(store.open().unwrap().record, Some(preceding.to_string()));
    preceding["revision"] = json!(2);
    assert!(store.commit(1, &preceding.to_string()).is_err());
    let mut current = pending();
    current["revision"] = json!(2);
    assert!(store.commit(1, &current.to_string()).unwrap());
    assert_eq!(store.open().unwrap().record, Some(current.to_string()));
}
#[test]
fn product_future_interrupted_and_corrupt_databases_refuse_before_key_creation() {
    for failure in ["product", "future", "interrupted", "corrupt"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("treehouse-v1.sqlite3");
        if failure == "corrupt" {
            std::fs::write(&path, b"not a database").unwrap();
        } else {
            drop(
                ProductDatabase::open_path(
                    if failure == "product" {
                        "township"
                    } else {
                        "treehouse"
                    },
                    &path,
                )
                .unwrap(),
            );
            let conn = rusqlite::Connection::open(&path).unwrap();
            if failure == "future" {
                conn.execute_batch(
                    "INSERT INTO migration_ledger VALUES(999,'future','applied',0);",
                )
                .unwrap();
            }
            if failure == "interrupted" {
                conn.execute_batch("UPDATE migration_ledger SET state='pending' WHERE version=3;")
                    .unwrap();
            }
        }
        let before = std::fs::read(&path).unwrap();
        assert!(
            PreviewStore::at_directory(
                dir.path(),
                Arc::new(InMemoryCarrierKeySeedStore::default())
            )
            .is_err(),
            "{failure}"
        );
        assert_eq!(std::fs::read(path).unwrap(), before);
    }
}

#[test]
fn v1_record_opens_byte_identical_and_only_a_v2_commit_replaces_it() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(InMemoryCarrierKeySeedStore::default());
    let mut store = PreviewStore::at_directory(dir.path(), keys.clone()).unwrap();
    // Reach a real v2 record with a key and a Space, then downgrade its shape to v1.
    let mut r = pending();
    assert!(store.commit(0, &r.to_string()).unwrap());
    let key = store.initialize().unwrap();
    r["publicKey"] = json!(key);
    r["revision"] = json!(2);
    assert!(store.commit(1, &r.to_string()).unwrap());
    let replica = format!(
        "replica:treehouse:space:{}#root:{}",
        "a".repeat(43),
        "b".repeat(43)
    );
    let id = "c".repeat(43);
    let frame = json!({"v":1,"id":id,"replica":replica,"author":key,"deps":[],"kind":"authority","body":["nil"],"cap":["nil"],"sig":"s"});
    let mut v1 = r.clone();
    v1["version"] = json!(1);
    v1["revision"] = json!(3);
    v1["intent"] = Value::Null;
    v1["active"] = json!(replica);
    v1["profiles"] =
        json!([{"product":"Treehouse.Space","replica":replica,"frames":[frame],"outbox":[id]}]);
    v1.as_object_mut().unwrap().remove("relay");
    drop(store);
    let db =
        ProductDatabase::open_path("treehouse", &dir.path().join("treehouse-v1.sqlite3")).unwrap();
    db.kv_set(HISTORY_KEY, &v1.to_string()).unwrap();
    drop(db);
    let mut store = PreviewStore::at_directory(dir.path(), keys).unwrap();
    assert_eq!(
        store.open().unwrap().record,
        Some(v1.to_string()),
        "opening returns the stored v1 bytes and never writes"
    );
    // A v1 next record is refused even with the right revision.
    let mut again = v1.clone();
    again["revision"] = json!(4);
    assert!(store.commit(3, &again.to_string()).is_err());
    assert_eq!(store.open().unwrap().record, Some(v1.to_string()));
    // The v2 migration keeps every frame and the outbox, and bumps the revision once.
    let mut v2 = again.clone();
    v2["version"] = json!(2);
    v2["relay"] = Value::Null;
    v2["profiles"][0]["acked"] = json!([]);
    assert!(store.commit(3, &v2.to_string()).unwrap());
    assert_eq!(store.open().unwrap().record, Some(v2.to_string()));
}

#[test]
fn history_cap_is_inclusive_and_an_over_cap_commit_leaves_the_record() {
    use treehouse_tauri_shell::preview::HISTORY_BYTES;
    let dir = tempfile::tempdir().unwrap();
    let mut store =
        PreviewStore::at_directory(dir.path(), Arc::new(InMemoryCarrierKeySeedStore::default()))
            .unwrap();
    let first = pending();
    assert!(store.commit(0, &first.to_string()).unwrap());
    let mut next = pending();
    next["revision"] = json!(2);
    // Trailing JSON whitespace keeps the envelope valid while it reaches the cap to the byte.
    let text = next.to_string();
    let at_cap = text.clone() + &" ".repeat(HISTORY_BYTES - text.len());
    assert_eq!(at_cap.len(), HISTORY_BYTES);
    assert_eq!(
        store.commit(1, &format!("{at_cap} ")),
        Err("preview_storage_limit".into())
    );
    assert_eq!(store.open().unwrap().record, Some(first.to_string()));
    assert!(store.commit(1, &at_cap).unwrap());
    assert_eq!(store.open().unwrap().record, Some(at_cap));
}
