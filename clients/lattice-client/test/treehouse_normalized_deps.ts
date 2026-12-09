// Plan 717: a Treehouse verdict depends on an op's dependency set, not on the order or repetition
// of the stored list. The id and signature cover the normalized list, so a relay may alter the
// stored list of an honest op without invalidating it.
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {ed25519} from "@noble/curves/ed25519.js";
import {carrierOpsToSemanticOps, verifyCarrierOp} from "../src/index";
import type {CarrierOpFrame, CarrierOpSigner} from "../src/index";
import {base64ToBytes, carrierDelegationsFromFrames} from "../src/carrier";
import {treehouseCommandDecoders, treehouseSpaceInitialization, prepareTreehouseSpaceCreation, authorTreehouseCommand} from "../src/treehouse";
import {observeMemberContinuityFromFrames} from "../src/treehouse_member_continuity";

const seed = new Uint8Array(32).fill(7);
const signer: CarrierOpSigner = {publicKey: ed25519.getPublicKey(seed), sign: (bytes) => ed25519.sign(bytes, seed)};
const verify = {verify: async (pub: string, bytes: Uint8Array, sig: Uint8Array) => ed25519.verify(sig, bytes, base64ToBytes(pub))};

const variants = (frame: CarrierOpFrame): CarrierOpFrame[] => [
  ...(frame.deps.length >= 2 ? [{...frame, deps: [...frame.deps].reverse()}] : []),
  {...frame, deps: [...frame.deps, frame.deps[0]!]},
];
const sameOp = async (original: CarrierOpFrame, copy: CarrierOpFrame) => {
  assert.equal(copy.id, original.id);
  assert.equal((await verifyCarrierOp(copy, verify)).valid, true);
};
const decode = (frames: CarrierOpFrame[]) => carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));

test("a repeated genesis dependency still reads as an initialized Space", async () => {
  const prepared = await prepareTreehouseSpaceCreation({replica: "treehouse:ts:717", name: "Canopy", signer});
  const [genesis, creation] = prepared.pending as [CarrierOpFrame, CarrierOpFrame];
  assert.equal(treehouseSpaceInitialization(decode([genesis, creation])), "ready");
  for (const copy of variants(creation)) {
    await sameOp(creation, copy);
    assert.equal(treehouseSpaceInitialization(decode([genesis, copy])), "ready");
  }
});

test("a repeated genesis dependency is still a competing creation", async () => {
  const replica = "treehouse:ts:717";
  const prepared = await prepareTreehouseSpaceCreation({replica, name: "Canopy", signer});
  const [genesis, creation] = prepared.pending as [CarrierOpFrame, CarrierOpFrame];
  const capId = carrierDelegationsFromFrames([genesis])[0]!.id; assert.ok(creation.cap);
  const rival = await authorTreehouseCommand({product: "Treehouse.Space", replica: genesis.replica, deps: [genesis.id], signer,
    capId, command: {command: "create_space", name: "Other"}});
  await assert.rejects(prepareTreehouseSpaceCreation({replica, name: "Canopy", signer, retained: [genesis, rival]}),
    (e: Error) => e.message === "different_initialization");
  for (const copy of variants(rival)) {
    await sameOp(rival, copy);
    await assert.rejects(prepareTreehouseSpaceCreation({replica, name: "Canopy", signer, retained: [genesis, copy]}),
      (e: Error) => e.message === "different_initialization");
  }
});

test("a repeated wrapper dependency gives the same member-continuity observation", async () => {
  const path = fileURLToPath(new URL("./vectors/member_continuity_semantics/beam_semantics.json", import.meta.url));
  const corpus = JSON.parse(await readFile(path, "utf8"));
  const source = corpus.cases[0];
  const wrapper = corpus.authoring.frame as CarrierOpFrame;
  const baseline = await observeMemberContinuityFromFrames({replica: source.replica, frames: source.frames});
  assert.equal(baseline.ok, true);
  for (const copy of variants(wrapper)) {
    await sameOp(wrapper, copy);
    const frames = source.frames.map((frame: CarrierOpFrame) => frame.id === wrapper.id ? copy : frame);
    assert.deepEqual(await observeMemberContinuityFromFrames({replica: source.replica, frames}), baseline);
  }
});
