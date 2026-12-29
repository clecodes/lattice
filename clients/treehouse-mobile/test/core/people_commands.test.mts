import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorTownshipDelegation,
  authorTownshipGenesis,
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
import { authorAs, rootCap } from "../support/authoring";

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

test("a removed key re-invited and admitted posts again, and can be removed again", async () => {
  // Row 636: an honest removal revokes the key's grant for good. The fresh invitation is issued after the removal, so
  // lattice-client authors a grant with a new id for it.
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  const alicePhone = await openPhone({ group, as: () => alice });
  try {
    assert.ok((await phone.session.removeMember(alice.pubkey)).ok);
    const issued = await phone.session.issueInvitation(alice.pubkey, [group.space.replica, group.thread.replica]);
    assert.ok(issued.ok, JSON.stringify(issued));
    const text = encodeTreehouseAcceptance(
      await signTreehouseAcceptance({ replica: group.space.replica, frames: spaceOf(phone), invitationId: issued.value.invitationId, signer: alice.signer }),
    );
    const admitted = await phone.session.admitAndGrant(text);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    const facts = phone.session.admissionFacts(alice.pubkey, issued.value.invitationId)!;
    assert.equal(facts.threads.length, 1);
    assert.equal(facts.grantIds.length, facts.threads.length, "a live grant in every thread");

    await syncPhones(phone, alicePhone);
    assert.equal(alicePhone.session.read().status.phase, "member");
    const posted = await alicePhone.session.postMessage(group.thread.replica, "back again");
    assert.ok(posted.ok, JSON.stringify(posted));
    const thread = judge("Treehouse.Thread", threadOf(alicePhone));
    assert.equal(thread.quarantineReasons.get(posted.value.id), undefined, "the judge counts the post");

    await syncPhones(alicePhone, phone);
    const again = await phone.session.removeMember(alice.pubkey);
    assert.ok(again.ok, JSON.stringify(again));
    const states = treehouseDelegationStates("Treehouse.Thread", threadOf(phone), group.thread.replica);
    assert.deepEqual(states.filter((s) => s.refusal === null && s.delegation.audience === alice.pubkey), [], "no live grant of hers");
  } finally {
    await alicePhone.close();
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

// ---- Review round 1 (row 638) -----------------------------------------------------------------------------------

test("roleParent picks the current acquisition from the judge's order, whatever order the frames arrived in", async () => {
  const { roleParent } = await import("../../src/session/projections/abilities");
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const admin = await openPhone({ group });
  const alicePhone = await openPhone({ group, as: () => alice });
  try {
    assert.ok((await admin.session.transferAdmin(alice.pubkey)).ok);
    await syncPhones(admin, alicePhone);
    const back = await alicePhone.session.transferAdmin(group.admin.pubkey);
    assert.ok(back.ok, JSON.stringify(back));
    const frames = spaceOf(alicePhone);
    // The delegation alice's transfer back introduced: the admin's current acquisition.
    const handedBack = carrierDelegationsFromFrames(frames.filter((f) => f.id === back.value.id))[0]!;
    // A narrower self-delegation the root also carries the admin role on, introduced by a plain grant last.
    const narrow = await authorTownshipDelegation({
      replica: group.space.replica,
      deps: heads(frames),
      audiencePubkey: group.admin.signer.publicKey,
      parentId: rootCap(frames),
      ops: ["remove_member"],
      roles: ["admin"],
      live: false,
      signer: group.admin.signer,
    });
    const all = [...frames, narrow];
    assert.ok(
      treehouseDelegationStates("Treehouse.Space", all, group.space.replica).some((s) => s.refusal === null && s.delegation.ops.length === 1 && s.delegation.roles.includes("admin")),
      "the judge honors the narrow grant, so it is a real candidate",
    );
    for (const order of [all, [...all].reverse()]) {
      const parent = roleParent(viewReplica(group.space.replica, "Treehouse.Space", order), group.admin.pubkey, "admin");
      assert.equal(parent?.id, handedBack.id, "the delegation alice handed back, never the genesis or the narrow grant");
    }
  } finally {
    await alicePhone.close();
    await admin.close();
  }
});

test("removeMember and changeModerator refuse thread_not_available while a referenced Thread is not held with frames, with nothing signed", async () => {
  const { personActions } = await import("../../src/ui/person_view");
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  for (const adopted of [false, true]) {
    // The Space references the Thread; the phone has not adopted it, or adopted it before its first pull.
    const phone = await openPhone({ group, holdThread: false });
    try {
      if (adopted) await phone.store.adopt(group.thread.replica, "Treehouse.Thread");
      assert.deepEqual(await phone.session.removeMember(alice.pubkey), { ok: false, reason: "thread_not_available" }, `adopted ${adopted}`);
      assert.deepEqual(await phone.session.changeModerator(alice.pubkey), { ok: false, reason: "thread_not_available" }, `adopted ${adopted}`);
      assert.equal(phone.signs.count, 0, "nothing signed");
      const m = phone.session.read();
      assert.deepEqual(m.roster.missingThreads, [group.thread.replica]);
      const entry = m.roster.members.find((e) => e.pubkey === alice.pubkey)!;
      assert.equal(entry.removeRefusal, "thread_not_available");
      const ids = personActions({
        entry,
        abilities: m.abilities,
        space: group.space.replica,
        threadModerators: m.roster.threadModerators,
        missingThreads: m.roster.missingThreads,
        myKey: group.admin.pubkey,
        phase: m.status.phase ?? "member",
        name: "Alice",
      }).map((a) => a.id);
      assert.deepEqual(ids, ["transfer_admin"], "neither Remove nor Make moderator is offered");
    } finally {
      await phone.close();
    }
  }
});

test("a grant of the member merged while custody signs is revoked too: the removal is planned again before saving", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const late = await spaceGrant(group, alice);
  let phone!: CommandPhone;
  let delivered = false;
  phone = await openPhone({
    group,
    onSign: async () => {
      if (delivered) return;
      delivered = true;
      await phone.deliver(group.space.replica, [late]);
    },
  });
  try {
    assert.ok(
      treehouseDelegationStates("Treehouse.Space", [...group.space.frames, late], group.space.replica).some((s) => s.refusal === null && s.delegation.audience === alice.pubkey),
      "the late grant is live",
    );
    const removed = await phone.session.removeMember(alice.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.equal(removed.value.revocations.length, 2, "the Thread grant and the late Space grant");
    for (const [product, replica, frames] of [
      ["Treehouse.Thread", group.thread.replica, threadOf(phone)],
      ["Treehouse.Space", group.space.replica, spaceOf(phone)],
    ] as const)
      for (const s of treehouseDelegationStates(product, frames, replica).filter((s) => s.delegation.audience === alice.pubkey))
        assert.equal(s.refusal, "revoked_capability", `alice's ${product} grant ${s.delegation.id} is revoked`);
  } finally {
    await phone.close();
  }
});

test("a dependent grant merged while custody signs refuses grant_has_dependents and nothing is saved", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const aliceGrant = treehouseDelegationStates("Treehouse.Thread", group.thread.frames, group.thread.replica).find(
    (s) => s.refusal === null && s.delegation.audience === alice.pubkey,
  )!.delegation;
  // Alice passes posting on to bob, parented on her own grant: revoking hers would take bob's too.
  const child = await authorTownshipDelegation({
    replica: group.thread.replica,
    deps: heads(group.thread.frames),
    audiencePubkey: bob.signer.publicKey,
    parentId: aliceGrant.id,
    ops: ["post"],
    roles: [],
    live: false,
    signer: alice.signer,
  });
  assert.ok(
    treehouseDelegationStates("Treehouse.Thread", [...group.thread.frames, child], group.thread.replica).some((s) => s.delegation.id !== aliceGrant.id && s.delegation.parent_id === aliceGrant.id && s.refusal === null),
    "the judge honors bob's child grant",
  );
  let phone!: CommandPhone;
  let delivered = false;
  phone = await openPhone({
    group,
    onSign: async () => {
      if (delivered) return;
      delivered = true;
      await phone.deliver(group.thread.replica, [child]);
    },
  });
  try {
    const saves = recordSaves(phone);
    assert.deepEqual(await phone.session.removeMember(alice.pubkey), { ok: false, reason: "grant_has_dependents" });
    assert.deepEqual(saves, [], "nothing saved");
  } finally {
    await phone.close();
  }
});

test("removeMember refuses history_changed with nothing saved when a new grant of the member arrives in every signing round", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  // Delegable Space commands the judge honors in a plain grant (the catalog ops are not); each signature's grant
  // carries a different non-empty subset of them, so every grant is distinct (15 subsets; the three rounds sign 12).
  const ops = ["issue_invitation", "revoke_invitation", "admit_member", "create_thread"];
  const subset = (mask: number) => ops.filter((_, i) => mask & (1 << i));
  let phone!: CommandPhone;
  let n = 0;
  phone = await openPhone({
    group,
    onSign: async () => {
      // A distinct live Space grant to alice on every signature, so each re-plan finds one more target.
      const frames = phone.store.profile(group.space.replica)!.frames;
      const grant = await authorTownshipDelegation({
        replica: group.space.replica,
        deps: heads(frames),
        audiencePubkey: alice.signer.publicKey,
        parentId: rootCap(frames),
        ops: subset(++n),
        roles: [],
        live: false,
        signer: group.admin.signer,
      });
      await phone.deliver(group.space.replica, [grant]);
      const held = phone.store.profile(group.space.replica)!.frames;
      assert.ok(
        treehouseDelegationStates("Treehouse.Space", held, group.space.replica).some((s) => s.refusal === null && s.delegation.id === carrierDelegationsFromFrames([grant])[0]?.id),
        `the grant delivered at signature ${n} is live`,
      );
    },
  });
  try {
    const saves = recordSaves(phone);
    assert.deepEqual(await phone.session.removeMember(alice.pubkey), { ok: false, reason: "history_changed" });
    assert.deepEqual(saves, [], "nothing saved");
  } finally {
    await phone.close();
  }
});

test("a grant of the member merged between removeMember's saves is revoked before it reports success", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  try {
    // After the first save (the Thread revocation), another phone of the root's merges a fresh Space grant to alice.
    const inner = phone.store.appendAuthored.bind(phone.store);
    let late: CarrierOpFrame | null = null;
    phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
      await inner(replica, frame);
      if (late !== null) return;
      const frames = spaceOf(phone);
      late = await authorTownshipDelegation({
        replica: group.space.replica,
        deps: heads(frames),
        audiencePubkey: alice.signer.publicKey,
        parentId: rootCap(frames),
        ops: ["issue_invitation"],
        roles: [],
        live: false,
        signer: group.admin.signer,
      });
      await phone.deliver(group.space.replica, [late]);
    };
    const removed = await phone.session.removeMember(alice.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.ok(late !== null, "the grant arrived during the saves");
    assert.ok(removed.value.removal !== null);
    assert.ok(!(judge("Treehouse.Space", spaceOf(phone)).state.members as string[]).includes(alice.pubkey));
    for (const [product, replica, frames] of [
      ["Treehouse.Thread", group.thread.replica, threadOf(phone)],
      ["Treehouse.Space", group.space.replica, spaceOf(phone)],
    ] as const)
      for (const s of treehouseDelegationStates(product, frames, replica).filter((s) => s.delegation.audience === alice.pubkey))
        assert.equal(s.refusal, "revoked_capability", `alice's ${product} grant ${s.delegation.id} is revoked`);
  } finally {
    await phone.close();
  }
});

/** Alice's removal as the admin's other phone authors it: its Space and Thread frames. */
async function removalElsewhere(group: Group, who: TestIdentity): Promise<{ space: CarrierOpFrame[]; thread: CarrierOpFrame[] }> {
  const other = await openPhone({ group });
  try {
    const removed = await other.session.removeMember(who.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    return { space: spaceOf(other), thread: threadOf(other) };
  } finally {
    await other.close();
  }
}

for (const command of ["transferAdmin", "changeModerator"] as const)
  test(`${command} refuses not_a_member with nothing saved when the recipient's removal merges while custody signs`, async () => {
    const group = await buildGroup({ members: 1 });
    const [alice] = group.members as [TestIdentity];
    const removal = await removalElsewhere(group, alice);
    let phone!: CommandPhone;
    let delivered = false;
    phone = await openPhone({
      group,
      onSign: async () => {
        if (delivered) return;
        delivered = true;
        await phone.deliver(group.thread.replica, removal.thread);
        await phone.deliver(group.space.replica, removal.space);
      },
    });
    try {
      const saves = recordSaves(phone);
      assert.deepEqual(await phone.session[command](alice.pubkey), { ok: false, reason: "not_a_member" });
      assert.ok(delivered, "the removal arrived while custody signed");
      assert.deepEqual(saves, [], "nothing saved");
      const space = judge("Treehouse.Space", spaceOf(phone));
      assert.notEqual(space.state.admin, alice.pubkey);
      assert.notEqual(space.state.moderator, alice.pubkey);
    } finally {
      await phone.close();
    }
  });

test("changeModerator moves a Thread the Space added while custody signed, so no Thread keeps the former moderator", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  // A second Thread and the Space's reference to it, authored by the admin's other phone.
  const genesis = await authorTownshipGenesis({
    replica: `replica:treehouse:thread:late-${Date.now()}`,
    signer: group.admin.signer,
    ops: [...treehouseCommandDecoders("Treehouse.Thread").keys()],
    roles: ["moderator"],
    policies: {},
  });
  const title = await authorAs(group.admin, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Later" }, rootCap([genesis]));
  const reference = await authorAs(group.admin, "Treehouse.Space", group.space.frames, { command: "create_thread", title: "Later", threadReplica: genesis.replica }, rootCap(group.space.frames));
  let phone!: CommandPhone;
  let delivered = false;
  phone = await openPhone({
    group,
    onSign: async () => {
      if (delivered) return;
      delivered = true;
      await phone.deliver(group.space.replica, [reference]);
      await phone.store.adopt(genesis.replica, "Treehouse.Thread");
      await phone.deliver(genesis.replica, [genesis, title]);
    },
  });
  try {
    const moved = await phone.session.changeModerator(alice.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.ok(delivered, "the Thread arrived while custody signed");
    assert.equal(moved.value.transfers.length, 3, "both Threads and the Space");
    assert.equal(judge("Treehouse.Thread", phone.store.profile(genesis.replica)!.frames).state.moderator, alice.pubkey);
    assert.equal(judge("Treehouse.Thread", threadOf(phone)).state.moderator, alice.pubkey);
    assert.equal(judge("Treehouse.Space", spaceOf(phone)).state.moderator, alice.pubkey);
    assert.equal(phone.session.read().roster.moderatorMismatch, false);
  } finally {
    await phone.close();
  }
});

test("removeMember refuses removal_incomplete, with the removal saved, when a new grant of the member merges at every save", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const ops = ["issue_invitation", "revoke_invitation", "admit_member", "create_thread"];
  const subset = (mask: number) => ops.filter((_, i) => mask & (1 << i));
  const phone = await openPhone({ group });
  try {
    const inner = phone.store.appendAuthored.bind(phone.store);
    let n = 0;
    phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
      await inner(replica, frame);
      // A distinct live Space grant to alice after every save, so every post-save re-plan finds more to revoke.
      const frames = spaceOf(phone);
      const grant = await authorTownshipDelegation({
        replica: group.space.replica,
        deps: heads(frames),
        audiencePubkey: alice.signer.publicKey,
        parentId: rootCap(frames),
        ops: subset(++n),
        roles: [],
        live: false,
        signer: group.admin.signer,
      });
      await phone.deliver(group.space.replica, [grant]);
    };
    assert.deepEqual(await phone.session.removeMember(alice.pubkey), { ok: false, reason: "removal_incomplete" });
    assert.ok(!(judge("Treehouse.Space", spaceOf(phone)).state.members as string[]).includes(alice.pubkey), "the removal itself was saved");
  } finally {
    await phone.close();
  }
});

/** A store write that commits only after a timer, as a queued disk write does: overlapping commands both reach their save first. */
function slowSaves(phone: CommandPhone): void {
  const inner = phone.store.appendAuthored.bind(phone.store);
  phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await inner(replica, frame);
  };
}

for (const command of ["transferAdmin", "changeModerator"] as const)
  test(`overlapping ${command} calls run one at a time: the second is refused, never reported saved and then quarantined`, async () => {
    const group = await buildGroup({ members: 2 });
    const [alice, bob] = group.members as [TestIdentity, TestIdentity];
    const phone = await openPhone({ group });
    try {
      slowSaves(phone);
      // Both start before either saves; the second must plan on the frames the first saved.
      const [first, second] = await Promise.all([phone.session[command](alice.pubkey), phone.session[command](bob.pubkey)]);
      assert.ok(first.ok, JSON.stringify(first));
      assert.deepEqual(second, { ok: false, reason: "not_holder" });
      const space = judge("Treehouse.Space", spaceOf(phone));
      assert.equal(space.state[command === "transferAdmin" ? "admin" : "moderator"], alice.pubkey);
      assert.deepEqual([...space.quarantineReasons.values()], [], "nothing saved is quarantined");
      assert.deepEqual([...judge("Treehouse.Thread", threadOf(phone)).quarantineReasons.values()], []);
    } finally {
      await phone.close();
    }
  });

test("overlapping removeMember and changeModerator to that member run one at a time", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice] = group.members as [TestIdentity, TestIdentity];
  const phone = await openPhone({ group });
  try {
    slowSaves(phone);
    const [removed, moved] = await Promise.all([phone.session.removeMember(alice.pubkey), phone.session.changeModerator(alice.pubkey)]);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.deepEqual(moved, { ok: false, reason: "not_a_member" });
    const space = judge("Treehouse.Space", spaceOf(phone));
    assert.notEqual(space.state.moderator, alice.pubkey);
    assert.deepEqual([...space.quarantineReasons.values()], []);
  } finally {
    await phone.close();
  }
});

test("changeModerator moves a Thread the Space added between its saves, so no Thread keeps the former moderator", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  // A second Thread and the Space's reference to it, authored by the admin's other phone.
  const genesis = await authorTownshipGenesis({
    replica: `replica:treehouse:thread:between-${Date.now()}`,
    signer: group.admin.signer,
    ops: [...treehouseCommandDecoders("Treehouse.Thread").keys()],
    roles: ["moderator"],
    policies: {},
  });
  const title = await authorAs(group.admin, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Between" }, rootCap([genesis]));
  const reference = await authorAs(group.admin, "Treehouse.Space", group.space.frames, { command: "create_thread", title: "Between", threadReplica: genesis.replica }, rootCap(group.space.frames));
  const phone = await openPhone({ group });
  try {
    // After the first save (the held Thread's transfer) and before the Space's, the new Thread and its reference merge.
    const inner = phone.store.appendAuthored.bind(phone.store);
    let delivered = false;
    phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
      await inner(replica, frame);
      if (delivered) return;
      delivered = true;
      await phone.deliver(group.space.replica, [reference]);
      await phone.store.adopt(genesis.replica, "Treehouse.Thread");
      await phone.deliver(genesis.replica, [genesis, title]);
    };
    const signs = phone.signs.count;
    const moved = await phone.session.changeModerator(alice.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.ok(delivered && phone.signs.count > signs, "the Thread arrived between the saves");
    assert.equal(moved.value.transfers.length, 3, "both Threads and the Space");
    assert.equal(judge("Treehouse.Thread", phone.store.profile(genesis.replica)!.frames).state.moderator, alice.pubkey);
    assert.equal(judge("Treehouse.Thread", threadOf(phone)).state.moderator, alice.pubkey);
    assert.equal(judge("Treehouse.Space", spaceOf(phone)).state.moderator, alice.pubkey);
    assert.equal(phone.session.read().roster.moderatorMismatch, false);
  } finally {
    await phone.close();
  }
});

test("changeModerator refuses transfer_incomplete, with the handover saved, when a new Thread merges at every save", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group });
  try {
    const inner = phone.store.appendAuthored.bind(phone.store);
    let n = 0;
    phone.store.appendAuthored = async (replica: string, frame: CarrierOpFrame) => {
      await inner(replica, frame);
      // A new Thread the founder moderates, and the Space's reference to it, after every save, so every post-save re-plan finds one more to move.
      const genesis = await authorTownshipGenesis({
        replica: `replica:treehouse:thread:every-${Date.now()}-${++n}`,
        signer: group.admin.signer,
        ops: [...treehouseCommandDecoders("Treehouse.Thread").keys()],
        roles: ["moderator"],
        policies: {},
      });
      const title = await authorAs(group.admin, "Treehouse.Thread", [genesis], { command: "create_thread", title: `Every ${n}` }, rootCap([genesis]));
      const space = spaceOf(phone);
      const reference = await authorAs(group.admin, "Treehouse.Space", space, { command: "create_thread", title: `Every ${n}`, threadReplica: genesis.replica }, rootCap(space));
      await phone.deliver(group.space.replica, [reference]);
      await phone.store.adopt(genesis.replica, "Treehouse.Thread");
      await phone.deliver(genesis.replica, [genesis, title]);
    };
    assert.deepEqual(await phone.session.changeModerator(alice.pubkey), { ok: false, reason: "transfer_incomplete" });
    assert.equal(judge("Treehouse.Space", spaceOf(phone)).state.moderator, alice.pubkey, "the Space handover itself was saved");
  } finally {
    await phone.close();
  }
});
