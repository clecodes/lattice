//! Internal retained fold: original-only replay, historical witness replay and the
//! incoming fold. No public evaluator, IPC or installation entry point exists yet.
use super::{
    artifact::Artifact,
    chains::{self, ChainError, ChainObservation},
    entries::BootstrapObservation,
    evidence_terms::*,
    rotation,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

mod incoming;
mod page_header;
mod page_observation;
mod proof_metadata;

const CUTOFF_FIELDS: [&str; 3] = ["replica", "frontier", "logDigest"];

pub(super) struct Graph {
    pub(super) links: ChainObservation,
    pub(super) catalog_pending: BTreeMap<String, BTreeSet<String>>,
    pub(super) binding_pending: BTreeMap<String, BTreeSet<String>>,
    required_cutoffs: BTreeMap<String, Vec<Value>>,
    refused: BTreeSet<String>,
}

impl Graph {
    /// Join entry proof during iterative graph resolution. Saved diagnostic
    /// exceptions are derived here from the original inventory/support closure;
    /// the caller cannot supply an honor/complete flag for individual entries.
    pub(super) fn observe(
        bootstrap: &BootstrapObservation<'_>,
        catalogs: &[Artifact],
        rotations: &[Artifact],
        original: &Value,
    ) -> Result<Self, ChainError> {
        let fail = |reason, ids| ChainError { reason, ids };
        validate_original_artifact_ids(original)?;
        // Reclassify accepted evidence from the actual union before candidates;
        // source output is never an input to native authority classification.
        let refused = accepted_refusals(bootstrap, original)?;
        let authority_changed =
            !refused.is_empty() || original["blocked"]["reason"] == "authority_changed";
        let mut by_catalog = BTreeMap::new();
        for artifact in catalogs {
            let catalog = field(artifact.term(), "catalog")
                .ok_or_else(|| fail("malformed_catalog", Vec::new()))?;
            let id = digest("lattice-treehouse-transport-catalog-v1", catalog)
                .ok_or_else(|| fail("malformed_catalog", Vec::new()))?;
            by_catalog.entry(id).or_insert(artifact);
        }
        let mut by_rotation = BTreeMap::new();
        for artifact in rotations {
            let node = rotation::Envelope::decode(artifact.term())
                .ok_or_else(|| fail("malformed_catalog", Vec::new()))?;
            by_rotation
                .entry(
                    node.id()
                        .ok_or_else(|| fail("malformed_catalog", Vec::new()))?,
                )
                .or_insert(node);
        }
        let mut accepted = BTreeSet::new();
        let mut bindings = BTreeSet::new();
        let mut pending_catalogs = original["accepted"]["catalog"]
            .as_str()
            .map(String::from)
            .into_iter()
            .collect::<Vec<_>>();
        let mut pending_bindings = original["accepted"]["binding"]
            .as_str()
            .map(String::from)
            .into_iter()
            .collect::<Vec<_>>();
        while !pending_catalogs.is_empty() || !pending_bindings.is_empty() {
            if let Some(id) = pending_catalogs.pop() {
                if accepted.insert(id.clone()) {
                    let artifact = by_catalog
                        .get(&id)
                        .ok_or_else(|| fail("trust_recovery_required", Vec::new()))?;
                    let c = field(artifact.term(), "catalog").unwrap();
                    pending_bindings.push(
                        field(c, "binding")
                            .and_then(text)
                            .ok_or_else(|| fail("malformed_catalog", Vec::new()))?
                            .into(),
                    );
                    if let Some(previous) = field(c, "previous").and_then(text) {
                        pending_catalogs.push(previous.into());
                    }
                }
            }
            if let Some(id) = pending_bindings.pop() {
                if id != bootstrap.id() && bindings.insert(id.clone()) {
                    let node = by_rotation
                        .get(&id)
                        .ok_or_else(|| fail("trust_recovery_required", Vec::new()))?;
                    pending_bindings.push(node.rotation.parent.into());
                    pending_catalogs.push(node.rotation.prior_catalog.into());
                }
            }
        }
        let retained: BTreeSet<_> = original["catalogs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| row["id"].as_str())
            .collect();
        let mut catalog_pending = BTreeMap::<String, BTreeSet<String>>::new();
        let links = chains::observe_with_entries(bootstrap, catalogs, rotations, |id, catalog| {
            let artifact = by_catalog.get(id).expect("parsed graph catalog");
            let diagnostic =
                !original["blocked"].is_null() && !accepted.contains(id) && retained.contains(id);
            let facts = bootstrap
                .entry_facts(artifact)
                .map_err(|reason| fail(reason, Vec::new()))?;
            let entries = list(field(catalog, "entries").unwrap()).unwrap();
            let mut pending = BTreeSet::new();
            for (entry, fact) in entries.iter().zip(facts) {
                if (fact.invalid() && !diagnostic)
                    || (!fact.refused().is_empty() && !authority_changed && !diagnostic)
                {
                    let ids = std::iter::once(id.to_owned())
                        .chain(fact.refused().iter().cloned())
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect();
                    return Err(fail("invalid_catalog_transition", ids));
                }
                if fact.invalid() {
                    pending.extend(
                        ["genesis", "creation", "reference"]
                            .map(|name| field(entry, name).and_then(text).unwrap().to_owned()),
                    );
                }
                if diagnostic {
                    pending.extend(fact.refused().iter().cloned());
                }
                pending.extend(fact.pending().iter().cloned());
            }
            catalog_pending.insert(id.into(), pending);
            Ok(())
        })?;
        let mut binding_pending = BTreeMap::<String, BTreeSet<String>>::new();
        let mut ordered: Vec<_> = links.bindings.iter().collect();
        ordered.sort_by_key(|(_, node)| node.generation);
        for (id, binding) in ordered {
            let mut pending = BTreeSet::new();
            if let Some(parent) = &binding.parent {
                pending.extend(
                    catalog_pending[binding.prior.as_ref().unwrap()]
                        .iter()
                        .cloned(),
                );
                pending.extend(binding_pending[parent].iter().cloned());
            }
            binding_pending.insert(id.clone(), pending);
        }
        Ok(Self {
            links,
            catalog_pending,
            binding_pending,
            refused,
            required_cutoffs: by_rotation.into_iter().map(|(id,node)| (id,node.rotation.cutoffs.into_iter().map(|cutoff| {
                serde_json::json!({"replica":cutoff.replica,"frontier":cutoff.frontier,"logDigest":cutoff.log_digest})
            }).collect())).collect(),
        })
    }
    pub(super) fn complete_cutoffs(&mut self, proofs: &Proofs) {
        for (id, cutoffs) in &self.required_cutoffs {
            let pending = self
                .binding_pending
                .get_mut(id)
                .expect("owned resolved binding");
            for cutoff in cutoffs {
                if !proofs.rows.iter().any(|proof| &proof["cutoff"] == cutoff) {
                    pending.insert(
                        cutoff["logDigest"]
                            .as_str()
                            .expect("owned cutoff digest")
                            .into(),
                    );
                }
            }
        }
        let mut ordered: Vec<_> = self.links.bindings.iter().collect();
        ordered.sort_by_key(|(_, node)| node.generation);
        for (id, binding) in ordered {
            if let Some(parent) = &binding.parent {
                let parent_pending = self.binding_pending[parent].clone();
                self.binding_pending
                    .get_mut(id)
                    .unwrap()
                    .extend(parent_pending);
            }
        }
    }
}

// Current accepted-target policy is observed before any candidate artifact is
// parsed, so an established security freeze cannot be hidden by a bad artifact.
fn accepted_refusals(
    bootstrap: &BootstrapObservation<'_>,
    original: &Value,
) -> Result<BTreeSet<String>, ChainError> {
    let fail = |reason, ids| ChainError { reason, ids };
    let mut refused = BTreeSet::new();
    if bootstrap.current_refusal().is_some() {
        refused.insert(bootstrap.id().to_owned());
    }
    if let Some(accepted) = original["accepted"]["catalog"].as_str() {
        let saved = original["catalogs"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["id"].as_str() == Some(accepted)))
            .ok_or_else(|| fail("trust_recovery_required", Vec::new()))?;
        let artifact = super::artifact::parse(
            saved["json"]
                .as_str()
                .ok_or_else(|| fail("trust_recovery_required", Vec::new()))?
                .as_bytes(),
        )
        .map_err(|_| fail("trust_recovery_required", Vec::new()))?;
        let catalog = field(artifact.term(), "catalog")
            .ok_or_else(|| fail("trust_recovery_required", Vec::new()))?;
        if digest("lattice-treehouse-transport-catalog-v1", catalog).as_deref() != Some(accepted) {
            return Err(fail("trust_recovery_required", Vec::new()));
        }
        for fact in bootstrap
            .entry_facts(&artifact)
            .map_err(|_| fail("trust_recovery_required", Vec::new()))?
        {
            if fact.invalid() || !fact.pending().is_empty() {
                return Err(fail("trust_recovery_required", Vec::new()));
            }
            refused.extend(fact.refused().iter().cloned());
        }
    }
    Ok(refused)
}

#[cfg(test)]
std::thread_local! {
    static PROOF_DERIVATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// This fingerprint indexes raw JSON variants only. It is neither a canonical
// cutoff id nor a validity receipt; every hit still requires full Value equality.
struct ProofRowDigest(Sha256);
impl std::io::Write for ProofRowDigest {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn proof_row_digest(value: &Value) -> [u8; 32] {
    let mut sink = ProofRowDigest(Sha256::new());
    serde_json::to_writer(&mut sink, value)
        .expect("bounded JSON Value serializes into an infallible digest sink");
    sink.0.finalize().into()
}

/// Only this owner constructs proof membership from actual raw history evidence.
/// A matching digest string supplied by a caller is not a verified cutoff.
pub(super) struct Proofs {
    rows: Vec<Value>,
}
impl Proofs {
    pub(super) fn observe(
        saved: &[Value],
        incoming: &[Value],
        histories: &super::histories::AuthenticatedHistories,
    ) -> Result<Self, ChainError> {
        let fail = |reason, ids| ChainError { reason, ids };
        // Borrow validated rows until emission: no second owned history copy is
        // needed while validating later proofs in this immutable context.
        let mut proofs: BTreeMap<String, &Value> = BTreeMap::new();
        // Metadata and references only, bounded by this call's supplied rows.
        // Keep all validated raw variants without cloning their histories.
        let mut validated: BTreeMap<[u8; 32], Vec<&Value>> = BTreeMap::new();
        let mut members = BTreeMap::new();
        for proof in saved.iter().chain(incoming) {
            if !closed_json(proof, &["cutoff", "history"]) || !valid_cutoff(&proof["cutoff"]) {
                return Err(fail("malformed_catalog", Vec::new()));
            }
            let raw = &proof["history"];
            let name = raw["replica"].as_str().unwrap_or("");
            if !super::delegations::bounded_family(name)
                || !(name.starts_with("replica:treehouse:space:")
                    || name.starts_with("replica:treehouse:thread:"))
                || !super::json::within_observation(raw, 203)
            {
                return Err(fail("recovery_incomplete", Vec::new()));
            }
            let claimed = &proof["cutoff"];
            // Construct a bounded key only for a claim matching the already
            // checked history family. A mismatched claim retains its original
            // derivation/error precedence and cannot cause a large key allocation.
            let key = (claimed["replica"].as_str() == Some(name))
                .then(|| format!("{name}:{}", claimed["logDigest"].as_str().unwrap()));
            let raw_digest = key.as_ref().map(|_| proof_row_digest(proof));
            if raw_digest
                .as_ref()
                .and_then(|digest| validated.get(digest))
                .is_some_and(|rows| rows.iter().any(|previous| *previous == proof))
            {
                continue;
            }
            #[cfg(test)]
            PROOF_DERIVATIONS.with(|count| count.set(count.get() + 1));
            let observed = super::cutoff::derive_value(raw)
                .map_err(|_| fail("recovery_incomplete", Vec::new()))?;
            let ids = vec![claimed["logDigest"].as_str().unwrap().to_owned()];
            if claimed
                != &serde_json::json!({"replica":observed.replica(),"frontier":observed.frontier(),"logDigest":observed.log_digest()})
            {
                return Err(fail("recovery_incomplete", ids));
            }
            if !members.contains_key(name) {
                let current = histories
                    .get(name)
                    .ok_or_else(|| fail("recovery_incomplete", ids.clone()))?
                    .raw();
                let accepted = current["frames"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(fingerprint)
                    .collect::<Result<BTreeSet<_>, _>>()?;
                let rejected = current["rejected"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| fingerprint(&row["frame"]))
                    .collect::<Result<BTreeSet<_>, _>>()?;
                members.insert(name.to_owned(), (accepted, rejected));
            }
            let (accepted, rejected) = members
                .get(name)
                .ok_or_else(|| fail("recovery_incomplete", ids.clone()))?;
            for (items, members, rejected_records) in [
                (&raw["frames"], accepted, false),
                (&raw["rejected"], rejected, true),
            ] {
                for item in items.as_array().expect("derived history") {
                    let frame = if rejected_records {
                        &item["frame"]
                    } else {
                        item
                    };
                    if !members.contains(
                        &fingerprint(frame)
                            .map_err(|_| fail("recovery_incomplete", ids.clone()))?,
                    ) {
                        return Err(fail("recovery_incomplete", ids));
                    }
                }
            }
            let key = key.expect("derived cutoff matches its checked history family");
            proofs.entry(key).or_insert(proof);
            validated
                .entry(raw_digest.expect("checked scoped proof has a raw index"))
                .or_default()
                .push(proof);
        }
        Ok(Self {
            rows: proofs.into_values().cloned().collect(),
        })
    }
}
fn closed_json(value: &Value, names: &[&str]) -> bool {
    value.as_object().is_some_and(|map| {
        map.len() == names.len() && names.iter().all(|name| map.contains_key(*name))
    })
}
fn valid_cutoff(value: &Value) -> bool {
    closed_json(value, &CUTOFF_FIELDS)
        && value["replica"].as_str().is_some_and(|s| !s.is_empty())
        && value["logDigest"]
            .as_str()
            .is_some_and(|s| super::frame::identifier(s).is_ok())
        && value["frontier"].as_array().is_some_and(|rows| {
            rows.iter().all(|v| {
                v.as_str()
                    .is_some_and(|s| super::frame::identifier(s).is_ok())
            }) && rows.windows(2).all(|p| p[0].as_str() < p[1].as_str())
        })
}
fn fingerprint(frame: &Value) -> Result<(String, [u8; 32], String), ChainError> {
    let inspected = super::frame::inspect_value(frame).map_err(|_| ChainError {
        reason: "invalid_verified_history",
        ids: Vec::new(),
    })?;
    Ok((
        inspected.id,
        Sha256::digest(&inspected.payload).into(),
        frame["sig"].as_str().unwrap().into(),
    ))
}

/// Original-only evidence, still awaiting complete graph/watermark/block
/// validation. Its constructor accepts no candidate origin. Witness replay cannot
/// accidentally consume the later incoming union through this interface.
struct OriginalEvidence {
    snapshot: super::snapshot::UnverifiedSnapshot,
    histories: super::histories::AuthenticatedHistories,
}
/// Constructed only after the original-only graph, proofs, watermark and saved
/// block have all replayed. A candidate origin cannot construct this receipt.
struct ValidatedOriginal {
    evidence: OriginalEvidence,
}
impl ValidatedOriginal {
    /// Release the replayed snapshot without copying it.
    fn into_raw(self) -> Value {
        self.evidence.snapshot.into_raw()
    }
}
impl OriginalEvidence {
    fn read(bytes: &[u8]) -> Result<Self, ChainError> {
        let recovery = || ChainError {
            reason: "trust_recovery_required",
            ids: Vec::new(),
        };
        let snapshot = super::snapshot::UnverifiedSnapshot::parse(bytes).map_err(|_| recovery())?;
        Self::from_snapshot(snapshot)
    }
    fn observe(raw: Value) -> Result<Self, ChainError> {
        let snapshot = super::snapshot::UnverifiedSnapshot::observe(raw).map_err(|_| recovery())?;
        Self::from_snapshot(snapshot)
    }
    fn from_snapshot(snapshot: super::snapshot::UnverifiedSnapshot) -> Result<Self, ChainError> {
        validate_original_artifact_ids(snapshot.raw())?;
        let histories = super::histories::AuthenticatedHistories::authenticate_union(
            &snapshot.raw()["histories"],
            &serde_json::json!([]),
        )
        .map_err(|_| recovery())?;
        Ok(Self {
            snapshot,
            histories,
        })
    }
    fn validate(self) -> Result<ValidatedOriginal, ChainError> {
        self.validate_inner().map_err(|_| recovery())?;
        Ok(ValidatedOriginal { evidence: self })
    }
    fn validate_inner(&self) -> Result<(), ChainError> {
        let original = self.snapshot.raw();
        let bootstrap = reviewed_bootstrap(&self.histories, &original["review"])?;
        let catalogs = original_inventory(original, "catalogs")?;
        let rotations = original_inventory(original, "rotations")?;
        let mut graph = Graph::observe(&bootstrap, &catalogs, &rotations, original)?;
        let proofs = Proofs::observe(
            original["cutoffProofs"].as_array().ok_or_else(recovery)?,
            &[],
            &self.histories,
        )?;
        graph.complete_cutoffs(&proofs);
        validate_routes(&catalogs, &graph)?;
        validate_watermark(original, &graph)?;
        let bootstrap_ids = honored_bootstraps(&bootstrap);
        let derived = derived_block(original, &graph, &bootstrap_ids, &self.histories);
        self.validate_saved_block(&graph, &derived)?;
        if original["cutoffProofs"].as_array() != Some(&proofs.rows) {
            return Err(recovery());
        }
        Ok(())
    }
    fn validate_saved_block(&self, graph: &Graph, derived: &Value) -> Result<(), ChainError> {
        let original = self.snapshot.raw();
        let saved = &original["blocked"];
        if saved.is_null() {
            return if derived.is_null() {
                Ok(())
            } else {
                Err(recovery())
            };
        }
        let indexes = [
            "bindings",
            "catalogs",
            "bootstrapIds",
            "opIds",
            "pendingProofIds",
        ];
        for name in indexes {
            canonical_strings(&saved[name]).ok_or_else(recovery)?;
        }
        let strings = |name| canonical_strings(&saved[name]).ok_or_else(recovery);
        let bindings = strings("bindings")?;
        let catalogs = strings("catalogs")?;
        let bootstrap_ids = strings("bootstrapIds")?;
        let op_ids = strings("opIds")?;
        let pending = strings("pendingProofIds")?;
        if bindings
            .iter()
            .any(|id| !graph.links.bindings.contains_key(id))
            || catalogs
                .iter()
                .chain(pending.iter())
                .any(|id| !graph.links.catalogs.contains_key(id))
        {
            return Err(recovery());
        }
        let empty_indexes = indexes
            .iter()
            .all(|name| saved[*name].as_array().is_some_and(Vec::is_empty));
        let triggers = saved["triggers"].as_array().ok_or_else(recovery)?;
        let reason = saved["reason"].as_str().ok_or_else(recovery)?;
        if !triggers.is_empty() {
            let keys: Vec<_> = triggers
                .iter()
                .map(|t| {
                    format!(
                        "{}:{}",
                        t["kind"].as_str().unwrap_or(""),
                        t["id"].as_str().unwrap_or("")
                    )
                })
                .collect();
            if !["control_history_limit", "authority_changed"].contains(&reason)
                || (reason == "control_history_limit" && !empty_indexes)
                || triggers.len() > 32
                || !keys.windows(2).all(|pair| pair[0] < pair[1])
            {
                return Err(recovery());
            }
            let mut extra_bytes = 0u64;
            for trigger in triggers {
                let bytes = counter(&trigger["bytes"]).ok_or_else(recovery)?;
                let id = trigger["id"].as_str().ok_or_else(recovery)?;
                let retained = if trigger["kind"] == "catalog" {
                    graph.links.catalogs.contains_key(id)
                } else {
                    graph.links.bindings.contains_key(id)
                };
                if bytes == 0 || bytes > 128 * 1024 || retained {
                    return Err(recovery());
                }
                extra_bytes += bytes;
            }
            let count = original["catalogs"].as_array().unwrap().len()
                + original["rotations"].as_array().unwrap().len();
            let bytes: usize = ["catalogs", "rotations"]
                .iter()
                .flat_map(|name| original[*name].as_array().unwrap())
                .map(|row| row["json"].as_str().unwrap().len())
                .sum();
            if count + triggers.len() <= 1024 && bytes as u64 + extra_bytes <= 16 * 1024 * 1024 {
                return Err(recovery());
            }
        }
        if reason == "authority_changed" {
            if op_ids.is_empty()
                || bindings.len() + catalogs.len() + bootstrap_ids.len() + pending.len() != 0
            {
                return Err(recovery());
            }
            return self.validate_authority_witnesses();
        }
        if !saved["authorityWitnesses"]
            .as_array()
            .ok_or_else(recovery)?
            .is_empty()
        {
            return Err(recovery());
        }
        if !triggers.is_empty() {
            return Ok(());
        }
        if !op_ids.is_empty() {
            return Err(recovery());
        }
        self.validate_bootstrap_witnesses(&bootstrap_ids)?;
        let independent = bindings.len() > 1
            && bindings.iter().enumerate().all(|(index, a)| {
                bindings[index + 1..]
                    .iter()
                    .all(|b| !binding_ancestor(a, b, graph) && !binding_ancestor(b, a, graph))
            });
        if bindings.len() > 1 && !independent {
            return Err(recovery());
        }
        if catalogs.iter().any(|a| {
            !catalogs
                .iter()
                .any(|b| a != b && catalog_conflict(a, b, graph))
        }) {
            return Err(recovery());
        }
        if reason == "control_history_limit" {
            if !independent || bindings.len() <= 2 || !bootstrap_ids.is_empty() {
                return Err(recovery());
            }
        } else if bindings.len() > 2
            || (!independent && catalogs.is_empty() && bootstrap_ids.is_empty())
        {
            return Err(recovery());
        }
        Ok(())
    }
    fn validate_bootstrap_witnesses(&self, ids: &[String]) -> Result<(), ChainError> {
        let review = &self.snapshot.raw()["review"];
        let space = review["space"].as_str().ok_or_else(recovery)?;
        let history = self.histories.get(space).ok_or_else(recovery)?;
        let root =
            super::canonical::base64(review["spaceRoot"].as_str().ok_or_else(recovery)?, Some(32))
                .map_err(|_| recovery())?;
        for id in ids {
            if review["observedBootstrapIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str() == Some(id))
            {
                return Err(recovery());
            }
            let slice = history
                .dag()
                .causal_slice(std::slice::from_ref(id))
                .ok_or_else(recovery)?;
            let policy =
                super::space_policy::SpacePolicy::analyze(&slice).map_err(|_| recovery())?;
            let command = policy
                .preflight
                .command(id)
                .filter(|c| c.name() == "catalog_bootstrap_v1")
                .ok_or_else(recovery)?;
            let record =
                super::bootstrap::Bootstrap::decode(&command.args()[0]).ok_or_else(recovery)?;
            if policy.command_reasons().get(id) != Some(&None)
                || record.space != space
                || record.root != root
            {
                return Err(recovery());
            }
        }
        Ok(())
    }
    fn validate_authority_witnesses(&self) -> Result<(), ChainError> {
        let original = self.snapshot.raw();
        let histories = &self.histories;
        let recovery = || ChainError {
            reason: "trust_recovery_required",
            ids: Vec::new(),
        };
        let block = &original["blocked"];
        let witnesses = block["authorityWitnesses"]
            .as_array()
            .ok_or_else(recovery)?;
        let mut replicas = BTreeSet::new();
        let mut witness_ids = BTreeSet::new();
        let mut last_replica = None;
        if witnesses.is_empty() {
            return Err(recovery());
        }
        let space = original["review"]["space"].as_str().ok_or_else(recovery)?;
        let selected = original["review"]["bootstrapId"]
            .as_str()
            .ok_or_else(recovery)?;
        let mut allowed =
            BTreeMap::from([(space.to_owned(), BTreeSet::from([selected.to_owned()]))]);
        if let Some(accepted) = original["accepted"]["catalog"].as_str() {
            let saved = original["catalogs"]
                .as_array()
                .ok_or_else(recovery)?
                .iter()
                .find(|row| row["id"].as_str() == Some(accepted))
                .ok_or_else(recovery)?;
            let artifact =
                super::artifact::parse(saved["json"].as_str().ok_or_else(recovery)?.as_bytes())
                    .map_err(|_| recovery())?;
            let catalog = field(artifact.term(), "catalog").ok_or_else(recovery)?;
            super::envelope::signing_bytes(catalog).map_err(|_| recovery())?;
            if digest("lattice-treehouse-transport-catalog-v1", catalog).as_deref()
                != Some(accepted)
            {
                return Err(recovery());
            }
            for entry in
                list(field(catalog, "entries").ok_or_else(recovery)?).ok_or_else(recovery)?
            {
                let replica = field(entry, "replica")
                    .and_then(text)
                    .ok_or_else(recovery)?;
                allowed.entry(replica.into()).or_default().extend(
                    ["genesis", "creation"]
                        .map(|name| field(entry, name).and_then(text).unwrap().to_owned()),
                );
                allowed.get_mut(space).unwrap().insert(
                    field(entry, "reference")
                        .and_then(text)
                        .ok_or_else(recovery)?
                        .into(),
                );
            }
        }
        for witness in witnesses {
            let replica = witness["replica"].as_str().ok_or_else(recovery)?;
            if !replicas.insert(replica) || last_replica.is_some_and(|prior| prior >= replica) {
                return Err(recovery());
            }
            last_replica = Some(replica);
            let ids = canonical_strings(&witness["opIds"]).ok_or_else(recovery)?;
            let frontier = canonical_strings(&witness["frontier"]).ok_or_else(recovery)?;
            let history = histories.get(replica).ok_or_else(recovery)?;
            if ids.is_empty()
                || frontier.is_empty()
                || ids.len() > history.dag().order().len()
                || frontier.len() > history.dag().order().len()
                || ids
                    .iter()
                    .any(|id| !allowed.get(replica).is_some_and(|set| set.contains(id)))
            {
                return Err(recovery());
            }
            let slice = history.dag().causal_slice(&frontier).ok_or_else(recovery)?;
            if slice.frontier() != frontier {
                return Err(recovery());
            }
            let refused: BTreeSet<String> = if replica.starts_with("replica:treehouse:space:") {
                let policy =
                    super::space_policy::SpacePolicy::analyze(&slice).map_err(|_| recovery())?;
                policy
                    .preflight
                    .authority()
                    .reasons()
                    .keys()
                    .cloned()
                    .chain(
                        policy
                            .command_reasons()
                            .iter()
                            .filter(|(_, reason)| reason.is_some())
                            .map(|(id, _)| id.clone()),
                    )
                    .collect()
            } else {
                let (preflight, reasons) =
                    super::thread_policy::analyze_with_preflight(&slice).map_err(|_| recovery())?;
                preflight
                    .authority()
                    .reasons()
                    .keys()
                    .cloned()
                    .chain(
                        reasons
                            .iter()
                            .filter(|(_, reason)| reason.is_some())
                            .map(|(id, _)| id.clone()),
                    )
                    .collect()
            };
            if ids.iter().any(|id| !refused.contains(id)) {
                return Err(recovery());
            }
            witness_ids.extend(ids);
        }
        if canonical_strings(&block["opIds"]).ok_or_else(recovery)?
            != witness_ids.into_iter().collect::<Vec<_>>()
        {
            return Err(recovery());
        }
        Ok(())
    }
}
// A saved row label cannot supply diagnostic membership without matching its
// owned artifact. Signatures, graph support and watermarks remain later checks.
fn validate_original_artifact_ids(original: &Value) -> Result<(), ChainError> {
    let recovery = || ChainError {
        reason: "trust_recovery_required",
        ids: Vec::new(),
    };
    for (name, rotation) in [("catalogs", false), ("rotations", true)] {
        for row in original[name].as_array().ok_or_else(recovery)? {
            let artifact =
                super::artifact::parse(row["json"].as_str().ok_or_else(recovery)?.as_bytes())
                    .map_err(|_| recovery())?;
            let actual = if rotation {
                rotation::Envelope::decode(artifact.term())
                    .and_then(|node| node.id())
                    .ok_or_else(recovery)?
            } else {
                let catalog = field(artifact.term(), "catalog").ok_or_else(recovery)?;
                super::envelope::signing_bytes(catalog).map_err(|_| recovery())?;
                digest("lattice-treehouse-transport-catalog-v1", catalog).ok_or_else(recovery)?
            };
            if row["id"].as_str() != Some(actual.as_str()) {
                return Err(recovery());
            }
        }
    }
    Ok(())
}
fn recovery() -> ChainError {
    ChainError {
        reason: "trust_recovery_required",
        ids: Vec::new(),
    }
}
fn original_inventory(original: &Value, name: &str) -> Result<Vec<Artifact>, ChainError> {
    original[name]
        .as_array()
        .ok_or_else(recovery)?
        .iter()
        .map(|row| {
            super::artifact::parse(row["json"].as_str().ok_or_else(recovery)?.as_bytes())
                .map_err(|_| recovery())
        })
        .collect()
}
fn reviewed_bootstrap<'a>(
    histories: &'a super::histories::AuthenticatedHistories,
    review: &Value,
) -> Result<BootstrapObservation<'a>, ChainError> {
    let space = review["space"].as_str().ok_or_else(recovery)?;
    let id = review["bootstrapId"].as_str().ok_or_else(recovery)?;
    let bootstrap = BootstrapObservation::observe(histories, space, id).map_err(|_| recovery())?;
    let record = super::bootstrap::Bootstrap::decode(bootstrap.record()).ok_or_else(recovery)?;
    let root =
        super::canonical::base64(review["spaceRoot"].as_str().ok_or_else(recovery)?, Some(32))
            .map_err(|_| recovery())?;
    if record.space != space
        || record.root != root
        || bootstrap
            .policy()
            .preflight
            .authority()
            .static_delegations
            .root()
            != Some(root.as_slice())
    {
        return Err(recovery());
    }
    for id in review["observedBootstrapIds"]
        .as_array()
        .ok_or_else(recovery)?
    {
        if !bootstrap
            .policy()
            .preflight
            .command(id.as_str().ok_or_else(recovery)?)
            .is_some_and(|c| c.name() == "catalog_bootstrap_v1")
        {
            return Err(recovery());
        }
    }
    Ok(bootstrap)
}
fn honored_bootstraps(bootstrap: &BootstrapObservation<'_>) -> Vec<String> {
    bootstrap
        .policy()
        .command_reasons()
        .iter()
        .filter(|(id, reason)| {
            reason.is_none()
                && bootstrap
                    .policy()
                    .preflight
                    .command(id)
                    .is_some_and(|command| command.name() == "catalog_bootstrap_v1")
        })
        .map(|(id, _)| id.clone())
        .collect()
}
fn counter(value: &Value) -> Option<u64> {
    super::raw_numbers::safe_integer(value)
}

fn validate_watermark(original: &Value, graph: &Graph) -> Result<(), ChainError> {
    let saved = &original["accepted"];
    if saved.is_null() {
        return Ok(());
    }
    let id = saved["catalog"].as_str().ok_or_else(recovery)?;
    let binding_id = saved["binding"].as_str().ok_or_else(recovery)?;
    let catalog = graph.links.catalogs.get(id).ok_or_else(recovery)?;
    let binding = graph.links.bindings.get(binding_id).ok_or_else(recovery)?;
    if catalog.binding != binding_id
        || Some(catalog.revision) != counter(&saved["revision"])
        || Some(binding.generation) != counter(&saved["generation"])
        || !graph.catalog_pending[id].is_empty()
        || !graph.binding_pending[binding_id].is_empty()
    {
        return Err(recovery());
    }
    Ok(())
}
fn validate_routes(catalogs: &[Artifact], graph: &Graph) -> Result<(), ChainError> {
    let mut used = BTreeMap::new();
    for artifact in catalogs {
        let catalog = field(artifact.term(), "catalog").ok_or_else(recovery)?;
        let id = digest("lattice-treehouse-transport-catalog-v1", catalog).ok_or_else(recovery)?;
        if !graph.catalog_pending[&id].is_empty() {
            continue;
        }
        for entry in list(field(catalog, "entries").ok_or_else(recovery)?).ok_or_else(recovery)? {
            let replica = field(entry, "replica")
                .and_then(text)
                .ok_or_else(recovery)?;
            let route = field(entry, "route").and_then(text).ok_or_else(recovery)?;
            if used
                .insert(route, replica)
                .is_some_and(|previous| previous != replica)
            {
                return Err(ChainError {
                    reason: "invalid_catalog_transition",
                    ids: vec![id],
                });
            }
        }
    }
    Ok(())
}
fn catalog_ancestor(older: &str, newer: &str, graph: &Graph) -> bool {
    let mut seen = BTreeSet::new();
    let mut cursor = Some(newer);
    while let Some(id) = cursor {
        if id == older {
            return true;
        }
        if !seen.insert(id) {
            return false;
        }
        cursor = graph
            .links
            .catalogs
            .get(id)
            .and_then(|c| c.previous.as_deref());
    }
    false
}
fn binding_ancestor(older: &str, newer: &str, graph: &Graph) -> bool {
    let mut cursor = Some(newer);
    while let Some(id) = cursor {
        if id == older {
            return true;
        }
        cursor = graph
            .links
            .bindings
            .get(id)
            .and_then(|b| b.parent.as_deref());
    }
    false
}
fn catalog_conflict(a: &str, b: &str, graph: &Graph) -> bool {
    let left = &graph.links.catalogs[a];
    let right = &graph.links.catalogs[b];
    if left.binding != right.binding {
        return false;
    }
    if !catalog_ancestor(a, b, graph) && !catalog_ancestor(b, a, graph) {
        return true;
    }
    graph.links.bindings.values().any(|binding| {
        binding.parent.as_deref() == Some(left.binding.as_str())
            && ((binding.prior.as_deref() == Some(a) && a != b && catalog_ancestor(a, b, graph))
                || (binding.prior.as_deref() == Some(b) && a != b && catalog_ancestor(b, a, graph)))
    })
}
fn block(
    reason: &str,
    bindings: Vec<String>,
    catalogs: Vec<String>,
    bootstrap_ids: Vec<String>,
    op_ids: Vec<String>,
    pending: Vec<String>,
) -> Value {
    let sorted = |ids: Vec<String>| {
        ids.into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>()
    };
    serde_json::json!({"reason":reason,"bindings":sorted(bindings),"catalogs":sorted(catalogs),"bootstrapIds":sorted(bootstrap_ids),
        "opIds":sorted(op_ids),"pendingProofIds":sorted(pending),"triggers":[],"authorityWitnesses":[]})
}
fn security_block(
    original: &Value,
    refused: &BTreeSet<String>,
    bootstrap_ids: &[String],
    histories: &super::histories::AuthenticatedHistories,
) -> Value {
    let mut next = original["blocked"].clone();
    if !refused.is_empty() && next["reason"] != "authority_changed" {
        let triggers = next["triggers"].as_array().cloned().unwrap_or_default();
        next = block(
            "authority_changed",
            Vec::new(),
            Vec::new(),
            Vec::new(),
            refused.iter().cloned().collect(),
            Vec::new(),
        );
        next["triggers"] = serde_json::json!(triggers);
        next["authorityWitnesses"] = serde_json::json!(histories.iter().filter_map(|(replica,history)| {
            let ids:Vec<_> = refused.iter().filter(|id|history.dag().frame(id).is_some()).cloned().collect();
            (!ids.is_empty()).then(||serde_json::json!({"replica":replica,"frontier":history.dag().frontier(),"opIds":ids}))
        }).collect::<Vec<_>>());
    }
    let unseen: Vec<_> = bootstrap_ids
        .iter()
        .filter(|id| {
            !original["review"]["observedBootstrapIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str() == Some(id))
        })
        .cloned()
        .collect();
    if next.is_null() && !unseen.is_empty() {
        next = block(
            "catalog_fork",
            Vec::new(),
            Vec::new(),
            unseen,
            Vec::new(),
            Vec::new(),
        );
    }
    next
}

fn derived_block(
    original: &Value,
    graph: &Graph,
    bootstrap_ids: &[String],
    histories: &super::histories::AuthenticatedHistories,
) -> Value {
    let mut next = security_block(original, &graph.refused, bootstrap_ids, histories);
    let mut forks: BTreeSet<String> = graph
        .links
        .catalog_heads
        .values()
        .filter(|ids| ids.len() > 1)
        .flatten()
        .cloned()
        .collect();
    for binding in graph.links.bindings.values() {
        if let (Some(parent), Some(prior)) = (&binding.parent, &binding.prior) {
            for (id, catalog) in &graph.links.catalogs {
                if &catalog.binding == parent && id != prior && catalog_ancestor(prior, id, graph) {
                    forks.extend([id.clone(), prior.clone()]);
                }
            }
        }
    }
    let pending = graph
        .catalog_pending
        .iter()
        .filter(|(_, ids)| !ids.is_empty())
        .map(|(id, _)| id.clone())
        .collect();
    if graph.links.binding_heads.len() > 2 && next["reason"] != "authority_changed" {
        next = block(
            "control_history_limit",
            graph.links.binding_heads.clone(),
            forks.into_iter().collect(),
            Vec::new(),
            Vec::new(),
            pending,
        );
    } else if next.is_null() && (graph.links.binding_heads.len() > 1 || !forks.is_empty()) {
        next = block(
            "catalog_fork",
            graph.links.binding_heads.clone(),
            forks.into_iter().collect(),
            Vec::new(),
            Vec::new(),
            pending,
        );
    }
    next
}
fn canonical_strings(value: &Value) -> Option<Vec<String>> {
    let ids = value
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(String::from))
        .collect::<Option<Vec<_>>>()?;
    ids.windows(2).all(|pair| pair[0] < pair[1]).then_some(ids)
}

#[cfg(test)]
#[path = "../../tests/support/catalog_peer.rs"]
mod catalog_peer;
#[cfg(test)]
#[path = "../../tests/support/density_resource.rs"]
mod density_resource;
#[cfg(test)]
#[path = "../../tests/support/retained_tests.rs"]
mod tests;
