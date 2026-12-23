import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  assembleContinuationFromFrames,
  authorCarrierDelegation,
  authorCarrierOp,
  authorTreehouseContinuationAndBeaconPin,
  authorTreehouseCommand,
  canonicalBytesForContinuationClaim,
  canonicalBytesForWitnessedBeaconClaim,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  createWitnessedBeaconClaim,
  encodeTreehouseAcceptance,
  liveTreehouseDelegations,
  memberCapability,
  observeTreehouse,
  reviewContinuationFromFrames,
  signTreehouseAcceptance,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, CarrierOpSigner, CarrierTerm, TreehouseProduct } from "@treetopdevs/lattice-client";
import { authorDemoGroupFrames } from "../../src/demo/start_group_frames";
import { abilityOf, grantRefusal } from "../../src/session/projections/abilities";
import { viewReplica } from "../../src/session/projections/replica_view";
import { openPhone } from "../support/command_session";
import type { CommandPhone } from "../support/command_session";
import { heads, testIdentity } from "../support/group_fixture";
import type { TestIdentity } from "../support/group_fixture";

// Rows 757 and 758 (Core evidence): the nominee of a witnessed continuation, after the key that started the Space
// is gone, acts and admits through the app session. The history is the demo's Start a group frames, then
// lattice-client's pin, a root beacon, the loss, a witnessed beacon and the continuation. Reference for every
// outcome: lattice-client's observeTreehouse. Product UI cannot run the pin or the continuation yet.

const ADMIN_OPS = ["create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"];
const nonce = () => randomBytes(32).toString("base64url");
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const atom = (name: string): CarrierTerm => ["atom", name];
const bin = (value: string): CarrierTerm => ["bin", Buffer.from(value, "utf8").toString("base64")];

function judged(product: TreehouseProduct, frames: readonly CarrierOpFrame[]) {
  return observeTreehouse(product, carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(product)));
}

/** Frame `id` is held, ordered and not quarantined by the judge. */
function assertHonored(product: TreehouseProduct, frames: readonly CarrierOpFrame[], id: string): void {
  const observed = judged(product, frames);
  assert.ok((observed.order as readonly string[]).includes(id), `${id} is in the judged order`);
  assert.equal(observed.quarantineReasons.get(id), undefined);
}

const isMember = (frames: readonly CarrierOpFrame[], key: TestIdentity): boolean =>
  (judged("Treehouse.Space", frames).state as { members: string[] }).members.includes(key.pubkey);

async function witnessedBeacon(witness: TestIdentity, replica: string, epoch: number, frames: readonly CarrierOpFrame[]) {
  const claim = createWitnessedBeaconClaim(replica, epoch, witness.pubkey, heads(frames));
  const signature = await witness.signer.sign(canonicalBytesForWitnessedBeaconClaim(claim));
  const certificate: CarrierTerm = ["map", [
    [atom("claim"), ["map", [
      [atom("version"), ["int", claim.version]], [atom("replica"), bin(claim.replica)], [atom("epoch"), ["int", claim.epoch]],
      [atom("author"), ["bin", claim.author]], [atom("deps"), ["list", claim.deps.map(bin)]],
    ]]],
    [atom("signatures"), ["list", [["map", [
      [atom("witness"), ["bin", witness.pubkey]], [atom("signature"), ["bin", b64(signature)]],
    ]]]]],
  ]];
  return authorCarrierOp({ replica, deps: claim.deps, kind: "authority", signer: witness.signer, cap: ["nil"],
    body: ["tuple", [atom("beacon"), ["int", epoch], certificate]] });
}

/**
 * A Space whose starting key is lost and whose nominee holds admin by continuation, leased to epoch 7.
 * With `admitNominee` the starting phone admits the nominee (with its General grant) before the loss.
 */
async function continuedSpace({ admitNominee }: { admitNominee: boolean }) {
  const starter = testIdentity("starter"), nominee = testIdentity("second"), witness = testIdentity("witness");
  const demo = await authorDemoGroupFrames({ founder: starter.signer, name: "Probe", spaceNonce: nonce(), threadNonce: nonce() });
  const space = { replica: demo.spaceReplica, frames: [...demo.space] };
  const thread = { replica: demo.threadReplica, frames: [...demo.thread] };
  const routes = [space.replica, thread.replica];

  if (admitNominee) {
    const phone = await openPhone({ group: { admin: starter, members: [], space, thread }, chainedThreadGrants: true });
    try {
      const admitted = await admit(phone, nominee);
      assert.ok(admitted.ok, JSON.stringify(admitted));
      space.frames = [...phone.store.profile(space.replica)!.frames];
      thread.frames = phone.threadProfile().frames;
    } finally {
      await phone.close();
    }
  }
  assert.equal(isMember(space.frames, nominee), admitNominee);

  let lost = false;
  const root: CarrierOpSigner = { publicKey: starter.signer.publicKey, sign: (bytes) => {
    if (lost) throw new Error("starter is lost");
    return starter.signer.sign(bytes);
  } };
  space.frames.push(await authorTreehouseContinuationAndBeaconPin({ frames: space.frames, signer: root,
    nominee: nominee.signer.publicKey, witnesses: [witness.signer.publicKey], threshold: 1, maxLeaseEpochs: 7 }));
  space.frames.push(await authorCarrierOp({ replica: space.replica, deps: heads(space.frames), kind: "authority",
    signer: root, cap: ["nil"], body: ["tuple", [atom("beacon"), ["int", 0]]] }));
  lost = true;
  space.frames.push(await witnessedBeacon(witness, space.replica, 1, space.frames));

  const delegation = await authorCarrierDelegation({ replica: space.replica, audiencePubkey: nominee.signer.publicKey,
    parentId: null, ops: ADMIN_OPS, roles: ["admin"], live: false, expiresEpoch: 7, signer: nominee.signer });
  const reviewed = await reviewContinuationFromFrames({ schema: treehouseSpaceSchema, frames: space.frames,
    replica: space.replica, role: "admin", author: nominee.pubkey, deps: heads(space.frames), delegation });
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  const signature = await witness.signer.sign(canonicalBytesForContinuationClaim(reviewed.review.claim));
  const assembled = await assembleContinuationFromFrames({ schema: treehouseSpaceSchema, frames: space.frames,
    review: reviewed.review, signer: nominee.signer,
    certificate: { claim: reviewed.review.claim, signatures: [{ witness: witness.pubkey, signature: b64(signature) }] } });
  assert.ok(assembled.ok, JSON.stringify(assembled));
  space.frames.push(assembled.frame);
  assertHonored("Treehouse.Space", space.frames, assembled.frame.id);

  return { starter, nominee, witness, space, thread, routes, grant: delegation };
}

/** Invite `joiner` through the session, accept with its key, then admit and grant. */
async function admit(phone: CommandPhone, joiner: TestIdentity) {
  const { space, thread } = phone.group;
  const issued = await phone.session.issueInvitation(joiner.pubkey, [space.replica, thread.replica]);
  if (!issued.ok) throw new Error(`invitation refused: ${issued.reason}`);
  const frames = phone.store.profile(space.replica)!.frames;
  assertHonored("Treehouse.Space", frames, issued.value.invitationId);
  const acceptance = await signTreehouseAcceptance({ replica: space.replica, frames, invitationId: issued.value.invitationId,
    signer: joiner.signer });
  const signsBefore = phone.signs.count;
  const admitted = await phone.session.admitAndGrant(encodeTreehouseAcceptance(acceptance));
  return { ...admitted, signed: phone.signs.count - signsBefore };
}

const phoneFor = (made: Awaited<ReturnType<typeof continuedSpace>>, chained?: boolean) =>
  openPhone({
    group: { admin: made.nominee, members: [], space: made.space, thread: made.thread },
    ...(chained ? { chainedThreadGrants: true } : {}),
  });

test("the continued admin may act, and its lapsed grant says why", async () => {
  const made = await continuedSpace({ admitNominee: true });
  const phone = await phoneFor(made);
  try {
    const held = () => phone.store.profile(made.space.replica)!.frames;
    const view = () => viewReplica(made.space.replica, "Treehouse.Space", held());
    for (const command of ["issue_invitation", "admit_member", "remove_member"])
      assert.deepEqual(abilityOf(view(), made.nominee.pubkey, command), { allowed: true }, command);
    assert.equal(grantRefusal(view(), made.nominee.pubkey, "issue_invitation"), null);
    const invited = await phone.session.issueInvitation(testIdentity("fresh").pubkey, made.routes);
    assert.ok(invited.ok, JSON.stringify(invited));
    assertHonored("Treehouse.Space", held(), invited.value.invitationId);

    for (let epoch = 2; epoch <= 8; epoch += 1)
      await phone.deliver(made.space.replica, [await witnessedBeacon(made.witness, made.space.replica, epoch, held())]);
    for (const command of ["issue_invitation", "admit_member", "remove_member"]) {
      assert.deepEqual(abilityOf(view(), made.nominee.pubkey, command), { allowed: false, reason: "no_capability" }, command);
      assert.equal(grantRefusal(view(), made.nominee.pubkey, command), "lease_expired", command);
    }
  } finally {
    await phone.close();
  }
});

test("without chainedThreadGrants the continued admin is refused thread_key_unavailable and admits nobody", async () => {
  const made = await continuedSpace({ admitNominee: true });
  const phone = await phoneFor(made);
  try {
    const fresh = testIdentity("fresh");
    const admitted = await admit(phone, fresh);
    assert.ok(!admitted.ok);
    assert.equal(admitted.reason, "thread_key_unavailable");
    assert.equal(admitted.signed, 0, "the refusal comes before any signature");
    assert.equal(isMember(phone.store.profile(made.space.replica)!.frames, fresh), false);
  } finally {
    await phone.close();
  }
});

test("with chainedThreadGrants an admitted continued admin admits, and the new member's post is honored", async () => {
  const made = await continuedSpace({ admitNominee: true });
  const phone = await phoneFor(made, true);
  try {
    const fresh = testIdentity("fresh");
    const general = (audience: TestIdentity) =>
      liveTreehouseDelegations("Treehouse.Thread", phone.threadProfile().frames, made.thread.replica)
        .filter((d) => d.audience === audience.pubkey);
    const own = general(made.nominee);
    assert.equal(own.length, 1);
    const admitted = await admit(phone, fresh);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.equal(admitted.value.grants.length, 1);
    const spaceFrames = phone.store.profile(made.space.replica)!.frames;
    assertHonored("Treehouse.Space", spaceFrames, admitted.value.admit!);
    assert.equal(isMember(spaceFrames, fresh), true);
    const granted = general(fresh);
    assert.equal(granted.length, 1);
    assert.equal(granted[0]!.parent_id, own[0]!.id);

    const threadFrames = phone.threadProfile().frames;
    const post = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: made.thread.replica,
      deps: heads(threadFrames), signer: fresh.signer, capId: granted[0]!.id, command: { command: "post", text: "joined" } });
    assertHonored("Treehouse.Thread", [...threadFrames, post], post.id);
  } finally {
    await phone.close();
  }
});

test("a continued admin that was never admitted holds no General grant to chain from", async () => {
  const made = await continuedSpace({ admitNominee: false });
  assert.equal(carrierDelegationsFromFrames(made.thread.frames).filter((d) => d.audience === made.nominee.pubkey).length, 0);
  const phone = await phoneFor(made, true);
  try {
    const fresh = testIdentity("fresh");
    const admitted = await admit(phone, fresh);
    assert.ok(!admitted.ok);
    assert.equal(admitted.reason, "thread_key_unavailable");
    assert.equal(admitted.signed, 0);
    assert.equal(isMember(phone.store.profile(made.space.replica)!.frames, fresh), false);
  } finally {
    await phone.close();
  }
});

test("the continued admin hands admin on, and is no longer offered its continuation grant", async () => {
  const made = await continuedSpace({ admitNominee: true });
  const phone = await phoneFor(made, true);
  try {
    const heir = testIdentity("heir");
    const admitted = await admit(phone, heir);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    const held = () => phone.store.profile(made.space.replica)!.frames;
    const lookup = (key: TestIdentity) => memberCapability(held(), key.pubkey, made.space.replica,
      { product: "Treehouse.Space", command: "issue_invitation" });
    assert.ok(lookup(made.nominee), "offered while the nominee holds admin");

    const moved = await phone.session.transferAdmin(heir.pubkey);
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.equal((judged("Treehouse.Space", held()).state as { admin: string }).admin, heir.pubkey);
    assert.equal(lookup(made.nominee), null);
    assert.deepEqual(abilityOf(viewReplica(made.space.replica, "Treehouse.Space", held()), made.nominee.pubkey, "issue_invitation"),
      { allowed: false, reason: "not_holder" });
    const signsBefore = phone.signs.count;
    assert.deepEqual(await phone.session.issueInvitation(testIdentity("other").pubkey, made.routes), { ok: false, reason: "not_holder" });
    assert.equal(phone.signs.count, signsBefore, "refused before any signature");

    const cap = lookup(heir);
    assert.ok(cap, "offered to the new holder");
    const invitation = await authorTreehouseCommand({ product: "Treehouse.Space", replica: made.space.replica,
      deps: heads(held()), signer: heir.signer, capId: cap.id,
      command: { command: "issue_invitation", recipient: testIdentity("next").pubkey, threads: [made.thread.replica] } });
    assertHonored("Treehouse.Space", [...held(), invitation], invitation.id);
  } finally {
    await phone.close();
  }
});
