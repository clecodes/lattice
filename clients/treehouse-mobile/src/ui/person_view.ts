import type { Abilities } from "../session/projections/abilities";
import type { RosterEntry } from "../session/projections/roster";
import type { SessionPhase } from "../session/projections/session_status";
import { people } from "./strings";

// The Person screen's member actions (04 People tab, M2.5, row 638), as a pure function of the Roster entry, the
// Abilities and the session phase. An action is offered only where this key's Ability for it is allowed now and
// the target checks the command makes pass: Remove uses the Roster's removeRefusal, which is the command's own
// planRemoval (revocability, dependents, a Thread moderator, a Thread not held yet), and nothing is offered for a
// member whose removal is pending. Make moderator is offered wherever some replica's moderator is not yet theirs and
// this key may hand on every such one, so a Group whose Space moved before a Thread can be repaired. Each comes with
// the confirmation sentence (what can't be undone) and its button. The commands check everything again before signing.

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
  /** Threads the Space references that this phone does not hold with frames (Roster.missingThreads). */
  missingThreads: readonly string[];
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
  if (entry.removalPending) return out;
  if (allowed(space, "remove_member") && !entry.isRoot && entry.roles.length === 0 && entry.removeRefusal === null)
    out.push({ id: "remove", label: people.removeMember, confirm: people.confirmRemoveMember(input.name), confirmLabel: people.removeMemberConfirm });
  // One Group moderator (03): the replicas whose moderator is not yet theirs (the Space, and each held Thread), each of
  // which this key must be allowed to hand on. None left means they already hold it everywhere.
  // Row 805: an ended Thread takes no handover, and an ended Group offers none at all.
  const ended = (replica: string, reason: "group ended" | "thread ended") => {
    const ability = abilities.replicas[replica]?.change_moderator;
    return ability?.allowed === false && ability.reason === reason;
  };
  const pending = [
    ...(entry.roles.includes("moderator") ? [] : [space]),
    ...Object.entries(input.threadModerators)
      .filter(([replica, holder]) => holder !== entry.pubkey && !ended(replica, "thread ended"))
      .map(([replica]) => replica),
  ];
  if (!ended(space, "group ended") && input.missingThreads.length === 0 && pending.length > 0 && pending.every((replica) => allowed(replica, "change_moderator")))
    out.push({ id: "make_moderator", label: people.makeModerator, confirm: people.confirmMakeModerator(input.name), confirmLabel: people.makeModeratorConfirm });
  if (allowed(space, "transfer_admin") && !entry.roles.includes("admin"))
    out.push({ id: "transfer_admin", label: people.transferAdmin, confirm: people.confirmTransferAdmin(input.name), confirmLabel: people.transferAdminConfirm });
  return out;
}
