import assert from "node:assert/strict";
import { test } from "node:test";
import { authorTreehouseIssueInvitation, authorTreehouseCommand, memberCapability, carrierOpsToSemanticOps, frontier, treehouseCommandDecoders } from "@treetopdevs/lattice-client";
import { buildGroup, testIdentity } from "../support/group_fixture";

// M2.2 InvitationDesk: ceremonies in progress (LocalStore records) by step, and the Space's outstanding
// invitations. Reference: the Space frames authored with lattice-client (an admitted member, an open
// invitation and a revoked one), judged by lattice-client through viewReplica.

test("lists in-progress ceremonies by step and outstanding invitations", async () => {
  const { projectInvitationDesk } = await import("../../src/session/projections/invitation_desk");
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const group = await buildGroup({ members: 1 });
  const open = testIdentity("desk-open");
  const gone = testIdentity("desk-gone");
  const frames = [...group.space.frames];
  const threadFrames = { [group.thread.replica]: group.thread.frames };
  const issue = async (recipient: string) => {
    const issued = await authorTreehouseIssueInvitation({
      signer: group.admin.signer,
      replica: group.space.replica,
      frames,
      threadFrames,
      routes: [{ replica: group.thread.replica }],
      recipient,
    });
    frames.push(issued.frame);
    return issued.frame.id;
  };
  const openId = await issue(open.pubkey);
  const goneId = await issue(gone.pubkey);
  const cap = memberCapability(frames, group.admin.pubkey, group.space.replica, { product: "Treehouse.Space", command: "revoke_invitation" })!;
  frames.push(
    await authorTreehouseCommand({
      product: "Treehouse.Space",
      replica: group.space.replica,
      deps: frontier(carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders("Treehouse.Space"))),
      signer: group.admin.signer,
      capId: cap.id,
      command: { command: "revoke_invitation", invitationId: goneId },
    }),
  );
  const space = viewReplica(group.space.replica, "Treehouse.Space", frames);
  const desk = projectInvitationDesk({
    space,
    ceremonies: [
      { id: `admin:${open.pubkey}`, side: "admin", step: "invitation_on_relay", recipient: open.pubkey, petname: "Ola" },
      { id: "admin:done", side: "admin", step: "admission_on_relay", recipient: "done" },
      { id: "joiner", side: "joiner", step: "request_shown", recipient: "me" },
    ],
  });
  assert.deepEqual(
    desk.ceremonies.map((c) => [c.side, c.step, c.petname ?? null, c.recipient ?? null]),
    [
      ["admin", "invitation_on_relay", "Ola", open.pubkey],
      ["joiner", "request_shown", null, null],
    ],
    "finished ceremonies drop out; a joiner's own key is not listed",
  );
  assert.deepEqual(
    desk.outstandingInvitations.map((i) => [i.id, i.recipient, i.revoked]).sort(),
    [
      [openId, open.pubkey, false],
      [goneId, gone.pubkey, true],
    ].sort(),
    "the admitted member's invitation is not outstanding",
  );
  assert.ok(desk.admittedInvitations.length > 0, "the admitted member's invitation is listed as admitted");
  assert.ok(desk.admittedInvitations.every((id) => id !== openId && id !== goneId));
  assert.deepEqual(projectInvitationDesk({ space: null, ceremonies: [] }), { ceremonies: [], outstandingInvitations: [], admittedInvitations: [] });
});
