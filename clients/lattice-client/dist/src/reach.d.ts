import type { Op } from "./op";
/** Answer `pastOf` over this cache from bitsets. Valid for this `byId` only. */
export declare function indexAncestors(cache: Map<string, Set<string>>, byId: Map<string, Op>): void;
/**
 * `ancestors(id, byId, cache).has`, computed at the call so that a cycle or malformed `deps` throws
 * here exactly as it does there.
 */
export declare function pastOf(id: string, byId: Map<string, Op>, cache: Map<string, Set<string>>): (ancestor: string) => boolean;
