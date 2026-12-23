import type { Op } from "../op";
/**
 * LWW register: keep the max writer by (lamport depth, hash). Order-independent
 * — this is the CRDT semantics, not "last op applied wins" — so concurrent
 * writes resolve to one deterministic value on every realm, no coordinator.
 * Returns the winning value plus the winning op id (for provenance/highlighting).
 */
export declare function lww(writers: Op[], depthOf: (id: string) => number): {
    value: unknown;
    winner: string | null;
};
/** OR-set: add-wins observed-remove set, with add ops as tags. */
export declare function orSet(fieldOps: Op[], byId: Map<string, Op>, compare?: (a: unknown, b: unknown) => number): unknown[];
/**
 * {@link orSet} over a caller-bound ancestry lookup, so `materialize` reads the closures its judge
 * already computed. Not part of the package API: the lookup must answer for the op set of `fieldOps`.
 */
export declare function orSetWith(fieldOps: Op[], ancestorsOf: (id: string) => Set<string>, compare?: (a: unknown, b: unknown) => number): unknown[];
/** Causal list: appended values ordered by `{causal height, op id}` (Sim's sort key). */
export declare function causalList(fieldOps: Op[], depthOf: (id: string) => number): unknown[];
/** Original element/op identity survives edits; tombstones remove only presentation. */
export declare function causalListEntries(fieldOps: Op[], depthOf: (id: string) => number): {
    id: string;
    opId: string;
    value: unknown;
}[];
