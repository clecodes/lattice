import type { Op } from "./op";
import type { ReplicaSchema } from "./schema";
import type { AuthoritySecurityProjection } from "./authority";
/**
 * Thrown by {@link materialize} when a log changes an authority role but the
 * reducer cannot fully validate that history — evidence is missing for a
 * multi-write role, or an authority event shape is unsupported. This is the
 * V-01 fail-closed guard: rather than guess a holder and silently diverge from
 * the `Lattice.Sim` oracle (the V-01 STOP condition), we refuse. Plan 140
 * ported validated reduction for genesis/transfer/succeed/heartbeat histories;
 * anything outside that vocabulary still lands here.
 */
export declare class V01UnvalidatedAuthorityError extends Error {
    readonly role: string;
    readonly writes: number;
    readonly cause: unknown;
    constructor(role: string, writes: number, cause?: unknown);
}
export declare class TreehouseDecoderProductError extends Error {
    constructor(product: string);
}
export interface CarrierAuthorityReportDiagnostic {
    /** Complete carrier report domain after frame verification. */
    opIds: ReadonlySet<string>;
    /** Carrier-reported authority quarantine, used only for comparison. */
    quarantinedIds: ReadonlySet<string>;
}
export declare class CarrierAuthorityReportDivergenceError extends Error {
    readonly localIds: string[];
    readonly reportedIds: string[];
    constructor(localIds: readonly string[], reportedIds: readonly string[]);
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
export declare function authoritySecurity(schema: ReplicaSchema, ops: Op[], expectedReplica?: string): AuthoritySecurityProjection;
export declare function materialize(schema: ReplicaSchema, ops: Op[], included?: ReadonlySet<string>, carrierAuthorityReport?: CarrierAuthorityReportDiagnostic | null, expectedReplica?: string): Materialized;
