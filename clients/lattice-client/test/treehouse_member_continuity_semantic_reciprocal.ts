import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {semanticCorpus, semanticSummary, verifySemanticCorpus} from "./support/export_member_continuity_semantics";
import {observeMemberContinuityFromFrames} from "../src/treehouse_member_continuity";
import {ed25519} from "@noble/curves/ed25519.js";
import {verifyCarrierOp} from "../src/codec";
import type {CarrierOpFrame} from "../src/index";

const vector = (producer: string) => fileURLToPath(new URL(`./vectors/member_continuity_semantics/${producer}_semantics.json`, import.meta.url));
for (const producer of ["beam", "ts"]) {
  test(`${producer} independently authored signed histories replay and assemble with exact bytes`, async () => {
    assert.equal(await verifySemanticCorpus(vector(producer)), 12);
  });
  test(`${producer} forged signature, partial closure and wrong replica cannot supply accepted evidence`, async () => {
    const corpus = JSON.parse(await readFile(vector(producer), "utf8"));
    const source = corpus.cases[0];
    const forged = source.frames.map((frame: {id:string}) => frame.id === corpus.authoring.frame.id ?
      {...frame, sig: Buffer.alloc(64).toString("base64")} : frame);
    for (const input of [{replica: source.replica, frames: forged},
      {replica: source.replica, frames: [corpus.authoring.frame]},
      {replica: "wrong-replica", frames: source.frames}]) {
      assert.deepEqual(await observeMemberContinuityFromFrames(input), {ok: false, reason: "invalid_verified_history"});
    }
  });
}
test("TypeScript regenerates its independent new semantic corpus exactly", async () => {
  assert.equal(JSON.stringify(await semanticCorpus(), null, 2) + "\n", await readFile(vector("ts"), "utf8"));
});

// Plan 717: the BEAM judged one honest wrapper with its dependency list as authored and repeated.
// Id and signature cover the normalized list, so TypeScript must reach the same verdict and reason.
test("BEAM-judged repeated wrapper dependency list gives the same verdict and reason in TypeScript", async () => {
  const path = fileURLToPath(new URL("./vectors/member_continuity_normalized_deps/beam.json", import.meta.url));
  const corpus = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(corpus.cases.map((item: {name: string}) => item.name), ["review_as_authored", "review_repeated", "resolution_as_authored", "resolution_reversed", "resolution_reversed_repeated"]);
  const depsOf = (item: {frames: {id: string; deps: string[]}[]; wrapper_id: string}) =>
    item.frames.find(frame => frame.id === item.wrapper_id)!.deps;
  assert.equal(depsOf(corpus.cases[1]).length, depsOf(corpus.cases[0]).length + 1);
  assert.deepEqual(depsOf(corpus.cases[3]), [...depsOf(corpus.cases[2])].reverse());
  assert.ok(depsOf(corpus.cases[2]).length >= 2);
  for (const item of corpus.cases) {
    assert.equal(item.reason, null, item.name);
    for (const frames of [item.frames, [...item.frames].reverse()]) {
      assert.deepEqual(await semanticSummary(item.replica, frames, item.old_pub), item.expected, item.name);
    }
    const observed = await observeMemberContinuityFromFrames({replica: item.replica, frames: item.frames, oldPub: item.old_pub});
    assert.ok(observed.ok);
    assert.equal(observed.quarantine.some(entry => entry.opId === item.wrapper_id), false, item.name);
  }
});

// Row 792: two competing wrappers for one old target are both refused. A relay may repeat a stored dependency of
// either one without changing its id or signature, and the refusal must not change.
for (const producer of ["beam", "ts"]) {
  test(`${producer} competing wrappers stay refused when either repeats a dependency`, async () => {
    const corpus = JSON.parse(await readFile(vector(producer), "utf8"));
    const item = corpus.cases.find((entry: {name: string}) => entry.name === "cross_old_target_collision");
    const reason = "application_continuity_conflicting_target";
    const observe = async (frames: CarrierOpFrame[]) => {
      const observed = await observeMemberContinuityFromFrames({replica: item.replica, frames, oldPub: item.old_pub});
      assert.ok(observed.ok, JSON.stringify(observed));
      return {records: observed.records, quarantine: observed.quarantine.map(entry => `${entry.opId} ${entry.reason}`).sort()};
    };
    const honest = await observe(item.frames);
    assert.deepEqual(honest.records, []);
    assert.equal(honest.quarantine.length, 2);
    assert.ok(honest.quarantine.every(entry => entry.endsWith(` ${reason}`)), honest.quarantine.join(", "));
    const verifier = {verify: async (pub: string, bytes: Uint8Array, sig: Uint8Array) => ed25519.verify(sig, bytes, Buffer.from(pub, "base64"))};
    for (const entry of honest.quarantine) {
      const id = entry.split(" ")[0]!;
      const original: CarrierOpFrame = item.frames.find((frame: CarrierOpFrame) => frame.id === id);
      const copy = {...original, deps: [...original.deps, original.deps[0]!]};
      assert.equal(copy.id, original.id);
      assert.equal((await verifyCarrierOp(copy, verifier)).valid, true);
      const frames: CarrierOpFrame[] = item.frames.map((frame: CarrierOpFrame) => frame.id === id ? copy : frame);
      for (const ordered of [frames, [...frames].reverse()]) assert.deepEqual(await observe(ordered), honest);
    }
  });
}
