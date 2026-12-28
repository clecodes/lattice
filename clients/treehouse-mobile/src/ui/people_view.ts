import type { AdminCeremonyView } from "../session/ceremony/admin_saga";
import type { Abilities } from "../session/projections/abilities";
import type { InvitationDesk } from "../session/projections/invitation_desk";
import type { Roster } from "../session/projections/roster";
import { adminStepLabel, inviteFlow, people } from "./strings";

// The People tab (04 People tab, M2.4), as a pure function of the Roster, the InvitationDesk, the Abilities and
// the admin ceremonies on this phone. Invite shows only to a key that can issue an invitation now. A ceremony in
// progress shows to one that can issue or admit, and at its saved admit step to any key (rows 668, 669). The saga
// lists only this Space's records for this key, so another demo role's records on the shared LocalStore stay hidden.
// An outstanding invitation that has no ceremony on this phone (made elsewhere, or its ceremony was cancelled) is
// listed once, never when revoked, with Revoke only for a key that can sign revoke_invitation. A key that can revoke but
// neither invite nor admit (an ended Group, row 805) sees every open invitation there, apart from one held by a
// ceremony at its saved admit step.

export interface PeopleRow {
  pubkey: string;
  name: string;
  pills: string[];
  startedGroup: boolean;
  removing: boolean;
  isMe: boolean;
}

export interface InProgressRow {
  recipient: string;
  name: string;
  step: string;
  resume: boolean;
  revoke: boolean;
}

export interface OutstandingRow {
  invitationId: string;
  recipient: string;
  name: string;
  revoke: boolean;
}

export interface PeopleScreen {
  rows: PeopleRow[];
  /** "Just you so far." when no one else is in the group. */
  empty: string | null;
  inviteAction: { label: string } | null;
  inProgress: InProgressRow[];
  outstanding: OutstandingRow[];
}

export interface PeopleModels {
  roster: Roster;
  invitations: InvitationDesk;
  abilities: Abilities;
  spaceReplica: string | null;
}

export function peopleScreen(
  models: PeopleModels,
  admin: readonly AdminCeremonyView[],
  name: (pubkey: string, petname: string | null) => string,
): PeopleScreen {
  const space = models.spaceReplica ? models.abilities.replicas[models.spaceReplica] : undefined;
  const canInvite = space?.issue_invitation?.allowed === true;
  const canRevoke = space?.revoke_invitation?.allowed === true;
  const canAdmit = space?.admit_member?.allowed === true;
  const rows = models.roster.members.map(
    (m): PeopleRow => ({
      pubkey: m.pubkey,
      name: name(m.pubkey, m.petname),
      pills: [...(m.roles.includes("admin") ? [people.admin] : []), ...(m.roles.includes("moderator") ? [people.moderator] : [])],
      startedGroup: m.isRoot,
      removing: m.removalPending,
      isMe: m.isMe,
    }),
  );
  // At acceptance_scanned the screen offers its correction and end actions to any key (row 669), so it is listed.
  const reachable = (c: AdminCeremonyView) => canInvite || canAdmit || c.step === "acceptance_scanned";
  const ceremonies = admin.filter((c) => c.step !== "admission_on_relay" && reachable(c));
  // Admitted before this phone had their acceptance (on another admin phone): listed as such, never as waiting.
  const spent = (c: AdminCeremonyView) =>
    c.invitationAdmitted && c.step !== "acceptance_scanned" && c.step !== "admission_saved" && c.step !== "admission_on_relay";
  const inProgress = ceremonies.map(
    (c): InProgressRow => ({
      recipient: c.recipient,
      name: name(c.recipient, c.petname),
      step: c.invitationRevoked
        ? inviteFlow.revokedStep
        : c.recipientRemoved
          ? inviteFlow.removedStep
          : c.invitationStale
            ? inviteFlow.staleStep
            : spent(c)
              ? inviteFlow.admittedStep
              : adminStepLabel[c.step],
      resume: true,
      // Revoke only where an invitation could still be used (never one the Space already admitted); before one
      // exists, Resume then Cancel ends it.
      revoke: canRevoke && c.invitationId !== null && !c.invitationRevoked && !c.invitationAdmitted && c.step !== "admission_saved",
    }),
  );
  const tracked = new Set(admin.filter(reachable).map((c) => c.invitationId).filter((id): id is string => id !== null));
  const seen = new Set<string>();
  const outstanding = canInvite || canRevoke
    ? models.invitations.outstandingInvitations
        .filter((i) => !i.revoked && !tracked.has(i.id) && !seen.has(i.id) && (seen.add(i.id), true))
        .map((i): OutstandingRow => ({ invitationId: i.id, recipient: i.recipient, name: name(i.recipient, null), revoke: canRevoke }))
    : [];
  const onlyMe = rows.length === 0 || rows.every((r) => r.isMe);
  return {
    rows,
    empty: onlyMe ? people.onlyMe : null,
    inviteAction: canInvite ? { label: people.invite } : null,
    inProgress,
    outstanding,
  };
}

/** The Person screen's name field (row 673): the text shown, and whether a Save is still writing it. */
export interface PetnameField {
  draft: string;
  pending: boolean;
}

export type PetnameFieldEvent =
  | { type: "type"; text: string }
  /** The name the LocalStore holds for this person now (its sync effect). */
  | { type: "synced"; petname: string | null }
  | { type: "save_started" }
  /** `saved` is the text the LocalStore kept ("" when cleared), or undefined when the write failed. */
  | { type: "save_finished"; saved: string | undefined };

/**
 * Typing is not taken while a Save is pending, so the saved name's sync (which lands during that write) can never
 * replace text typed meanwhile. The screen also shows the field as not editable then.
 */
export function petnameField(state: PetnameField, event: PetnameFieldEvent): PetnameField {
  switch (event.type) {
    case "type":
      return state.pending ? state : { ...state, draft: event.text };
    case "synced":
      return { ...state, draft: event.petname ?? "" };
    case "save_started":
      return { ...state, pending: true };
    case "save_finished":
      return { draft: event.saved ?? state.draft, pending: false };
  }
}
