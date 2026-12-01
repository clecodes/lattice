import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  authorTreehouseAdmitAndGrant,
  authorTreehouseIssueInvitation,
  carrierOpsToSemanticOps,
  materialize,
  signTreehouseAcceptance,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
} from "@treetopdevs/lattice-client";
import { authorDemoGroupFrames } from "../../src/demo/start_group_frames";
import { personActions } from "../../src/ui/person_view";
import { openPhone } from "../support/command_session";
import { identityFromSeed } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";

// Row 638 over a started group (row 641's demo frames, authorDemoGroupFrames; pure, no relay). The founder roots the
// bounded Space, so it holds the Space's admin and moderator. The Thread's root is the one-shot key T, which holds
// the Thread moderator; the founder has only a moderator delegation from T, not the role. Reference: lattice-client's
// judge (materialize) over the frames.

const nonce = () => randomBytes(32).toString("base64url");

/** A started group with one admitted member, as the founder's phone would hold it. */
async function startedGroup(): Promise<{ group: Group; member: TestIdentity }> {
  const founder = identityFromSeed("founder", randomBytes(32));
  const member = identityFromSeed("member", randomBytes(32));
  const frames = await authorDemoGroupFrames({ founder: founder.signer, name: "Started", spaceNonce: nonce(), threadNonce: nonce() });
  const space = [...frames.space];
  const thread = [...frames.thread];
  // The member is invited to the Thread and admitted, as the founder's phone would admit them.
  const threadFrames = { [frames.threadReplica]: thread };
  const issued = await authorTreehouseIssueInvitation({
    signer: founder.signer,
    replica: frames.spaceReplica,
    frames: space,
    threadFrames,
    routes: [{ replica: frames.threadReplica }],
    recipient: member.pubkey,
  });
  space.push(issued.frame);
  const acceptance = await signTreehouseAcceptance({ replica: frames.spaceReplica, frames: space, invitationId: issued.frame.id, signer: member.signer });
  const admitted = await authorTreehouseAdmitAndGrant({ signer: founder.signer, replica: frames.spaceReplica, frames: space, threadFrames, acceptance });
  assert.ok(admitted.admit, "the member is admitted");
  space.push(admitted.admit);
  for (const grant of admitted.grants) thread.push(grant.frame);
  return {
    group: { admin: founder, members: [member], space: { replica: frames.spaceReplica, frames: space }, thread: { replica: frames.threadReplica, frames: thread } },
    member,
  };
}

test("the founder holds the Space roles but not the Thread moderator; changeModerator refuses not_holder and Make moderator is hidden", async () => {
  const { group, member } = await startedGroup();
  const phone = await openPhone({ group, chainedThreadGrants: true });
  try {
    const m = phone.session.read();
    const space = m.abilities.replicas[group.space.replica]!;
    assert.deepEqual(space.transfer_admin, { allowed: true });
    assert.deepEqual(space.change_moderator, { allowed: true });
    assert.deepEqual(m.abilities.replicas[group.thread.replica]?.change_moderator, { allowed: false, reason: "not_holder" });
    assert.notEqual(m.roster.threadModerators[group.thread.replica], group.admin.pubkey, "T, not the founder, is the Thread moderator");
    const signs = phone.signs.count;
    assert.deepEqual(await phone.session.changeModerator(member.pubkey), { ok: false, reason: "not_holder" });
    assert.equal(phone.signs.count, signs, "nothing signed");
    const entry = m.roster.members.find((e) => e.pubkey === member.pubkey) ?? null;
    assert.ok(entry, "the member is in the roster");
    const ids = personActions({
      entry,
      abilities: m.abilities,
      space: group.space.replica,
      threadModerators: m.roster.threadModerators,
    missingThreads: m.roster.missingThreads,
      myKey: group.admin.pubkey,
      phase: m.status.phase ?? "member",
      name: "Member",
    }).map((a) => a.id);
    assert.ok(!ids.includes("make_moderator"), "Make moderator is hidden");
    assert.ok(ids.includes("transfer_admin"), "Transfer admin is offered");
  } finally {
    await phone.close();
  }
});

test("transferAdmin is honored on the bounded Space", async () => {
  const { group, member } = await startedGroup();
  const phone = await openPhone({ group, chainedThreadGrants: true });
  try {
    const moved = await phone.session.transferAdmin(member.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    const frames = phone.store.profile(group.space.replica)!.frames;
    const judged = materialize(treehouseSpaceSchema, carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders("Treehouse.Space")));
    assert.equal(judged.quarantineReasons.has(moved.value.id), false, "the judge counts it");
    assert.equal(judged.state.admin, member.pubkey);
    assert.deepEqual(phone.session.read().abilities.replicas[group.space.replica]?.transfer_admin, { allowed: false, reason: "not_holder" });
  } finally {
    await phone.close();
  }
});
