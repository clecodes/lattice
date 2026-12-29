import { cmpHash, compareUtf8 } from "./op";
import type { Op } from "./op";
import { authorityViews, declaresRole, fieldEffects, isAuthorityField } from "./schema";
import type { ReplicaSchema } from "./schema";
import { index, depth, ancestors, canonicalOrder } from "./dag";
import { isQuarantined } from "./quarantine";
import { indexAncestors } from "./reach";
import { spaceContextCandidates } from "./space_context";
import { threadContextCandidates } from "./thread_context";
import { lww, orSetWith, causalList } from "./crdt/reducers";
import { analyzeAuthority } from "./authority";
import type { AuthoritySecurityProjection } from "./authority";
import { commandConflicts } from "./policy";

/**
 * Thrown by {@link materialize} when a log changes an authority role but the
 * reducer cannot fully validate that history — evidence is missing for a
 * multi-write role, or an authority event shape is unsupported. This is the
 * V-01 fail-closed guard: rather than guess a holder and silently diverge from
 * the `Lattice.Sim` oracle (the V-01 STOP condition), we refuse. Plan 140
 * ported validated reduction for genesis/transfer/succeed/heartbeat histories;
 * anything outside that vocabulary still lands here.
 */
export class V01UnvalidatedAuthorityError extends Error {
  readonly role: string;
  readonly writes: number;
  override readonly cause: unknown;
  constructor(role: string, writes: number, cause?: unknown) {
    super(
      `V-01 fail-closed: refusing to materialize a log that changes authority role "${role}" ` +
        `(${writes} authority writes to it). The TS reducer cannot fully validate this role's ` +
        `authority history because evidence is missing or an event is unsupported, so it will not ` +
        `honor a change it cannot prove — see plans/140.`,
    );
    this.name = "V01UnvalidatedAuthorityError";
    this.role = role;
    this.writes = writes;
    this.cause = cause;
  }
}

export class TreehouseDecoderProductError extends Error {
  constructor(product: string) {
    super(`Treehouse decoder product must match ${product} before projection`);
    this.name = "TreehouseDecoderProductError";
  }
}

export interface CarrierAuthorityReportDiagnostic {
  /** Complete carrier report domain after frame verification. */
  opIds: ReadonlySet<string>;
  /** Carrier-reported authority quarantine, used only for comparison. */
  quarantinedIds: ReadonlySet<string>;
}

export class CarrierAuthorityReportDivergenceError extends Error {
  readonly localIds: string[];
  readonly reportedIds: string[];

  constructor(localIds: readonly string[], reportedIds: readonly string[]) {
    const sortedLocalIds = sortedIds(localIds);
    const sortedReportedIds = sortedIds(reportedIds);
    super(
      "carrier_authority_report_divergence: locally computed authority quarantine " +
        `${JSON.stringify(sortedLocalIds)} does not match carrier report ` +
        JSON.stringify(sortedReportedIds),
    );
    this.name = "CarrierAuthorityReportDivergenceError";
    this.localIds = sortedLocalIds;
    this.reportedIds = sortedReportedIds;
  }
}

export interface Materialized {
  /** field -> materialized value */
  state: Record<string, unknown>;
  /** ids of ops rejected by the quarantine predicate (never applied to state) */
  quarantine: string[];
  /** Locally decided BEAM-compatible reason for each attributed quarantine id. */
  quarantineReasons: ReadonlyMap<string, string>;
  /** the canonical linear extension actually used */
  order: string[];
  /** field -> winning op id for LWW/authority fields (provenance) */
  winners: Record<string, string | null>;
}

/**
 * The judge's ancestor cache for one call. A Thread or Space answers membership from bitsets. An op
 * given twice keeps the Sets, as do other schemas.
 */
function judgeCache(schema: ReplicaSchema, ops: Op[], byId: Map<string, Op>): Map<string, Set<string>> {
  const cache = new Map<string, Set<string>>();
  if ((schema.name === "Treehouse.Thread" || schema.name === "Treehouse.Space") && byId.size === ops.length) {
    indexAncestors(cache, byId);
  }
  return cache;
}

/**
 * Materialize a replica from ops. `included` optionally bounds the visible set
 * (a frontier); default is all ops. `carrierAuthorityReport` is an optional,
 * domain-bounded diagnostic: local analysis always decides authority and applied
 * quarantine, then a mismatched carrier report fails closed. `expectedReplica`
 * pins authority analysis to a caller-established replica; omitted values retain
 * the legacy vector fallback.
 * This is a pure function of its inputs, so Sim can remain the conformance
 * oracle for state, quarantine, and order.
 */
/** The authority security projection `materialize` judges `ops` with (all ops included). */
export function authoritySecurity(schema: ReplicaSchema, ops: Op[], expectedReplica?: string): AuthoritySecurityProjection {
  const byId = index(ops);
  const authorityIncluded = new Set(ops.filter((op) => op.structuralError === undefined).map((op) => op.id));
  const authorityOrder = canonicalOrder(ops, byId).filter((id) => authorityIncluded.has(id));
  return analyzeAuthority(schema, ops, authorityIncluded, authorityOrder, byId, expectedReplica,
    judgeCache(schema, ops, byId)).security;
}

export function materialize(
  schema: ReplicaSchema,
  ops: Op[],
  included?: ReadonlySet<string>,
  carrierAuthorityReport: CarrierAuthorityReportDiagnostic | null = null,
  expectedReplica?: string,
): Materialized {
  const byId = index(ops);
  const inc = included ?? new Set(ops.map((o) => o.id));
  if ((schema.name === "Treehouse.Space" || schema.name === "Treehouse.Thread") &&
      ops.some((op) => inc.has(op.id) && op.decodedProduct !== schema.name)) {
    throw new TreehouseDecoderProductError(schema.name);
  }

  const order = canonicalOrder(
    ops.filter((o) => inc.has(o.id)),
    byId,
  );
  const structurallyQuarantined = new Set(
    ops
      .filter(
        (op) =>
          inc.has(op.id) &&
          op.structuralError !== undefined,
      )
      .map((op) => op.id),
  );
  const authorityIncluded = new Set(
    [...inc].filter((id) => !structurallyQuarantined.has(id)),
  );
  const authorityOrder = order.filter((id) => authorityIncluded.has(id));
  // The judge's shared ancestor cache for this call, read again by the OR-set reducer and released
  // after reduction.
  const ancCache = judgeCache(schema, ops, byId);
  const ancestorsOf = (id: string) => ancestors(id, byId, ancCache);
  const depthCache = new Map<string, number>();
  const depthOf = (id: string) => depth(id, byId, depthCache);
  let authority;
  try {
    authority = analyzeAuthority(
      schema,
      ops,
      authorityIncluded,
      authorityOrder,
      byId,
      expectedReplica,
      ancCache,
    );
  } catch (error) {
    const named = error as { role?: string; writes?: number };
    const { role, writes } = named.role === undefined || named.writes === undefined
      ? firstRoleWrite(schema, ops, authorityIncluded)
      : { role: named.role, writes: named.writes };
    throw new V01UnvalidatedAuthorityError(role, writes, error);
  }

  const quarantineReasons = new Map(authority.quarantineReasons);

  // A Thread or Space judges from a context of only the ops its policy needs, over the index of
  // `judgeCache`. An included id with no op keeps the full-context path, and its errors. So does an
  // op given twice, which can put a command before its dependencies in `order`.
  const contextCandidates = byId.size !== ops.length ? undefined : schema.name === "Treehouse.Thread"
    ? threadContextCandidates(authorityIncluded, byId, quarantineReasons, ancCache)
    : schema.name === "Treehouse.Space"
      ? spaceContextCandidates(authorityIncluded, byId, quarantineReasons)
      : undefined;

  // 1. quarantine pass (deps-decidable, over the included set)
  const quarantine: string[] = [];
  for (const id of structurallyQuarantined) {
    quarantineReasons.set(id, "malformed_term");
  }
  const quarantined = new Set([
    ...authority.quarantinedWrites,
    ...structurallyQuarantined,
  ]);
  for (const id of order) {
    const op = byId.get(id)!;
    if (quarantined.has(id)) {
      quarantine.push(id);
      continue;
    }
    const q = isQuarantined(op, schema, byId, authority, ancCache, {
      included: authorityIncluded,
      reasonsSoFar: quarantineReasons,
      ...(contextCandidates === undefined ? {} : { contextCandidates }),
    });
    if (q.quarantined) {
      quarantine.push(id);
      quarantined.add(id);
      if (q.reason !== undefined) quarantineReasons.set(id, q.reason);
    }
  }

  // Plan 158 Wave A2: the full-frontier command-conflict phase, run once
  // after every op's individual causal verdict above is final, over the
  // complete structurally accepted DAG — the one phase allowed to compare
  // concurrent ops. A loser reason applies only to an op this walk
  // individually honored (the `quarantined.has(id)` guard below), so an
  // individually denied op can never be "resurrected" into a conflict loser.
  // Because materialize() recomputes from the current `included` set on
  // every call, a loser provisionally honored under a partial frontier is
  // naturally reclassified once a canonically earlier concurrent winner
  // syncs into a later, fuller materialization.
  const finalVerdicts = new Map(
    [...authorityIncluded].map((id) => [id, quarantineReasons.get(id) ?? "honored"]),
  );
  const conflictLosers = commandConflicts(
    schema,
    authorityIncluded,
    byId,
    finalVerdicts,
    ancCache,
  );
  for (const [id, reason] of conflictLosers) {
    if (quarantined.has(id)) continue;
    quarantine.push(id);
    quarantined.add(id);
    quarantineReasons.set(id, reason);
  }
  if (carrierAuthorityReport !== null) {
    const localIds = quarantine.filter(
      (id) =>
        carrierAuthorityReport.opIds.has(id) &&
        !structurallyQuarantined.has(id),
    );
    const reportedIds = [...carrierAuthorityReport.quarantinedIds].filter(
      (id) => !structurallyQuarantined.has(id),
    );
    if (!sameIds(localIds, reportedIds)) {
      throw new CarrierAuthorityReportDivergenceError(localIds, reportedIds);
    }
  }

  // 2. per-field reduction over included, non-quarantined ops
  const state: Record<string, unknown> = {};
  const winners: Record<string, string | null> = {};
  const live = order.filter((id) => !quarantined.has(id)).map((id) => byId.get(id)!);

  const effects = live.flatMap((op) => fieldEffects(schema, op));

  for (const [field, spec] of Object.entries(schema.fields)) {
    const fieldOps = effects.filter((o) => o.field === field);
    if (isAuthorityField(spec)) {
      // holder = last authority op in canonical order
      let holder: unknown = spec.default !== undefined ? spec.default : null;
      let winner: string | null = null;
      for (const o of fieldOps) {
        holder = o.value;
        winner = o.id;
      }
      state[field] = holder;
      winners[field] = winner;
    } else if (spec.merge === "lww") {
      const r = lww(fieldOps, depthOf);
      state[field] = r.winner ? r.value : spec.default;
      winners[field] = r.winner;
    } else if (spec.merge === "or_set") {
      state[field] = orSetWith(fieldOps, ancestorsOf,
        schema.name === "Treehouse.Space" || schema.name === "Treehouse.Thread"
          ? compareTreehouseSetValues
          : undefined);
    } else if (spec.merge === "causal_list") {
      state[field] = causalList(fieldOps, depthOf);
    }
  }
  ancCache.clear();

  return { state, quarantine, quarantineReasons, order, winners };
}

// Treehouse admits only binary strings and exact two-binary-key Thread maps
// into sets. Erlang compares equal-size maps by sorted keys, then values in
// that key order. JSON delimiters/escapes and canonical CBOR length prefixes
// do not implement Erlang binary term order.
function compareTreehouseSetValues(left: unknown, right: unknown): number {
  if (typeof left === "string" && typeof right === "string") return compareUtf8(left, right);
  const reference = (value: unknown): value is { replica: string; title: string } =>
    value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Object.hasOwn(value, "replica") && Object.hasOwn(value, "title") &&
    typeof (value as { replica: unknown }).replica === "string" && typeof (value as { title: unknown }).title === "string";
  if (!reference(left) || !reference(right)) throw new TypeError("unsupported Treehouse set value");
  return compareUtf8(left.replica, right.replica) || compareUtf8(left.title, right.title);
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort(cmpHash);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = sortedIds(left);
  const sortedRight = sortedIds(right);
  return (
    sortedLeft.length === sortedRight.length &&
    sortedLeft.every((id, index) => id === sortedRight[index])
  );
}

/** For a refusal that names no role: the first role an authority op writes, and its write count. */
function firstRoleWrite(
  schema: ReplicaSchema,
  ops: Op[],
  included: ReadonlySet<string>,
): { role: string; writes: number } {
  const writes = ops.filter((op) => included.has(op.id) && op.kind === "authority")
    .flatMap((op) => authorityViews(schema, op))
    .filter((view) => declaresRole(schema, view.field));
  const role = writes[0]?.field;
  return { role: role ?? "unknown", writes: writes.filter((view) => view.field === role).length };
}
