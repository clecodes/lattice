import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  authorCarrierOp,
  authorTownshipDelegation,
  authorTownshipGenesis,
  authorTreehouseGrantRevocation,
  bindTownshipReplica,
  carrierDelegationsFromFrames,
  decodeTreehouseAcceptance,
  encodeTreehouseAcceptance,
  signTreehouseAcceptance,
  treehouseCommandDecoders,
  treehouseDelegationStates,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { authorAs, rootCap } from "../support/authoring";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { buildGroup, heads, testIdentity } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";

// A readmission counts only its own grant. Here the key still holds its earlier grant: `remove_member` arrives
// without the revokes (another phone that did not hold the grant when it removed them).

const held = (phone: CommandPhone, replica: string) => phone.store.profile(replica)!.frames;

const removalOf = (group: Group, who: TestIdentity, frames: readonly CarrierOpFrame[]) =>
  authorAs(group.admin, "Treehouse.Space", frames, { command: "remove_member", recipient: who.pubkey }, rootCap(frames));

/** A new invitation for `who` and their signed acceptance of it, on the admin's phone. */
async function reinvite(phone: CommandPhone, who: TestIdentity, replicas: string[]) {
  const space = phone.group.space.replica;
  const issued = await phone.session.issueInvitation(who.pubkey, [space, ...replicas]);
  assert.ok(issued.ok, JSON.stringify(issued));
  const { invitationId } = issued.value;
  const signed = await signTreehouseAcceptance({ replica: space, frames: held(phone, space), invitationId, signer: who.signer });
  return { invitationId, acceptance: encodeTreehouseAcceptance(signed) };
}

/** A removed member whose earlier grant is still live on the admin's phone. */
async function removedWithOldGrant(onSign?: () => Promise<void>) {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const phone = await openPhone({ group, onSign });
  await phone.deliver(group.space.replica, [await removalOf(group, alice, group.space.frames)]);
  /** The Space as the new invitation will see it: what a removal it has not seen is authored on. */
  const before = [...held(phone, group.space.replica)];
  return { group, alice, phone, before, ...(await reinvite(phone, alice, [group.thread.replica])) };
}

/** The admin's revoke of the one grant in `frames` that carries an expiry: the readmission's. */
async function revokeNewGrant(group: Group, replica: string, frames: readonly CarrierOpFrame[]) {
  const state = treehouseDelegationStates("Treehouse.Thread", frames, replica).find((s) => s.delegation.expires_epoch !== undefined)!;
  return authorTreehouseGrantRevocation({ replica, deps: heads(frames), signer: group.admin.signer, delegationId: state.delegation.id });
}

test("only the readmission's own grant reports delivery and lets the joiner in", async () => {
  const { group, alice, phone, invitationId, acceptance } = await removedWithOldGrant();
  const joiner = await openPhone({ group, as: () => alice });
  const { space, thread } = group;
  try {
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.deepEqual(phone.session.admissionFacts(alice.pubkey, invitationId)!.grantIds, admitted.value.grants);

    // The joiner still holds the earlier grant and has only the Space so far.
    await joiner.deliver(space.replica, held(phone, space.replica));
    const early = await joiner.session.reviewInvitation(invitationId);
    assert.ok(early.ok && early.value.admitted, JSON.stringify(early));
    assert.equal(early.value.canPostEverywhere, false, "an earlier grant does not let them in");
    await joiner.deliver(thread.replica, held(phone, thread.replica));
    const arrived = await joiner.session.reviewInvitation(invitationId);
    assert.ok(arrived.ok && arrived.value.canPostEverywhere, JSON.stringify(arrived));

    const revoke = await revokeNewGrant(group, thread.replica, held(phone, thread.replica));
    await phone.deliver(thread.replica, [revoke]);
    await joiner.deliver(thread.replica, [revoke]);
    const facts = phone.session.admissionFacts(alice.pubkey, invitationId)!;
    assert.deepEqual(facts.grantIds, [], "the earlier grant is not this invitation's");
    assert.equal(facts.admissionOnRelay, false);
    const after = await joiner.session.reviewInvitation(invitationId);
    assert.ok(after.ok && !after.value.canPostEverywhere, JSON.stringify(after));
  } finally {
    await joiner.close();
    await phone.close();
  }
});

test("a removal concurrent with the readmission keeps the earlier grant out", async () => {
  const { group, alice, phone, before, invitationId, acceptance } = await removedWithOldGrant();
  const joiner = await openPhone({ group, as: () => alice });
  const { space, thread } = group;
  try {
    const concurrent = await removalOf(group, alice, before);
    const admitted = await phone.session.admitAndGrant(acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));

    // The joiner has the admit and the removal, and only the earlier Thread grant.
    await joiner.deliver(space.replica, [...held(phone, space.replica), concurrent]);
    await joiner.deliver(thread.replica, thread.frames);
    const review = await joiner.session.reviewInvitation(invitationId);
    assert.ok(review.ok && review.value.admitted, JSON.stringify(review));
    assert.equal(review.value.canPostEverywhere, false, "an earlier grant does not let them in");

    await phone.deliver(space.replica, [concurrent]);
    assert.deepEqual(phone.session.admissionFacts(alice.pubkey, invitationId)!.grantIds, admitted.value.grants);
  } finally {
    await joiner.close();
    await phone.close();
  }
});

test("a readmitted key's earlier grant in a bounded Thread does not skip the parent precheck", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const root = testIdentity("thread-root");
  const ops = [...treehouseCommandDecoders("Treehouse.Thread").keys()];
  const replica = await bindTownshipReplica(
    `replica:treehouse:thread:${randomBytes(32).toString("base64url")}#authority:bounded-continuation-v1`,
    root.signer.publicKey,
  );
  const genesis = await authorTownshipGenesis({ replica, signer: root.signer, ops, roles: ["moderator"], policies: {} });
  const title = await authorAs(root, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Bounded" }, rootCap([genesis]));
  const grant = await authorTownshipDelegation({ replica, deps: [title.id], audiencePubkey: alice.signer.publicKey,
    parentId: carrierDelegationsFromFrames([genesis])[0]!.id, ops: ["post", "author_edit", "author_tombstone"], roles: [], live: false, signer: root.signer });
  group.space.frames.push(
    await authorAs(group.admin, "Treehouse.Space", group.space.frames, { command: "create_thread", title: "Bounded", threadReplica: replica }, rootCap(group.space.frames)),
  );
  const phone = await openPhone({ group });
  try {
    await phone.store.adopt(replica, "Treehouse.Thread");
    await phone.deliver(replica, [genesis, title, grant]);
    await phone.deliver(group.space.replica, [await removalOf(group, alice, group.space.frames)]);
    const { acceptance } = await reinvite(phone, alice, [group.thread.replica, replica]);
    const signs = phone.signs.count;
    assert.deepEqual(await phone.session.admitAndGrant(acceptance), { ok: false, reason: "thread_key_unavailable" });
    assert.equal(phone.signs.count, signs, "nothing signed");
  } finally {
    await phone.close();
  }
});

/** What merges into the admin's phone while custody signs a readmission, and the refusal it causes. */
const WHILE_SIGNING = [
  {
    name: "a beacon past its epoch",
    reason: "grant_expired",
    async frames(group: Group, phone: CommandPhone) {
      const replica = group.thread.replica;
      return { replica, frames: [await authorCarrierOp({ replica, deps: heads(held(phone, replica)), kind: "authority", signer: group.admin.signer,
        cap: ["nil"], body: ["tuple", [["atom", "beacon"], ["int", Number.MAX_SAFE_INTEGER - 1]]] })] };
    },
  },
  {
    name: "a revoke of its grant",
    reason: "grant_revoked",
    async frames(group: Group, phone: CommandPhone, acceptance: string) {
      // Another admin phone admits from the same frames, so its grant is the same one, and revokes it.
      const replica = group.thread.replica;
      const other = await openPhone({ group });
      try {
        for (const r of [group.space.replica, replica]) await other.deliver(r, held(phone, r));
        assert.ok((await other.session.admitAndGrant(acceptance)).ok);
        const granted = held(other, replica);
        return { replica, frames: [...granted, await revokeNewGrant(group, replica, granted)] };
      } finally {
        await other.close();
      }
    },
  },
  {
    name: "a second removal",
    reason: "member_removed",
    async frames(group: Group, phone: CommandPhone) {
      const replica = group.space.replica;
      const alice = group.members[0]!;
      return { replica, frames: [await removalOf(group, alice, held(phone, replica))] };
    },
  },
] as const;

for (const merged of WHILE_SIGNING) test(`${merged.name} merged while a readmission is signed saves nothing`, async () => {
  let arm: (() => Promise<void>) | undefined;
  const { group, phone, acceptance } = await removedWithOldGrant(async () => {
    const run = arm;
    arm = undefined;
    await run?.();
  });
  try {
    const late = await merged.frames(group, phone, acceptance);
    let ids: string[][] = [];
    const written = () => [group.space.replica, group.thread.replica].map((r) => [...phone.store.profile(r)!.outbox]);
    arm = async () => {
      await phone.deliver(late.replica, late.frames);
      ids = written();
    };
    assert.deepEqual(await phone.session.admitAndGrant(acceptance), { ok: false, reason: merged.reason });
    assert.deepEqual(written(), ids, "nothing saved");
  } finally {
    await phone.close();
  }
});

// An older build could finish a readmission on the earlier grant: the admit is held and no grant of its own is.
test("a readmission finished without its own grant recovers by removing again and inviting again", async () => {
  const { group, alice, phone, invitationId, acceptance } = await removedWithOldGrant();
  try {
    const admit = await authorAs(group.admin, "Treehouse.Space", held(phone, group.space.replica),
      { command: "admit_member", invitationId, recipient: alice.pubkey, level: "member",
        acceptance: decodeTreehouseAcceptance(acceptance).acceptance }, rootCap(group.space.frames));
    await phone.deliver(group.space.replica, [admit]);
    assert.deepEqual(phone.session.admissionFacts(alice.pubkey, invitationId)!.grantIds, []);
    const removed = await phone.session.removeMember(alice.pubkey);
    assert.ok(removed.ok, JSON.stringify(removed));
    const again = await reinvite(phone, alice, [group.thread.replica]);
    assert.notEqual(again.invitationId, invitationId);
    const admitted = await phone.session.admitAndGrant(again.acceptance);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.equal(phone.session.admissionFacts(alice.pubkey, again.invitationId)!.grantIds.length, 1);
  } finally {
    await phone.close();
  }
});

test("an unused invitation from before the removal is not reused and admits no one", async () => {
  const group = await buildGroup({ members: 1 });
  const [alice] = group.members as [TestIdentity];
  const { space, thread } = group;
  const spare = await authorAs(group.admin, "Treehouse.Space", space.frames,
    { command: "issue_invitation", recipient: alice.pubkey, threads: [thread.replica] }, rootCap(space.frames));
  const frames = [...space.frames, spare];
  const accepted = await signTreehouseAcceptance({ replica: space.replica, frames, invitationId: spare.id, signer: alice.signer });
  const phone = await openPhone({ group });
  try {
    await phone.deliver(space.replica, [spare, await removalOf(group, alice, frames)]);
    const signs = phone.signs.count;
    // Her earlier Thread grant is still live here.
    assert.deepEqual(await phone.session.admitAndGrant(encodeTreehouseAcceptance(accepted)), { ok: false, reason: "member_removed" });
    assert.equal(phone.signs.count, signs, "nothing signed");
    const issued = await phone.session.issueInvitation(alice.pubkey, [space.replica, thread.replica]);
    assert.ok(issued.ok && !issued.value.reused && issued.value.invitationId !== spare.id, JSON.stringify(issued));
  } finally {
    await phone.close();
  }
});

/** A second Thread of the Group, founded by the admin and announced in the Space. */
async function secondThread(group: Group): Promise<{ replica: string; frames: CarrierOpFrame[] }> {
  const { admin, space } = group;
  const ops = [...treehouseCommandDecoders("Treehouse.Thread").keys()];
  const genesis = await authorTownshipGenesis({ replica: "replica:treehouse:thread:second", signer: admin.signer, ops, roles: ["moderator"], policies: {} });
  const title = await authorAs(admin, "Treehouse.Thread", [genesis], { command: "create_thread", title: "Second" }, rootCap([genesis]));
  space.frames.push(await authorAs(admin, "Treehouse.Space", space.frames,
    { command: "create_thread", title: "Second", threadReplica: genesis.replica }, rootCap(space.frames)));
  return { replica: genesis.replica, frames: [genesis, title] };
}

for (const merged of ["a removal", "a revoke of the grant", "a revoke of a grant already held"] as const) test(`${merged} merged while a first admission is finished saves nothing`, async () => {
  const group = await buildGroup({ members: 1 });
  const bob = testIdentity("first-timer");
  const { space, thread } = group;
  const second = merged === "a revoke of a grant already held" ? await secondThread(group) : null;
  let arm: (() => Promise<void>) | undefined;
  const phone = await openPhone({ group, onSign: async () => {
    const run = arm;
    arm = undefined;
    await run?.();
  } });
  try {
    if (second) {
      await phone.store.adopt(second.replica, "Treehouse.Thread");
      await phone.deliver(second.replica, second.frames);
    }
    const { invitationId, acceptance } = await reinvite(phone, bob, [thread.replica, ...(second ? [second.replica] : [])]);
    // The admit landed and the Thread grant did not: only the grant is signed below.
    const admit = await authorAs(group.admin, "Treehouse.Space", held(phone, space.replica),
      { command: "admit_member", invitationId, recipient: bob.pubkey, level: "member",
        acceptance: decodeTreehouseAcceptance(acceptance).acceptance }, rootCap(space.frames));
    await phone.deliver(space.replica, [admit]);
    let late: { replica: string; frames: CarrierOpFrame[] };
    if (merged === "a removal") {
      late = { replica: space.replica, frames: [await removalOf(group, bob, held(phone, space.replica))] };
    } else if (second) {
      // The first Thread's grant landed; only the second one's is signed below.
      const grant = await authorTownshipDelegation({ replica: thread.replica, deps: heads(held(phone, thread.replica)),
        audiencePubkey: bob.signer.publicKey, parentId: carrierDelegationsFromFrames(thread.frames).find((d) => d.parent_id === null)!.id,
        ops: ["post", "author_edit", "author_tombstone"], roles: [], live: false, signer: group.admin.signer });
      await phone.deliver(thread.replica, [grant]);
      late = { replica: thread.replica, frames: [await authorTreehouseGrantRevocation({ replica: thread.replica, deps: [grant.id],
        signer: group.admin.signer, delegationId: carrierDelegationsFromFrames([grant])[0]!.id })] };
    } else {
      const other = await openPhone({ group });
      try {
        for (const r of [space.replica, thread.replica]) await other.deliver(r, held(phone, r));
        assert.ok((await other.session.admitAndGrant(acceptance)).ok);
        const granted = held(other, thread.replica);
        const grant = treehouseDelegationStates("Treehouse.Thread", granted, thread.replica).find((s) => s.delegation.audience === bob.pubkey)!;
        late = { replica: thread.replica, frames: [...granted, await authorTreehouseGrantRevocation({ replica: thread.replica,
          deps: heads(granted), signer: group.admin.signer, delegationId: grant.delegation.id })] };
      } finally {
        await other.close();
      }
    }
    let ids: string[][] = [];
    const written = () => [space.replica, thread.replica, ...(second ? [second.replica] : [])].map((r) => [...phone.store.profile(r)!.outbox]);
    arm = async () => {
      await phone.deliver(late.replica, late.frames);
      ids = written();
    };
    assert.deepEqual(await phone.session.admitAndGrant(acceptance),
      { ok: false, reason: merged === "a removal" ? "member_removed" : "grant_revoked" });
    assert.deepEqual(written(), ids, "nothing saved");
  } finally {
    await phone.close();
  }
});
