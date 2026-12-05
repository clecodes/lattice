import { honoredCommands } from "./replica_view";
import type { ReplicaView } from "./replica_view";

// InvitationDesk (03): ceremonies in progress on this phone with their saved step, and the Space's outstanding
// invitations (honored, not yet admitted), each with its revoked flag. Inputs: the LocalStore ceremony records
// (plain JSON, read structurally here) and the judged Space view. The People tab renders it in M2.4.

export interface DeskCeremonyInput {
  id: string;
  side: "joiner" | "admin";
  step: string;
  recipient: string;
  petname?: string;
  refusal?: string;
}

export interface InvitationDesk {
  ceremonies: { id: string; side: "joiner" | "admin"; step: string; recipient?: string; petname?: string; refusal?: string }[];
  outstandingInvitations: { id: string; recipient: string; revoked: boolean }[];
  /** Invitations the judged Space counts an honored admit_member for (spent: never offered or revoked again). */
  admittedInvitations: string[];
}

export function projectInvitationDesk(inputs: { ceremonies: readonly DeskCeremonyInput[]; space: ReplicaView | null }): InvitationDesk {
  const ceremonies = [...inputs.ceremonies]
    .filter((c) => c.step !== "ready" && c.step !== "admission_on_relay")
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => ({
      id: c.id,
      side: c.side,
      step: c.step,
      ...(c.side === "admin" ? { recipient: c.recipient } : {}),
      ...(c.petname ? { petname: c.petname } : {}),
      ...(c.refusal ? { refusal: c.refusal } : {}),
    }));
  const space = inputs.space;
  if (space === null) return { ceremonies, outstandingInvitations: [], admittedInvitations: [] };
  const admitted = new Set(honoredCommands(space, "admit_member").map((op) => op.commandArgs?.[0] as string));
  const revoked = new Set(Array.isArray(space.state.revoked_invitations) ? (space.state.revoked_invitations as unknown[]) : []);
  const outstandingInvitations = honoredCommands(space, "issue_invitation")
    .filter((op) => !admitted.has(op.id))
    .map((op) => ({ id: op.id, recipient: op.commandArgs?.[0] as string, revoked: revoked.has(op.id) }));
  return { ceremonies, outstandingInvitations, admittedInvitations: [...admitted].sort() };
}
