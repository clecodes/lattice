import assert from "node:assert/strict";
import { test } from "node:test";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, testIdentity } from "../support/group_fixture";
import type { TestIdentity } from "../support/group_fixture";
import { personActions } from "../../src/ui/person_view";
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
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const admin = await openPhone({ group });
  try {
    assert.ok((await admin.session.setPetname(alice.pubkey, "Alice")).ok);
    assert.equal(admin.session.read().petnames[alice.pubkey], "Alice", "rebuilt on the LocalStore change");
    assert.ok((await admin.session.removeMember(alice.pubkey)).ok);
    assert.equal(admin.session.read().petnames[alice.pubkey], "Alice", "still named after the removal");
    assert.ok((await admin.session.setPetname(alice.pubkey, null)).ok);
    assert.equal(admin.session.read().petnames[alice.pubkey], undefined, "cleared");
  } finally {
    await admin.close();
  }
});
