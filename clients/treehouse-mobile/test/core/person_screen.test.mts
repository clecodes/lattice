import assert from "node:assert/strict";
import { test } from "node:test";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, heads, testIdentity } from "../support/group_fixture";
import type { TestIdentity } from "../support/group_fixture";
import { personActions } from "../../src/ui/person_view";
import { authorTreehouseRoleTransfer, carrierDelegationsFromFrames } from "@treetopdevs/lattice-client";
import type { SessionPhase } from "../../src/session/projections/session_status";
import { people } from "../../src/ui/strings";

// Row 638 (M2.5) Person screen actions, a pure function over the read models of a real memory phone (Roster,
// Abilities) for a Group authored with lattice-client's own helpers.

function actionsFor(phone: CommandPhone, key: string, phase?: SessionPhase) {
  const m = phone.session.read();
  const entry = m.roster.members.find((e) => e.pubkey === key) ?? null;
  return personActions({
    entry,
    abilities: m.abilities,
    space: phone.group.space.replica,
    threadModerators: m.roster.threadModerators,
    missingThreads: m.roster.missingThreads,
    myKey: phone.who.pubkey,
    phase: phase ?? m.status.phase ?? "member",
    name: "Robin",
  });
}

test("actions show only where the Ability allows and the target checks pass; each confirmation names what can't be undone", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  const member = await openPhone({ group, as: () => alice });
  try {
    const offered = actionsFor(admin, alice.pubkey);
    assert.deepEqual(offered.map((a) => a.id), ["remove", "make_moderator", "transfer_admin"]);
    for (const action of offered) {
      assert.ok(/can't be undone/.test(action.confirm), `${action.id} says what can't be undone: ${action.confirm}`);
      assert.ok(action.confirm.includes("Robin"), "the confirmation names the person");
      assert.ok(action.label.length > 0 && action.confirmLabel.length > 0);
    }
    assert.equal(offered[0]!.confirm, people.confirmRemoveMember("Robin"));
    // A plain member has no admin or moderator Ability, so nothing is offered on their phone.
    assert.deepEqual(actionsFor(member, bob.pubkey), []);
    // The root holds roles: no Remove, and Make moderator and Transfer admin are not offered for someone who has them.
    assert.deepEqual(actionsFor(member, group.admin.pubkey), []);

    // Alice becomes moderator: Remove disappears (she holds a role), and so does Make moderator for her.
    assert.ok((await admin.session.changeModerator(alice.pubkey)).ok);
    assert.deepEqual(actionsFor(admin, alice.pubkey).map((a) => a.id), ["transfer_admin"]);
    // For bob, the admin is no longer the moderator anywhere, so Make moderator is not offered.
    assert.deepEqual(actionsFor(admin, bob.pubkey).map((a) => a.id), ["remove", "transfer_admin"]);
  } finally {
    await member.close();
    await admin.close();
  }
});

test("no actions in the removed phase, for me, or for a key not in the roster", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const admin = await openPhone({ group });
  try {
    assert.deepEqual(actionsFor(admin, group.admin.pubkey), [], "nothing for me");
    assert.deepEqual(actionsFor(admin, testIdentity("stranger").pubkey), [], "nothing for a key not in the roster");
    assert.deepEqual(actionsFor(admin, alice.pubkey, "removed"), [], "nothing in the removed phase");
    assert.ok(actionsFor(admin, alice.pubkey).length > 0, "the same target otherwise has actions");
  } finally {
    await admin.close();
  }
});

test("the petnames read model follows setPetname at once and keeps a removed member's name", async () => {
  // Review round 1: alice has a post, and the removal reaches bob's phone, where she is no longer in the roster
  // (not pending there), so only the timeline authors keep her name.
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  group.thread.frames.push(await alice.post(group.thread.frames, "hello"));
  const admin = await openPhone({ group });
  const bobPhone = await openPhone({ group, as: () => bob });
  try {
    assert.ok((await bobPhone.session.setPetname(alice.pubkey, "Alice")).ok);
    assert.equal(bobPhone.session.read().petnames[alice.pubkey], "Alice", "rebuilt on the LocalStore change");
    assert.ok((await admin.session.removeMember(alice.pubkey)).ok);
    for (const replica of [group.space.replica, group.thread.replica]) await bobPhone.deliver(replica, admin.store.profile(replica)!.frames);
    const m = bobPhone.session.read();
    assert.ok(!m.roster.members.some((e) => e.pubkey === alice.pubkey), "alice is out of bob's roster");
    assert.ok(Object.values(m.timelines).some((t) => t.messages.some((x) => x.author === alice.pubkey)), "her post is still in the timeline");
    assert.equal(m.petnames[alice.pubkey], "Alice", "still named after the removal");
    assert.ok((await bobPhone.session.setPetname(alice.pubkey, null)).ok);
    assert.equal(bobPhone.session.read().petnames[alice.pubkey], undefined, "cleared");
  } finally {
    await bobPhone.close();
    await admin.close();
  }
});

// ---- Review round 1 (row 638) -----------------------------------------------------------------------------------

/** A role transfer the admin signs outside the app, on one replica only. */
async function transferOne(phone: CommandPhone, replica: string, to: string, action: "transfer_admin" | "change_moderator") {
  const frames = phone.store.profile(replica)!.frames;
  const parent = carrierDelegationsFromFrames([frames[0]!])[0]!;
  return (await authorTreehouseRoleTransfer({ replica, deps: heads(frames), signer: phone.group.admin.signer, parent, recipient: to, action })).frame;
}

test("only the actions whose target checks pass: nothing for a pending removal, no Remove for a Thread moderator or a grant not this key's to revoke", async () => {
  const group = await buildGroup({ members: 2 });
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const admin = await openPhone({ group });
  try {
    // A pending removal offers nothing: Make moderator and Transfer admin would refuse not_a_member.
    assert.ok((await admin.session.removeMember(bob.pubkey)).ok);
    assert.equal(admin.session.read().roster.members.find((e) => e.pubkey === bob.pubkey)?.removalPending, true);
    assert.deepEqual(actionsFor(admin, bob.pubkey), []);
    // Alice holds only the Thread moderator (no Space role): Remove would refuse holds_role, so it is not offered.
    await admin.deliver(group.thread.replica, [await transferOne(admin, group.thread.replica, alice.pubkey, "change_moderator")]);
    assert.equal(admin.session.read().roster.members.find((e) => e.pubkey === alice.pubkey)?.removeRefusal, "holds_role");
    assert.ok(!actionsFor(admin, alice.pubkey).some((a) => a.id === "remove"));
  } finally {
    await admin.close();
  }

  // A transferred admin sees no Remove for a member whose grants the root issued (grant_not_revocable).
  const group2 = await buildGroup({ members: 2 });
  const [carol, dave] = group2.members as [TestIdentity, TestIdentity];
  const root = await openPhone({ group: group2 });
  const carolPhone = await openPhone({ group: group2, as: () => carol });
  try {
    await root.deliver(group2.space.replica, [await transferOne(root, group2.space.replica, carol.pubkey, "transfer_admin")]);
    await carolPhone.deliver(group2.space.replica, root.store.profile(group2.space.replica)!.frames);
    const m = carolPhone.session.read();
    assert.equal(m.abilities.replicas[group2.space.replica]?.remove_member?.allowed, true);
    assert.equal(m.roster.members.find((e) => e.pubkey === dave.pubkey)?.removeRefusal, "grant_not_revocable");
    assert.ok(!actionsFor(carolPhone, dave.pubkey).some((a) => a.id === "remove"));
    assert.deepEqual(await carolPhone.session.removeMember(dave.pubkey), { ok: false, reason: "grant_not_revocable" });
  } finally {
    await carolPhone.close();
    await root.close();
  }
});

test("Make moderator is offered to repair a Group whose Space moderator moved before a Thread's", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const admin = await openPhone({ group });
  try {
    // The Space moderator moved to alice (another phone of the admin's, say); the Thread's is still the admin.
    await admin.deliver(group.space.replica, [await transferOne(admin, group.space.replica, alice.pubkey, "change_moderator")]);
    const m = admin.session.read();
    assert.equal(m.roster.moderatorMismatch, true);
    assert.ok(actionsFor(admin, alice.pubkey).some((a) => a.id === "make_moderator"), "the repair is offered");
    const moved = await admin.session.changeModerator(alice.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.equal(moved.value.transfers.length, 1, "only the Thread is handed on");
    assert.equal(admin.session.read().roster.moderatorMismatch, false);
    assert.ok(!actionsFor(admin, alice.pubkey).some((a) => a.id === "make_moderator"), "nothing left to hand on");
  } finally {
    await admin.close();
  }
});
