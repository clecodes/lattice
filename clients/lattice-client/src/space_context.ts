// Internal to the judge (not exported from index.ts): the ops a Treehouse.Space command policy can
// read, as thread_context.ts does for a Thread. Keep this in step with `spaceStatus` in treehouse.ts.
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
export function spaceContextCandidates(
  included: ReadonlySet<string>,
  byId: ReadonlyMap<string, Op>,
  reasons: ReadonlyMap<string, string>,
): ContextCandidates | undefined {
  const threads = new Map<string, string[]>();
  const revocations = new Map<string, string[]>();
  const note = (index: Map<string, string[]>, key: string, id: string) => {
    const ids = index.get(key);
    if (ids === undefined) index.set(key, [id]);
    else ids.push(id);
  };
  for (const id of included) {
    const op = byId.get(id);
    if (op === undefined) return undefined;
    if (op.kind !== "command" || (op.command !== "create_thread" && op.command !== "revoke_invitation")) continue;
    const key: unknown = Array.isArray(op.commandArgs) ? op.commandArgs[0] : undefined;
    // A refused command may carry anything; one the rule could read must be keyed as the rule reads it.
    if (typeof key !== "string") {
      if (op.commandError === undefined) return undefined;
      continue;
    }
    note(op.command === "create_thread" ? threads : revocations, key, id);
  }

  return (op, visible) => {
    if (op.kind !== "command") return { ids: [] };
    const honored = (ids: readonly string[] = []) => {
      const first = ids.find((id) => !reasons.has(id) && visible(id));
      return first === undefined ? [] : [first];
    };
    switch (op.command) {
      case "create_space":
      case "create_thread":
      case "remove_member":
        return { ids: [] };
      case "issue_invitation":
        return { ids: [...threads.values()].flatMap(honored) };
      case "revoke_invitation":
      case "admit_member": {
        if (!Array.isArray(op.commandArgs)) return undefined;
        const invitation = op.commandArgs[0] as string;
        if (op.command === "revoke_invitation") return { ids: [invitation] };
        return { ids: [invitation, ...honored(revocations.get(invitation)), ...[...threads.values()].flatMap(honored)] };
      }
      default:
        return undefined;
    }
  };
}
