import { isAuthor } from "./authority";
import type { AuthoritySecurityProjection } from "./authority";
import { pastOf } from "./reach";
import type { Op } from "./op";
import { effectsFor } from "./op";
import { gatedBy, validCommandEffects } from "./schema";
import type { ReplicaSchema } from "./schema";

export type CapabilityQuarantineDecision =
  | { quarantined: false }
  | { quarantined: true; reason: string };

/**
 * Validate one carrier-decoded command against the same delegation and revoke
 * evidence used by authority analysis. Legacy Tier-A ops without outer-replica
 * evidence stay on their characterized path; shipping carrier ops fail closed.
 */
export function capabilityQuarantine(
  op: Op,
  schema: ReplicaSchema,
  byId: Map<string, Op>,
  security: AuthoritySecurityProjection,
  ancCache = new Map<string, Set<string>>(),
): CapabilityQuarantineDecision {
  if (op.kind === "command" && op.commandError !== undefined) {
    return { quarantined: true, reason: op.commandError };
  }
  if (!validCommandEffects(schema, op)) return { quarantined: true, reason: "malformed_command" };

  if (op.kind !== "command" || op.replica === undefined) {
    return { quarantined: false };
  }

  const record = op.cap === undefined || op.cap === null
    ? undefined
    : security.delegations.get(op.cap);
  if (record === undefined) {
    return { quarantined: true, reason: "no_capability" };
  }

  const delegation = record.delegation;
  if (delegation === null) {
    return { quarantined: true, reason: "invalid_capability" };
  }

  // A capability scoped to one replica is honored only on that replica's log.
  if (delegation.replica !== op.replica) {
    return { quarantined: true, reason: "wrong_replica" };
  }

  const visible = pastOf(op.id, byId, ancCache);
  const honoredSuccessionVisible =
    !record.validation.valid &&
    record.validation.reason === "succession_candidate" &&
    record.validation.successionRootId !== undefined &&
    (security.honoredSuccessionIntroductions.get(
      record.validation.successionRootId,
    ) ?? [])
      .some((opId) => visible(opId));
  if (!record.validation.valid && !honoredSuccessionVisible) {
    return { quarantined: true, reason: "invalid_capability" };
  }
  if (!isAuthor(op, delegation.audience, delegation.audienceRealm)) {
    return { quarantined: true, reason: "capability_wrong_audience" };
  }
  if (op.command === undefined || !delegation.ops.includes(op.command)) {
    return { quarantined: true, reason: "operation_not_granted" };
  }

  if (!record.introductionOpIds.some((opId) => visible(opId))) {
    return { quarantined: true, reason: "capability_not_visible" };
  }

  const roles = effectsFor(op).map((effect) => gatedBy(schema, effect.field));
  if (roles.some((role) => role !== null && !delegation.roles.includes(role))) {
    return { quarantined: true, reason: "role_not_granted" };
  }
  if (revokedAsOf(op, delegation.id, byId, security, ancCache)) {
    return { quarantined: true, reason: "revoked_capability" };
  }
  if (expiredAsOf(op, delegation.id, byId, security, ancCache)) {
    return { quarantined: true, reason: "lease_expired" };
  }

  return { quarantined: false };
}

/**
 * Why an op authored now, at the log's frontier, could not cite `delegationId`: such an op is causally
 * before nothing, so every effective revoke on the chain applies, and so does every valid beacon past a
 * chain link's lease. This is `revokedAsOf`/`expiredAsOf` evaluated at the frontier.
 */
export function delegationFrontierRefusal(
  delegationId: string,
  security: AuthoritySecurityProjection,
): "revoked_capability" | "lease_expired" | null {
  const chain = delegationChainIds(delegationId, security);
  if (security.effectiveRevokes.some((revoke) => chain.has(revoke.delegationId)))
    return "revoked_capability";
  for (const id of chain) {
    const expires = security.delegations.get(id)?.delegation?.expiresEpoch;
    if (expires != null && security.validBeacons.some((beacon) => BigInt(beacon.epoch) > BigInt(expires)))
      return "lease_expired";
  }
  return null;
}

export function revokedAsOf(
  op: Op,
  delegationId: string,
  byId: Map<string, Op>,
  security: AuthoritySecurityProjection,
  ancCache: Map<string, Set<string>>,
): boolean {
  const chainIds = delegationChainIds(delegationId, security);

  return security.effectiveRevokes.some(
    (revoke) =>
      chainIds.has(revoke.delegationId) &&
      !pastOf(revoke.opId, byId, ancCache)(op.id),
  );
}

function delegationChainIds(
  delegationId: string,
  security: AuthoritySecurityProjection,
): Set<string> {
  const ids = new Set<string>();
  let current: string | null = delegationId;

  while (current !== null && !ids.has(current)) {
    ids.add(current);
    current = security.delegations.get(current)?.delegation?.parentId ?? null;
  }

  return ids;
}

// Plan 149: op O is lease-expired iff some chain link carries expiresEpoch E
// and a valid beacon with epoch > E exists that O is not causally before —
// character-for-character the revokedAsOf shape, mirroring
// Lattice.Authority.expired_as_of?/5.
function expiredAsOf(
  op: Op,
  delegationId: string,
  byId: Map<string, Op>,
  security: AuthoritySecurityProjection,
  ancCache: Map<string, Set<string>>,
): boolean {
  for (const id of delegationChainIds(delegationId, security)) {
    const expires = security.delegations.get(id)?.delegation?.expiresEpoch;
    if (expires == null) continue;
    const lapsed = security.validBeacons.some(
      (beacon) =>
        BigInt(beacon.epoch) > BigInt(expires) && !pastOf(beacon.opId, byId, ancCache)(op.id),
    );
    if (lapsed) return true;
  }

  return false;
}
