import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  authorCarrierOp,
  authorTownshipDelegation,
  authorTownshipGenesis,
  authorTreehouseAdmitAndGrant,
  authorTreehouseIssueInvitation,
  bindTownshipReplica,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  encodeTreehouseAcceptance,
  encodeTreehouseJoinRequest,
  liveTreehouseDelegations,
  observeTreehouse,
  signTreehouseAcceptance,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { openMemoryLocalStore } from "../../src/local/local_store";
import { createAdminCeremony } from "../../src/session/ceremony/admin_saga";
import { ceremonyRefusal } from "../../src/session/outcomes";
import { authorAs, rootCap } from "../support/authoring";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { loopbackRoutes } from "../support/fake_feed_link";
import { buildGroup, heads, testIdentity } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";

// Row 805: a log its root has ended takes no new op from this app. The tombstone is signed by the root
// (lattice-client's authorCarrierOp) and arrives through `deliver`, the path a pull uses.

interface Log {
  replica: string;
  frames: CarrierOpFrame[];
}

/** A Group with a second Thread, every member admitted to both. */
async function twoThreads(members = 1): Promise<Group & { second: Log }> {
  const group = await buildGroup({ members: 0 });
  const { admin } = group;
  const genesis = await authorTownshipGenesis({
    replica: `replica:treehouse:thread:second-${Math.random().toString(36).slice(2, 10)}`,
    signer: admin.signer,
    ops: [...treehouseCommandDecoders("Treehouse.Thread").keys()],
    roles: ["moderator"],
    policies: {},
  });
  const title = await authorAs(admin, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Second" }, rootCap([genesis]));
  const second = { replica: genesis.replica, frames: [genesis, title] };
  group.space.frames.push(
    await authorAs(admin, "Treehouse.Space", group.space.frames, { command: "create_thread", title: "Second", threadReplica: second.replica }, rootCap(group.space.frames)),
  );
  for (let i = 1; i <= members; i++) {
    const member = testIdentity(`member-${i}`);
    await admit(group, [group.thread, second], member);
    group.members.push(member);
  }
  return { ...group, second };
}

async function invite(group: Group, threads: Log[], member: TestIdentity): Promise<string> {
  const issued = await authorTreehouseIssueInvitation({
    signer: group.admin.signer,
    replica: group.space.replica,
    frames: group.space.frames,
    threadFrames: Object.fromEntries(threads.map((t) => [t.replica, t.frames])),
    routes: threads.map((t) => ({ replica: t.replica })),
    recipient: member.pubkey,
  });
  group.space.frames.push(issued.frame);
  return issued.frame.id;
}

async function accept(group: Group, frames: CarrierOpFrame[], member: TestIdentity, invitationId: string) {
  return signTreehouseAcceptance({ replica: group.space.replica, frames, invitationId, signer: member.signer });
}

async function admit(group: Group, threads: Log[], member: TestIdentity): Promise<void> {
  const invitationId = await invite(group, threads, member);
  const authored = await authorTreehouseAdmitAndGrant({
    signer: group.admin.signer,
    replica: group.space.replica,
    frames: group.space.frames,
    threadFrames: Object.fromEntries(threads.map((t) => [t.replica, t.frames])),
    acceptance: await accept(group, group.space.frames, member, invitationId),
  });
  group.space.frames.push(authored.admit!);
  for (const grant of authored.grants) threads.find((t) => t.replica === grant.replica)!.frames.push(grant.frame);
}

const tombstone = (replica: string, frames: readonly CarrierOpFrame[], by: TestIdentity) =>
  authorCarrierOp({
    replica,
    deps: heads(frames),
    signer: by.signer,
    kind: "tombstone",
    cap: ["nil"],
    body: ["tuple", [["atom", "tombstone"], ["bin", Buffer.from(replica).toString("base64")]]],
  });

const held = (phone: CommandPhone, replica: string) => phone.store.profile(replica)!.frames;
const end = async (phone: CommandPhone, replica: string, by: TestIdentity = phone.group.admin) =>
  phone.deliver(replica, [await tombstone(replica, held(phone, replica), by)]);

/** Every held frame id and outbox entry, to prove a refusal wrote nothing. */
const written = (phone: CommandPhone) =>
  phone.store.replicas().map((r) => {
    const profile = phone.store.profile(r.replica)!;
    return [r.replica, profile.frames.map((f) => f.id), [...profile.outbox]];
  });

async function open(
  group: Group & { second: Log },
  opts: Parameters<typeof openPhone>[0] = {},
): Promise<CommandPhone> {
  const phone = await openPhone({ group, ...opts });
  await phone.store.adopt(group.second.replica, "Treehouse.Thread");
  await phone.deliver(group.second.replica, group.second.frames);
  return phone;
}

/** True while the judge honors some grant of `pubkey` in a held log. */
const hasAccess = (phone: CommandPhone, replica: string, pubkey: string) =>
  liveTreehouseDelegations(replica.includes(":thread:") ? "Treehouse.Thread" : "Treehouse.Space", held(phone, replica), replica).some((d) => d.audience === pubkey);

/** Ending a log stops writing to it, not taking access away in it. */
const STILL_WORKS = ["remove_member", "revoke_invitation", "transfer_admin", "change_moderator"];
const assertEnded = (abilities: Readonly<Record<string, unknown>>, reason: string) => {
  for (const [command, ability] of Object.entries(abilities))
    assert.deepEqual(ability, STILL_WORKS.includes(command) ? { allowed: true } : { allowed: false, reason }, command);
};

const refused = (reason: string) => ({ ok: false, reason });

test("an ended thread takes no post, edit, delete, removal or archive; the other logs do", async () => {
  const group = await twoThreads(1);
  const thread = group.thread.replica;
  const theirs = await group.members[0]!.post(group.thread.frames, "theirs");
  group.thread.frames.push(theirs);
  const phone = await open(group);
  try {
    const mine = await phone.session.postMessage(thread, "mine");
    assert.ok(mine.ok);
    await end(phone, thread);
    const before = written(phone);
    const signs = phone.signs.count;
    const ref = { root: mine.value.id, latest: mine.value.id };
    assert.deepEqual(await phone.session.postMessage(thread, "more"), refused("thread ended"));
    assert.deepEqual(await phone.session.editMessage(thread, ref, "other"), refused("thread ended"));
    assert.deepEqual(await phone.session.deleteMessage(thread, ref), refused("thread ended"));
    assert.deepEqual(await phone.session.removeMessage(thread, { root: theirs.id, latest: theirs.id }), refused("thread ended"));
    assert.deepEqual(await phone.session.archiveThread(thread), refused("thread ended"));
    assert.deepEqual(written(phone), before, "no frame and no outbox entry");
    assert.equal(phone.signs.count, signs, "nothing was signed");

    const models = phone.session.read();
    assertEnded(models.abilities.replicas[thread]!, "thread ended");
    assert.equal(models.timelines[thread]!.postRefusal, "thread ended");
    assert.equal(models.group!.ended, false);

    assert.ok((await phone.session.postMessage(group.second.replica, "elsewhere")).ok);
    assert.ok((await phone.session.issueInvitation(testIdentity("newcomer").pubkey, [group.space.replica, thread, group.second.replica])).ok);
  } finally {
    await phone.close();
  }
});

test("a tombstone merged while custody signs: writes are refused and not saved, removal and handovers finish", async () => {
  const group = await twoThreads(1);
  let phone!: CommandPhone;
  let target: string | null = null;
  phone = await open(group, {
    onSign: async () => {
      if (target === null) return;
      const replica = target;
      target = null;
      await end(phone, replica);
    },
  });
  try {
    target = group.thread.replica;
    assert.deepEqual(await phone.session.postMessage(group.thread.replica, "late"), refused("thread ended"));
    assert.deepEqual(phone.store.profile(group.thread.replica)!.outbox, []);
    assert.equal(held(phone, group.thread.replica).filter((f) => f.kind === "command" && f.author === phone.who.pubkey).length, 1, "only the fixture's title");
    target = group.space.replica;
    assert.deepEqual(await phone.session.issueInvitation(testIdentity("newcomer").pubkey, [group.space.replica, group.thread.replica, group.second.replica]), refused("group ended"));
    assert.deepEqual(phone.store.profile(group.space.replica)!.outbox, []);
  } finally {
    await phone.close();
  }
  for (const command of ["removeMember", "transferAdmin", "changeModerator"] as const) {
    const fresh = await twoThreads(1);
    let p!: CommandPhone;
    let arm = false;
    p = await open(fresh, {
      onSign: async () => {
        if (!arm) return;
        arm = false;
        await end(p, fresh.space.replica);
      },
    });
    try {
      arm = true;
      const member = fresh.members[0]!.pubkey;
      const done = await p.session[command](member);
      assert.ok(done.ok, `${command}: ${JSON.stringify(done)}`);
      if (command === "removeMember")
        for (const { replica } of [fresh.space, fresh.thread, fresh.second]) assert.equal(hasAccess(p, replica, member), false, replica);
    } finally {
      await p.close();
    }
  }
});

test("an ended group refuses inviting and admitting, and leaves its threads writable", async () => {
  const group = await twoThreads(1);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  const acceptance = encodeTreehouseAcceptance(await accept(group, group.space.frames, joiner, invitationId));
  const phone = await open(group);
  const joining = await open(group, { as: () => joiner });
  try {
    const routed = [group.space.replica, group.thread.replica, group.second.replica];
    await end(phone, group.space.replica);
    await end(joining, group.space.replica, group.admin);
    const before = written(phone);
    const signs = phone.signs.count;
    // The held invitation is not handed out again, and no new one is issued.
    assert.deepEqual(await phone.session.issueInvitation(joiner.pubkey, routed), refused("group ended"));
    assert.deepEqual(await phone.session.issueInvitation(testIdentity("newcomer").pubkey, routed), refused("group ended"));
    assert.deepEqual(await phone.session.admitAndGrant(acceptance), refused("group ended"));
    assert.deepEqual(written(phone), before);
    assert.equal(phone.signs.count, signs, "nothing was signed");

    const joinerSigns = joining.signs.count;
    assert.deepEqual(await joining.session.signAcceptance(invitationId, [group.thread.replica, group.second.replica]), refused("group ended"));
    assert.equal(joining.signs.count, joinerSigns);

    const models = phone.session.read();
    assert.equal(models.group!.ended, true);
    assertEnded(models.abilities.replicas[group.space.replica]!, "group ended");
    assert.ok((await phone.session.postMessage(group.thread.replica, "still here")).ok);
    assert.ok((await phone.session.revokeInvitation(invitationId)).ok, "an open invitation can still be revoked");
  } finally {
    await phone.close();
    await joining.close();
  }
});

test("with one of two threads ended, admission skips it; removal and moderator change cover both", async () => {
  const group = await twoThreads(2);
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  const phone = await open(group);
  const joining = await open(group, { as: () => joiner });
  try {
    await end(phone, group.thread.replica);
    const ended = held(phone, group.thread.replica).map((f) => f.id);
    const unchanged = () => assert.deepEqual(held(phone, group.thread.replica).map((f) => f.id), ended);

    const acceptance = encodeTreehouseAcceptance(await accept(group, held(phone, group.space.replica), joiner, invitationId));
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.ok(admitted.value.admit);
    assert.equal(admitted.value.grants.length, 1, "the live thread's grant only");
    unchanged();
    const facts = phone.session.admissionFacts(joiner.pubkey, invitationId)!;
    assert.deepEqual(facts.threads, [group.second.replica]);
    assert.deepEqual(facts.grantIds, admitted.value.grants);
    assert.equal(facts.admissionOnRelay, false, "not acknowledged yet");
    for (const replica of [group.space.replica, group.second.replica])
      await phone.store.mergeSync(replica, [], [...phone.store.profile(replica)!.outbox]);
    assert.equal(phone.session.admissionFacts(joiner.pubkey, invitationId)!.admissionOnRelay, true);

    await joining.deliver(group.space.replica, held(phone, group.space.replica));
    await joining.deliver(group.second.replica, held(phone, group.second.replica));
    await end(joining, group.thread.replica, group.admin);
    const reviewed = await joining.session.reviewInvitation(invitationId);
    assert.ok(reviewed.ok, JSON.stringify(reviewed));
    assert.equal(reviewed.value.canPostEverywhere, true);

    const removed = await phone.session.removeMember(bob.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.equal(removed.value.revocations.length, 2, "the ended thread's grant too");
    for (const { replica } of [group.space, group.thread, group.second]) assert.equal(hasAccess(phone, replica, bob.pubkey), false, replica);
    assert.equal(phone.session.read().roster.members.find((m) => m.pubkey === alice.pubkey)!.removeRefusal, null);

    const moved = await phone.session.changeModerator(alice.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.equal(moved.value.transfers.length, 3, "both threads and the Space");
    assert.deepEqual(Object.values(phone.session.read().roster.threadModerators), [alice.pubkey, alice.pubkey]);
    assert.deepEqual(await phone.session.changeModerator(alice.pubkey), refused("already_holds_role"));
  } finally {
    await phone.close();
    await joining.close();
  }
});

test("a thread that ends while custody signs an admit gets no grant signed; the admit is saved", async () => {
  const group = await twoThreads(0);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  const acceptance = encodeTreehouseAcceptance(await accept(group, group.space.frames, joiner, invitationId));
  let phone!: CommandPhone;
  let arm = false;
  phone = await open(group, {
    onSign: async () => {
      if (!arm) return;
      arm = false;
      await end(phone, group.thread.replica);
    },
  });
  try {
    arm = true;
    const signs = phone.signs.count;
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.ok(admitted.value.admit);
    assert.equal(admitted.value.grants.length, 1);
    assert.equal(phone.signs.count - signs, 3, "the admission and one grant, not two");
    assert.deepEqual(phone.store.profile(group.thread.replica)!.outbox, []);
  } finally {
    await phone.close();
  }
});

/**
 * A bounded Thread (`#authority:`) with a root the test can still sign as, so it can end it. The admin holds an
 * all-ops grant from that root, as in the demo start group (row 641), unless told otherwise. Referenced by the Space.
 */
async function boundedThread(group: Group, adminHoldsGrant = true): Promise<Log & { root: TestIdentity }> {
  const { admin } = group;
  const root = testIdentity("thread-root");
  const ops = [...treehouseCommandDecoders("Treehouse.Thread").keys()];
  const replica = await bindTownshipReplica(
    `replica:treehouse:thread:${randomBytes(32).toString("base64url")}#authority:bounded-continuation-v1`,
    root.signer.publicKey,
  );
  const genesis = await authorTownshipGenesis({ replica, signer: root.signer, ops, roles: ["moderator"], policies: {} });
  const title = await authorAs(root, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Bounded" }, rootCap([genesis]));
  const grant = await authorTownshipDelegation({
    replica,
    deps: [title.id],
    audiencePubkey: admin.signer.publicKey,
    parentId: carrierDelegationsFromFrames([genesis])[0]!.id,
    ops,
    roles: ["moderator"],
    live: false,
    signer: root.signer,
  });
  group.space.frames.push(
    await authorAs(admin, "Treehouse.Space", group.space.frames, { command: "create_thread", title: "Bounded", threadReplica: replica }, rootCap(group.space.frames)),
  );
  return { replica, frames: [genesis, title, ...(adminHoldsGrant ? [grant] : [])], root };
}

for (const adminHoldsGrant of [true, false]) test(`an ended bounded thread, admin ${adminHoldsGrant ? "with" : "without"} a grant there: the live thread is admitted and nothing is signed for the ended one`, async () => {
  // An invitation scopes at most two Threads: the fixture's live one and the bounded one.
  const group = await buildGroup({ members: 0 });
  const bounded = await boundedThread(group, adminHoldsGrant);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, bounded], joiner);
  const acceptance = encodeTreehouseAcceptance(await accept(group, group.space.frames, joiner, invitationId));
  const phone = await openPhone({ group });
  try {
    await phone.store.adopt(bounded.replica, "Treehouse.Thread");
    await phone.deliver(bounded.replica, bounded.frames);
    if (!adminHoldsGrant) assert.deepEqual(await phone.session.admitAndGrant(acceptance), refused("thread_key_unavailable"), "while it lives");
    await end(phone, bounded.replica, bounded.root);
    const signs = phone.signs.count;
    const before = held(phone, bounded.replica).map((f) => f.id);
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.ok(admitted.value.admit);
    assert.equal(admitted.value.grants.length, 1, "the live thread's grant only");
    assert.equal(phone.signs.count - signs, 3, "the admission, and the live thread's grant (its delegation and its op)");
    assert.deepEqual(held(phone, bounded.replica).map((f) => f.id), before);
    assert.deepEqual(phone.store.profile(bounded.replica)!.outbox, []);
  } finally {
    await phone.close();
  }
});

for (const during of ["status", "sign"] as const) test(`a group that ends during custody ${during}: no acceptance is given out`, async () => {
  const group = await twoThreads(0);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  let phone!: CommandPhone;
  let arm = false;
  const endNow = async () => {
    if (!arm) return;
    arm = false;
    await end(phone, group.space.replica, group.admin);
  };
  phone = await open(group, { as: () => joiner, ...(during === "status" ? { onStatus: endNow } : { onSign: endNow }) });
  try {
    const signs = phone.signs.count;
    arm = true;
    assert.deepEqual(await phone.session.signAcceptance(invitationId, [group.thread.replica, group.second.replica]), refused("group ended"));
    assert.equal(arm, false, "the group ended during the call");
    assert.equal(phone.signs.count - signs, during === "status" ? 0 : 1);
  } finally {
    await phone.close();
  }
});

test("in an ended group the People tab still lists open invitations with Revoke, and no Invite", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const group = await twoThreads(0);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  const phone = await open(group);
  const screen = (admin: Parameters<typeof peopleScreen>[1] = []) => {
    const m = phone.session.read();
    return peopleScreen({ roster: m.roster, invitations: m.invitations, abilities: m.abilities, spaceReplica: group.space.replica }, admin, () => "Robin");
  };
  // A ceremony on this phone for the same invitation: its row goes, so the invitation must be listed instead.
  const tracked = [{ recipient: joiner.pubkey, invitationId, petname: null, step: "invitation_shown" }] as unknown as Parameters<typeof peopleScreen>[1];
  try {
    await end(phone, group.space.replica);
    for (const ended of [screen(), screen(tracked)]) {
      assert.equal(ended.inviteAction, null);
      assert.deepEqual(ended.inProgress, []);
      assert.deepEqual(ended.outstanding, [{ invitationId, recipient: joiner.pubkey, name: "Robin", revoke: true }]);
    }
    assert.ok((await phone.session.revokeInvitation(invitationId)).ok);
    assert.deepEqual(screen().outstanding, []);
  } finally {
    await phone.close();
  }
});

test("a group that ends while custody signs the grants of a saved admit: refused and no grant is saved", async () => {
  const group = await twoThreads(0);
  const joiner = testIdentity("joiner");
  const invitationId = await invite(group, [group.thread, group.second], joiner);
  const signed = await accept(group, group.space.frames, joiner, invitationId);
  // The admit is already held, its grants are not: what is left to sign touches only the Threads.
  const { admit: saved } = await authorTreehouseAdmitAndGrant({
    signer: group.admin.signer,
    replica: group.space.replica,
    frames: group.space.frames,
    threadFrames: { [group.thread.replica]: group.thread.frames, [group.second.replica]: group.second.frames },
    acceptance: signed,
  });
  group.space.frames.push(saved!);
  let phone!: CommandPhone;
  let arm = false;
  phone = await open(group, {
    onSign: async () => {
      if (!arm) return;
      arm = false;
      await end(phone, group.space.replica);
    },
  });
  try {
    const threads = [group.thread.replica, group.second.replica];
    const before = threads.map((replica) => held(phone, replica).map((f) => f.id));
    arm = true;
    assert.deepEqual(await phone.session.admitAndGrant(encodeTreehouseAcceptance(signed)), refused("group ended"));
    assert.deepEqual(threads.map((replica) => held(phone, replica).map((f) => f.id)), before);
    for (const replica of threads) assert.deepEqual(phone.store.profile(replica)!.outbox, []);
  } finally {
    await phone.close();
  }
});

test("a group that ends while custody signs the rest of a removal: the removal finishes", async () => {
  const group = await twoThreads(1);
  const member = group.members[0]!.pubkey;
  // The Space's remove_member is already held, the Thread revocations are not: only Threads are left to sign.
  group.space.frames.push(
    await authorAs(group.admin, "Treehouse.Space", group.space.frames, { command: "remove_member", recipient: member }, rootCap(group.space.frames)),
  );
  let phone!: CommandPhone;
  let arm = false;
  phone = await open(group, {
    onSign: async () => {
      if (!arm) return;
      arm = false;
      await end(phone, group.space.replica);
    },
  });
  try {
    const threads = [group.thread.replica, group.second.replica];
    arm = true;
    const removed = await phone.session.removeMember(member);
    assert.ok(removed.ok, JSON.stringify(removed));
    assert.equal(removed.value.revocations.length, 2);
    for (const replica of threads) assert.equal(hasAccess(phone, replica, member), false);
  } finally {
    await phone.close();
  }
});

test("in an ended group with an ended thread, a moderator can hand the role on", async () => {
  const group = await twoThreads(2);
  const [alice, bob] = group.members as [TestIdentity, TestIdentity];
  const phone = await open(group);
  try {
    // Alice moderates everywhere, then both the Group and one Thread end. The root takes over nothing by itself.
    assert.ok((await phone.session.changeModerator(alice.pubkey)).ok);
    await end(phone, group.thread.replica);
    await end(phone, group.space.replica);
    assert.deepEqual(await phone.session.removeMember(alice.pubkey), refused("holds_role"));
    const others = [group.space, group.thread, group.second].map((log) => log.replica);
    const asAlice = await open({ ...group, space: { ...group.space, frames: [...held(phone, group.space.replica)] }, thread: { ...group.thread, frames: [...held(phone, group.thread.replica)] }, second: { ...group.second, frames: [...held(phone, group.second.replica)] } }, { as: () => alice });
    try {
      const moved = await asAlice.session.changeModerator(bob.pubkey);
      assert.ok(moved.ok, JSON.stringify(moved));
      assert.equal(moved.value.transfers.length, 3);
      for (const replica of others) await phone.deliver(replica, [...held(asAlice, replica)]);
    } finally {
      await asAlice.close();
    }
    for (const holder of Object.values(phone.session.read().roster.threadModerators)) assert.equal(holder, bob.pubkey);
    const removed = await phone.session.removeMember(alice.pubkey);
    // As in a live group (row 814): the new moderator's role descends from hers. No longer refused for the role itself.
    assert.deepEqual(removed, refused("grant_has_dependents"));
  } finally {
    await phone.close();
  }
});

test("an admin ceremony step in an ended group says the group ended", async () => {
  assert.equal(ceremonyRefusal("group ended"), "group ended");
  assert.equal(ceremonyRefusal("thread ended"), "thread ended");
  const group = await twoThreads(0);
  const local = await openMemoryLocalStore();
  const phone = await open(group, { local });
  const routes = loopbackRoutes([group.space.replica, group.thread.replica, group.second.replica], "admin");
  const admin = createAdminCeremony({ session: phone.session, local, routes: () => routes });
  try {
    const recipient = testIdentity("joiner").pubkey;
    const other = testIdentity("other").pubkey;
    assert.ok((await admin.scanRequest(encodeTreehouseJoinRequest({ publicKey: recipient }))).ok);
    assert.ok((await admin.scanRequest(encodeTreehouseJoinRequest({ publicKey: other }))).ok);
    assert.ok((await admin.createInvitation(other)).ok);
    await end(phone, group.space.replica);
    assert.deepEqual(await admin.createInvitation(recipient), refused("group ended"));
    assert.ok((await admin.revoke(other)).ok, "taking an invitation back still works");
  } finally {
    await admin.close();
    await phone.close();
  }
});

test("an ended thread keeps its history, shows later pulls, exports, and says it ended", async () => {
  const { cannotPostLine, threadFooter } = await import("../../src/ui/refusal_view");
  const { sheetItems } = await import("../../src/ui/message_sheet");
  const { personActions } = await import("../../src/ui/person_view");
  const { THREAD_ENDED } = await import("../../src/ui/strings");
  const group = await twoThreads(1);
  const thread = group.thread.replica;
  const member = group.members[0]!;
  const early = await member.post(group.thread.frames, "before");
  group.thread.frames.push(early);
  const phone = await open(group);
  const actions = (extraRoles: readonly "moderator"[] = []) => {
    const m = phone.session.read();
    const entry = m.roster.members.find((r) => r.pubkey === member.pubkey)!;
    return personActions({
      entry: { ...entry, roles: [...entry.roles, ...extraRoles] },
      abilities: m.abilities,
      space: group.space.replica,
      threadModerators: m.roster.threadModerators,
      missingThreads: m.roster.missingThreads,
      myKey: phone.who.pubkey,
      phase: "member",
      name: "Robin",
    }).map((a) => a.id);
  };
  try {
    const own = await phone.session.postMessage(thread, "mine");
    assert.ok(own.ok);
    await end(phone, thread, member);
    assert.equal(phone.session.read().timelines[thread]!.canPost, true, "a tombstone by a non-root changes nothing");
    await end(phone, thread);
    const timeline = () => phone.session.read().timelines[thread]!;
    assert.deepEqual(timeline().messages.map((m) => m.text), ["before", "mine"]);
    await phone.deliver(thread, [await member.post(held(phone, thread), "pulled later")]);
    assert.deepEqual(timeline().messages.map((m) => m.text), ["before", "mine", "pulled later"]);
    const judged = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps([...held(phone, thread)], {}, treehouseCommandDecoders("Treehouse.Thread")));
    assert.equal(judged.posts.length, 3);

    const footer = { kind: "cannot_post", line: THREAD_ENDED };
    assert.deepEqual(threadFooter({ timeline: timeline(), phase: "member" }), footer);
    assert.deepEqual(threadFooter({ timeline: { archived: true, postRefusal: "thread ended" }, phase: "removed" }), footer);
    assert.equal(cannotPostLine({ postRefusal: "thread ended", phase: "removed", archived: true }), THREAD_ENDED);
    for (const message of timeline().messages) {
      const items: string[] = sheetItems(message, phone.session.read().abilities.replicas[thread]);
      for (const item of ["edit", "delete", "remove"]) assert.ok(!items.includes(item), item);
    }
    assert.deepEqual(actions(), ["remove", "make_moderator", "transfer_admin"]);

    const exported = await phone.session.exportSpaceFrames();
    assert.ok(exported.ok);

    await end(phone, group.space.replica);
    assert.equal(phone.session.read().group!.ended, true);
    assert.deepEqual(actions(), ["remove", "make_moderator", "transfer_admin"], "taking access away stays on offer");
    assert.ok((await phone.session.exportSpaceFrames()).ok);
  } finally {
    await phone.close();
  }
});
