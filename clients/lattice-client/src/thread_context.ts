// Internal to the judge (not exported from index.ts): the ops a Treehouse.Thread command policy can
// read, so `materialize` need not copy a command's whole causal past into its context. Keep this in
// step with `threadStatus` in treehouse.ts: an op that rule reads must be a candidate here.
import type { Op } from "./op";
import { pastCovers, withId } from "./reach";

/** The visible ids a command's policy needs, or undefined for all of them. */
export type ContextCandidates = (op: Op, visible: (id: string) => boolean) =>
  { ids: readonly string[]; lineageVisible?: boolean } | undefined;

interface Lineage {
  ids: Uint32Array;
  /** Every id is in the judged set. */
  included: boolean;
}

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
export function threadContextCandidates(
  included: ReadonlySet<string>,
  byId: ReadonlyMap<string, Op>,
  reasons: ReadonlyMap<string, string>,
  cache: Map<string, Set<string>>,
): ContextCandidates | undefined {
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

  // An edit of the post in `lineages` -> it and every id it leads back to, short of the post.
  const lineages = new Map<string, Lineage>();
  const nothing: Lineage = { ids: new Uint32Array(0), included: true };
  const extend = (lineage: Lineage, id: string): Lineage =>
    ({ ids: withId(lineage.ids, id, cache)!, included: lineage.included && included.has(id) });
  const lineageOf = (post: string, target: string): Lineage | undefined => {
    const edits = new Set<string>();
    let next = target;
    let lineage: Lineage | undefined;
    while (lineage === undefined) {
      if (edits.has(next)) return undefined;
      const prior = byId.get(next);
      if (next === post) lineage = nothing;
      else if (prior?.kind !== "command" || prior.command !== "author_edit" || prior.commandArgs?.[0] !== post) lineage = extend(nothing, next);
      else {
        lineage = lineages.get(next);
        if (lineage !== undefined) break;
        edits.add(next);
        next = prior.commandArgs[1] as string;
      }
    }
    for (const edit of [...edits].reverse()) lineages.set(edit, lineage = extend(lineage, edit));
    return lineage;
  };

  return (op, visible) => {
    if (op.kind !== "command") return { ids: [] };
    const honored = (ids: readonly string[] = []) => {
      const first = ids.find((id) => !reasons.has(id) && visible(id));
      return first === undefined ? [] : [first];
    };
    if (op.command === "post") return { ids: honored(archives) };
    if (op.command !== "author_edit" && op.command !== "author_tombstone" && op.command !== "moderator_tombstone") return { ids: [] };
    if (!Array.isArray(op.commandArgs)) return undefined;
    const [post, target] = op.commandArgs as [string, string];
    let lineage: Lineage | undefined;
    try {
      lineage = lineageOf(post, target);
    } catch {
      // This walk reads past the causal past the rule stops at; let the rule decide whether to throw.
      return undefined;
    }
    if (lineage === undefined) return undefined;
    return {
      ids: [...honored(archives), ...honored(tombstones.get(post)), post, target],
      lineageVisible: lineage.included && pastCovers(op.id, lineage.ids, cache),
    };
  };
}
