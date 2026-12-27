import {verifyEd25519} from "./signature";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  canonicalBase64Bytes,
  canonicalBytesForWitnessedBeaconClaim,
  carrierDelegationSelfConsistent,
  canonicalBytesForWitnessedRecoveryPolicy,
  canonicalBytesForWitnessedSuccessionArtifactId,
  canonicalBytesForWitnessedSuccessionClaim,
  verifyCarrierOp,
} from "./codec";
import { revokedAsOf } from "./capability";
import { carrierOpsToSemanticOps, decodeCarrierOpFrame } from "./carrier";
import { decodeCatalogCarrierOpFrame } from "./treehouse_catalog_frame_reader";
import { tickBigInt } from "./uint64";
import type { CarrierOpFrame } from "./carrier";
import { canonicalOrder, index } from "./dag";
import { pastView } from "./reach";
import type {
  AuthorityDelegationEvidence,
  AuthorityEvidence,
  WitnessedBeaconPolicyEvidence,
  WitnessedBeaconCertificateEvidence,
  WitnessedBeaconClaimEvidence,
  Op,
  SuccessionPolicyEvidence,
  WitnessedRecoveryPolicyEvidence,
  WitnessedSuccessionPolicyEvidence,
  WitnessedSuccessionArtifactEvidence,
  WitnessedSuccessionCertificateEvidence,
  WitnessedSuccessionClaimEvidence,
  WitnessedSuccessionSignatureEvidence,
} from "./op";
import { authorityRole, authorityViews, declaresRole } from "./schema";
import type { ReplicaSchema } from "./schema";
import { frontier } from "./sync";
import {
  continuationProfileId, normalizeContinuationCertificate, normalizeContinuationProfile,
  verifyContinuationCertificate,
} from "./continuation";
import type { ContinuationClaim, ContinuationProfile } from "./continuation";

export type ContinuationProfileObservation =
  {ok: true; replica: string; root: string; profileGenesis: string; profileId: string;
    profile: ContinuationProfile; verifiedFrontier: string[]} |
  {ok: false; reason: string};

/** Observe an actual root-authenticated pin; the caller owns complete store snapshots. */
export async function resolveContinuationProfileFromFrames(
  input: {replica: string; frames: readonly unknown[]},
): Promise<ContinuationProfileObservation> {
  return resolveContinuationProfile(input, decodeCarrierOpFrame);
}

/** The same observation over the catalog-trust frame reader. Not exported from the package index. */
export async function resolveContinuationProfileFromCatalogFrames(
  input: {replica: string; frames: readonly unknown[]},
): Promise<ContinuationProfileObservation> {
  return resolveContinuationProfile(input, decodeCatalogCarrierOpFrame);
}

async function resolveContinuationProfile(
  input: {replica: string; frames: readonly unknown[]}, read: (frame: unknown) => CarrierOpFrame,
): Promise<ContinuationProfileObservation> {
  try {
    const verified = await verifiedContinuationContext(input, read);
    if (!verified.ok) return verified;
    const {replica, ids, ops, root, context} = verified;
    const pin = continuationPin(context, ids);
    if (pin === undefined || root === null || root.pubkey === null) return {ok: false, reason: "continuation_not_configured"};
    const profileId = continuationProfileId(pin.profile);
    if (profileId === null) return {ok: false, reason: "continuation_not_configured"};
    return {ok: true, replica, root: root.pubkey, profileGenesis: pin.opId,
      profileId, profile: pin.profile,
      verifiedFrontier: frontier(ops).sort()};
  } catch {
    return {ok: false, reason: "invalid_verified_history"};
  }
}

export type ContinuationPinsObservation =
  {ok: true; pins: {opId: string; profile: ContinuationProfile}[]} |
  {ok: false; reason: string};

/** The judge's root-authenticated pins of a complete store snapshot, in canonical order; no root means none. */
export async function resolveContinuationPinsFromFrames(
  input: {replica: string; frames: readonly unknown[]},
): Promise<ContinuationPinsObservation> {
  try {
    const verified = await verifiedContinuationContext(input, decodeCarrierOpFrame);
    if (!verified.ok) return verified;
    return {ok: true, pins: verified.context.pins.map(({opId, profile}) => ({opId, profile}))};
  } catch {
    return {ok: false, reason: "invalid_verified_history"};
  }
}

/**
 * Verify a complete frame snapshot and build the continuation context; callers own the try.
 * A frame the reader refuses, refuses the whole history, fail-closed.
 */
async function verifiedContinuationContext(input: {replica: string; frames: readonly unknown[]}, read: (frame: unknown) => CarrierOpFrame): Promise<
  {ok: true; replica: string; ids: ReadonlySet<string>; ops: Op[]; root: AuthorityRootEvidence | null;
    context: ContinuationContext} |
  {ok: false; reason: string}> {
  const {replica, frames} = structuredClone(input);
  const family = continuationFamily(replica);
  if (family === "legacy") return {ok: false, reason: "unauthorized_continuation"};
  if (family === "unsupported") return {ok: false, reason: "unsupported_authority_profile"};
  const decoded = frames.map((frame) => read(frame));
  const ops = carrierOpsToSemanticOps(decoded), byId = index(ops);
  const ids = new Set(decoded.map((frame) => frame.id));
  if (ids.size !== decoded.length || decoded.some((frame) => frame.replica !== replica ||
    frame.deps.some((dep) => !ids.has(dep)))) return {ok: false, reason: "invalid_verified_history"};
  for (const frame of decoded) {
    const verified = await verifyCarrierOp(frame, {verify: async (author, bytes, signature) => {
      const key = canonicalBase64Bytes(author, 32);
      return key !== null && verifyEd25519(signature, bytes, key);
    }});
    if (!verified.valid) return {ok: false, reason: "invalid_verified_history"};
  }
  const order = canonicalOrder(ops, byId);
  if (order.length !== ops.length) return {ok: false, reason: "invalid_verified_history"};
  const ordered = order.map((id) => byId.get(id)!);
  const delegations = validateDelegations(ordered, collectDelegations(ordered), replica);
  const root = resolveRoot(ordered, delegations);
  const context = continuationContext(replica, ordered, delegations, root, []);
  return {ok: true, replica, ids, ops, root, context};
}

/** Internal application predicate over authenticated causal semantic ops; this does not authenticate input. */
export function continuationProfileBindingMatches(
  replica: string, causalOps: readonly Op[], expectedRoot: string, expectedPin: string, expectedProfileId: string,
): boolean {
  try {
    if (continuationFamily(replica) !== "space") return false;
    const ops = [...causalOps], byId = index(ops);
    if (byId.size !== ops.length || ops.some((op) => op.replica !== replica || op.deps.some((dep) => !byId.has(dep)))) return false;
    const order = canonicalOrder(ops, byId);
    if (order.length !== ops.length) return false;
    const ordered = order.map((id) => byId.get(id)!);
    const delegations = validateDelegations(ordered, collectDelegations(ordered), replica);
    const root = resolveRoot(ordered, delegations);
    if (root?.pubkey !== expectedRoot) return false;
    const pin = continuationPin(continuationContext(replica, ordered, delegations, root, []), new Set(order));
    return pin !== undefined && pin.opId === expectedPin && pin.profile.kind === "space" &&
      continuationProfileId(pin.profile) === expectedProfileId;
  } catch { return false; }
}

/** One honored role acquisition, in processing (canonical) order. */
export interface HonoredAcquire {
  opId: string;
  holder: string;
  holderPubkey?: string;
  atTick?: bigint;
}

export type DelegationValidation =
  | { valid: true }
  | { valid: false; reason: string; successionRootId?: string };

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

export type WitnessedSuccessionReviewRefusal =
  | "unsupported_role"
  | "replica_mismatch"
  | "no_current_holder"
  | "recovery_policy_unavailable"
  | "invalid_recovery_policy"
  | "witness_not_pinned"
  | "stale_verified_state"
  | "authority_analysis_failed";

export type WitnessedSuccessionReviewResult =
  | { ok: true; review: WitnessedSuccessionReview }
  | { ok: false; reason: WitnessedSuccessionReviewRefusal };

interface RoleState {
  /** The last one names the current holder. */
  acquires: HonoredAcquire[];
  heartbeats: { opId: string; atTick: bigint }[];
}

function emptyRoleState(): RoleState {
  return { acquires: [], heartbeats: [] };
}

interface CollectedDelegation {
  delegation: AuthorityDelegationEvidence | null;
  introductionOpIds: string[];
  invalidIntroductionReasons: Map<string, string>;
}

/**
 * Decide which role-holder writes are honored from their causal position.
 * Multi-write histories without complete authority evidence remain fail-closed.
 * `ancCache` memoizes causal ancestor sets keyed by op id; it is valid only for this `byId`,
 * so a caller may share it with other judging of the same op set but never across snapshots.
 */
export function analyzeAuthority(
  schema: ReplicaSchema,
  ops: Op[],
  included: ReadonlySet<string>,
  order: readonly string[],
  byId: ReadonlyMap<string, Op>,
  expectedReplica: string | undefined = undefined,
  ancCache: Map<string, Set<string>> = new Map(),
): AuthorityAnalysis {
  const visible = order.map((id) => byId.get(id)!);
  const replica = authorityReplicaAnchor(visible, expectedReplica);
  const wrongReplicaAuthority = new Map<string, string>();
  const admitted = visible.filter((op) => {
    if (op.kind !== "authority" || replica === undefined) return true;
    // Structured authority events carry embedded evidence naming their
    // replica, so a missing OR mismatched outer replica is judgeable foreign
    // evidence: quarantine as wrong_replica. An evidence-free write is only
    // judgeable when it names a foreign replica outright; one with NO outer
    // replica cannot be judged at all and must stay admitted so the
    // writesPerRole accounting routes it into the V-01 fail-closed refusal
    // (plan 140 vocabulary) instead of a silent quarantine-and-proceed.
    const judgeableForeign =
      op.authority?.type !== undefined
        ? op.replica !== replica
        : typeof op.replica === "string" && op.replica !== replica;
    if (judgeableForeign) {
      wrongReplicaAuthority.set(op.id, "wrong_replica");
      return false;
    }
    return true;
  });
  // Per role, the field each write with no evidence names; null for a write with evidence.
  const writesPerRole = new Map<string, (string | null)[]>();

  const roleViews = (op: Op): (Op & { savedField?: string })[] =>
    op.kind === "authority" ? authorityViews(schema, op) : [op];
  const savedName = (view: Op & { savedField?: string }): string | null =>
    view.authority === undefined ? view.savedField ?? view.field : null;
  for (const op of admitted.flatMap(roleViews)) {
    if (!authorityRoleWrite(schema, op)) continue;
    const writes = writesPerRole.get(op.field);
    if (writes === undefined) writesPerRole.set(op.field, [savedName(op)]);
    else writes.push(savedName(op));
  }

  const collectedDelegations = collectDelegations(admitted);
  const delegations = validateDelegations(
    admitted,
    collectedDelegations,
    replica,
  );
  const { policies, recoveryPoliciesByRole } = collectPolicies(admitted, delegations);
  const root = resolveRoot(admitted, delegations);
  const { effectiveRevokes, unauthorizedRevokes } = collectRevokes(
    admitted,
    delegations,
    root,
  );
  const { validBeacons, invalidBeacons } = collectBeacons(
    admitted,
    byId as Map<string, Op>,
    root,
    delegations,
    ancCache,
  );
  const continuation = continuationContext(replica, admitted, delegations, root, validBeacons);
  const states = new Map<string, RoleState>();
  const honoredWrites = new Set<string>();
  const honoredSuccessionIntroductions = new Map<string, string[]>();
  const quarantineReasons = delegationQuarantineReasons(delegations);
  collectInvalidGenesisReasons(admitted, delegations, quarantineReasons);
  for (const [opId, reason] of unauthorizedRevokes) {
    quarantineReasons.set(opId, reason);
  }
  for (const [opId, reason] of invalidBeacons) {
    quarantineReasons.set(opId, reason);
  }
  for (const [opId, reason] of wrongReplicaAuthority) {
    quarantineReasons.set(opId, reason);
  }
  const quarantinedWrites = new Set<string>(quarantineReasons.keys());
  // The same revoke evidence the command path consults, so a transfer or
  // succession under a revoked chain is refused with Elixir's revoked_as_of? rule.
  const revocation: AuthoritySecurityProjection = {
    delegations,
    root,
    effectiveRevokes,
    honoredSuccessionIntroductions,
    validBeacons,
  };
  const revocationAncestors = ancCache;

  const roleDecision = (op: Op, evidence: AuthorityEvidence, state: RoleState) => {
    if (evidence.type === "succeed" &&
      (continuation.family !== "legacy" || evidence.proof.mode === "continuation")) {
      const reason = continuationRejectionReason(op, evidence, state, continuation, byId, ancCache) ??
        // Row 193 (Elixir decide_continuation/8): an otherwise valid claim under its own
        // revoked delegation confers nothing; a revoked predecessor stays a historical ceiling.
        (revokedAsOf(op, evidence.delegation.id, byId as Map<string, Op>, revocation,
          revocationAncestors) ? "revoked_capability" : undefined);
      return { honored: reason === undefined, reason };
    }
    const honored = authorityWriteHonored(op, evidence, state, delegations, policies,
      honoredSuccessionIntroductions, byId, revocation, revocationAncestors);
    return { honored, reason: honored ? undefined : authorityWriteRejectionReason(
      op, evidence, state, delegations, policies, honoredSuccessionIntroductions, byId,
      revocation, revocationAncestors) };
  };

  for (const original of admitted) {
    if (continuation.family === "unsupported") {
      quarantineReasons.set(original.id, "unsupported_authority_profile");
      quarantinedWrites.add(original.id);
      continue;
    }
    if (original.authorityInputReason !== undefined) {
      quarantineReasons.set(original.id, original.authorityInputReason);
      quarantinedWrites.add(original.id);
      continue;
    }
    const views = roleViews(original);
    if (original.kind === "authority" && original.effects !== undefined) {
      // Preflight every role against the same pre-op state. One refused role
      // refuses the original signed op; no partial role acquisition escapes.
      if (quarantineReasons.has(original.id)) continue;
      const denied = views.find((view) => authorityRoleWrite(schema, view) &&
        view.authority !== undefined && !roleDecision(view, view.authority,
          states.get(view.field) ?? emptyRoleState()).honored);
      if (denied !== undefined && denied.authority !== undefined) {
        const { reason } = roleDecision(denied, denied.authority,
          states.get(denied.field) ?? emptyRoleState());
        if (reason !== undefined) quarantineReasons.set(original.id, reason);
        quarantinedWrites.add(original.id);
        continue;
      }
    }
    for (const op of views) {
      if (op.authority?.type === "heartbeat") {
        if (op.kind !== "authority") continue;
        // Heartbeats never write a field: they only refresh the holder's
        // last-active tick, and only when the author holds the role at its deps.
        const heartbeat = op.authority;
        const state = states.get(heartbeat.role) ?? emptyRoleState();
        const anc = pastView(op.id, byId as Map<string, Op>, ancCache);
        const acquired = [...state.acquires]
          .reverse()
          .find((acquire) => anc.has(acquire.opId));
        if (acquired !== undefined && isAuthor(op, acquired.holderPubkey, acquired.holder)) {
          state.heartbeats.push({ opId: op.id, atTick: tickBigInt(heartbeat.atTick) });
        }
        states.set(heartbeat.role, state);
        continue;
      }

      if (!authorityRoleWrite(schema, op)) {
        if (op.kind === "authority" && op.authority?.type === "succeed" &&
          (continuation.family !== "legacy" || op.authority.proof.mode === "continuation")) {
          const reason = continuationRejectionReason(op, op.authority, emptyRoleState(), continuation, byId, ancCache);
          if (reason !== undefined) {
            quarantineReasons.set(op.id, reason);
            quarantinedWrites.add(op.id);
          }
        }
        continue;
      }

      if (op.authority === undefined) {
        // Without evidence, a write cannot be ordered against a proven one of its role, nor a holder
        // field written twice. One to a holder field also counts with the role it would seat.
        const writes = writesPerRole.get(op.field) ?? [];
        const name = savedName(op)!;
        const named = authorityRole(schema, name) === null ? null : name;
        const beside = named === null || named === op.field ? 0 : writesPerRole.get(named)?.length ?? 0;
        if (writes.includes(null) || beside > 0 ||
          (named !== null && writes.indexOf(named) !== writes.lastIndexOf(named))) {
          throw Object.assign(new Error(`missing authority evidence for ${op.id}`),
            beside > 0 ? { role: named, writes: beside + 1 } : { role: op.field, writes: writes.length });
        }
        // It seats the role that bears the name of the field it names, if any.
        if (named !== null && typeof op.value === "string") {
          const state = states.get(named) ?? emptyRoleState();
          state.acquires.push({ opId: op.id, holder: op.value, atTick: 0n });
          states.set(named, state);
        }
        honoredWrites.add(op.id);
        continue;
      }

      const evidence = op.authority;
      if (evidence.type === "beacon") {
        throw new Error(`beacon ${op.id} cannot write authority role ${op.field}`);
      }
      if (evidence.type === "revoke") {
        throw new Error(`revoke ${op.id} cannot write authority role ${op.field}`);
      }
      const state = states.get(op.field) ?? emptyRoleState();
      const { honored, reason } = roleDecision(op, evidence, state);

      if (honored) {
        state.acquires.push(honoredAcquire(op, evidence, evidence.delegation.audienceRealm));
        states.set(op.field, state);
        honoredWrites.add(op.id);
        if (evidence.type === "succeed") {
          const ids = honoredSuccessionIntroductions.get(evidence.delegation.id) ?? [];
          ids.push(op.id);
          honoredSuccessionIntroductions.set(evidence.delegation.id, ids);
        }
      } else {
        if (reason !== undefined) quarantineReasons.set(op.id, reason);
        quarantinedWrites.add(op.id);
      }
    }
  }
  for (const op of ops.flatMap(roleViews)) {
    if (!included.has(op.id)) continue;
    if (!authorityRoleWrite(schema, op)) continue;
    if (!honoredWrites.has(op.id) && !quarantinedWrites.has(op.id)) {
      throw new Error(`authority write ${op.id} was not decided`);
    }
  }

  const acquiresByRole = new Map<string, readonly HonoredAcquire[]>(
    [...states].map(([role, state]) => [role, state.acquires]),
  );

  return {
    honoredWrites,
    quarantinedWrites,
    quarantineReasons,
    acquiresByRole,
    recoveryPoliciesByRole,
    policiesByRole: policies,
    security: {
      delegations,
      root,
      effectiveRevokes: continuation.family === "unsupported" ? [] : effectiveRevokes,
      honoredSuccessionIntroductions,
      validBeacons: continuation.family === "unsupported" ? [] : validBeacons,
    },
  };
}

export type ContinuationFamily = "legacy" | "unsupported" | "space" | "thread";

/** Reserved only within the exact Treehouse Space/Thread namespace. */
export function continuationFamily(replica: string | undefined): ContinuationFamily {
  if (replica === undefined) return "legacy";
  const intended = /^replica:treehouse:(space|thread):([\s\S]*)$/.exec(replica);
  if (intended === null || !intended[2]!.includes("#authority:")) return "legacy";
  const exact = /^replica:treehouse:(space|thread):([A-Za-z0-9_-]{43})#authority:bounded-continuation-v1#root:([A-Za-z0-9_-]{43})$/.exec(replica);
  if (exact === null || !canonicalBase64UrlDigest(exact[2]) ||
    !canonicalBase64UrlDigest(exact[3]) || replicaRootCommitment(replica) !== exact[3]) return "unsupported";
  return exact[1] as "space" | "thread";
}

interface ContinuationPin { opId: string; profile: ContinuationProfile }
interface ContinuationContext {
  family: ContinuationFamily;
  pins: ContinuationPin[];
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>;
  beacons: readonly EffectiveBeaconEvidence[];
}

function continuationContext(replica: string | undefined, ordered: readonly Op[],
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>, root: AuthorityRootEvidence | null,
  beacons: readonly EffectiveBeaconEvidence[]): ContinuationContext {
  const family = continuationFamily(replica);
  const pins: ContinuationPin[] = [];
  for (const op of ordered) {
    const evidence = op.authority;
    if (op.kind !== "authority" || evidence?.type !== "genesis") continue;
    const d = evidence.delegation;
    const record = delegations.get(d.id);
    const profile = normalizeContinuationProfile(evidence.continuationProfile);
    if (profile !== null && family === profile.kind && record?.validation.valid &&
      record.introductionOpIds.includes(op.id) && op.authorPubkey === root?.pubkey &&
      d.issuer === root?.pubkey && d.audience === root?.pubkey && d.parentId === null &&
      d.expiresEpoch === undefined && !d.live && d.ops.length === 0 && d.roles.length === 0) {
      pins.push({opId: op.id, profile});
    }
  }
  return {family, pins, delegations, beacons};
}

/** An op's causal past, asked only for membership. */
type Past = Pick<Set<string>, "has">;

function continuationPin(ctx: ContinuationContext, visible: Past): ContinuationPin | undefined {
  return [...ctx.pins].reverse().find((pin) => visible.has(pin.opId));
}

type ContinuationClaimResult = {ok: true; claim: ContinuationClaim; profile: ContinuationProfile} |
  {ok: false; reason: string};

function continuationExpectedClaim(op: Op, role: string, d: AuthorityDelegationEvidence,
  acquires: readonly HonoredAcquire[], ctx: ContinuationContext, visible: Past,
  byId: ReadonlyMap<string, Op>): ContinuationClaimResult {
  const pin = continuationPin(ctx, visible);
  if (pin === undefined) return {ok: false, reason: "continuation_not_configured"};
  const p = [...acquires].reverse().find((acquire) => visible.has(acquire.opId));
  const previousEvidence = p === undefined ? undefined : byId.get(p.opId)?.authority;
  const previous = previousEvidence !== undefined && "delegation" in previousEvidence ? previousEvidence.delegation : undefined;
  if (p?.holderPubkey === undefined || previous === undefined || op.authorPubkey === undefined ||
    role !== pin.profile.role || ![p.holderPubkey, pin.profile.nominee].includes(op.authorPubkey) ||
    d.issuer !== op.authorPubkey || d.audience !== op.authorPubkey || !d.roles.includes(role) ||
    d.replica !== op.replica || !delegationSelfConsistent(d)) return {ok: false, reason: "unauthorized_continuation"};
  if (d.roles.length !== 1 || !subset(d.ops, previous.ops) || d.live || d.parentId !== null ||
    d.expiresEpoch === undefined) return {ok: false, reason: "continuation_scope_exceeded"};
  const beacons = ctx.beacons.filter((b) => visible.has(b.opId));
  let epoch = -1;
  for (const beacon of beacons) {
    // Exact high legacy epochs are retained evidence, outside this claim horizon.
    if (typeof beacon.epoch !== "number") return {ok: false, reason: "invalid_continuation_epoch"};
    epoch = Math.max(epoch, beacon.epoch);
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0) return {ok: false, reason: "invalid_continuation_epoch"};
  const claim: ContinuationClaim = {
    version: 1, product: "treehouse", kind: pin.profile.kind, replica: op.replica!, role: pin.profile.role,
    profileId: continuationProfileId(pin.profile)!, profileGenesis: pin.opId,
    holder: p.holderPubkey, holderEpoch: p.opId, successor: d.audience,
    delegationId: d.id, author: op.authorPubkey, deps: [...new Set(op.deps)].sort(), epoch,
    epochBasis: beacons.filter((b) => b.epoch === epoch).map((b) => b.opId).sort(),
  };
  return {ok: true, claim, profile: pin.profile};
}

function continuationLeaseReason(d: AuthorityDelegationEvidence, epoch: number, width: number): string | undefined {
  const upper = BigInt(epoch) + BigInt(width) - 1n;
  const maximum = upper > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : upper;
  return d.expiresEpoch !== undefined && Number.isSafeInteger(d.expiresEpoch) && d.expiresEpoch >= epoch &&
    BigInt(d.expiresEpoch) <= maximum ? undefined : "continuation_scope_exceeded";
}

function continuationRejectionReason(op: Op, evidence: Extract<AuthorityEvidence, {type: "succeed"}>,
  state: RoleState, ctx: ContinuationContext, byId: ReadonlyMap<string, Op>,
  ancCache: Map<string, Set<string>>): string | undefined {
  if (ctx.family === "unsupported") return "unsupported_authority_profile";
  if (ctx.family === "legacy") return "unauthorized_continuation";
  if (evidence.proof.mode !== "continuation") return "continuation_required";
  const cert = normalizeContinuationCertificate(evidence.proof.certificate);
  const expiry = evidence.delegation.expiresEpoch;
  if (cert === null || expiry !== undefined && (!Number.isSafeInteger(expiry) || expiry < 0)) return "malformed_term";
  const expected = continuationExpectedClaim(op, evidence.role, evidence.delegation, state.acquires,
    ctx, pastView(op.id, byId as Map<string, Op>, ancCache), byId);
  if (!expected.ok) return expected.reason;
  if (cert.claim.epoch !== expected.claim.epoch || JSON.stringify(cert.claim.epochBasis) !== JSON.stringify(expected.claim.epochBasis)) return "invalid_continuation_epoch";
  const leaseReason = continuationLeaseReason(evidence.delegation, expected.claim.epoch, expected.profile.maxLeaseEpochs);
  if (leaseReason !== undefined) return leaseReason;
  if (!verifyContinuationCertificate(cert, expected.claim, expected.profile)) return "invalid_continuation_certificate";
  return state.acquires.at(-1)?.opId === expected.claim.holderEpoch ? undefined : "stale_continuation";
}

/** Derive only from a complete operation set already authenticated by the carrier verifier. */
export function deriveContinuationReview(schema: ReplicaSchema, ops: Op[], replica: string, role: string,
  authorPubkey: string, deps: string[], delegation: AuthorityDelegationEvidence): ContinuationClaimResult {
  const family = continuationFamily(replica);
  if (family === "unsupported") return {ok: false, reason: "unsupported_authority_profile"};
  if (family === "legacy") return {ok: false, reason: "unauthorized_continuation"};
  const byId = index(ops);
  if (ops.some((op) => op.replica !== replica || op.deps.some((id) => !byId.has(id)))) return {ok: false, reason: "invalid_verified_history"};
  if (JSON.stringify([...frontier(ops)].sort()) !== JSON.stringify(deps)) return {ok: false, reason: "stale_verified_state"};
  const order = canonicalOrder(ops, byId);
  const included = new Set(order);
  const analysis = analyzeAuthority(schema, ops, included, order, byId, replica);
  const ctx = continuationContext(replica, order.map((id) => byId.get(id)!), analysis.security.delegations,
    analysis.security.root, analysis.security.validBeacons);
  const op: Op = {id: "", replica, author: delegation.issuerRealm, authorPubkey, deps,
    kind: "authority", field: role, mutation: "write", value: delegation.audienceRealm, hash: ""};
  const expected = continuationExpectedClaim(op, role, delegation, analysis.acquiresByRole.get(role) ?? [], ctx, included, byId);
  if (!expected.ok) return expected;
  const reason = continuationLeaseReason(delegation, expected.claim.epoch, expected.profile.maxLeaseEpochs);
  return reason === undefined ? expected : {ok: false, reason};
}

function authorityReplicaAnchor(
  ops: readonly Op[],
  expectedReplica: string | undefined,
): string | undefined {
  if (expectedReplica !== undefined) return expectedReplica;

  const replicas = new Set(ops.map((op) => op.replica));
  if (replicas.size === 0) return undefined;
  if (replicas.size === 1) return replicas.values().next().value;

  throw new Error("mixed outer replica evidence");
}

/** Derive a witnessed-succession review solely from a verified local operation set. */
export function deriveWitnessedSuccessionReview(
  schema: ReplicaSchema,
  ops: Op[],
  selector: WitnessedSuccessionReviewSelector,
  priorReview: WitnessedSuccessionReview | null,
): WitnessedSuccessionReviewResult {
  if (selector.role !== "clerk") return refusedReview("unsupported_role");
  if (
    selector.replica.length === 0 ||
    ops.some((op) => op.replica !== selector.replica)
  ) {
    return refusedReview("replica_mismatch");
  }

  const byId = index(ops);
  if (
    byId.size !== ops.length ||
    ops.some((op) => op.deps.some((dependency) => !byId.has(dependency)))
  ) {
    return refusedReview("authority_analysis_failed");
  }

  let analysis: AuthorityAnalysis;
  let orderedOps: Op[];
  try {
    const order = canonicalOrder(ops, byId);
    orderedOps = order.map((id) => byId.get(id)!);
    analysis = analyzeAuthority(
      schema,
      ops,
      new Set(order),
      order,
      byId,
      selector.replica,
    );
  } catch {
    return refusedReview("authority_analysis_failed");
  }

  const currentAcquire = analysis.acquiresByRole.get(selector.role)?.at(-1);
  if (
    currentAcquire?.holderPubkey === undefined ||
    canonicalBase64Bytes(currentAcquire.holderPubkey, 32) === null ||
    !canonicalBase64UrlDigest(currentAcquire.opId)
  ) {
    return refusedReview("no_current_holder");
  }

  const projection = analysis.recoveryPoliciesByRole.get(selector.role);
  if (projection === undefined) return refusedReview("recovery_policy_unavailable");

  const policy = normalizeWitnessedSuccessionPolicy(projection.policy);
  if (policy === null) return refusedReview("invalid_recovery_policy");
  const policyId = witnessedRecoveryPolicyId(policy.recovery);
  if (policyId === null) return refusedReview("invalid_recovery_policy");
  if (
    canonicalBase64Bytes(selector.witness, 32) === null ||
    !policy.recovery.witnesses.includes(selector.witness)
  ) {
    return refusedReview("witness_not_pinned");
  }

  const review: WitnessedSuccessionReview = {
    claim: {
      version: 1,
      replica: selector.replica,
      role: selector.role,
      holder: currentAcquire.holderPubkey,
      holderEpoch: currentAcquire.opId,
      successor: policy.successor,
      policyId,
    },
    policyGenesisOperationId: projection.genesisOperationId,
    witness: selector.witness,
    threshold: policy.recovery.threshold,
    verifiedFrontier: frontier(orderedOps),
  };

  if (priorReview !== null && !sameWitnessedSuccessionReview(priorReview, review)) {
    return refusedReview("stale_verified_state");
  }
  return { ok: true, review };
}

function normalizeWitnessedSuccessionPolicy(
  policy: WitnessedSuccessionPolicyEvidence,
): WitnessedSuccessionPolicyEvidence | null {
  const candidate = policy as unknown;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !exactKeys(candidate, ["mode", "successorRealm", "successor", "recovery"])
  ) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  const recoveryCandidate = record.recovery;
  if (
    record.mode !== "witnessed" ||
    typeof record.successorRealm !== "string" ||
    canonicalBase64Bytes(record.successor, 32) === null ||
    typeof recoveryCandidate !== "object" ||
    recoveryCandidate === null
  ) {
    return null;
  }
  const recovery = normalizeWitnessedRecoveryPolicy(
    recoveryCandidate as WitnessedRecoveryPolicyEvidence,
  );
  return recovery === null
    ? null
    : {
        mode: "witnessed",
        successorRealm: record.successorRealm,
        successor: record.successor as string,
        recovery,
      };
}

function sameWitnessedSuccessionReview(
  left: WitnessedSuccessionReview,
  right: WitnessedSuccessionReview,
): boolean {
  return (
    claimBindingMatches(left.claim, right.claim) &&
    left.claim.policyId === right.claim.policyId &&
    left.policyGenesisOperationId === right.policyGenesisOperationId &&
    left.witness === right.witness &&
    left.threshold === right.threshold &&
    left.verifiedFrontier.length === right.verifiedFrontier.length &&
    left.verifiedFrontier.every((id, index) => id === right.verifiedFrontier[index])
  );
}

function refusedReview(
  reason: WitnessedSuccessionReviewRefusal,
): WitnessedSuccessionReviewResult {
  return { ok: false, reason };
}

function honoredAcquire(
  op: Op,
  evidence: Exclude<
    AuthorityEvidence,
    { type: "heartbeat" } | { type: "revoke" } | { type: "beacon" }
  >,
  holder: string,
): HonoredAcquire {
  const acquire: HonoredAcquire = {
    opId: op.id,
    holder,
    holderPubkey: evidence.delegation.audience,
  };

  if (evidence.type === "genesis") acquire.atTick = 0n;
  if (evidence.type === "transfer") acquire.atTick = tickBigInt(evidence.atTick);
  if (evidence.type === "succeed" && evidence.proof.mode === "legacy") {
    acquire.atTick = tickBigInt(evidence.proof.atTick);
  }
  if (evidence.type === "succeed" && evidence.proof.mode === "continuation" && evidence.proof.certificate !== null) {
    acquire.atTick = BigInt(evidence.proof.certificate.claim.epoch);
  }

  return acquire;
}

/**
 * Whether a key is the one that signed `op`. Two keys may carry one realm name, so names are
 * compared only where an op or the evidence holds no key. Evidence whose bytes are no key is nobody's.
 */
export function isAuthor(op: Op, pubkey: string | undefined, realm: string): boolean {
  if (pubkey !== undefined && canonicalBase64Bytes(pubkey, 32) === null) return false;
  return pubkey === undefined || op.authorPubkey === undefined ? realm === op.author : pubkey === op.authorPubkey;
}

/** Whether `op`'s author is the holder an acquire seated. */
export function isHolder(op: Op, acquire: HonoredAcquire | undefined): boolean {
  return acquire !== undefined && isAuthor(op, acquire.holderPubkey, acquire.holder);
}

function authorityRoleWrite(schema: ReplicaSchema, op: Op): boolean {
  return op.kind === "authority" && op.mutation === "write" && declaresRole(schema, op.field);
}

function authorityWriteHonored(
  op: Op,
  evidence: AuthorityEvidence,
  state: RoleState,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  policies: ReadonlyMap<string, SuccessionPolicyEvidence>,
  honoredSuccessionIntroductions: ReadonlyMap<string, readonly string[]>,
  byId: ReadonlyMap<string, Op>,
  revocation: AuthoritySecurityProjection,
  revocationAncestors: Map<string, Set<string>>,
): boolean {
  if (
    evidence.type === "heartbeat" ||
    evidence.type === "revoke" ||
    evidence.type === "beacon"
  ) {
    return false;
  }

  const delegation = evidence.delegation;
  const validForEvent =
    validDelegation(delegation, delegations) ||
    (evidence.type === "transfer" &&
      candidateDelegationActivated(
        delegation,
        delegations,
        honoredSuccessionIntroductions,
        pastView(op.id, byId as Map<string, Op>, revocationAncestors),
        op.field,
        byId,
      )) ||
    (evidence.type === "succeed" &&
      successionCandidate(delegation, delegations));
  if (
    delegation.audienceRealm !== op.value ||
    !delegation.roles.includes(op.field) ||
    !validForEvent
  ) {
    return false;
  }

  if (evidence.type === "genesis") {
    return (
      delegation.parentId === null &&
      delegation.issuer === delegation.audience &&
      isAuthor(op, delegation.audience, delegation.audienceRealm) &&
      op.replica !== undefined &&
      replicaRootMatches(op.replica, delegation.audience)
    );
  }

  if (evidence.type === "transfer" && evidence.role === op.field) {
    const visible = pastView(op.id, byId as Map<string, Op>, revocationAncestors);
    const predecessor = [...state.acquires]
      .reverse()
      .find((acquire) => visible.has(acquire.opId));

    return (
      isAuthor(op, delegation.issuer, delegation.issuerRealm) &&
      !revokedAsOf(op, delegation.id, byId as Map<string, Op>, revocation, revocationAncestors) &&
      isHolder(op, predecessor) &&
      isHolder(op, state.acquires.at(-1)) &&
      (continuationFamily(op.replica) === "legacy" || predecessor?.opId === state.acquires.at(-1)?.opId)
    );
  }

  if (evidence.type === "succeed" && evidence.role === op.field) {
    return (
      successionRejectionReason(op, evidence, state, delegations, policies, byId,
        revocation, revocationAncestors) === undefined
    );
  }

  throw new Error(`unsupported authority event ${evidence.type} for ${op.id}`);
}

function authorityWriteRejectionReason(
  op: Op,
  evidence: AuthorityEvidence,
  state: RoleState,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  policies: ReadonlyMap<string, SuccessionPolicyEvidence>,
  honoredSuccessionIntroductions: ReadonlyMap<string, readonly string[]>,
  byId: ReadonlyMap<string, Op>,
  revocation: AuthoritySecurityProjection,
  revocationAncestors: Map<string, Set<string>>,
): string | undefined {
  if (
    evidence.type === "heartbeat" ||
    evidence.type === "revoke" ||
    evidence.type === "beacon"
  ) {
    return undefined;
  }

  const delegation = evidence.delegation;

  if (evidence.type === "genesis") {
    if (
      delegation.parentId !== null &&
      validDelegation(delegation, delegations)
    ) {
      return "invalid_genesis";
    }
    if (
      delegation.audienceRealm === op.value &&
      delegation.roles.includes(op.field) &&
      validDelegation(delegation, delegations) &&
      !isAuthor(op, delegation.audience, delegation.audienceRealm)
    ) {
      return "unauthorized_genesis";
    }
    return undefined;
  }

  if (evidence.type !== "transfer" || evidence.role !== op.field) {
    return evidence.type === "succeed"
      ? successionRejectionReason(op, evidence, state, delegations, policies, byId,
        revocation, revocationAncestors)
      : undefined;
  }

  if (
    delegation.audienceRealm !== op.value ||
    !delegation.roles.includes(op.field) ||
    (!validDelegation(delegation, delegations) &&
      !candidateDelegationActivated(
        delegation,
        delegations,
        honoredSuccessionIntroductions,
        pastView(op.id, byId as Map<string, Op>, revocationAncestors),
        op.field,
        byId,
      )) ||
    !isAuthor(op, delegation.issuer, delegation.issuerRealm)
  ) {
    return "invalid_transfer";
  }

  // Structural validity, then revocation, then the holder checks (Elixir decide_transfer).
  if (revokedAsOf(op, delegation.id, byId as Map<string, Op>, revocation, revocationAncestors)) {
    return "revoked_capability";
  }

  const visible = pastView(op.id, byId as Map<string, Op>, revocationAncestors);
  const holderAtDeps = [...state.acquires]
    .reverse()
    .find((acquire) => visible.has(acquire.opId));

  if (!isHolder(op, holderAtDeps)) return "transfer_not_holder";
  if (!isHolder(op, state.acquires.at(-1))) return "double_transfer";
  if (continuationFamily(op.replica) !== "legacy" &&
    [...state.acquires].reverse().find((a) => visible.has(a.opId))?.opId !== state.acquires.at(-1)?.opId) return "double_transfer";
  return undefined;
}

function successionRejectionReason(
  op: Op,
  evidence: Extract<AuthorityEvidence, { type: "succeed" }>,
  state: RoleState,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  policies: ReadonlyMap<string, SuccessionPolicyEvidence>,
  byId: ReadonlyMap<string, Op>,
  revocation: AuthoritySecurityProjection,
  revocationAncestors: Map<string, Set<string>>,
): string | undefined {
  const delegation = evidence.delegation;
  if (
    evidence.role !== op.field ||
    delegation.audienceRealm !== op.value ||
    !delegation.roles.includes(op.field) ||
    (!validDelegation(delegation, delegations) &&
      !successionCandidate(delegation, delegations)) ||
    !isAuthor(op, delegation.issuer, delegation.issuerRealm) ||
    !isAuthor(op, delegation.audience, delegation.audienceRealm)
  ) {
    return "invalid_succession";
  }

  if (revokedAsOf(op, delegation.id, byId as Map<string, Op>, revocation, revocationAncestors)) {
    return "revoked_capability";
  }

  const policy = policies.get(op.field);
  if (
    policy === undefined ||
    (policy.mode === "invalid" && policy.shape === "successorless") ||
    !isAuthor(op, policy.successor, policy.successorRealm)
  ) {
    return "unauthorized_succession";
  }
  // Elixir `decide_succeed/9`: a policy carrying both arms refuses every proof shape.
  if (policy.mode === "invalid" && policy.shape === "conflicting") {
    return "invalid_recovery_policy";
  }

  const visible = pastView(op.id, byId as Map<string, Op>, revocationAncestors);
  if (evidence.proof.mode === "legacy") {
    if (policy.mode === "invalid" && policy.shape === "unarmed") return "invalid_succession";
    if (policy.mode === "invalid" && policy.shape === "malformed_recovery") {
      return "invalid_recovery_policy";
    }
    if (policy.mode === "witnessed" && witnessedRecoveryPolicyId(policy.recovery) === null) {
      return "invalid_recovery_policy";
    }
    // The claim must have seen the acquire that currently holds the timeline (Elixir's
    // dormant arm): acquires are compared, not holder keys, so a round trip or a
    // self-transfer the claim never saw also rejects. Checked before the tick threshold,
    // so it also precedes reading a malformed `dormant_ticks` (Elixir's clause matches it).
    const visibleAcquire = [...state.acquires]
      .reverse()
      .find((acquire) => visible.has(acquire.opId));
    const staleClaim = visibleAcquire?.opId !== state.acquires.at(-1)?.opId;
    if (policy.mode === "invalid" && policy.shape === "malformed_dormant") {
      return staleClaim ? "double_transfer" : "invalid_succession";
    }
    if (policy.mode !== "legacy") return "recovery_certificate_required";
    if (staleClaim) return "double_transfer";
    // Exact at any size: the sum may pass 2^64-1, which no claim can then reach.
    let lastActive = 0n;
    for (const { opId, atTick } of [...state.acquires, ...state.heartbeats]) {
      if (atTick !== undefined && atTick > lastActive && visible.has(opId)) lastActive = atTick;
    }

    return tickBigInt(evidence.proof.atTick) < lastActive + tickBigInt(policy.dormantTicks)
      ? "premature_succession"
      : undefined;
  }

  if (evidence.proof.mode !== "witnessed") return "invalid_succession";
  // Elixir's witnessed clause matches any `recovery` key, so a malformed arm reaches the
  // holder checks and then fails claim construction as `invalid_recovery_policy`.
  const malformedRecovery = policy.mode === "invalid" && policy.shape === "malformed_recovery";
  if (policy.mode !== "witnessed" && !malformedRecovery) {
    return "witnessed_recovery_not_configured";
  }
  if (op.replica === undefined) return "recovery_claim_mismatch";

  const holderAcquire = [...state.acquires]
    .reverse()
    .find((acquire) => visible.has(acquire.opId));
  const successor = canonicalBase64Bytes(delegation.audience, 32);
  const policySuccessor = canonicalBase64Bytes(policy.successor, 32);
  if (
    holderAcquire?.holderPubkey === undefined ||
    state.acquires.at(-1)?.holderPubkey !== holderAcquire.holderPubkey ||
    successor === null ||
    policySuccessor === null ||
    !equalBytes(policySuccessor, successor)
  ) {
    return "recovery_claim_mismatch";
  }

  if (policy.mode !== "witnessed") return "invalid_recovery_policy";
  const policyId = witnessedRecoveryPolicyId(policy.recovery);
  if (policyId === null) return "invalid_recovery_policy";
  const expectedClaim: WitnessedSuccessionClaimEvidence = {
    version: 1,
    replica: op.replica,
    role: evidence.role,
    holder: holderAcquire.holderPubkey,
    holderEpoch: holderAcquire.opId,
    successor: delegation.audience,
    policyId,
  };
  const verification = verifyWitnessedSuccessionCertificate(
    evidence.proof.certificate,
    expectedClaim,
    policy.recovery,
  );
  return verification.valid ? undefined : verification.reason;
}

export type WitnessedSuccessionVerificationReason =
  | "invalid_recovery_policy"
  | "malformed_recovery_certificate"
  | "unsupported_recovery_version"
  | "recovery_claim_mismatch"
  | "recovery_policy_mismatch"
  | "unknown_recovery_witness"
  | "duplicate_recovery_witness"
  | "noncanonical_recovery_signatures"
  | "invalid_recovery_signature"
  | "insufficient_recovery_witnesses";

export type WitnessedSuccessionVerification =
  | { valid: true }
  | { valid: false; reason: WitnessedSuccessionVerificationReason };

export function assembleWitnessedSuccessionArtifact(
  claim: WitnessedSuccessionClaimEvidence,
  signature: WitnessedSuccessionSignatureEvidence,
): WitnessedSuccessionArtifactEvidence {
  if (!validWitnessedSuccessionArtifactInput(claim, signature)) {
    throw new Error("malformed witnessed succession artifact input");
  }

  const orderedClaim: WitnessedSuccessionClaimEvidence = {
    version: claim.version,
    replica: claim.replica,
    role: claim.role,
    holder: claim.holder,
    holderEpoch: claim.holderEpoch,
    successor: claim.successor,
    policyId: claim.policyId,
  };

  return {
    v: 1,
    artifactId: bytesToBase64Url(
      sha256(canonicalBytesForWitnessedSuccessionArtifactId(orderedClaim, signature.witness)),
    ),
    claim: orderedClaim,
    witness: signature.witness,
    signature: signature.signature,
  };
}

export function exportWitnessedSuccessionArtifactJson(
  artifact: WitnessedSuccessionArtifactEvidence,
): string {
  return JSON.stringify({
    v: artifact.v,
    artifactId: artifact.artifactId,
    claim: {
      version: artifact.claim.version,
      replica: artifact.claim.replica,
      role: artifact.claim.role,
      holder: artifact.claim.holder,
      holderEpoch: artifact.claim.holderEpoch,
      successor: artifact.claim.successor,
      policyId: artifact.claim.policyId,
    },
    witness: artifact.witness,
    signature: artifact.signature,
  });
}

function validWitnessedSuccessionArtifactInput(
  claim: WitnessedSuccessionClaimEvidence,
  signature: WitnessedSuccessionSignatureEvidence,
): boolean {
  return (
    typeof claim === "object" &&
    claim !== null &&
    exactKeys(claim, [
      "version",
      "replica",
      "role",
      "holder",
      "holderEpoch",
      "successor",
      "policyId",
    ]) &&
    claim.version === 1 &&
    typeof claim.replica === "string" &&
    claim.replica.length > 0 &&
    claim.role === "clerk" &&
    canonicalBase64Bytes(claim.holder, 32) !== null &&
    canonicalBase64UrlDigest(claim.holderEpoch) &&
    canonicalBase64Bytes(claim.successor, 32) !== null &&
    canonicalBase64UrlDigest(claim.policyId) &&
    typeof signature === "object" &&
    signature !== null &&
    exactKeys(signature, ["witness", "signature"]) &&
    canonicalBase64Bytes(signature.witness, 32) !== null &&
    canonicalBase64Bytes(signature.signature, 64) !== null
  );
}

export function witnessedRecoveryPolicyId(
  policy: WitnessedRecoveryPolicyEvidence,
): string | null {
  const normalized = normalizeWitnessedRecoveryPolicy(policy);
  if (normalized === null) return null;
  return bytesToBase64Url(sha256(canonicalBytesForWitnessedRecoveryPolicy(normalized)));
}

export function verifyWitnessedSuccessionCertificate(
  certificate: WitnessedSuccessionCertificateEvidence | null,
  expectedClaim: WitnessedSuccessionClaimEvidence,
  policy: WitnessedRecoveryPolicyEvidence,
): WitnessedSuccessionVerification {
  const normalized = normalizeWitnessedRecoveryPolicy(policy);
  if (normalized === null) return invalidWitnessed("invalid_recovery_policy");
  if (!validCertificateShape(certificate)) {
    return invalidWitnessed("malformed_recovery_certificate");
  }
  if (certificate.claim.version !== 1) {
    return invalidWitnessed("unsupported_recovery_version");
  }
  if (!claimBindingMatches(certificate.claim, expectedClaim)) {
    return invalidWitnessed("recovery_claim_mismatch");
  }
  if (certificate.claim.policyId !== expectedClaim.policyId) {
    return invalidWitnessed("recovery_policy_mismatch");
  }

  const allowed = new Set(normalized.witnesses);
  if (!certificate.signatures.every((entry) => allowed.has(entry.witness))) {
    return invalidWitnessed("unknown_recovery_witness");
  }

  const witnessIds = certificate.signatures.map((entry) => entry.witness);
  if (new Set(witnessIds).size !== witnessIds.length) {
    return invalidWitnessed("duplicate_recovery_witness");
  }
  if (!certificate.signatures.every((entry, index, entries) =>
    index === 0 || compareBase64Evidence(entries[index - 1]!.witness, entry.witness) < 0
  )) {
    return invalidWitnessed("noncanonical_recovery_signatures");
  }

  const payload = canonicalBytesForWitnessedSuccessionClaim(certificate.claim);
  try {
    if (!certificate.signatures.every((entry) =>
      verifyEd25519(
        canonicalBase64Bytes(entry.signature)!,
        payload,
        canonicalBase64Bytes(entry.witness, 32)!,
      )
    )) {
      return invalidWitnessed("invalid_recovery_signature");
    }
  } catch {
    return invalidWitnessed("invalid_recovery_signature");
  }

  return certificate.signatures.length >= normalized.threshold
    ? { valid: true }
    : invalidWitnessed("insufficient_recovery_witnesses");
}

function normalizeWitnessedRecoveryPolicy(
  policy: WitnessedRecoveryPolicyEvidence,
): WitnessedRecoveryPolicyEvidence | null {
  const witnessEntries = Array.isArray(policy.witnesses)
    ? policy.witnesses.map((witness) => ({ witness, bytes: canonicalBase64Bytes(witness, 32) }))
    : [];

  if (
    !exactKeys(policy, ["mode", "version", "witnesses", "threshold"]) ||
    policy.mode !== "witnessed" ||
    policy.version !== 1 ||
    !Array.isArray(policy.witnesses) ||
    !Number.isSafeInteger(policy.threshold) ||
    policy.threshold < 1 ||
    policy.threshold > policy.witnesses.length ||
    witnessEntries.some((entry) => entry.bytes === null)
  ) {
    return null;
  }

  const witnessIds = witnessEntries.map((entry) => entry.witness);
  if (new Set(witnessIds).size !== witnessIds.length) return null;

  return {
    mode: "witnessed",
    version: 1,
    witnesses: witnessEntries
      .sort((left, right) => compareBytes(left.bytes!, right.bytes!))
      .map((entry) => entry.witness),
    threshold: policy.threshold,
  };
}

function validCertificateShape(
  certificate: WitnessedSuccessionCertificateEvidence | null,
): certificate is WitnessedSuccessionCertificateEvidence {
  return (
    certificate !== null &&
    exactKeys(certificate, ["claim", "signatures"]) &&
    validClaimShape(certificate.claim) &&
    Array.isArray(certificate.signatures) &&
    certificate.signatures.every((entry) =>
      exactKeys(entry, ["witness", "signature"]) &&
      canonicalBase64Bytes(entry.witness, 32) !== null &&
      canonicalBase64Bytes(entry.signature) !== null
    )
  );
}

function validClaimShape(claim: WitnessedSuccessionClaimEvidence): boolean {
  return (
    exactKeys(claim, [
      "version",
      "replica",
      "role",
      "holder",
      "holderEpoch",
      "successor",
      "policyId",
    ]) &&
    Number.isSafeInteger(claim.version) &&
    claim.version >= 0 &&
    typeof claim.replica === "string" &&
    typeof claim.role === "string" &&
    canonicalBase64Bytes(claim.holder, 32) !== null &&
    typeof claim.holderEpoch === "string" &&
    canonicalBase64Bytes(claim.successor, 32) !== null &&
    typeof claim.policyId === "string"
  );
}

function claimBindingMatches(
  claim: WitnessedSuccessionClaimEvidence,
  expected: WitnessedSuccessionClaimEvidence,
): boolean {
  return (
    claim.version === expected.version &&
    claim.replica === expected.replica &&
    claim.role === expected.role &&
    claim.holder === expected.holder &&
    claim.holderEpoch === expected.holderEpoch &&
    claim.successor === expected.successor
  );
}

function invalidWitnessed(
  reason: WitnessedSuccessionVerificationReason,
): WitnessedSuccessionVerification {
  return { valid: false, reason };
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

function compareBase64Evidence(left: string, right: string): number {
  return compareBytes(canonicalBase64Bytes(left)!, canonicalBase64Bytes(right)!);
}

/** Succession policies are conferred only by a genesis whose delegation is valid. */
function collectPolicies(
  ops: readonly Op[],
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
): {
  policies: Map<string, SuccessionPolicyEvidence>;
  recoveryPoliciesByRole: Map<string, RecoveryPolicyProjection>;
} {
  const policies = new Map<string, SuccessionPolicyEvidence>();
  const recoveryPoliciesByRole = new Map<string, RecoveryPolicyProjection>();

  for (const op of ops) {
    const evidence = op.authority;
    if (
      op.kind !== "authority" ||
      evidence?.type !== "genesis" ||
      evidence.policies === undefined
    ) {
      continue;
    }
    if (
      !validDelegation(evidence.delegation, delegations) ||
      evidence.delegation.parentId !== null ||
      op.replica === undefined ||
      !replicaRootMatches(op.replica, evidence.delegation.audience) ||
      !isAuthor(op, evidence.delegation.audience, evidence.delegation.audienceRealm)
    ) {
      continue;
    }
    for (const [role, policy] of Object.entries(evidence.policies)) {
      policies.set(role, policy);
      if (policy.mode === "witnessed") {
        recoveryPoliciesByRole.set(role, {
          policy,
          genesisOperationId: op.id,
        });
      } else {
        recoveryPoliciesByRole.delete(role);
      }
    }
  }

  return { policies, recoveryPoliciesByRole };
}

function collectDelegations(
  ops: readonly Op[],
): Map<string, CollectedDelegation> {
  const delegations = new Map<string, CollectedDelegation>();

  for (const op of ops) {
    const evidence = op.authority;
    if (
      op.kind !== "authority" ||
      evidence === undefined ||
      evidence.type === "heartbeat" ||
      evidence.type === "revoke" ||
      evidence.type === "beacon"
    ) {
      continue;
    }

    const delegation = evidence.delegation;
    const existing = delegations.get(delegation.id);

    if (!delegationSelfConsistent(delegation)) {
      const record =
        existing ??
        {
          delegation: null,
          introductionOpIds: [],
          invalidIntroductionReasons: new Map<string, string>(),
        };
      record.invalidIntroductionReasons.set(op.id, "bad_delegation_sig");
      delegations.set(delegation.id, record);
      continue;
    }

    if (existing === undefined) {
      delegations.set(delegation.id, {
        delegation,
        introductionOpIds: [op.id],
        invalidIntroductionReasons: new Map(),
      });
    } else if (existing.delegation === null) {
      existing.delegation = delegation;
      existing.introductionOpIds.push(op.id);
    } else {
      // Elixir collect_valid_delegation_intro/3: self-consistency binds the id to the
      // payload, so a second valid introduction can differ only in its signature. Keep the
      // first; nulling it let the issuer void a root revoke with a twin signature.
      existing.introductionOpIds.push(op.id);
    }
  }

  return delegations;
}

function validateDelegations(
  ops: readonly Op[],
  collected: ReadonlyMap<string, CollectedDelegation>,
  expectedReplica: string | undefined,
): Map<string, AuthorityDelegationRecord> {
  const genesisIds = new Set(
    ops.flatMap((op) =>
      op.kind === "authority" && op.authority?.type === "genesis"
        ? [op.authority.delegation.id]
        : [],
    ),
  );
  const successionIds = new Set(
    ops.flatMap((op) =>
      op.kind === "authority" && op.authority?.type === "succeed"
        ? [op.authority.delegation.id]
        : [],
    ),
  );
  // Replica-less Tier-A vectors predate the carrier contract. Only those
  // legacy callers may infer an anchor; paired carrier callers supply it.
  const outerReplica =
    expectedReplica ?? ops.find((op) => op.replica !== undefined)?.replica;
  const cache = new Map<string, DelegationValidation>();
  const delegations = new Map<string, AuthorityDelegationRecord>();

  for (const [id, record] of collected) {
    delegations.set(id, {
      delegation: record.delegation,
      introductionOpIds: [...record.introductionOpIds],
      invalidIntroductionReasons: new Map(record.invalidIntroductionReasons),
      validation: continuationFamily(outerReplica) === "unsupported" ?
        {valid: false, reason: "unsupported_authority_profile"} : delegationValidation(
        id,
        collected,
        genesisIds,
        successionIds,
        outerReplica,
        cache,
      ),
    });
  }

  return delegations;
}

/**
 * Judge a delegation from its root down, iteratively: collect the links up to the root, then judge
 * them in reverse. A content-addressed id cannot name itself, but a repeated one still ends the walk.
 */
function delegationValidation(
  id: string,
  delegations: ReadonlyMap<string, CollectedDelegation>,
  genesisIds: ReadonlySet<string>,
  successionIds: ReadonlySet<string>,
  outerReplica: string | undefined,
  cache: Map<string, DelegationValidation>,
): DelegationValidation {
  const below: { id: string; delegation: AuthorityDelegationEvidence; parent: AuthorityDelegationEvidence }[] = [];
  const walked = new Set<string>();
  let current = id;
  let validation: DelegationValidation | undefined;

  while (validation === undefined) {
    validation = cache.get(current);
    if (validation !== undefined) break;

    const delegation = delegations.get(current)?.delegation;
    if (delegation === undefined || delegation === null) {
      validation = { valid: false, reason: "bad_delegation_sig" };
    } else if (walked.has(current)) {
      validation = { valid: false, reason: "invalid_parent" };
    } else if (outerReplica !== undefined && delegation.replica !== outerReplica) {
      // A capability scoped to one replica is honored only on that replica's log.
      // Matches Elixir validate_delegation/cap_ok/verify_chain: replica mismatch
      // always rejects, including on legacy unbound log names.
      validation = { valid: false, reason: "wrong_replica" };
    } else if (delegation.parentId === null) {
      validation = rootDelegationValidation(delegation, genesisIds, successionIds, outerReplica);
      cache.set(current, validation);
    } else {
      const parent = delegations.get(delegation.parentId);
      if (parent === undefined || parent.delegation === null) {
        validation = { valid: false, reason: parent === undefined ? "missing_parent" : "invalid_parent" };
        cache.set(current, validation);
      } else {
        walked.add(current);
        below.push({ id: current, delegation, parent: parent.delegation });
        current = delegation.parentId;
      }
    }
  }

  for (const link of below.reverse()) {
    validation = childDelegationValidation(link.delegation, link.parent, validation);
    cache.set(link.id, validation);
  }
  return validation;
}

function rootDelegationValidation(
  delegation: AuthorityDelegationEvidence,
  genesisIds: ReadonlySet<string>,
  successionIds: ReadonlySet<string>,
  outerReplica: string | undefined,
): DelegationValidation {
  if (delegation.issuer !== delegation.audience) return { valid: false, reason: "nongenesis_root" };
  if (
    genesisIds.has(delegation.id) &&
    (outerReplica === undefined || replicaRootMatches(outerReplica, delegation.audience))
  ) {
    return { valid: true };
  }
  if (successionIds.has(delegation.id)) {
    return { valid: false, reason: "succession_candidate", successionRootId: delegation.id };
  }
  return { valid: false, reason: genesisIds.has(delegation.id) ? "impostor_genesis" : "unrooted_delegation" };
}

function childDelegationValidation(
  delegation: AuthorityDelegationEvidence,
  parent: AuthorityDelegationEvidence,
  parentValidation: DelegationValidation,
): DelegationValidation {
  if (!delegationAttenuates(delegation, parent)) return { valid: false, reason: "not_attenuated" };
  if (parentValidation.valid) return { valid: true };
  if (parentValidation.reason === "succession_candidate" && parentValidation.successionRootId !== undefined) {
    return { valid: false, reason: "succession_candidate", successionRootId: parentValidation.successionRootId };
  }
  return { valid: false, reason: "invalid_parent" };
}

function validDelegation(
  delegation: AuthorityDelegationEvidence,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
): boolean {
  const record = delegations.get(delegation.id);
  return (
    record !== undefined &&
    record.delegation !== null &&
    introducedWithValidSignature(delegation) &&
    delegationKey(record.delegation) === delegationKey(delegation) &&
    record.validation.valid
  );
}

function successionCandidate(
  delegation: AuthorityDelegationEvidence,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
): boolean {
  const record = delegations.get(delegation.id);
  return (
    record !== undefined &&
    record.delegation !== null &&
    introducedWithValidSignature(delegation) &&
    delegationKey(record.delegation) === delegationKey(delegation) &&
    !record.validation.valid &&
    record.validation.reason === "succession_candidate" &&
    record.validation.successionRootId === delegation.id
  );
}

function candidateDelegationActivated(
  delegation: AuthorityDelegationEvidence,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  honoredSuccessionIntroductions: ReadonlyMap<string, readonly string[]>,
  visible: Past,
  role: string,
  byId: ReadonlyMap<string, Op>,
): boolean {
  const record = delegations.get(delegation.id);
  if (
    record === undefined ||
    record.delegation === null ||
    !introducedWithValidSignature(delegation) ||
    delegationKey(record.delegation) !== delegationKey(delegation) ||
    record.validation.valid ||
    record.validation.reason !== "succession_candidate" ||
    record.validation.successionRootId === undefined
  ) {
    return false;
  }

  return (
    honoredSuccessionIntroductions.get(record.validation.successionRootId) ?? []
  ).some((opId) => visible.has(opId) && byId.get(opId)?.field === role);
}

function resolveRoot(
  ops: readonly Op[],
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
): AuthorityRootEvidence | null {
  for (const op of ops) {
    const evidence = op.authority;
    if (op.kind !== "authority" || evidence?.type !== "genesis") continue;
    if (!validDelegation(evidence.delegation, delegations)) continue;
    if (
      op.replica !== undefined &&
      !replicaRootMatches(op.replica, evidence.delegation.audience)
    ) {
      continue;
    }
    return {
      realm: evidence.delegation.audienceRealm,
      pubkey: evidence.delegation.audience,
    };
  }

  return null;
}

function collectRevokes(
  ops: readonly Op[],
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  root: AuthorityRootEvidence | null,
): {
  effectiveRevokes: EffectiveRevokeEvidence[];
  unauthorizedRevokes: Map<string, string>;
} {
  const effectiveRevokes: EffectiveRevokeEvidence[] = [];
  const unauthorizedRevokes = new Map<string, string>();

  for (const op of ops) {
    const evidence = op.authority;
    if (op.kind !== "authority" || evidence?.type !== "revoke") continue;
    const delegation = delegations.get(evidence.delegationId)?.delegation;
    const authorized =
      delegation !== undefined &&
      delegation !== null &&
      (isAuthor(op, delegation.issuer, delegation.issuerRealm) ||
        (root !== null && isAuthor(op, root.pubkey, root.realm)));

    if (authorized) {
      effectiveRevokes.push({
        opId: op.id,
        delegationId: evidence.delegationId,
      });
    } else {
      unauthorizedRevokes.set(op.id, "unauthorized_revoke");
    }
  }

  return { effectiveRevokes, unauthorizedRevokes };
}

/** Fixed portable logical-epoch horizon, independent of genesis policy. */
export const witnessedBeaconHorizon = Number.MAX_SAFE_INTEGER;
const beaconClaimTextEncoder = new TextEncoder();

function normalizeBeaconPolicy(
  policy: WitnessedBeaconPolicyEvidence | null | undefined,
): WitnessedBeaconPolicyEvidence | null {
  if (
    policy == null ||
    !exactKeys(policy, [
      "mode",
      "version",
      "witnesses",
      "threshold",
      "maxEpochStep",
    ]) ||
    policy.mode !== "witnessed" ||
    policy.version !== 1 ||
    !Array.isArray(policy.witnesses) ||
    policy.witnesses.some((key) => canonicalBase64Bytes(key, 32) === null) ||
    new Set(policy.witnesses).size !== policy.witnesses.length ||
    !Number.isSafeInteger(policy.threshold) ||
    policy.threshold < 1 ||
    policy.threshold > policy.witnesses.length ||
    !Number.isSafeInteger(policy.maxEpochStep) ||
    policy.maxEpochStep < 1 ||
    policy.maxEpochStep > 65_535
  )
    return null;
  return {
    ...policy,
    witnesses: [...policy.witnesses].sort(compareBase64Evidence),
  };
}

function verifyBeaconCertificate(
  certificate: WitnessedBeaconCertificateEvidence | null,
  expected: WitnessedBeaconClaimEvidence,
  policy: WitnessedBeaconPolicyEvidence,
): boolean {
  if (
    certificate === null ||
    !exactKeys(certificate, ["claim", "signatures"]) ||
    !exactKeys(certificate.claim, [
      "version",
      "replica",
      "epoch",
      "author",
      "deps",
    ]) ||
    certificate.claim.version !== expected.version ||
    certificate.claim.replica !== expected.replica ||
    certificate.claim.epoch !== expected.epoch ||
    certificate.claim.author !== expected.author ||
    !Array.isArray(certificate.claim.deps) ||
    certificate.claim.deps.length !== expected.deps.length ||
    certificate.claim.deps.some((id, index) => id !== expected.deps[index]) ||
    !Array.isArray(certificate.signatures)
  )
    return false;
  const signatures = certificate.signatures;
  if (
    signatures.length < policy.threshold ||
    !signatures.every(
      (entry) =>
        exactKeys(entry, ["witness", "signature"]) &&
        canonicalBase64Bytes(entry.witness, 32) !== null &&
        canonicalBase64Bytes(entry.signature, 64) !== null &&
        policy.witnesses.includes(entry.witness),
    ) ||
    !signatures.every(
      (entry, index) =>
        index === 0 ||
        compareBase64Evidence(signatures[index - 1]!.witness, entry.witness) <
          0,
    )
  )
    return false;
  try {
    const payload = canonicalBytesForWitnessedBeaconClaim(certificate.claim);
    return signatures.every((entry) =>
      verifyEd25519(
        canonicalBase64Bytes(entry.signature, 64)!,
        payload,
        canonicalBase64Bytes(entry.witness, 32)!,
      ),
    );
  } catch {
    return false;
  }
}

// Plan 149: beacons in topo order — valid iff root-authored with an integer
// epoch strictly greater than every valid beacon epoch in the op's causal
// ancestry; violators quarantine (:unauthorized_beacon / :stale_beacon) and
// confer no lapse. Mirrors Lattice.Authority.collect_beacons/3.
function collectBeacons(
  visible: readonly Op[],
  byId: Map<string, Op>,
  root: AuthorityRootEvidence | null,
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  ancCache = new Map<string, Set<string>>(),
): {
  validBeacons: EffectiveBeaconEvidence[];
  invalidBeacons: Map<string, string>;
} {
  const validBeacons: EffectiveBeaconEvidence[] = [];
  const invalidBeacons = new Map<string, string>();

  for (const op of visible) {
    const evidence = op.authority;
    if (op.kind !== "authority" || evidence?.type !== "beacon") continue;

    const anc = pastView(op.id, byId, ancCache);
    let priorMax = -1n;
    for (const beacon of validBeacons) {
      const epoch = BigInt(beacon.epoch);
      if (anc.has(beacon.opId) && epoch > priorMax) priorMax = epoch;
    }

    if (evidence.certificate !== undefined) {
      let policy: WitnessedBeaconPolicyEvidence | null = null;
      for (const source of visible) {
        const genesis = source.authority;
        if (
          !anc.has(source.id) ||
          source.kind !== "authority" ||
          genesis?.type !== "genesis" ||
          !validDelegation(genesis.delegation, delegations) ||
          genesis.delegation.parentId !== null ||
          !delegations
            .get(genesis.delegation.id)
            ?.introductionOpIds.includes(source.id) ||
          !isAuthor(source, genesis.delegation.audience, genesis.delegation.audienceRealm) ||
          genesis.delegation.audience !== root?.pubkey
        )
          continue;
        const candidate = normalizeBeaconPolicy(genesis.beaconPolicy);
        if (candidate !== null) policy = candidate;
      }
      // The claim names the key that signed the op; a saved op without one has the evidence's copy.
      const author = op.authorPubkey ?? evidence.authorPubkey;
      const expected = {
        version: 1,
        replica: op.replica ?? "",
        epoch: typeof evidence.epoch === "number" ? evidence.epoch : -1,
        author: author ?? "",
        deps: [...new Set(op.deps)].sort((left, right) => compareBytes(
          beaconClaimTextEncoder.encode(left), beaconClaimTextEncoder.encode(right),
        )),
      };
      if (
        policy === null ||
        author === undefined ||
        (author !== root?.pubkey && !policy.witnesses.includes(author)) ||
        !verifyBeaconCertificate(evidence.certificate, expected, policy)
      ) {
        invalidBeacons.set(op.id, "unauthorized_beacon");
      } else if (
        typeof evidence.epoch !== "number" ||
        !Number.isSafeInteger(evidence.epoch) ||
        evidence.epoch < 0 ||
        BigInt(evidence.epoch) <= priorMax
      ) {
        invalidBeacons.set(op.id, "stale_beacon");
      } else if (
        evidence.epoch > witnessedBeaconHorizon ||
        BigInt(evidence.epoch) > priorMax + BigInt(policy.maxEpochStep)
      ) {
        invalidBeacons.set(op.id, "unauthorized_beacon");
      } else {
        validBeacons.push({ opId: op.id, epoch: evidence.epoch });
      }
    } else if (root === null || !isAuthor(op, root.pubkey, root.realm)) {
      invalidBeacons.set(op.id, "unauthorized_beacon");
    } else if (
      evidence.epoch === null ||
      exactLegacyBeaconEpoch(evidence.epoch) === null ||
      exactLegacyBeaconEpoch(evidence.epoch)! <= priorMax
    ) {
      invalidBeacons.set(op.id, "stale_beacon");
    } else {
      validBeacons.push({ opId: op.id, epoch: evidence.epoch });
    }
  }

  return { validBeacons, invalidBeacons };
}

function exactLegacyBeaconEpoch(epoch: number | string): bigint | null {
  if (typeof epoch === "number") return Number.isSafeInteger(epoch) && epoch >= 0 ? BigInt(epoch) : null;
  if (!/^(0|[1-9][0-9]*)$/.test(epoch)) return null;
  const exact = BigInt(epoch);
  return exact > BigInt(Number.MAX_SAFE_INTEGER) && exact <= 18_446_744_073_709_551_615n ? exact : null;
}

function delegationQuarantineReasons(
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
): Map<string, string> {
  const reasons = new Map<string, string>();

  for (const record of delegations.values()) {
    for (const [opId, reason] of record.invalidIntroductionReasons) {
      reasons.set(opId, reason);
    }
    if (
      !record.validation.valid &&
      record.validation.reason !== "succession_candidate" &&
      record.delegation !== null
    ) {
      for (const opId of record.introductionOpIds) {
        reasons.set(opId, record.validation.reason);
      }
    }
  }

  return reasons;
}

function collectInvalidGenesisReasons(
  ops: readonly Op[],
  delegations: ReadonlyMap<string, AuthorityDelegationRecord>,
  reasons: Map<string, string>,
): void {
  for (const op of ops) {
    const evidence = op.authority;
    if (op.kind !== "authority" || evidence?.type !== "genesis") continue;
    const record = delegations.get(evidence.delegation.id);
    if (
      record === undefined ||
      record.delegation === null ||
      !introducedWithValidSignature(evidence.delegation) ||
      delegationKey(record.delegation) !== delegationKey(evidence.delegation) ||
      record.invalidIntroductionReasons.has(op.id)
    ) {
      continue;
    }

    if (evidence.delegation.parentId !== null) {
      reasons.set(op.id, "invalid_genesis");
    } else if (
      successionCandidate(evidence.delegation, delegations) &&
      op.replica !== undefined &&
      !replicaRootMatches(op.replica, evidence.delegation.audience)
    ) {
      reasons.set(op.id, "impostor_genesis");
    }
  }
}

function delegationAttenuates(
  child: AuthorityDelegationEvidence,
  parent: AuthorityDelegationEvidence,
): boolean {
  return (
    child.parentId === parent.id &&
    child.issuer === parent.audience &&
    child.replica === parent.replica &&
    subset(child.ops, parent.ops) &&
    subset(child.roles, parent.roles) &&
    (!child.live || parent.live) &&
    expiryWithin(child, parent)
  );
}

// Plan 149: undefined = unbounded. An unbounded parent accepts anything; a
// leased parent accepts only a child leased at or before its own expiry —
// otherwise delegation launders the lease away.
function expiryWithin(
  child: AuthorityDelegationEvidence,
  parent: AuthorityDelegationEvidence,
): boolean {
  if (parent.expiresEpoch === undefined) return true;
  if (child.expiresEpoch === undefined) return false;
  return child.expiresEpoch <= parent.expiresEpoch;
}

function delegationSelfConsistent(delegation: AuthorityDelegationEvidence): boolean {
  if (delegation.sig === undefined) return false;

  return carrierDelegationSelfConsistent({
    id: delegation.id,
    replica: delegation.replica,
    issuer: delegation.issuer,
    audience: delegation.audience,
    parent_id: delegation.parentId,
    ops: delegation.ops,
    roles: delegation.roles,
    live: delegation.live,
    sig: delegation.sig,
    ...(delegation.expiresEpoch === undefined ? {} : { expires_epoch: delegation.expiresEpoch }),
  });
}

function subset(child: readonly string[], parent: readonly string[]): boolean {
  const parentSet = new Set(parent);
  return child.every((value) => parentSet.has(value));
}

function replicaRootMatches(replica: string, audience: string): boolean {
  const commitment = replicaRootCommitment(replica);
  if (commitment === null) return true;
  if (commitment === false) return false;
  const audienceBytes = canonicalBase64Bytes(audience, 32);
  return audienceBytes !== null && bytesToBase64Url(sha256(audienceBytes)) === commitment;
}

function replicaRootCommitment(replica: string): string | null | false {
  const marker = "#root:";
  const offset = replica.indexOf(marker);
  if (offset === -1) return null;

  const commitment = replica.slice(offset + marker.length);
  return /^[A-Za-z0-9_-]{43}$/.test(commitment) ? commitment : false;
}

function canonicalBase64UrlDigest(value: unknown): boolean {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=";
  const decoded = canonicalBase64Bytes(padded, 32);
  return decoded !== null && bytesToBase64Url(decoded) === value;
}

function bytesToBase64(value: Uint8Array): string {
  return typeof Buffer !== "undefined" ? Buffer.from(value).toString("base64") : browserBase64(value);
}

function bytesToBase64Url(value: Uint8Array): string {
  return bytesToBase64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function browserBase64(value: Uint8Array): string {
  const btoaFn = (globalThis as unknown as { btoa?: (decoded: string) => string }).btoa;
  if (!btoaFn) throw new Error("base64 encoding unavailable");
  return btoaFn(String.fromCharCode(...value));
}

/**
 * Identity of a delegation's signed content. Realm names are a reader's labels for its keys, so two
 * saved copies may differ in them. The signature is excluded: a content-addressed
 * delegation can be introduced under a second valid signature, and Elixir keys downstream
 * checks by id and the first valid introduction. Identity alone is not enough to honor
 * evidence, so every match also requires `introducedWithValidSignature`.
 */
function delegationKey(delegation: AuthorityDelegationEvidence): string {
  return JSON.stringify({
    ...delegation,
    issuerRealm: undefined,
    audienceRealm: undefined,
    sig: undefined,
    ops: [...delegation.ops].sort(),
    roles: [...delegation.roles].sort(),
  });
}

// Bounded: evidence is peer-supplied, so an unbounded cache is a memory-exhaustion path.
const SELF_CONSISTENT_CACHE_LIMIT = 4096;
const selfConsistentDelegations = new Map<string, boolean>();

/**
 * True when the cited delegation evidence carries a valid signature for its own content.
 * This is the introduction bar Elixir's `collect_valid_delegation_intro` applies: an
 * invalid-signature introduction must not match a verified delegation by content alone.
 */
function introducedWithValidSignature(delegation: AuthorityDelegationEvidence): boolean {
  // Keyed by the whole evidence, sig included: a re-signed or mutated object must never
  // reuse another object's verdict.
  const cacheKey = JSON.stringify(delegation);
  let verdict = selfConsistentDelegations.get(cacheKey);
  if (verdict === undefined) {
    verdict = delegationSelfConsistent(delegation);
    if (selfConsistentDelegations.size >= SELF_CONSISTENT_CACHE_LIMIT) {
      selfConsistentDelegations.clear();
    }
    selfConsistentDelegations.set(cacheKey, verdict);
  }
  return verdict;
}
