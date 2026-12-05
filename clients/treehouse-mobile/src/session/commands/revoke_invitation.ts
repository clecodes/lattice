import { carrierOpsToSemanticOps, observeTreehouse, treehouseCommandDecoders } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import type { Outcome, RevokeRefusal } from "../outcomes";
import { runCommand } from "./pipeline";
import type { CommandContext } from "./pipeline";

/** True when the judged Space state already lists `invitationId` as revoked (a quarantined revoke does not count). */
export function revokedInSpace(frames: readonly CarrierOpFrame[], invitationId: string): boolean {
  if (frames.length === 0) return false;
  const ops = carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders("Treehouse.Space"));
  const revoked = (observeTreehouse("Treehouse.Space", ops).state as { revoked_invitations?: unknown }).revoked_invitations;
  return Array.isArray(revoked) && revoked.includes(invitationId);
}

/**
 * revokeInvitation(space, invitationId): revoke_invitation, admin holder only (M2.4). Refused early as
 * `already_revoked` when the held Space already counts a revoke of that id, so nothing is signed twice. An
 * admitted invitation is not refused here: the judge decides, and the UI does not offer revoke for one.
 */
export function revokeInvitation(ctx: CommandContext, space: string, invitationId: string): Promise<Outcome<{ id: string }, RevokeRefusal>> {
  return runCommand<RevokeRefusal>(ctx, {
    replica: space,
    product: "Treehouse.Space",
    command: { command: "revoke_invitation", invitationId },
    refuseEarly: (frames) => (revokedInSpace(frames, invitationId) ? "already_revoked" : null),
  });
}
