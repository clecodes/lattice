// Row 759 slice 1: one root-signed genesis pin carrying `__continuation__` and `__beacon__`.
// The vector is `Treehouse.ContinuationBeaconPinVectors`: its pin is the BEAM fixture's own, and its
// later ops are the handoff BEAM honors. This file authors every op itself and must reproduce each one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  analyzeAuthority, assembleContinuationFromFrames, authorCarrierDelegation, authorCarrierOp, authorTreehouseCommand,
  authorTreehouseContinuationAndBeaconPin, authorTreehouseContinuationPin, canonicalBytesForContinuationClaim,
  canonicalBytesForWitnessedBeaconClaim, canonicalOrder, carrierDelegationsFromFrames, carrierOpsToSemanticOps,
  createWitnessedBeaconClaim, frontier, index, materialize, memberCapability, prepareTreehouseBoundedSpaceCreation,
  prepareTreehouseSpaceCreation, resolveContinuationProfileFromFrames, reviewContinuationFromFrames,
  treehouseCommandDecoders, treehouseContinuationPin, treehouseDelegationStates, treehouseSpaceSchema,
} from "../src/index";
import { canonicalBytesForCarrierOp, canonicalCarrierTerm } from "../src/codec";
import type { CarrierDelegation, CarrierOpFrame, CarrierOpSigner, CarrierTerm } from "../src/index";

interface VectorOp { label: string; id: string; canonical_base64: string; frame: CarrierOpFrame }
interface VectorHistory { holder: string; holder_epoch: string; reasons: Record<string, string>; ops: VectorOp[] }
const vector = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)),
  "vectors/treehouse/continuation_beacon_pin_v1.json"), "utf8")) as {
  seeds: Record<string, string>; nonce_replica: string; name: string; replica: string;
  profile: { threshold: number; max_lease_epochs: number };
  histories: { combined: VectorHistory; continuation_only: VectorHistory };
};
const replica = vector.replica;
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const atom = (name: string): CarrierTerm => ["atom", name];
const text = (value: string): CarrierTerm => ["bin", Buffer.from(value, "utf8").toString("base64")];
const tuple = (...values: CarrierTerm[]): CarrierTerm => ["tuple", values];

/** Signers for the named realms. `lose` zeroes the starter's seed, so nothing after it can sign as the starter. */
function cast() {
  const seeds = new Map(Object.entries(vector.seeds).map(([name, hex]) => [name, new Uint8Array(Buffer.from(hex, "hex"))]));
  const signer = (name: string): CarrierOpSigner => {
    const seed = seeds.get(name)!;
    return { publicKey: ed25519.getPublicKey(seed), sign: (bytes) => {
      if (seed.every((byte) => byte === 0)) throw new Error(`${name} is lost`);
      return ed25519.sign(bytes, seed);
    } };
  };
  return { starter: signer("starter"), holder: signer("holder"), nominee: signer("nominee"),
    witnesses: ["w1", "w2", "w3"].map(signer), lose: () => { seeds.get("starter")!.fill(0); } };
}
const who = cast();
const root = who.starter, nominee = who.nominee, witnesses = who.witnesses;
const rejects = (fn: () => Promise<unknown>, message: string) =>
  assert.rejects(fn, (error: Error) => error.message === message, message);
const expectedOp = (history: VectorHistory, label: string): VectorOp => {
  const op = history.ops.find((entry) => entry.label === label);
  assert.ok(op, `vector has ${label}`);
  return op;
};
/** Same canonical bytes, id and signature as BEAM, and the same body term once map pairs are in canonical order. */
const sameOp = (history: VectorHistory, label: string, actual: CarrierOpFrame) => {
  const expected = expectedOp(history, label);
  assert.equal(b64(canonicalBytesForCarrierOp(actual)), expected.canonical_base64, `${label} canonical bytes`);
  assert.equal(actual.id, expected.id, `${label} id`);
  assert.equal(actual.sig, expected.frame.sig, `${label} signature`);
  assert.deepEqual(canonicalCarrierTerm(actual.body), canonicalCarrierTerm(expected.frame.body), `${label} body`);
};

// 1. The helper's op is the BEAM fixture's op.
const { combined, continuation_only: continuationOnly } = vector.histories;
const creation = await prepareTreehouseBoundedSpaceCreation({ replica: vector.nonce_replica, name: vector.name, signer: root });
assert.equal(creation.replica, replica);
sameOp(combined, "genesis", creation.pending[0]!);
sameOp(combined, "create_space", creation.pending[1]!);
const input = { frames: creation.pending, signer: root, nominee: nominee.publicKey, witnesses: witnesses.map((w) => w.publicKey),
  threshold: vector.profile.threshold, maxLeaseEpochs: vector.profile.max_lease_epochs };
const pin = await authorTreehouseContinuationAndBeaconPin(input);
sameOp(combined, "pin", pin);
for (const order of [[2, 1, 0], [1, 2, 0], [0, 2, 1]]) {
  const permuted = await authorTreehouseContinuationAndBeaconPin({ ...input, witnesses: order.map((at) => b64(witnesses[at]!.publicKey)) });
  assert.equal(permuted.id, pin.id, "witness order and key encoding do not change the pin");
}
const oldPin = await authorTreehouseContinuationPin(input);
sameOp(continuationOnly, "pin", oldPin);
assert.notEqual(oldPin.id, pin.id);
console.log("PASS the combined pin equals the BEAM fixture's op: canonical bytes, id and signature");

// 2. Both policies name the same witnesses and threshold, at every threshold the profile accepts.
const mapOf = (term: CarrierTerm | undefined): Map<unknown, CarrierTerm> => {
  assert.ok(term?.[0] === "map");
  return new Map(term[1].map(([key, value]) => [key[1], value]));
};
const policiesOf = (frame: CarrierOpFrame): Map<unknown, CarrierTerm> => {
  assert.ok(frame.body[0] === "tuple" && frame.body[1].length === 3);
  return mapOf(frame.body[1][2]);
};
for (const threshold of [1, 2, 3]) {
  const policies = policiesOf(await authorTreehouseContinuationAndBeaconPin({ ...input, threshold }));
  assert.deepEqual([...policies.keys()].sort(), ["__beacon__", "__continuation__"]);
  const continuation = mapOf(policies.get("__continuation__")), beacon = mapOf(policies.get("__beacon__"));
  assert.deepEqual(beacon.get("witnesses"), continuation.get("witnesses"));
  assert.deepEqual(beacon.get("threshold"), ["int", threshold]);
  assert.deepEqual(continuation.get("threshold"), ["int", threshold]);
  assert.deepEqual(beacon.get("max_epoch_step"), ["int", 1]);
}
const delegation = carrierDelegationsFromFrames([pin])[0]!;
assert.deepEqual([delegation.ops, delegation.roles, delegation.live], [[], [], false], "the pin grants nothing");
const observed = treehouseContinuationPin([...creation.pending, pin]);
assert.equal(observed.configured && observed.profileGenesis, pin.id);
const resolved = await resolveContinuationProfileFromFrames({ replica, frames: [...creation.pending, pin] });
assert.equal(resolved.ok && resolved.profileGenesis, pin.id);
console.log("PASS both policies share one witness list and threshold");

// 3. Refusals, all before anything is signed.
let signed = 0;
const countingAs = (signer: CarrierOpSigner): CarrierOpSigner =>
  ({ publicKey: signer.publicKey, sign: (bytes) => { signed++; return signer.sign(bytes); } });
const counting = countingAs(root);
const refuses = (change: Partial<typeof input>, message: string) =>
  rejects(() => authorTreehouseContinuationAndBeaconPin({ ...input, signer: counting, ...change }), message);
const [w1, w2, w3] = witnesses.map((w) => w.publicKey) as [Uint8Array, Uint8Array, Uint8Array];
await refuses({ nominee: root.publicKey }, "nominee_is_root");
await refuses({ witnesses: [root.publicKey, w1, w2] }, "witness_is_root");
await refuses({ witnesses: [w1, nominee.publicKey, w2] }, "witness_is_nominee");
await refuses({ witnesses: [w1, w2, w1] }, "invalid_continuation_profile");
await refuses({ witnesses: [] }, "invalid_continuation_profile");
for (const threshold of [0, -1, 4, 1.5, Number.NaN]) await refuses({ threshold }, "invalid_continuation_profile");
for (const maxLeaseEpochs of [0, 65_536]) await refuses({ maxLeaseEpochs }, "invalid_continuation_profile");
await refuses({ nominee: w1.slice(1) }, "invalid_continuation_profile");
await refuses({ frames: [creation.pending[0]!] }, "space_not_ready");
await refuses({ frames: [creation.pending[1]!] }, "invalid_verified_history");
await refuses({ frames: [...creation.pending, pin] }, "continuation_already_pinned");
await refuses({ frames: [...creation.pending, oldPin] }, "continuation_already_pinned");
await rejects(() => authorTreehouseContinuationPin({ ...input, signer: counting, frames: [...creation.pending, pin] }), "continuation_already_pinned");
await rejects(() => authorTreehouseContinuationAndBeaconPin({ ...input, signer: countingAs(nominee), nominee: w3, witnesses: [w1, w2] }), "not_root");
// A `__beacon__` policy with no profile: the judge would let the new pin replace it, so the helper refuses.
type Policies = [CarrierTerm, CarrierTerm][];
const policy = (name: string): Policies[number] => [atom(name), policiesOf(pin).get(name)!];
const withPolicies = async (signer: CarrierOpSigner, policies: Policies): Promise<CarrierOpFrame> => authorCarrierOp({ replica,
  deps: [creation.pending[1]!.id], kind: "authority", signer, cap: ["nil"],
  body: tuple(atom("genesis"), ["delegation", await authorCarrierDelegation({ replica, audiencePubkey: signer.publicKey,
    parentId: null, ops: [], roles: [], live: false, signer })], ["map", policies]) });
await refuses({ frames: [...creation.pending, await withPolicies(root, [policy("__beacon__")])] }, "beacon_policy_already_pinned");
// The check reads the signed term, so other entries in the policy map do not hide a policy.
const note: Policies[number] = [text("note"), text("x")];
await refuses({ frames: [...creation.pending, await withPolicies(root, [policy("__beacon__"), note])] }, "beacon_policy_already_pinned");
await refuses({ frames: [...creation.pending, await withPolicies(root, [policy("__continuation__"), note])] }, "continuation_already_pinned");
// Refused by name: a malformed policy the judges ignore still blocks, so the helper never has to rule on validity.
await refuses({ frames: [...creation.pending, await withPolicies(root, [[atom("__beacon__"), ["map", []]]])] }, "beacon_policy_already_pinned");
const stranger = await withPolicies(nominee, [policy("__beacon__")]);
assert.equal((await authorTreehouseContinuationAndBeaconPin({ ...input, frames: [...creation.pending, stranger] })).deps[0],
  stranger.id, "a policy the root did not sign blocks nothing");
const legacy = await prepareTreehouseSpaceCreation({ replica: "treehouse:ts:legacy-beacon-pin", name: "Old", signer: root });
await refuses({ frames: legacy.pending }, "not_bounded_space");
assert.equal(signed, 0, "no refusal reached the signer");
console.log("PASS refusals");

// 4. After the starter is gone. Each run authors the whole history here and must match BEAM's op for op.
const semantic = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
const tips = (frames: CarrierOpFrame[]): string[] => frontier(semantic(frames)).sort();
const authority = (signer: CarrierOpSigner, frames: CarrierOpFrame[], body: CarrierTerm) =>
  authorCarrierOp({ replica, deps: tips(frames), kind: "authority", signer, cap: ["nil"], body });

async function witnessedBeacon(author: CarrierOpSigner, signers: CarrierOpSigner[], epoch: number, frames: CarrierOpFrame[]) {
  const claim = createWitnessedBeaconClaim(replica, epoch, b64(author.publicKey), tips(frames));
  const bytes = canonicalBytesForWitnessedBeaconClaim(claim);
  const ordered = [...signers].sort((a, b) => Buffer.compare(a.publicKey, b.publicKey));
  const signatures = await Promise.all(ordered.map(async (signer): Promise<CarrierTerm> => ["map", [
    [atom("witness"), ["bin", b64(signer.publicKey)]], [atom("signature"), ["bin", b64(await signer.sign(bytes))]],
  ]]));
  return authority(author, frames, tuple(atom("beacon"), ["int", epoch], ["map", [
    [atom("claim"), ["map", [
      [atom("version"), ["int", claim.version]], [atom("replica"), text(claim.replica)], [atom("epoch"), ["int", claim.epoch]],
      [atom("author"), ["bin", claim.author]], [atom("deps"), ["list", claim.deps.map(text)]],
    ]]],
    [atom("signatures"), ["list", signatures]],
  ]]));
}

function judge(frames: CarrierOpFrame[]) {
  const ops = semantic(frames), byId = index(ops), order = canonicalOrder(ops, byId);
  assert.equal(order.length, frames.length);
  const analysis = analyzeAuthority(treehouseSpaceSchema, ops, new Set(order), order, byId);
  const result = materialize(treehouseSpaceSchema, ops);
  return { reasons: Object.fromEntries(result.quarantineReasons), state: result.state,
    admin: analysis.acquiresByRole.get("admin")!.at(-1)! };
}

async function loseStarter(history: VectorHistory, authorPin: typeof authorTreehouseContinuationPin) {
  const live = cast();
  const [w1, w2] = live.witnesses as [CarrierOpSigner, CarrierOpSigner];
  const frames: CarrierOpFrame[] = [];
  const add = (label: string, frame: CarrierOpFrame) => { sameOp(history, label, frame); frames.push(frame); return frame; };
  const made = await prepareTreehouseBoundedSpaceCreation({ replica: vector.nonce_replica, name: vector.name, signer: live.starter });
  add("genesis", made.pending[0]!);
  add("create_space", made.pending[1]!);
  add("pin", await authorPin({ ...input, frames: [...frames], signer: live.starter }));
  add("root_beacon", await authority(live.starter, frames, tuple(atom("beacon"), ["int", 0])));
  const old: CarrierDelegation = await authorCarrierDelegation({ replica, audiencePubkey: live.holder.publicKey,
    parentId: carrierDelegationsFromFrames([frames[0]!])[0]!.id, ops: ["create_thread"], roles: ["admin"], expiresEpoch: 6, signer: live.starter });
  const transfer = add("transfer", await authority(live.starter, frames, tuple(atom("transfer"), atom("admin"), ["delegation", old], ["int", 0])));
  assert.deepEqual(judge(frames).reasons, {}, "everything before the loss is honored");
  assert.equal(judge(frames).admin.opId, transfer.id);
  live.lose();
  await assert.rejects(async () => live.starter.sign(new Uint8Array(1)), /starter is lost/);
  const beacon = add("witnessed_beacon", await witnessedBeacon(w1, [w1, w2], 1, frames));
  return { live, frames, add, old, transfer, beacon, signers: [w1, w2] };
}

{
  const { live, frames, add, old, beacon, signers } = await loseStarter(combined, authorTreehouseContinuationAndBeaconPin);
  assert.equal(judge(frames).reasons[beacon.id], undefined, "witnesses advance the beacon without the starter");
  // One witness is below the threshold, so it moves nothing. Judged on a side branch, not added to the history.
  const lone = await witnessedBeacon(signers[0]!, [signers[0]!], 2, frames);
  assert.equal(judge([...frames, lone]).reasons[lone.id], "unauthorized_beacon");

  const granted = await authorCarrierDelegation({ replica, audiencePubkey: live.nominee.publicKey, parentId: null,
    ops: ["create_thread"], roles: ["admin"], live: false, expiresEpoch: 7, signer: live.nominee });
  const reviewed = await reviewContinuationFromFrames({ schema: treehouseSpaceSchema, frames, replica, role: "admin",
    author: b64(live.nominee.publicKey), deps: tips(frames), delegation: granted });
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  assert.deepEqual(reviewed.review.claim.epochBasis, [beacon.id], "the continuation stands on the post-loss beacon");
  const bytes = canonicalBytesForContinuationClaim(reviewed.review.claim);
  const certificate = { claim: reviewed.review.claim, signatures: await Promise.all([...signers]
    .sort((a, b) => Buffer.compare(a.publicKey, b.publicKey))
    .map(async (witness) => ({ witness: b64(witness.publicKey), signature: b64(await witness.sign(bytes)) }))) };
  const assembled = await assembleContinuationFromFrames({ schema: treehouseSpaceSchema, frames, review: reviewed.review,
    certificate, signer: live.nominee });
  assert.ok(assembled.ok, JSON.stringify(assembled));
  // Row 757: the grant lookup offers the continuation grant once the judge honors its succession, not before.
  const nomineeCap = (held: CarrierOpFrame[]) => memberCapability(held, live.nominee.publicKey, replica,
    { product: "Treehouse.Space", command: "create_thread" })?.id ?? null;
  const states = (held: CarrierOpFrame[]) => treehouseDelegationStates("Treehouse.Space", held, replica);
  const stateOf = (held: CarrierOpFrame[], id: string) => states(held).find((entry) => entry.delegation.id === id);
  const othersOf = (held: CarrierOpFrame[]) => states(held).filter((entry) => entry.delegation.id !== granted.id);
  assert.equal(nomineeCap(frames), null, "no grant before the succession");
  assert.equal(stateOf(frames, granted.id), undefined, "the grant is absent before the succession");
  const others = othersOf(frames);
  assert.deepEqual([...new Set(others.map((entry) => entry.delegation.audience))].sort(),
    [b64(live.starter.publicKey), b64(live.holder.publicKey)].sort(), "the starter and the holder have grants to compare");
  const continuation = add("continuation", assembled.frame);
  assert.equal(nomineeCap(frames), granted.id, "the honored continuation grant is offered");
  assert.equal(stateOf(frames, granted.id)?.refusal, null);
  assert.deepEqual(othersOf(frames), others, "the continuation frame changes no other grant's entry");

  const createThread = (signer: CarrierOpSigner, capId: string, threadReplica: string, title: string) => authorTreehouseCommand({
    product: "Treehouse.Space", replica, deps: tips(frames), signer, capId, command: { command: "create_thread", threadReplica, title } });
  const stale = add("stale_holder_command", await createThread(live.holder, old.id, "thread:stale", "Stale"));
  add("nominee_command", await createThread(live.nominee, granted.id, "thread:first", "First"));

  for (const delivered of [frames, [...frames].reverse()]) {
    const { reasons, state, admin } = judge(delivered);
    assert.deepEqual(reasons, { [stale.id]: "not_holder" });
    assert.deepEqual(reasons, combined.reasons);
    assert.equal(admin.opId, continuation.id);
    assert.equal(admin.opId, combined.holder_epoch);
    assert.equal(admin.holderPubkey, b64(live.nominee.publicKey));
    assert.equal(admin.holderPubkey, combined.holder);
    assert.deepEqual(state.threads, [{ replica: "thread:first", title: "First" }]);
  }
  assert.equal(frames.length, combined.ops.length, "every op of the BEAM history was reproduced");

  // Past the reproduced history, on a copy: the holder lapses at 7, the nominee at 8.
  const later = [...frames];
  for (let epoch = 2; epoch <= 8; epoch += 1) later.push(await witnessedBeacon(signers[0]!, signers, epoch, later));
  assert.deepEqual(judge(later).reasons, { [stale.id]: "not_holder" });
  assert.equal(stateOf(later, granted.id)?.refusal, "lease_expired", "a lapsed continuation grant says why");
  assert.equal(nomineeCap(later), null);
}
console.log("PASS after the starter is gone: beacon advanced, continuation honored, old holder refused not_holder");

{
  const { live, frames, transfer, beacon } = await loseStarter(continuationOnly, authorTreehouseContinuationPin);
  const { reasons, admin } = judge(frames);
  assert.deepEqual(reasons, { [beacon.id]: "unauthorized_beacon" });
  assert.deepEqual(reasons, continuationOnly.reasons);
  assert.equal(admin.opId, transfer.id);
  assert.equal(admin.holderPubkey, b64(live.holder.publicKey));
  assert.equal(frames.length, continuationOnly.ops.length);
}
console.log("PASS with __continuation__ only, the post-loss witnessed beacon is refused");
