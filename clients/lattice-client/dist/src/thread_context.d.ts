import type { Op } from "./op";
/**
 * The target chain of an edit or tombstone: the post, the target, and each earlier edit of that post
 * the target leads back to, as far as `lookup` can see.
 */
export declare function threadTargets(post: string, target: string, lookup: (id: string) => Op | undefined): Set<string>;
/**
 * For each command, a superset of the ids in its causal past that its policy reads; the caller
 * filters by causal visibility. `undefined` (for the whole set, or for one op) means the caller must
 * use the full causal past: an included id has no op, or the arguments cannot be walked here.
 */
export declare function threadContextCandidates(included: ReadonlySet<string>, byId: ReadonlyMap<string, Op>): ((op: Op) => readonly string[] | undefined) | undefined;
