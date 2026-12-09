import type { Op } from "./op";
/** Index ops by id for O(1) lookup. */
export declare function index(ops: Op[]): Map<string, Op>;
/** A dependency cycle in `byId`: malformed input that `ancestors` and `depth` refuse. */
export declare class DagCycleError extends Error {
    readonly id: string;
    constructor(id: string);
}
/**
 * Transitive causal ancestors of `id` (exclusive of `id`). Memoized in `cache`: every visited id
 * ends up cached with its complete set. Iterative post-order walk, so chain length is not bounded
 * by the call stack. A cache is valid only for the `byId` it was filled from; never reuse one
 * across different op sets. A dependency cycle is malformed input and throws (the recursive
 * predecessor overflowed the stack there); no cycle member is cached.
 */
export declare function ancestors(id: string, byId: Map<string, Op>, cache?: Map<string, Set<string>>): Set<string>;
/** Two ops are concurrent iff neither is an ancestor of the other. */
export declare function concurrent(a: string, b: string, byId: Map<string, Op>, cache?: Map<string, Set<string>>): boolean;
/**
 * Lamport depth = longest path from a root. Deterministic; used as the LWW clock.
 * A dep absent from `byId` (pruned/partial log) counts as −1 so an op whose deps
 * are all missing sits at height 0 — the same base as `dag.ex`.
 */
export declare function depth(id: string, byId: Map<string, Op>, cache?: Map<string, number>): number;
/**
 * Canonical linear extension of the DAG: a deterministic topological sort with
 * ascending-hash tiebreak among ready ops. This is the same order the reducer
 * and byte-identical replay use, so scrubbing/replay is well-defined.
 */
export declare function canonicalOrder(ops: Op[], byId?: Map<string, Op>): string[];
