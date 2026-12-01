import type { Abilities } from "../session/projections/abilities";
import type { RosterEntry } from "../session/projections/roster";
import type { SessionPhase } from "../session/projections/session_status";
import { people } from "./strings";

// The Person screen's member actions (04 People tab, M2.5, row 638), as a pure function of the Roster entry, the
// Abilities and the session phase. An action is offered only where this key's Ability for it is allowed now and
// the target checks pass. Remove can still be refused before signing where a grant of theirs is not this key's to
// revoke (`grant_not_revocable`, for example on an admin who received the role by transfer) or has dependents;
// the refusal is shown in words and nothing is signed. Each comes with the
// confirmation sentence (what can't be undone) and its button. The commands check everything again before signing.

export type PersonActionId = "remove" | "make_moderator" | "transfer_admin";

export interface PersonAction {
  id: PersonActionId;
  label: string;
  confirm: string;
  confirmLabel: string;
}

export interface PersonActionsInput {
  entry: RosterEntry | null;
  abilities: Abilities;
  space: string | null;
  /** The judge's moderator of each held Thread with frames (Roster.threadModerators). */
  threadModerators: Readonly<Record<string, string | null>>;
  myKey: string | null;
  phase: SessionPhase;
  /** The name this screen shows for the person. */
  name: string;
}

export function personActions(input: PersonActionsInput): PersonAction[] {
  const { entry, abilities, space, myKey } = input;
  if (input.phase === "removed" || entry === null || space === null || myKey === null || entry.isMe || entry.pubkey === myKey) return [];
  const allowed = (replica: string, command: string) => abilities.replicas[replica]?.[command]?.allowed === true;
  const out: PersonAction[] = [];
  if (allowed(space, "remove_member") && !entry.isRoot && entry.roles.length === 0 && !entry.removalPending)
    out.push({ id: "remove", label: people.removeMember, confirm: people.confirmRemoveMember(input.name), confirmLabel: people.removeMemberConfirm });
  const threadModerators = Object.entries(input.threadModerators);
  if (
    allowed(space, "change_moderator") &&
    !entry.roles.includes("moderator") &&
    // One Group moderator (03): every held Thread's moderator is this key or already the target, and every Thread this
    // key still has to hand on allows it.
    threadModerators.every(([replica, holder]) => holder === entry.pubkey || (holder === myKey && allowed(replica, "change_moderator")))
  )
    out.push({ id: "make_moderator", label: people.makeModerator, confirm: people.confirmMakeModerator(input.name), confirmLabel: people.makeModeratorConfirm });
  if (allowed(space, "transfer_admin") && !entry.roles.includes("admin"))
    out.push({ id: "transfer_admin", label: people.transferAdmin, confirm: people.confirmTransferAdmin(input.name), confirmLabel: people.transferAdminConfirm });
  return out;
}
