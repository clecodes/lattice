//! Encoded-page scanner profile; source owners run outside the measured child.
use super::*;
use serde::Deserialize;
use std::{fs::File, io::Read, path::PathBuf};

const MAX: usize = 64 * 1024 * 1024;
const SMALL: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PinnedFile {
    path: PathBuf,
    bytes: usize,
    sha256: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Case {
    name: String,
    shape: String,
    frozen: bool,
    entries: usize,
    payload_nodes: usize,
    key_bytes: usize,
    page: PinnedFile,
    decision: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u8,
    target_bytes: usize,
    snapshot: PinnedFile,
    expected: Value,
    cases: Vec<Case>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    manifest: PinnedFile,
    beam: PinnedFile,
}

fn read_bounded(path: &std::path::Path, limit: usize, reserve: usize) -> Vec<u8> {
    let file = File::open(path).unwrap();
    let metadata = file.metadata().unwrap();
    assert!(metadata.is_file() && metadata.len() <= limit as u64);
    let mut bytes = Vec::with_capacity(reserve.max(metadata.len() as usize));
    file.take(limit as u64 + 1).read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes.len() as u64, metadata.len());
    bytes
}
fn pinned(reference: &PinnedFile, limit: usize, reserve: usize) -> Vec<u8> {
    assert!(reference.bytes > 0 && reference.bytes <= limit);
    let bytes = read_bounded(&reference.path, limit, reserve);
    assert_eq!(bytes.len(), reference.bytes);
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), reference.sha256);
    bytes
}
fn reference(path: PathBuf, bytes: &[u8]) -> Value {
    serde_json::json!({"path":path,"bytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))})
}
struct Evidence(Option<tempfile::TempDir>);
impl Drop for Evidence {
    fn drop(&mut self) {
        if std::thread::panicking() {
            if let Some(directory) = self.0.take() {
                eprintln!(
                    "density failure corpus retained at {}",
                    directory.keep().display()
                );
            }
        }
    }
}

#[test]
fn encoded_density_resource_process_envelope() {
    let _capacity = super::tests::CAPACITY_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let isolated = std::env::var_os("LATTICE_NATIVE_DENSITY_MANIFEST");
    let selected = std::env::var("LATTICE_NATIVE_DENSITY_CASE").ok();
    assert!(
        selected.is_none() || isolated.is_some(),
        "per-case measurement requires an explicit source bundle"
    );
    let evidence = Evidence(Some(tempfile::TempDir::new().unwrap()));
    let directory = std::env::var_os("LATTICE_NATIVE_DENSITY_OUTPUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| evidence.0.as_ref().unwrap().path().to_path_buf());
    let bundle_bytes = if let Some(path) = &isolated {
        read_bounded(std::path::Path::new(path), SMALL, 0)
    } else {
        let manifest_bytes = catalog_peer::output(
            "ts",
            "density-produce",
            Some(&serde_json::json!({"directory":directory})),
            16 * 1024,
        );
        let manifest: Value = serde_json::from_slice(&manifest_bytes).unwrap();
        let beam = catalog_peer::output("beam", "density-consume", Some(&manifest), SMALL);
        let beam_path = directory.join("beam.json");
        std::fs::write(&beam_path, &beam).unwrap();
        let bundle = serde_json::to_vec(&serde_json::json!({
            "manifest":manifest,"beam":reference(beam_path,&beam)
        }))
        .unwrap();
        std::fs::write(directory.join("bundle.json"), &bundle).unwrap();
        bundle
    };
    let bundle: Bundle = serde_json::from_slice(&bundle_bytes).unwrap();
    let manifest: Manifest = serde_json::from_slice(&pinned(&bundle.manifest, SMALL, 0)).unwrap();
    let beam: Value = serde_json::from_slice(&pinned(&bundle.beam, SMALL, 0)).unwrap();
    assert_eq!(beam["manifestSha256"], bundle.manifest.sha256);
    assert_eq!(manifest.version, 1);
    assert_eq!(manifest.target_bytes, MAX);
    assert_eq!(manifest.cases.len(), 4);
    assert_eq!(beam["cases"].as_array().unwrap().len(), 4);
    assert!(
        selected
            .as_ref()
            .is_none_or(|name| manifest.cases.iter().any(|row| &row.name == name)),
        "unknown density measurement case"
    );
    let saved = pinned(&manifest.snapshot, 32 * 1024 * 1024, 0);
    for (index, row) in manifest.cases.iter().enumerate() {
        let shape = if index < 2 { "array" } else { "object" };
        assert_eq!(row.shape, shape);
        assert_eq!(row.frozen, index % 2 == 1);
        assert_eq!(
            row.name,
            format!(
                "{shape}-{}",
                if row.frozen { "frozen" } else { "unblocked" }
            )
        );
        assert_eq!(beam["cases"][index]["name"], row.name);
        assert_eq!(beam["cases"][index]["decision"], row.decision);
        assert_eq!(row.page.bytes, MAX);
        if selected.as_ref().is_some_and(|name| name != &row.name) {
            continue;
        }
        // No incoming serde_json::Value is built by this caller. Reserve the
        // extra byte now so the boundary check does not double Vec capacity.
        let mut page = pinned(&row.page, MAX, MAX + 1);
        let started = std::time::Instant::now();
        let decision = incoming::evaluate(&saved, &manifest.expected, &page);
        let elapsed = started.elapsed();
        assert_eq!(decision, row.decision, "{}", row.name);
        page.push(b' ');
        let over = incoming::evaluate(&saved, &manifest.expected, &page);
        assert_eq!(
            over,
            serde_json::json!({"kind":"reject","reason":"invalid_verified_history","detail":{"ids":[],"coreReason":null,"pendingProofIds":[]}})
        );
        println!(
            "DENSITY_RESOURCE {}",
            serde_json::json!({
                "fixtureMode":if isolated.is_some(){"isolated-source-bundle"}else{"live-owners"},
                "name":row.name,"incomingBytes":row.page.bytes,"savedBytes":saved.len(),
                "payloadNodes":row.payload_nodes,"entries":row.entries,"keyBytes":row.key_bytes,
                "kind":decision["kind"],"reason":decision["reason"],"evaluateMicros":elapsed.as_micros()
            })
        );
        std::hint::black_box((&page, &saved, &decision));
    }
}
