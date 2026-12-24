import type { Op } from "./op";
/** The visible ids a command's policy needs, or undefined for all of them. */
export type ContextCandidates = (op: Op, visible: (id: string) => boolean) => {
    ids: readonly string[];
    lineageVisible?: boolean;
} | undefined;
/**
 * The target chain of an edit or tombstone: the post, the target, and each earlier edit of that post
 * the target leads back to, as far as `lookup` can see.
 */
export declare function threadTargets(post: string, target: string, lookup: (id: string) => Op | undefined): Set<string>;
/**
 * For each command, the ids in its causal past that its policy needs; the caller keeps those that
 * are visible. An edit or tombstone names only its post and target, with `lineageVisible` telling
 * whether every earlier edit that target leads back to is visible too: an honored target was itself
 * judged on them, and a refused one refuses the command whatever they are. `undefined` (for the
 * whole set, or for one op) means the caller must use the full causal past: an included id has no
 * op, or the arguments cannot be walked here.
 *
 * Commands must be asked about in the judge's order, with `reasons` holding every earlier refusal,
 * and `cache` must carry an ancestry index by then.
 */
export declare function threadContextCandidates(included: ReadonlySet<string>, byId: ReadonlyMap<string, Op>, reasons: ReadonlyMap<string, string>, cache: Map<string, Set<string>>): ContextCandidates | undefined;
