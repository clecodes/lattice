import type { AuthorityDelegationEvidence, Op, SuccessionPolicyEvidence, WitnessedRecoveryPolicyEvidence, WitnessedSuccessionPolicyEvidence, WitnessedSuccessionArtifactEvidence, WitnessedSuccessionCertificateEvidence, WitnessedSuccessionClaimEvidence, WitnessedSuccessionSignatureEvidence } from "./op";
import type { ReplicaSchema } from "./schema";
import type { ContinuationClaim, ContinuationProfile } from "./continuation";
export type ContinuationProfileObservation = {
    ok: true;
    replica: string;
    root: string;
    profileGenesis: string;
    profileId: string;
    profile: ContinuationProfile;
    verifiedFrontier: string[];
} | {
    ok: false;
    reason: string;
};
/** Observe an actual root-authenticated pin; the caller owns complete store snapshots. */
export declare function resolveContinuationProfileFromFrames(input: {
    replica: string;
    frames: readonly unknown[];
}): Promise<ContinuationProfileObservation>;
/** The same observation over the catalog-trust frame reader. Not exported from the package index. */
export declare function resolveContinuationProfileFromCatalogFrames(input: {
    replica: string;
    frames: readonly unknown[];
}): Promise<ContinuationProfileObservation>;
export type ContinuationPinsObservation = {
    ok: true;
    pins: {
        opId: string;
        profile: ContinuationProfile;
    }[];
} | {
    ok: false;
    reason: string;
};
/** The judge's root-authenticated pins of a complete store snapshot, in canonical order; no root means none. */
export declare function resolveContinuationPinsFromFrames(input: {
    replica: string;
    frames: readonly unknown[];
}): Promise<ContinuationPinsObservation>;
/** Internal application predicate over authenticated causal semantic ops; this does not authenticate input. */
export declare function continuationProfileBindingMatches(replica: string, causalOps: readonly Op[], expectedRoot: string, expectedPin: string, expectedProfileId: string): boolean;
/** One honored role acquisition, in processing (canonical) order. */
export interface HonoredAcquire {
    opId: string;
    holder: string;
    holderPubkey?: string;
    atTick?: bigint;
}
export type DelegationValidation = {
    valid: true;
} | {
    valid: false;
    reason: string;
    successionRootId?: string;
};
export interface AuthorityDelegationRecord {
    delegation: AuthorityDelegationEvidence | null;
    introductionOpIds: readonly string[];
    invalidIntroductionReasons: ReadonlyMap<string, string>;
    validation: DelegationValidation;
}
export interface AuthorityRootEvidence {
    realm: string;
    pubkey: string;
}
export interface EffectiveBeaconEvidence {
    opId: string;
    /** Safe epochs are numbers; high legacy uint64 epochs retain exact decimal bytes. */
    epoch: number | string;
}
export interface EffectiveRevokeEvidence {
    opId: string;
    delegationId: string;
}
export interface AuthoritySecurityProjection {
    delegations: ReadonlyMap<string, AuthorityDelegationRecord>;
    root: AuthorityRootEvidence | null;
    effectiveRevokes: readonly EffectiveRevokeEvidence[];
    honoredSuccessionIntroductions: ReadonlyMap<string, readonly string[]>;
    /** Plan 149: valid (root-authored, ancestry-monotonic) epoch beacons. */
    validBeacons: readonly EffectiveBeaconEvidence[];
}
export interface RecoveryPolicyProjection {
    policy: WitnessedSuccessionPolicyEvidence;
    genesisOperationId: string;
}
export interface AuthorityAnalysis {
    honoredWrites: ReadonlySet<string>;
    quarantinedWrites: ReadonlySet<string>;
    quarantineReasons: ReadonlyMap<string, string>;
    /** Honored acquires per role, in the order they were honored (the oracle's timeline). */
    acquiresByRole: ReadonlyMap<string, readonly HonoredAcquire[]>;
    /** Effective witnessed recovery policy and the valid genesis operation that supplied it. */
    recoveryPoliciesByRole: ReadonlyMap<string, RecoveryPolicyProjection>;
    /** Effective succession policy per role, after genesis author and root validation. */
    policiesByRole: ReadonlyMap<string, SuccessionPolicyEvidence>;
    security: AuthoritySecurityProjection;
}
export interface WitnessedSuccessionReviewSelector {
    replica: string;
    role: "clerk";
    witness: string;
}
export interface WitnessedSuccessionReview {
    claim: WitnessedSuccessionClaimEvidence;
    policyGenesisOperationId: string;
    witness: string;
    threshold: number;
    verifiedFrontier: readonly string[];
}
export type WitnessedSuccessionReviewRefusal = "unsupported_role" | "replica_mismatch" | "no_current_holder" | "recovery_policy_unavailable" | "invalid_recovery_policy" | "witness_not_pinned" | "stale_verified_state" | "authority_analysis_failed";
export type WitnessedSuccessionReviewResult = {
    ok: true;
    review: WitnessedSuccessionReview;
} | {
    ok: false;
    reason: WitnessedSuccessionReviewRefusal;
};
/**
 * Decide which role-holder writes are honored from their causal position.
 * Multi-write histories without complete authority evidence remain fail-closed.
 * `ancCache` memoizes causal ancestor sets keyed by op id; it is valid only for this `byId`,
 * so a caller may share it with other judging of the same op set but never across snapshots.
 */
export declare function analyzeAuthority(schema: ReplicaSchema, ops: Op[], included: ReadonlySet<string>, order: readonly string[], byId: ReadonlyMap<string, Op>, expectedReplica?: string | undefined, ancCache?: Map<string, Set<string>>): AuthorityAnalysis;
export type ContinuationFamily = "legacy" | "unsupported" | "space" | "thread";
/** Reserved only within the exact Treehouse Space/Thread namespace. */
export declare function continuationFamily(replica: string | undefined): ContinuationFamily;
type ContinuationClaimResult = {
    ok: true;
    claim: ContinuationClaim;
    profile: ContinuationProfile;
} | {
    ok: false;
    reason: string;
};
/** Derive only from a complete operation set already authenticated by the carrier verifier. */
export declare function deriveContinuationReview(schema: ReplicaSchema, ops: Op[], replica: string, role: string, authorPubkey: string, deps: string[], delegation: AuthorityDelegationEvidence): ContinuationClaimResult;
/** Derive a witnessed-succession review solely from a verified local operation set. */
export declare function deriveWitnessedSuccessionReview(schema: ReplicaSchema, ops: Op[], selector: WitnessedSuccessionReviewSelector, priorReview: WitnessedSuccessionReview | null): WitnessedSuccessionReviewResult;
/**
 * Whether a key is the one that signed `op`. Two keys may carry one realm name, so names are
 * compared only where an op or the evidence holds no key. Evidence whose bytes are no key is nobody's.
 */
export declare function isAuthor(op: Op, pubkey: string | undefined, realm: string): boolean;
/** Whether `op`'s author is the holder an acquire seated. */
export declare function isHolder(op: Op, acquire: HonoredAcquire | undefined): boolean;
export type WitnessedSuccessionVerificationReason = "invalid_recovery_policy" | "malformed_recovery_certificate" | "unsupported_recovery_version" | "recovery_claim_mismatch" | "recovery_policy_mismatch" | "unknown_recovery_witness" | "duplicate_recovery_witness" | "noncanonical_recovery_signatures" | "invalid_recovery_signature" | "insufficient_recovery_witnesses";
export type WitnessedSuccessionVerification = {
    valid: true;
} | {
    valid: false;
    reason: WitnessedSuccessionVerificationReason;
};
export declare function assembleWitnessedSuccessionArtifact(claim: WitnessedSuccessionClaimEvidence, signature: WitnessedSuccessionSignatureEvidence): WitnessedSuccessionArtifactEvidence;
export declare function exportWitnessedSuccessionArtifactJson(artifact: WitnessedSuccessionArtifactEvidence): string;
export declare function witnessedRecoveryPolicyId(policy: WitnessedRecoveryPolicyEvidence): string | null;
export declare function verifyWitnessedSuccessionCertificate(certificate: WitnessedSuccessionCertificateEvidence | null, expectedClaim: WitnessedSuccessionClaimEvidence, policy: WitnessedRecoveryPolicyEvidence): WitnessedSuccessionVerification;
/** Fixed portable logical-epoch horizon, independent of genesis policy. */
export declare const witnessedBeaconHorizon: number;
export {};
