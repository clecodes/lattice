// Internal to the judge (not exported from index.ts): the ops a Treehouse.Thread command policy can
// read, so `materialize` need not copy a command's whole causal past into its context. Keep this in
// step with `threadStatus` in treehouse.ts: an op that rule reads must be a candidate here.
import type { Op } from "./op";

/**
 * The target chain of an edit or tombstone: the post, the target, and each earlier edit of that post
 * the target leads back to, as far as `lookup` can see.
 */
export function threadTargets(post: string, target: string, lookup: (id: string) => Op | undefined): Set<string> {
  const targets = new Set([post]);
  let next = target;
  while (!targets.has(next)) {
    targets.add(next);
    const prior = lookup(next);
    if (prior?.kind !== "command" || prior.command !== "author_edit" || prior.commandArgs?.[0] !== post) break;
    next = prior.commandArgs[1] as string;
  }
  return targets;
}

/**
 * For each command, a superset of the ids in its causal past that its policy reads; the caller
 * filters by causal visibility. `undefined` (for the whole set, or for one op) means the caller must
 * use the full causal past: an included id has no op, or the arguments cannot be walked here.
 */
export function threadContextCandidates(
  included: ReadonlySet<string>,
  byId: ReadonlyMap<string, Op>,
): ((op: Op) => readonly string[] | undefined) | undefined {
  const archives: string[] = [];
  const tombstones = new Map<unknown, string[]>();
  for (const id of included) {
    const op = byId.get(id);
    if (op === undefined) return undefined;
    if (op.kind !== "command") continue;
    if (op.command === "archive_thread") archives.push(id);
    else if (op.command === "author_tombstone" || op.command === "moderator_tombstone") {
      const post = op.commandArgs?.[0];
      const list = tombstones.get(post);
      if (list === undefined) tombstones.set(post, [id]);
      else list.push(id);
    }
  }
  return (op) => {
    if (op.kind !== "command") return [];
    if (op.command === "post") return archives;
    if (op.command !== "author_edit" && op.command !== "author_tombstone" && op.command !== "moderator_tombstone") return [];
    if (!Array.isArray(op.commandArgs)) return undefined;
    const [post, target] = op.commandArgs as [string, string];
    let targets: Set<string>;
    try {
      targets = threadTargets(post, target, (id) => byId.get(id));
    } catch {
      // This walk reads past the causal past the rule stops at; let the rule decide whether to throw.
      return undefined;
    }
    return [...archives, ...(tombstones.get(post) ?? []), ...targets];
  };
}
