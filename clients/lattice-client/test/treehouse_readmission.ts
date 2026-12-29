import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierOp, authorTownshipDelegation, authorTownshipGenesis, authorTownshipRevocation, authorTreehouseAdmitAndGrant, reviewTreehouseInvitation,
  authorTreehouseCommand, authorTreehouseIssueInvitation, carrierDelegationsFromFrames, carrierOpsToSemanticOps,
  observeTreehouse, signTreehouseAcceptance, treehouseCommandDecoders, treehouseDelegationStates,
} from "../src/index";
import type { CarrierDelegation, CarrierOpFrame, TreehouseCommand, TreehouseProduct } from "../src/index";
import { frontier } from "../src/sync";

// Row readmit: an admin admits a removed member again with a grant of a new id.

const signerFromSeed = (text: string) => {
  const seed = createHash("sha256").update(text).digest();
  return { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
};
type Signer = ReturnType<typeof signerFromSeed>;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const opsOf = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) =>
  carrierOpsToSemanticOps([...frames], {}, treehouseCommandDecoders(product));
const reasonsOf = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) =>
  Object.fromEntries(observeTreehouse(product, opsOf(product, frames)).quarantineReasons);
const head = (product: TreehouseProduct, frames: readonly CarrierOpFrame[]) => frontier(opsOf(product, frames));
/** The epoch every grant of the readmission under `id` carries. */
const epochOf = (id: string) => Number.MAX_SAFE_INTEGER - createHash("sha256").update(id).digest().readUIntBE(0, 6);

let signs = 0;
function counted(signer: Signer): Signer {
  return { publicKey: signer.publicKey, sign: (bytes: Uint8Array) => { signs += 1; return signer.sign(bytes); } };
}
async function refusesUnsigned(input: Parameters<typeof authorTreehouseAdmitAndGrant>[0], reason: string, label: string) {
  const before = signs;
  await assert.rejects(() => authorTreehouseAdmitAndGrant(input), (error: Error) => error.message === reason, `${label}: ${reason}`);
  assert.equal(signs, before, `${label}: nothing signed`);
}

// ---- BEAM corpus (Treehouse.ReadmissionVectors) ------------------------------------------------------------

interface VectorLog { label: string; product: TreehouseProduct; replica: string; frames: CarrierOpFrame[]; reasons: Record<string, string>; members: string[] }
interface Vector {
  seeds: Record<string, string>; pubkeys: Record<string, string>; expiresEpoch: number; delegationIds: { grant1: string; grant2: string };
  logs: VectorLog[]; steps: Record<string, { id: string; deps: string[] }>;
}

const here = dirname(fileURLToPath(import.meta.url));
const vector: Vector = JSON.parse(readFileSync(join(here, "vectors", "treehouse_readmission", "readmission.json"), "utf8"));
const space = vector.logs.find((log) => log.label === "space")!;
const thread = vector.logs.find((log) => log.label === "thread")!;

/** The causal past of `deps` in `frames`: what the author of an op with those deps held. */
function pastOf(frames: readonly CarrierOpFrame[], deps: readonly string[]): CarrierOpFrame[] {
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const seen = new Set<string>(), todo = [...deps];
  while (todo.length > 0) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    todo.push(...(byId.get(id)!.deps as string[]));
  }
  return frames.filter((frame) => seen.has(frame.id));
}

for (const log of vector.logs) {
  assert.deepEqual(reasonsOf(log.product, log.frames), log.reasons, `${log.label}: verdicts equal BEAM`);
  const state = observeTreehouse(log.product, opsOf(log.product, log.frames)).state as { members?: string[] };
  assert.deepEqual([...(state.members ?? [])].sort(), log.members, `${log.label}: members equal BEAM`);
}
assert.equal(vector.expiresEpoch, epochOf(vector.steps.invite2!.id), "the epoch is derived from the invitation id");
console.log("PASS TS verdicts, members and the readmission epoch equal BEAM");

{
  const founder = signerFromSeed(vector.seeds.founder!), member = signerFromSeed(vector.seeds.member!);
  const spaceFrames = pastOf(space.frames, vector.steps.admit2!.deps);
  const threadFrames = { [thread.replica]: pastOf(thread.frames, vector.steps.grant2!.deps) };
  const acceptance = await signTreehouseAcceptance({ replica: space.replica, frames: spaceFrames, invitationId: vector.steps.invite2!.id, signer: member });
  const result = await authorTreehouseAdmitAndGrant({ signer: founder, replica: space.replica, frames: spaceFrames, threadFrames, acceptance });
  assert.equal(result.admit!.id, vector.steps.admit2!.id, "admit id equals BEAM");
  assert.deepEqual(result.grants.map((grant) => grant.frame.id), [vector.steps.grant2!.id], "grant id equals BEAM");
  assert.equal(result.grants[0]!.delegation.id, vector.delegationIds.grant2);
  console.log("PASS TS admits the removed member again with the frames BEAM authored");
}

// ---- TS-authored worlds --------------------------------------------------------------------------------------

const founder = counted(signerFromSeed("treehouse-ts-readmission:founder"));
const member = signerFromSeed("treehouse-ts-readmission:member");
const memberPub = b64(member.publicKey);
const spaceOps = ["create_space", "create_thread", "issue_invitation", "revoke_invitation", "admit_member", "remove_member"];
const threadOps = ["create_thread", "post", "author_edit", "author_tombstone", "moderator_tombstone", "archive_thread"];
const FULL = ["post", "author_edit", "author_tombstone"];

interface World { replica: string; frames: CarrierOpFrame[]; threads: Record<string, CarrierOpFrame[]> }
const rootOf = (frames: readonly CarrierOpFrame[]) => carrierDelegationsFromFrames(frames).find((delegation) => delegation.parent_id === null)!;
const fork = (world: World): World => ({ replica: world.replica, frames: [...world.frames],
  threads: Object.fromEntries(Object.entries(world.threads).map(([replica, frames]) => [replica, [...frames]])) });

async function spaceCommand(world: World, command: TreehouseCommand): Promise<CarrierOpFrame> {
  const frame = await authorTreehouseCommand({ product: "Treehouse.Space", replica: world.replica,
    deps: head("Treehouse.Space", world.frames), signer: founder, capId: rootOf(world.frames).id, command });
  assert.equal(reasonsOf("Treehouse.Space", [...world.frames, frame])[frame.id], undefined);
  world.frames.push(frame);
  return frame;
}

async function addThread(world: World, name: string): Promise<string> {
  const genesis = await authorTownshipGenesis({ replica: `treehouse:ts-readmit:${name}`, signer: founder, ops: threadOps, roles: ["moderator"] });
  const title = await authorTreehouseCommand({ product: "Treehouse.Thread", replica: genesis.replica, deps: [genesis.id], signer: founder,
    capId: rootOf([genesis]).id, command: { command: "create_thread", title: name } });
  world.threads[genesis.replica] = [genesis, title];
  await spaceCommand(world, { command: "create_thread", threadReplica: genesis.replica, title: name });
  return genesis.replica;
}

async function newWorld(names: string[]): Promise<World> {
  const genesis = await authorTownshipGenesis({ replica: "treehouse:ts-readmit:space", signer: founder, ops: spaceOps, roles: ["admin", "moderator"] });
  const world: World = { replica: genesis.replica, frames: [genesis], threads: {} };
  await spaceCommand(world, { command: "create_space", name: "Canopy" });
  for (const name of names) await addThread(world, name);
  return world;
}

async function invite(world: World) {
  const issued = await authorTreehouseIssueInvitation({ signer: founder, replica: world.replica, frames: world.frames,
    threadFrames: world.threads, routes: Object.keys(world.threads).map((replica) => ({ replica })), recipient: memberPub });
  world.frames.push(issued.frame);
  const acceptance = await signTreehouseAcceptance({ replica: world.replica, frames: world.frames, invitationId: issued.frame.id, signer: member });
  return { id: issued.frame.id, acceptance };
}

const inputFor = (world: World, acceptance: Awaited<ReturnType<typeof invite>>["acceptance"]) =>
  ({ signer: founder, replica: world.replica, frames: world.frames, threadFrames: world.threads, acceptance });

async function admit(world: World, acceptance: Awaited<ReturnType<typeof invite>>["acceptance"]) {
  const result = await authorTreehouseAdmitAndGrant(inputFor(world, acceptance));
  world.frames.push(result.admit!);
  const grants = new Map<string, CarrierDelegation>();
  for (const grant of result.grants) {
    world.threads[grant.replica]!.push(grant.frame);
    grants.set(grant.replica, grant.delegation);
  }
  return { ...result, byThread: grants };
}

async function revoke(world: World, replica: string, delegationId: string) {
  const frames = world.threads[replica]!;
  frames.push(await authorTownshipRevocation({ replica, deps: head("Treehouse.Thread", frames), signer: founder, delegationId }));
}

/** Revoke every usable grant of the member, then `remove_member`: what removeMember does. */
async function remove(world: World) {
  for (const [replica, frames] of Object.entries(world.threads))
    for (const { delegation, refusal } of treehouseDelegationStates("Treehouse.Thread", frames, replica))
      if (refusal === null && delegation.audience === memberPub) await revoke(world, replica, delegation.id);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
}

/** A post by the member under `delegation`; its quarantine reason, or undefined when the judge counts it. */
async function postReason(world: World, replica: string, delegation: CarrierDelegation) {
  const frames = world.threads[replica]!;
  const post = await authorTreehouseCommand({ product: "Treehouse.Thread", replica, deps: head("Treehouse.Thread", frames),
    signer: member, capId: delegation.id, command: { command: "post", text: "hello" } });
  return reasonsOf("Treehouse.Thread", [...frames, post])[post.id];
}

{
  const world = await newWorld(["a", "b"]);
  const [a, b] = Object.keys(world.threads) as [string, string];
  const first = await invite(world);
  const original = await admit(world, first.acceptance);
  for (const grant of original.grants) assert.equal(grant.delegation.expires_epoch, undefined, "a first admission has no epoch");
  const early = fork(world);
  const c = await addThread(world, "c");
  // Only thread a's grant is revoked: b's older grant still looks usable here.
  await revoke(world, a, original.byThread.get(a)!.id);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });

  const second = await invite(world);
  const before = fork(world);
  const reviewOf = (id: string) => reviewTreehouseInvitation({ replica: before.frames[0]!.replica, frames: before.frames, invitationId: id, recipient: memberPub });
  const reviewed = reviewOf(second.id);
  assert.ok(reviewed.ok && reviewed.readmissionEpoch === epochOf(second.id), "the review names the readmission epoch");
  const firstReview = reviewTreehouseInvitation({ replica: early.frames[0]!.replica, frames: early.frames, invitationId: first.id, recipient: memberPub });
  assert.ok(firstReview.ok && !("readmissionEpoch" in firstReview), "a first admission's review has no epoch");
  const readmitted = await admit(world, second.acceptance);
  assert.deepEqual(readmitted.grants.map((grant) => grant.replica).sort(), [a, b, c].sort(), "every Thread, older grant or not");
  for (const grant of readmitted.grants) {
    assert.equal(grant.delegation.expires_epoch, epochOf(second.id));
    assert.notEqual(grant.delegation.id, original.byThread.get(grant.replica)?.id);
    assert.equal(await postReason(world, grant.replica, grant.delegation), undefined, "a post under the new grant counts");
  }
  assert.equal(await postReason(world, a, original.byThread.get(a)!), "revoked_capability", "the old grant stays revoked");
  console.log("PASS a removed member is admitted again with a new grant in every Thread");

  // The admit landed and no grant did: a retry authors the identical grants.
  const retry = await authorTreehouseAdmitAndGrant(inputFor({ ...before, frames: [...before.frames, readmitted.admit!] }, second.acceptance));
  assert.equal(retry.admit, null);
  assert.deepEqual(retry.grants, readmitted.grants);
  const again = await authorTreehouseAdmitAndGrant(inputFor(world, second.acceptance));
  assert.deepEqual([again.admit, again.grants], [null, []]);
  // A grant that did land is skipped and only the missing ones are authored.
  const partial = await authorTreehouseAdmitAndGrant(inputFor(
    { ...world, threads: { ...world.threads, [a]: before.threads[a]! } }, second.acceptance));
  assert.deepEqual(partial.grants.map((grant) => grant.replica), [a]);
  console.log("PASS a retry of a readmission authors the same grants and only the missing ones");

  // A revoked readmission grant is not replaced by replaying the acceptance, whether or not an older grant is usable.
  for (const replica of [a, b]) {
    const revoked = fork(world);
    await revoke(revoked, replica, readmitted.byThread.get(replica)!.id);
    await refusesUnsigned(inputFor(revoked, second.acceptance), "grant_revoked", "replay after revoke");
  }
  console.log("PASS replaying a readmission after its grant is revoked refuses grant_revoked");

  // Thread b still holds a usable older grant, and the readmission still needs an unleased parent there.
  const leaseholder = counted(signerFromSeed("treehouse-ts-readmission:leaseholder"));
  const leased = await authorTownshipDelegation({ replica: b, deps: head("Treehouse.Thread", before.threads[b]!),
    audiencePubkey: leaseholder.publicKey, parentId: rootOf(before.threads[b]!).id, ops: FULL, roles: [], live: false, expiresEpoch: 3, signer: founder });
  await refusesUnsigned({ ...inputFor({ ...before, threads: { ...before.threads, [b]: [...before.threads[b]!, leased] } }, second.acceptance),
    threadSigners: { [b]: leaseholder } }, "no_capability", "no unleased parent");
  console.log("PASS a readmission without an unleased parent refuses no_capability");

  // Two parents give two grants under one invitation. Revoking either one refuses the replay, so the live one cannot
  // carry it into a Thread that still needs a grant.
  const second_parent = counted(signerFromSeed("treehouse-ts-readmission:second-parent"));
  const parentFrame = await authorTownshipDelegation({ replica: b, deps: head("Treehouse.Thread", before.threads[b]!),
    audiencePubkey: second_parent.publicKey, parentId: rootOf(before.threads[b]!).id, ops: FULL, roles: [], live: false, signer: founder });
  const twin = (await authorTreehouseAdmitAndGrant({ ...inputFor({ ...before, threads: { ...before.threads, [b]: [...before.threads[b]!, parentFrame] } },
    second.acceptance), threadSigners: { [b]: second_parent } })).grants.find((grant) => grant.replica === b)!;
  const own = readmitted.grants.find((grant) => grant.replica === b)!;
  assert.notEqual(twin.delegation.id, own.delegation.id);
  assert.equal(twin.delegation.expires_epoch, own.delegation.expires_epoch);
  for (const dead of [own, twin]) {
    const both: World = { ...before, threads: { ...before.threads, [b]: [...before.threads[b]!, parentFrame, own.frame, twin.frame] } };
    await revoke(both, b, dead.delegation.id);
    await refusesUnsigned(inputFor(both, second.acceptance), "grant_revoked", "one of two readmission grants revoked");
  }
  console.log("PASS a revoked readmission grant refuses the replay even beside a live one");

  // A beacon above the readmission epoch would lapse the grant at once, so nothing is signed.
  const beacon = await authorCarrierOp({ replica: b, deps: head("Treehouse.Thread", before.threads[b]!), kind: "authority",
    body: ["tuple", [["atom", "beacon"], ["int", Number.MAX_SAFE_INTEGER - 1]]], cap: ["nil"], signer: founder });
  const beaconed = [...before.threads[b]!, beacon];
  assert.equal(reasonsOf("Treehouse.Thread", beaconed)[beacon.id], undefined, "the beacon is valid");
  await refusesUnsigned(inputFor({ ...before, threads: { ...before.threads, [b]: beaconed } }, second.acceptance), "grant_expired", "beacon above the epoch");
  console.log("PASS a beacon above the readmission epoch refuses grant_expired");

  // A second removal and a third invitation give a third id.
  await remove(world);
  const third = await invite(world);
  const thirdTime = await admit(world, third.acceptance);
  for (const replica of [a, b, c]) {
    const ids = new Set([original.byThread.get(replica)?.id, readmitted.byThread.get(replica)!.id, thirdTime.byThread.get(replica)!.id]);
    assert.equal(ids.size, 3);
    assert.equal(await postReason(world, replica, thirdTime.byThread.get(replica)!), undefined);
    assert.equal(await postReason(world, replica, readmitted.byThread.get(replica)!), "revoked_capability");
  }
  console.log("PASS a second readmission gets a third grant id");

  // An invitation issued before the removal is not a readmission.
  const stale = await invite(early);
  await remove(early);
  await refusesUnsigned(inputFor(early, stale.acceptance), "member_removed", "invitation issued before the removal");
  console.log("PASS an invitation issued before the removal refuses member_removed");
}

{
  // Every honored removal, not one of them, and only honored ones.
  const world = await newWorld(["a"]);
  await admit(world, (await invite(world)).acceptance);
  await remove(world);
  const between = await invite(world);
  const later = await invite(world);
  // A removal the judge refuses, unseen by `later`, does not count.
  const forged = await authorTreehouseCommand({ product: "Treehouse.Space", replica: world.replica,
    deps: head("Treehouse.Space", world.frames), signer: member, capId: rootOf(world.frames).id,
    command: { command: "remove_member", recipient: memberPub } });
  world.frames.push(forged);
  assert.notEqual(reasonsOf("Treehouse.Space", world.frames)[forged.id], undefined, "the member cannot remove");
  const readmitted = await admit(world, later.acceptance);
  assert.deepEqual(readmitted.grants.map((grant) => grant.delegation.expires_epoch), [epochOf(later.id)]);
  console.log("PASS a refused removal does not stop a readmission");

  // `between` saw the first removal and not the second.
  await remove(world);
  await refusesUnsigned(inputFor(world, between.acceptance), "member_removed", "invitation issued between two removals");
  console.log("PASS an invitation issued between two removals refuses member_removed");
}

{
  // The older grant was never revoked: only the readmission grant is, and the older one must not stand in for it.
  const world = await newWorld(["a"]);
  const [a] = Object.keys(world.threads) as [string];
  await admit(world, (await invite(world)).acceptance);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
  const second = await invite(world);
  const readmitted = await admit(world, second.acceptance);
  await revoke(world, a, readmitted.byThread.get(a)!.id);
  await refusesUnsigned(inputFor(world, second.acceptance), "grant_revoked", "replay beside a live older grant");
  console.log("PASS a live older grant does not stand in for a revoked readmission grant");
}

{
  // A removal of a key that was never admitted removed nothing: its first admission is the ordinary one.
  const world = await newWorld(["a"]);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
  const first = await invite(world);
  const reviewed = reviewTreehouseInvitation({ replica: world.replica, frames: world.frames, invitationId: first.id, recipient: memberPub });
  assert.ok(reviewed.ok && !("readmissionEpoch" in reviewed), "no epoch without an admission to remove");
  const admitted = await admit(world, first.acceptance);
  assert.deepEqual(admitted.grants.map((grant) => grant.delegation.expires_epoch), [undefined]);
  console.log("PASS removing a never-member leaves a first admission unchanged");

  // An unused invitation that has not seen the latest removal admits no one, though the older grant was never revoked.
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
  const between = await invite(world);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
  const late = reviewTreehouseInvitation({ replica: world.replica, frames: world.frames, invitationId: between.id, recipient: memberPub });
  assert.deepEqual(late, { ok: false, reason: "member_removed" });
  await refusesUnsigned(inputFor(world, between.acceptance), "member_removed", "a removal unseen beside a live older grant");
  console.log("PASS a later removal does not let an older grant stand in");
}

{
  // Two invitations before the first removal: the unused one saw no removal at all, and the older grant is still live.
  const world = await newWorld(["a"]);
  const used = await invite(world);
  const spare = await invite(world);
  await admit(world, used.acceptance);
  await spaceCommand(world, { command: "remove_member", recipient: memberPub });
  await refusesUnsigned(inputFor(world, spare.acceptance), "member_removed", "a spare invitation from before the removal");
  console.log("PASS a spare invitation from before the removal admits no one, even beside a live older grant");
}

console.log("PASS treehouse readmission");
