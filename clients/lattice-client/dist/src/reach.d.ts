import type { Op } from "./op";
/** Answer `pastOf` over this cache from bitsets. Valid for this `byId` only. */
export declare function indexAncestors(cache: Map<string, Set<string>>, byId: Map<string, Op>): void;
/**
 * `ancestors(id, byId, cache).has`, computed at the call so that a cycle or malformed `deps` throws
 * here exactly as it does there.
 */
export declare function pastOf(id: string, byId: Map<string, Op>, cache: Map<string, Set<string>>): (ancestor: string) => boolean;
/** `pastOf` in the shape of a past Set, for code that only asks membership. */
export declare function pastView(id: string, byId: Map<string, Op>, cache: Map<string, Set<string>>): Pick<Set<string>, "has">;
/** `ids` (a bitset over this cache's index) with `id` added; undefined where the cache has no index. */
export declare function withId(ids: Uint32Array | undefined, id: string, cache: Map<string, Set<string>>): Uint32Array | undefined;
/** Whether every id in `ids` is in the causal past of `id`. The cache must have an index. */
export declare function pastCovers(id: string, ids: Uint32Array, cache: Map<string, Set<string>>): boolean;
