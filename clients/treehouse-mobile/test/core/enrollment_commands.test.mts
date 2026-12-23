import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorTreehouseIssueInvitation,
  authorTreehouseRoleTransfer,
  carrierDelegationsFromFrames,
  encodeTreehouseAcceptance,
  signTreehouseAcceptance,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { authorAs } from "../support/authoring";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, heads, testIdentity } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";

// M2.2 enrollment commands on one admin phone over a memory store (row 624 review round 1). Frames other
// phones author arrive through `deliver`, the path a pull uses, so they are never in this phone's outbox.
// Reference: lattice-client's own authoring and judge (the transfer that makes a candidate stale_holder is
// lattice-client's authorTreehouseRoleTransfer); no relay runs here.

const routed = (group: Group) => [group.space.replica, group.thread.replica];

async function invitationFor(phone: CommandPhone, recipient: TestIdentity): Promise<CarrierOpFrame> {
  const space = phone.store.profile(phone.group.space.replica)!.frames;
  const issued = await authorTreehouseIssueInvitation({
    signer: phone.group.admin.signer,
    replica: phone.group.space.replica,
    frames: space,
    threadFrames: { [phone.group.thread.replica]: phone.group.thread.frames },
    routes: [{ replica: phone.group.thread.replica }],
    recipient: recipient.pubkey,
  });
  await phone.deliver(phone.group.space.replica, [issued.frame]);
  return issued.frame;
}

async function acceptanceText(phone: CommandPhone, joiner: TestIdentity, invitationId: string): Promise<string> {
  const frames = phone.store.profile(phone.group.space.replica)!.frames;
  return encodeTreehouseAcceptance(await signTreehouseAcceptance({ replica: phone.group.space.replica, frames, invitationId, signer: joiner.signer }));
}

/** The admin role moved to another key, signed by the current holder: what a pull could merge at any time. */
async function adminTransfer(phone: CommandPhone): Promise<CarrierOpFrame> {
  const frames = phone.store.profile(phone.group.space.replica)!.frames;
  const parent = carrierDelegationsFromFrames([frames[0]!])[0]!;
  const { frame } = await authorTreehouseRoleTransfer({
    replica: phone.group.space.replica,
    deps: heads(frames),
    signer: phone.group.admin.signer,
    parent,
    recipient: testIdentity("next-admin").pubkey,
    action: "transfer_admin",
  });
  return frame;
}

const outboxes = (phone: CommandPhone) => [phone.group.space.replica, phone.group.thread.replica].map((r) => phone.store.profile(r)?.outbox.length ?? 0);

test("pulled invitation, admit and grant count as on the relay without an ack", async () => {
  const phone = await openPhone({ members: 1 });
  try {
    const member = phone.group.members[0]!;
    const facts = phone.session.admissionFacts(member.pubkey);
    assert.ok(facts);
    assert.equal(facts.invitationOnRelay, true, "the invitation was pulled, so the relay holds it");
    assert.ok(facts.admitId);
    assert.equal(facts.grantIds.length, 1);
    assert.equal(facts.admissionOnRelay, true);
  } finally {
    await phone.close();
  }
});

test("a quarantined admit_member is never the admission, and an unacknowledged honored admit is not on the relay", async () => {
  const phone = await openPhone({ members: 0 });
  try {
    const joiner = testIdentity("joiner");
    const invitation = await invitationFor(phone, joiner);
    const acceptance = await acceptanceText(phone, joiner, invitation.id);
    // A stranger with no capability authors an admit for the same invitation; it is pulled before the admin's.
    const strangerAdmit = await authorAs(
      testIdentity("stranger"),
      "Treehouse.Space",
      phone.store.profile(phone.group.space.replica)!.frames,
      { command: "admit_member", invitationId: invitation.id, recipient: joiner.pubkey, level: "member", acceptance: "AAAA" },
      null,
    );
    await phone.deliver(phone.group.space.replica, [strangerAdmit]);
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.ok(admitted.value.admit, "the honored admit was authored (the stranger's does not count)");
    const facts = phone.session.admissionFacts(joiner.pubkey, invitation.id)!;
    assert.equal(facts.admitId, admitted.value.admit);
    assert.notEqual(facts.admitId, strangerAdmit.id);
    assert.equal(facts.admissionOnRelay, false, "the honored admit is still in the outbox");
  } finally {
    await phone.close();
  }
});

test("issueInvitation reuse and admissionFacts name the same invitation, and a saved id is kept", async () => {
  const phone = await openPhone({ members: 0 });
  try {
    const joiner = testIdentity("joiner");
    const first = await invitationFor(phone, joiner);
    const second = await invitationFor(phone, joiner);
    const signs = phone.signs.count;
    const issued = await phone.session.issueInvitation(joiner.pubkey, routed(phone.group));
    assert.ok(issued.ok && issued.value.reused, JSON.stringify(issued));
    assert.equal(phone.signs.count, signs, "nothing signed");
    assert.equal(phone.session.admissionFacts(joiner.pubkey)?.invitationId, issued.value.invitationId);
    assert.equal(phone.session.admissionFacts(joiner.pubkey, first.id)?.invitationId, first.id);
    assert.equal(phone.session.admissionFacts(joiner.pubkey, second.id)?.invitationId, second.id);
  } finally {
    await phone.close();
  }
});

test("overlapping issueInvitation calls for one recipient author one invitation (#267 review)", async () => {
  const phone = await openPhone({ members: 0 });
  try {
    const joiner = testIdentity("joiner");
    const signs = phone.signs.count;
    const [first, second] = await Promise.all([
      phone.session.issueInvitation(joiner.pubkey, routed(phone.group)),
      phone.session.issueInvitation(joiner.pubkey, routed(phone.group)),
    ]);
    assert.ok(first.ok && second.ok, JSON.stringify([first, second]));
    assert.equal(first.value.invitationId, second.value.invitationId);
    assert.deepEqual([first.value.reused, second.value.reused], [false, true], "the second waits and reuses");
    assert.equal(phone.signs.count, signs + 1, "one invitation signed");
    const held = phone.store.profile(phone.group.space.replica)!.frames.filter((f) => f.id === first.value.invitationId);
    assert.equal(held.length, 1);
  } finally {
    await phone.close();
  }
});

test("reusing an invitation whose scoped Thread is not held refuses thread_not_available", async () => {
  const group = await buildGroup({ members: 0 });
  const phone = await openPhone({ group, holdThread: false });
  try {
    const joiner = testIdentity("joiner");
    await invitationFor(phone, joiner);
    assert.deepEqual(await phone.session.issueInvitation(joiner.pubkey, routed(group)), { ok: false, reason: "thread_not_available" });
  } finally {
    await phone.close();
  }
});

test("an invitation the judge rejects after a transfer merged while custody signed is refused and not saved", async () => {
  let merge: (() => Promise<void>) | null = null;
  const phone = await openPhone({
    members: 0,
    async onSign() {
      const run = merge;
      merge = null;
      if (run) await run();
    },
  });
  try {
    const transfer = await adminTransfer(phone);
    merge = () => phone.deliver(phone.group.space.replica, [transfer]);
    const before = phone.store.profile(phone.group.space.replica)!.frames.length;
    const issued = await phone.session.issueInvitation(testIdentity("joiner").pubkey, routed(phone.group));
    assert.deepEqual(issued, { ok: false, reason: "quarantined" });
    assert.equal(phone.store.profile(phone.group.space.replica)!.frames.length, before + 1, "only the merged transfer is held");
    assert.deepEqual(outboxes(phone), [0, 0], "nothing queued");
  } finally {
    await phone.close();
  }
});

test("an admission the judge rejects after a transfer merged while custody signed is refused and nothing is saved", async () => {
  let merge: (() => Promise<void>) | null = null;
  const phone = await openPhone({
    members: 0,
    async onSign() {
      const run = merge;
      merge = null;
      if (run) await run();
    },
  });
  try {
    const joiner = testIdentity("joiner");
    const invitation = await invitationFor(phone, joiner);
    const acceptance = await acceptanceText(phone, joiner, invitation.id);
    const transfer = await adminTransfer(phone);
    merge = () => phone.deliver(phone.group.space.replica, [transfer]);
    const threadBefore = phone.store.profile(phone.group.thread.replica)!.frames.length;
    assert.deepEqual(await phone.session.admitAndGrant(acceptance), { ok: false, reason: "quarantined" });
    assert.deepEqual(outboxes(phone), [0, 0], "neither the admit nor the grant is queued");
    assert.equal(phone.store.profile(phone.group.thread.replica)!.frames.length, threadBefore, "no grant saved");
  } finally {
    await phone.close();
  }
});

test("bounded Thread: the grant is chained from this key's own unleased one, else thread_key_unavailable before signing", async () => {
  // Rows 641 and 758: this phone's key roots the Space and another key roots the bounded Thread. Reference:
  // lattice-client's judge.
  const lattice = await import("@treetopdevs/lattice-client");
  const { randomBytes } = await import("node:crypto");
  const { heads } = await import("../support/group_fixture");
  const { authorDemoGroupFrames } = await import("../../src/demo/start_group_frames");
  const founder = testIdentity("founder"), root = testIdentity("thread-root"), joiner = testIdentity("joiner");
  const nonce = () => randomBytes(32).toString("base64url");
  const live = (frames: readonly CarrierOpFrame[], replica: string, who: TestIdentity) =>
    lattice.liveTreehouseDelegations("Treehouse.Thread", frames, replica).filter((d) => d.audience === who.pubkey);
  for (const own of ["unleased", "leased", "none"] as const) {
    const demo = await authorDemoGroupFrames({ founder: founder.signer, name: "Garden", spaceNonce: nonce(), threadNonce: nonce() });
    const replica = await lattice.bindTownshipReplica(`replica:treehouse:thread:${nonce()}#authority:bounded-continuation-v1`, root.signer.publicKey);
    const genesis = await lattice.authorTownshipGenesis({ replica, signer: root.signer,
      ops: [...lattice.treehouseCommandDecoders("Treehouse.Thread").keys()], roles: ["moderator"], policies: {} });
    const rootCap = lattice.carrierDelegationsFromFrames([genesis])[0]!.id;
    const thread = [genesis, await lattice.authorTreehouseCommand({ product: "Treehouse.Thread", replica, deps: [genesis.id],
      signer: root.signer, capId: rootCap, command: { command: "create_thread", title: "General" } })];
    if (own !== "none")
      thread.push(await lattice.authorTownshipDelegation({ replica, deps: heads(thread), audiencePubkey: founder.signer.publicKey, parentId: rootCap,
        ops: ["post", "author_edit", "author_tombstone"], roles: [], live: false, signer: root.signer, ...(own === "leased" ? { expiresEpoch: 3 } : {}) }));
    const mine = live(thread, replica, founder);
    assert.equal(mine.length, own === "none" ? 0 : 1, "the fixture's own grant is live");
    // The demo Space's first two frames, then its reference to this Thread instead of the demo's.
    const base = demo.space.slice(0, -1);
    const space = [...base, await lattice.authorTreehouseCommand({ product: "Treehouse.Space", replica: demo.spaceReplica, deps: heads(base),
      signer: founder.signer, capId: lattice.carrierDelegationsFromFrames([base[0]!])[0]!.id,
      command: { command: "create_thread", title: "General", threadReplica: replica } })];
    const group: Group = { admin: founder, members: [], space: { replica: demo.spaceReplica, frames: space }, thread: { replica, frames: thread } };
    const phone = await openPhone({ group });
    try {
      const issued = await phone.session.issueInvitation(joiner.pubkey, routed(group));
      assert.ok(issued.ok, "the root of the Space invites into the bounded Thread");
      const text = await acceptanceText(phone, joiner, issued.value.invitationId);
      const signsBefore = phone.signs.count;
      const admitted = await phone.session.admitAndGrant(text);
      if (own !== "unleased") {
        assert.deepEqual(admitted, { ok: false, reason: "thread_key_unavailable" }, own);
        assert.equal(phone.signs.count, signsBefore, `${own}: nothing signed`);
        continue;
      }
      assert.ok(admitted.ok, `admitted: ${JSON.stringify(admitted)}`);
      assert.equal(admitted.value.grants.length, 1);
      const held = phone.threadProfile().frames;
      const theirs = live(held, replica, joiner);
      assert.equal(theirs.length, 1, "the joiner's grant is live");
      assert.equal(theirs[0]!.parent_id, mine[0]!.id, "chained from this key's own Thread delegation");
      const posted = await joiner.post(held, "hello from the joiner");
      const judged = lattice.observeTreehouse("Treehouse.Thread",
        lattice.carrierOpsToSemanticOps([...held, posted], {}, lattice.treehouseCommandDecoders("Treehouse.Thread")));
      assert.equal(judged.quarantineReasons.size, 0, "the joiner's post counts");
    } finally {
      await phone.close();
    }
  }
});

test("admitting into a bounded Thread this phone does not hold yet refuses thread_not_available before signing", async () => {
  const { randomBytes } = await import("node:crypto");
  const { authorDemoGroupFrames } = await import("../../src/demo/start_group_frames");
  const founder = testIdentity("founder"), joiner = testIdentity("joiner");
  const nonce = () => randomBytes(32).toString("base64url");
  const demo = await authorDemoGroupFrames({ founder: founder.signer, name: "Garden", spaceNonce: nonce(), threadNonce: nonce() });
  const group: Group = { admin: founder, members: [], space: { replica: demo.spaceReplica, frames: demo.space },
    thread: { replica: demo.threadReplica, frames: demo.thread } };
  const phone = await openPhone({ group, holdThread: false });
  try {
    const invitation = await invitationFor(phone, joiner);
    const text = await acceptanceText(phone, joiner, invitation.id);
    const signsBefore = phone.signs.count;
    assert.deepEqual(await phone.session.admitAndGrant(text), { ok: false, reason: "thread_not_available" });
    assert.equal(phone.signs.count, signsBefore, "nothing signed");
  } finally {
    await phone.close();
  }
});

test("issueInvitation never hands back a spent invitation: a current member's admitted one refuses already_admitted (row 670)", async () => {
  const phone = await openPhone({ members: 1 });
  try {
    const member = phone.group.members[0]!;
    const spent = phone.session.admissionFacts(member.pubkey);
    assert.ok(spent?.admitId, "the fixture admitted them");
    const signs = phone.signs.count;
    const issued = await phone.session.issueInvitation(member.pubkey, routed(phone.group));
    assert.deepEqual(issued, { ok: false, reason: "already_admitted" });
    assert.equal(phone.signs.count, signs, "nothing signed");
  } finally {
    await phone.close();
  }
});

test("revoking an invitation the held Space counts an honored admit for refuses already_admitted with nothing signed (row 672)", async () => {
  const phone = await openPhone({ members: 1 });
  try {
    const member = phone.group.members[0]!;
    const invitationId = phone.session.admissionFacts(member.pubkey)!.invitationId;
    assert.ok(phone.session.read().invitations.admittedInvitations.includes(invitationId));
    const signs = phone.signs.count;
    const before = outboxes(phone);
    assert.deepEqual(await phone.session.revokeInvitation(invitationId), { ok: false, reason: "already_admitted" });
    assert.equal(phone.signs.count, signs, "nothing signed");
    assert.deepEqual(outboxes(phone), before, "nothing queued");
  } finally {
    await phone.close();
  }
});
