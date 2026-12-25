// @treetopdevs/lattice-client — a framework-agnostic TypeScript realm.
//
// This is the client half of a Lattice realm: it stores an op-DAG, reduces it
// to replica state (byte-for-byte the same result Elixir's Sim produces), and
// reconciles with a peer over the carrier. It is UI-framework-neutral on
// purpose — the Tauri (Vue 3.5) and Expo (React Native) shells both consume it.
//
// Tier A (available now, conformance-tested against Sim): op model, DAG,
// CRDT reduction, the shared quarantine predicate, materialization, sync.
// Tier B/E1: canonical encoding, op hashing/signature verification, and
// shell bridge seams — see codec.ts / identity.ts / tauri_bridge.ts.

export * from "./op";
export * from "./schema";
export * from "./dag";
export * from "./quarantine";
export * from "./capability";
export * from "./consent";
export * from "./policy";
// Keep the unauthenticating application predicate internal to the module graph.
export {
  resolveContinuationProfileFromFrames, resolveContinuationPinsFromFrames, analyzeAuthority, continuationFamily, deriveContinuationReview,
  deriveWitnessedSuccessionReview, assembleWitnessedSuccessionArtifact, exportWitnessedSuccessionArtifactJson,
  witnessedRecoveryPolicyId, verifyWitnessedSuccessionCertificate, witnessedBeaconHorizon,
} from "./authority";
export type {
  ContinuationProfileObservation, ContinuationPinsObservation, HonoredAcquire, DelegationValidation, AuthorityDelegationRecord,
  AuthorityRootEvidence, EffectiveBeaconEvidence, EffectiveRevokeEvidence, AuthoritySecurityProjection,
  RecoveryPolicyProjection, AuthorityAnalysis, WitnessedSuccessionReviewSelector, WitnessedSuccessionReview,
  WitnessedSuccessionReviewRefusal, WitnessedSuccessionReviewResult, ContinuationFamily,
  WitnessedSuccessionVerificationReason, WitnessedSuccessionVerification,
} from "./authority";
// orSetWith stays internal: it trusts its caller to pair the ancestry lookup with the op set.
export { lww, orSet, causalList, causalListEntries } from "./crdt/reducers";
export * from "./materialize";
export * from "./sync";
export * from "./carrier";
export * from "./codec";
export * from "./continuation";
export * from "./continuation_authoring";
export * from "./identity";
export * from "./local_log";
export * from "./tauri_bridge";
export * from "./township";
export * from "./treehouse";
export * from "./treehouse_enrollment";
export * from "./treehouse_bounded";

export { deriveTreehouseCatalogCutoff } from "./treehouse_catalog_cutoff";
export type { TreehouseCatalogCutoffInput, TreehouseCatalogCutoffResult, TreehouseCutoffOp, TreehouseCutoffRejectedOp } from "./treehouse_catalog_cutoff";

// Decisions are pure candidates; only a trusted adapter can establish installation.
export {
  prepareTreehouseCatalogInstallation, evaluateTreehouseCatalogTrust, resolveTreehouseCatalogRoute,
} from "./treehouse_catalog_trust";
export type {
  TreehouseCatalogRawHistory, TreehouseCatalogBootstrapReview, TreehouseCatalogCutoffProof,
  TreehouseCatalogEvidencePage, TreehouseCatalogStoreToken, TreehouseCatalogWatermark,
  TreehouseCatalogOverflowTrigger, TreehouseCatalogBlock, InstalledTreehouseCatalogTrustV1,
  TreehouseCatalogTrustReason, TreehouseCatalogRefusalDetail, VerifiedTreehouseCatalogRoute,
  TreehouseCatalogTrustDecision, TreehouseCatalogRouteDecision,
} from "./treehouse_catalog_trust";

// Cryptographic codec utilities only; these do not admit a member or activate a command.
export * from "./treehouse_member_continuity_codec";

// Authenticated complete-history continuity APIs; attestation grants no membership or rights.
export { prepareTreehouseCatalogReplacementFromFrames, authorTreehouseCatalogReplacementFromFrames } from "./treehouse_catalog_replacement_authoring";
export type {
  TreehouseCatalogReplacementAttempt, TreehouseCatalogReplacementAuthorResult, TreehouseCatalogReplacementCurrent,
  TreehouseCatalogReplacementHistory, TreehouseCatalogReplacementJournal, TreehouseCatalogReplacementJournalEntry,
  TreehouseCatalogReplacementPrepareResult, TreehouseCatalogReplacementRequest, TreehouseCatalogReplacementStatus,
} from "./treehouse_catalog_replacement_authoring";
// CatalogTrust's retained-artifact budgets for authoring preflights (rows 355, 525); compact JSON is a lower bound.
export {
  CATALOG_ARTIFACT_BYTES, TREEHOUSE_CATALOG_MAX_ARTIFACTS, TREEHOUSE_CATALOG_MAX_TOTAL_BYTES, catalogEnvelopeJsonBytes,
  catalogRotationEnvelopeJsonBytes, checkCatalogArtifactBudget, checkCatalogEnvelopeBudget,
} from "./treehouse_catalog_artifact_budget";
export { observeMemberContinuityFromFrames, reviewMemberContinuityFromFrames, assembleMemberContinuityFromFrames } from "./treehouse_member_continuity";
export type { MemberContinuityObservation, MemberContinuityReviewRequest, MemberContinuityReview, MemberContinuityReviewResult, MemberContinuityAssemblyResult } from "./treehouse_member_continuity";

export * from "./treehouse_public_frames";
export * from "./treehouse_offline_enrollment";

export { verifyEd25519 } from "./signature";

export { replicaTombstoned } from "./lifecycle";
