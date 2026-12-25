import type { Op } from "./op";
import type { ContextCandidates } from "./thread_context";
/**
 * For each command, the ids in its causal past that its policy needs. Of several ops that answer
 * the same question (a Thread reference, a revocation of one invitation) one honored visible op is
 * enough. `undefined` (for the whole set, or for one op) means the caller must use the full causal
 * past, as the member-continuity and catalog commands do.
 *
 * Commands must be asked about in the judge's order, with `reasons` holding every earlier refusal.
 */
export declare function spaceContextCandidates(included: ReadonlySet<string>, byId: ReadonlyMap<string, Op>, reasons: ReadonlyMap<string, string>): ContextCandidates | undefined;
