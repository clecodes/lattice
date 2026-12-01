import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorTownshipDelegation,
  authorTreehouseRoleTransfer,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  encodeTreehouseAcceptance,
  materialize,
  signTreehouseAcceptance,
  treehouseCommandDecoders,
  treehouseDelegationStates,
  treehouseSpaceSchema,
  treehouseThreadSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, TreehouseProduct } from "@treetopdevs/lattice-client";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, heads, testIdentity } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";
import { rootCap } from "../support/authoring";

// Row 638 (M2.5) member commands on memory phones over a Group built with lattice-client's own helpers. Frames one
// phone authors reach another through `deliver`, the path a pull uses. Reference: lattice-client's materialize over
// the held frames (the judge), and custody's signature count, which proves a refusal came before any signature.

const judge = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) =>
  materialize(
    product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema,
    carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(product)),
  );

const spaceOf = (phone: CommandPhone) => phone.store.profile(phone.group.space.replica)!.frames;
const threadOf = (phone: CommandPhone) => phone.store.profile(phone.group.thread.replica)!.frames;

/** Everything `from` holds, merged into `to` as a pull would. */
async function syncPhones(from: CommandPhone, to: CommandPhone): Promise<void> {
  await to.deliver(from.group.space.replica, spaceOf(from));
  await to.deliver(from.group.thread.replica, threadOf(from));
}

/** The order replicas were saved in by appendAuthored, recorded on `phone`. */
function recordSaves(phone: CommandPhone): string[] {
  const order: string[] = [];
  const inner = phone.store.appendAuthored.bind(phone.store);
  phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
    await inner(replica, frame);
    order.push(replica);
  };
  return order;
}

/** A Space delegation from the admin's genesis to `who` (so a member holds a grant in the Space too). */
async function spaceGrant(group: Group, who: TestIdentity): Promise<CarrierOpFrame> {
  return authorTownshipDelegation({
    replica: group.space.replica,
    deps: heads(group.space.frames),
    audiencePubkey: who.signer.publicKey,
    parentId: rootCap(group.space.frames),
    ops: ["issue_invitation"],
    roles: [],
    live: false,
    signer: group.admin.signer,
  });
}

async function transferBy(phone: CommandPhone, who: TestIdentity, replica: string, to: string, action: "transfer_admin" | "change_moderator") {
  const product: TreehouseProduct = replica === phone.group.space.replica ? "Treehouse.Space" : "Treehouse.Thread";
  const frames = phone.store.profile(replica)!.frames;
  const live = treehouseDelegationStates(product, frames, replica).filter((s) => s.refusal === null && s.delegation.audience === who.pubkey);
  const role = action === "transfer_admin" ? "admin" : "moderator";
  const parent = live.map((s) => s.delegation).filter((d) => d.roles.includes(role)).at(-1)!;
  return (await authorTreehouseRoleTransfer({ replica, deps: heads(frames), signer: who.signer, parent, recipient: to, action })).frame;
}

test("removeMember revokes every live grant of the member, Threads before the Space, then signs remove_member", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice] = group.members as [TestIdentity];
  group.space.frames.push(await spaceGrant(group, alice));
  const phone = await openPhone({ group });
  try {
    const saves = recordSaves(phone);
    const signs = phone.signs.count;
    const removed = await phone.session.removeMember(alice.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.equal(removed.value.revocations.length, 2, "the Thread grant and the Space grant");
    assert.ok(removed.value.removal !== null);
    assert.deepEqual(saves, [group.thread.replica, group.space.replica, group.space.replica], "Thread revocation, Space revocation, then remove_member");
    assert.equal(phone.signs.count - signs, 3, "one signature per frame");
    const space = judge("Treehouse.Space", spaceOf(phone));
    const thread = judge("Treehouse.Thread", threadOf(phone));
    for (const id of [...removed.value.revocations, removed.value.removal]) assert.ok(!space.quarantineReasons.has(id) && !thread.quarantineReasons.has(id), "the judge counts it");
    assert.ok(!(space.state.members as string[]).includes(alice.pubkey), "alice is no longer a member");
    for (const [product, replica, frames] of [
      ["Treehouse.Thread", group.thread.replica, threadOf(phone)],
      ["Treehouse.Space", group.space.replica, spaceOf(phone)],
    ] as const)
      for (const s of treehouseDelegationStates(product, frames, replica).filter((s) => s.delegation.audience === alice.pubkey))
        assert.equal(s.refusal, "revoked_capability", `alice's ${product} grant is revoked`);
    const models = phone.session.read();
    assert.equal(models.roster.members.find((m) => m.pubkey === alice.pubkey)?.removalPending, true, "Removing… until the relay has it");
  } finally {
    await phone.close();
  }
});

test("removeMember refuses self, the root, a role holder and a non-member with nothing signed", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  try {
    const signs = admin.signs.count;
    assert.deepEqual(await admin.session.removeMember(group.admin.pubkey), { ok: false, reason: "self" });
    assert.deepEqual(await admin.session.removeMember(testIdentity("stranger").pubkey), { ok: false, reason: "not_a_member" });
    // Alice becomes the Thread moderator: she holds a role, so she can't be removed until it is handed on.
    await admin.deliver(group.thread.replica, [await transferBy(admin, group.admin, group.thread.replica, alice.pubkey, "change_moderator")]);
    assert.deepEqual(await admin.session.removeMember(alice.pubkey), { ok: false, reason: "holds_role" });
    assert.equal(admin.signs.count, signs, "nothing signed");
    // Bob becomes admin; on his phone the root (still the Space moderator) is refused as the root first.
    await admin.deliver(group.space.replica, [await transferBy(admin, group.admin, group.space.replica, bob.pubkey, "transfer_admin")]);
    const bobPhone = await openPhone({ group, as: () => bob });
    try {
      await syncPhones(admin, bobPhone);
      assert.deepEqual(await bobPhone.session.removeMember(group.admin.pubkey), { ok: false, reason: "is_root" });
      assert.equal(bobPhone.signs.count, 0, "nothing signed");
    } finally {
      await bobPhone.close();
    }
  } finally {
    await admin.close();
  }
});

test("removeMember after a crash between revocation and removal authors only remove_member", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  try {
    const inner = phone.store.appendAuthored.bind(phone.store);
    let saves = 0;
    phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
      if (++saves === 2) throw new Error("crash");
      return inner(replica, frame);
    };
    assert.deepEqual(await phone.session.removeMember(alice.pubkey), { ok: false, reason: "storage_failed" });
    assert.equal(phone.threadProfile().outbox.length, 1, "the revocation was saved before the crash");
    phone.store.appendAuthored = inner;
    const signs = phone.signs.count;
    const again = await phone.session.removeMember(alice.pubkey);
    assert.ok(again.ok, JSON.stringify(again));
    assert.deepEqual(again.value.revocations, [], "the revoked grant is not live, so it is skipped");
    assert.ok(again.value.removal !== null);
    assert.equal(phone.signs.count - signs, 1, "only remove_member is signed");
    // A third call finds nothing left to do and signs nothing.
    const third = await phone.session.removeMember(alice.pubkey);
    assert.deepEqual(third, { ok: true, value: { revocations: [], removal: null } });
    assert.equal(phone.signs.count - signs, 1);
  } finally {
    await phone.close();
  }
});

test("a transferred admin's removeMember refuses grant_not_revocable with nothing signed", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  const alicePhone = await openPhone({ group, as: () => alice });
  try {
    await admin.deliver(group.space.replica, [await transferBy(admin, group.admin, group.space.replica, alice.pubkey, "transfer_admin")]);
    await syncPhones(admin, alicePhone);
    assert.equal(alicePhone.session.read().abilities.replicas[group.space.replica]?.remove_member?.allowed, true, "alice may sign remove_member");
    // Bob's Thread grant was issued by the root, so only the root (or its issuer) can revoke it.
    assert.deepEqual(await alicePhone.session.removeMember(bob.pubkey), { ok: false, reason: "grant_not_revocable" });
    assert.equal(alicePhone.signs.count, 0, "nothing signed");
    // And the root, no longer the admin holder, is refused not_holder: after a transfer no one here can remove bob.
    const signs = admin.signs.count;
    assert.deepEqual(await admin.session.removeMember(bob.pubkey), { ok: false, reason: "not_holder" });
    assert.equal(admin.signs.count, signs, "nothing signed");
  } finally {
    await alicePhone.close();
    await admin.close();
  }
});

test("changeModerator transfers the Space and every held Thread, Threads first, skipping one the target already holds", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const phone = await openPhone({ group });
  try {
    const saves = recordSaves(phone);
    const moved = await phone.session.changeModerator(alice.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.equal(moved.value.transfers.length, 2);
    assert.deepEqual(saves, [group.thread.replica, group.space.replica], "the Thread first, the Space last");
    assert.equal(judge("Treehouse.Space", spaceOf(phone)).state.moderator, alice.pubkey);
    assert.equal(judge("Treehouse.Thread", threadOf(phone)).state.moderator, alice.pubkey);
    assert.deepEqual(await phone.session.changeModerator(alice.pubkey), { ok: false, reason: "already_holds_role" });
  } finally {
    await phone.close();
  }
  // The Thread already moved to bob (another phone of the admin's, say): only the Space is transferred.
  const second = await openPhone({ group });
  try {
    await second.deliver(group.thread.replica, [await transferBy(second, group.admin, group.thread.replica, bob.pubkey, "change_moderator")]);
    const saves = recordSaves(second);
    const moved = await second.session.changeModerator(bob.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.equal(moved.value.transfers.length, 1);
    assert.deepEqual(saves, [group.space.replica]);
    assert.equal(judge("Treehouse.Space", spaceOf(second)).state.moderator, bob.pubkey);
  } finally {
    await second.close();
  }
});

test("changeModerator refuses not_holder with nothing signed where this key holds the moderator nowhere", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const phone = await openPhone({ group, as: () => alice });
  try {
    assert.deepEqual(await phone.session.changeModerator(bob.pubkey), { ok: false, reason: "not_holder" });
    // A key that never carried the role is refused the same way: it does not hold it.
    assert.deepEqual(await phone.session.transferAdmin(bob.pubkey), { ok: false, reason: "not_holder" });
    assert.equal(phone.signs.count, 0, "nothing signed");
  } finally {
    await phone.close();
  }
});

test("transferAdmin round trip admin to A to admin is honored each hop; the stale former holder's transfer is not counted", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  const alicePhone = await openPhone({ group, as: () => alice });
  try {
    const admin1 = await admin.session.transferAdmin(alice.pubkey);
    assert.ok(admin1.ok, JSON.stringify(admin1));
    assert.equal(judge("Treehouse.Space", spaceOf(admin)).state.admin, alice.pubkey);

    // The stale former holder: the app refuses before signing, and a transfer it signs anyway is not counted.
    const signs = admin.signs.count;
    assert.deepEqual(await admin.session.transferAdmin(bob.pubkey), { ok: false, reason: "not_holder" });
    assert.equal(admin.signs.count, signs, "nothing signed");
    const genesis = carrierDelegationsFromFrames([spaceOf(admin)[0]!])[0]!;
    const stale = await authorTreehouseRoleTransfer({
      replica: group.space.replica,
      deps: heads(spaceOf(admin)),
      signer: group.admin.signer,
      parent: genesis,
      recipient: bob.pubkey,
      action: "transfer_admin",
    });
    assert.equal(judge("Treehouse.Space", [...spaceOf(admin), stale.frame]).quarantineReasons.get(stale.frame.id), "transfer_not_holder");

    await syncPhones(admin, alicePhone);
    const back = await alicePhone.session.transferAdmin(group.admin.pubkey);
    assert.ok(back.ok, JSON.stringify(back));
    await syncPhones(alicePhone, admin);
    assert.equal(judge("Treehouse.Space", spaceOf(admin)).state.admin, group.admin.pubkey);
    // Again: the admin's parent is now the delegation alice handed back (its latest acquisition).
    const again = await admin.session.transferAdmin(alice.pubkey);
    assert.ok(again.ok, JSON.stringify(again));
    const space = judge("Treehouse.Space", spaceOf(admin));
    assert.equal(space.state.admin, alice.pubkey);
    for (const id of [admin1.value.id, back.value.id, again.value.id]) assert.equal(space.quarantineReasons.has(id), false, "every hop counts");
  } finally {
    await alicePhone.close();
    await admin.close();
  }
});

test("after changeModerator the former moderator's archiveThread and removeMessage refuse not_holder before signing", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const post = await alice.post(group.thread.frames, "hello");
  group.thread.frames.push(post);
  const phone = await openPhone({ group });
  try {
    assert.ok((await phone.session.changeModerator(alice.pubkey)).ok);
    const signs = phone.signs.count;
    assert.deepEqual(await phone.session.archiveThread(group.thread.replica), { ok: false, reason: "not_holder" });
    assert.deepEqual(await phone.session.removeMessage(group.thread.replica, { root: post.id, latest: post.id }), { ok: false, reason: "not_holder" });
    assert.equal(phone.signs.count, signs, "nothing signed");
  } finally {
    await phone.close();
  }
});

test("after transferAdmin the former admin's issueInvitation and revokeInvitation refuse not_holder before signing", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  try {
    const routed = [group.space.replica, group.thread.replica];
    const issued = await phone.session.issueInvitation(testIdentity("next").pubkey, routed);
    assert.ok(issued.ok);
    assert.ok((await phone.session.transferAdmin(alice.pubkey)).ok);
    const signs = phone.signs.count;
    // The same recipient: an honored invitation exists, and a former admin is still not told it was reused.
    assert.deepEqual(await phone.session.issueInvitation(testIdentity("next").pubkey, routed), { ok: false, reason: "not_holder" });
    assert.deepEqual(await phone.session.revokeInvitation(issued.value.invitationId), { ok: false, reason: "not_holder" });
    assert.equal(phone.signs.count, signs, "nothing signed");
    assert.equal(phone.session.read().abilities.replicas[group.space.replica]?.issue_invitation?.allowed, false, "no Invite");
  } finally {
    await phone.close();
  }
});

test("in the removed phase every signed command refuses removed and every Ability is refused removed", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const post = await alice.post(group.thread.frames, "mine");
  group.thread.frames.push(post);
  const admin = await openPhone({ group });
  const phone = await openPhone({ group, as: () => alice });
  try {
    assert.ok((await admin.session.removeMember(alice.pubkey)).ok);
    await syncPhones(admin, phone);
    const models = phone.session.read();
    assert.equal(models.status.phase, "removed");
    for (const [replica, commands] of Object.entries(models.abilities.replicas))
      for (const [command, ability] of Object.entries(commands))
        assert.deepEqual(ability, { allowed: false, reason: "removed" }, `${replica} ${command}`);
    const ref = { root: post.id, latest: post.id };
    const outcomes = await Promise.all([
      phone.session.postMessage(group.thread.replica, "after"),
      phone.session.editMessage(group.thread.replica, ref, "edited"),
      phone.session.deleteMessage(group.thread.replica, ref),
      phone.session.removeMessage(group.thread.replica, ref),
      phone.session.archiveThread(group.thread.replica),
      phone.session.revokeInvitation("x"),
      phone.session.removeMember(group.admin.pubkey),
      phone.session.changeModerator(group.admin.pubkey),
      phone.session.transferAdmin(group.admin.pubkey),
      phone.session.issueInvitation(testIdentity("other").pubkey, [group.space.replica]),
      phone.session.admitAndGrant("x"),
      phone.session.signAcceptance("x", []),
    ]);
    for (const outcome of outcomes) assert.deepEqual(outcome, { ok: false, reason: "removed" });
    assert.equal(phone.signs.count, 0, "nothing signed");
  } finally {
    await phone.close();
    await admin.close();
  }
});

test("a removed key re-invited and admitted is refused grant_revoked", async () => {
  // Row 636's limit, pinned: an honest removal revokes the key's grant, and lattice-client re-authors the same grant
  // (the same delegation id) on admission, so the same key can't be given posting again.
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  try {
    assert.ok((await phone.session.removeMember(alice.pubkey)).ok);
    const issued = await phone.session.issueInvitation(alice.pubkey, [group.space.replica, group.thread.replica]);
    assert.ok(issued.ok, JSON.stringify(issued));
    const text = encodeTreehouseAcceptance(
      await signTreehouseAcceptance({ replica: group.space.replica, frames: spaceOf(phone), invitationId: issued.value.invitationId, signer: alice.signer }),
    );
    const signs = phone.signs.count;
    assert.deepEqual(await phone.session.admitAndGrant(text), { ok: false, reason: "grant_revoked" });
    assert.equal(phone.signs.count, signs, "nothing signed");
  } finally {
    await phone.close();
  }
});

test("removeMember refuses grant_has_dependents for a member whose grant another key's live grant descends from, with nothing signed", async () => {
  // Alice was moderator and handed it to bob: bob's moderator delegation is parented on alice's, and the judge's
  // revocation reaches every grant on that chain. Removing alice would take bob's role too, so the app refuses.
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  const alicePhone = await openPhone({ group, as: () => alice });
  try {
    assert.ok((await admin.session.changeModerator(alice.pubkey)).ok);
    await syncPhones(admin, alicePhone);
    assert.ok((await alicePhone.session.changeModerator(bob.pubkey)).ok);
    await syncPhones(alicePhone, admin);
    const signs = admin.signs.count;
    assert.deepEqual(await admin.session.removeMember(alice.pubkey), { ok: false, reason: "grant_has_dependents" });
    assert.equal(admin.signs.count, signs, "nothing signed");
    // The reason is real: a revocation of alice's Thread moderator grant, authored directly, uncounts bob's.
    const L = await import("@treetopdevs/lattice-client");
    const frames = threadOf(admin);
    const states = treehouseDelegationStates("Treehouse.Thread", frames, group.thread.replica);
    const aliceModerator = states.find((s) => s.refusal === null && s.delegation.audience === alice.pubkey && s.delegation.roles.includes("moderator"))!;
    const revoke = await L.authorTreehouseGrantRevocation({ replica: group.thread.replica, deps: heads(frames), signer: group.admin.signer, delegationId: aliceModerator.delegation.id });
    const after = treehouseDelegationStates("Treehouse.Thread", [...frames, revoke], group.thread.replica);
    assert.ok(
      after.some((s) => s.delegation.audience === bob.pubkey && s.delegation.roles.includes("moderator") && s.refusal === "revoked_capability"),
      "bob's moderator grant is revoked with alice's",
    );
  } finally {
    await alicePhone.close();
    await admin.close();
  }
});
