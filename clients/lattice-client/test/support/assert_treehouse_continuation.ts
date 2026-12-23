import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  analyzeAuthority, canonicalOrder, carrierDelegationsFromFrames, carrierOpsToSemanticOps, index, materialize,
  memberCapability, treehouseCommandDecoders, treehouseDelegationStates, treehouseSpaceSchema, verifyCarrierOp,
} from "../../src/index";
import type { CarrierOpFrame } from "../../src/index";

const expected = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as {
  frames: CarrierOpFrame[]; name: string; threads: unknown[]; adminAction: string;
  holder: string; acquisition: string; reasons: Record<string, string>;
  checkpoints: { label: string; frames: CarrierOpFrame[]; probe: CarrierOpFrame; audience: string; capability: string;
    verdict: string | null; lookup: string | null; state: string }[];
};
const assertSigned = async (frames: CarrierOpFrame[]) => {
  for (const frame of frames) {
    const result = await verifyCarrierOp(frame, { verify: async (pub, bytes, sig) =>
      ed25519.verify(sig, bytes, Buffer.from(pub, "base64"), { zip215: false }) });
    assert.equal(result.valid, true, `signed frame ${frame.id}`);
  }
};
await assertSigned(expected.frames);
// Row 757: at each BEAM checkpoint the TS judge rules on BEAM's own probe command as BEAM did, and the grant
// lookup offers the cited grant exactly when that command is honored.
assert.deepEqual(expected.checkpoints.map((c) => c.label), ["refused", "refused_child", "honored", "revoked", "transferred", "displaced", "lapsed"]);
for (const { label, frames, probe, audience, capability, verdict, lookup, state } of expected.checkpoints) {
  await assertSigned([...frames, probe]);
  if (label === "refused_child") {
    const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
    const introduction = frames.find((frame) => carrierDelegationsFromFrames([frame]).some((d) => d.id === capability))!;
    assert.equal(materialize(treehouseSpaceSchema, ops).quarantineReasons.get(introduction.id), undefined,
      "the child's introducing frame is honored");
  }
  for (const held of [frames, [...frames].reverse()]) {
    const judged = materialize(treehouseSpaceSchema,
      carrierOpsToSemanticOps([...held, probe], {}, treehouseCommandDecoders("Treehouse.Space")));
    assert.equal(judged.quarantineReasons.get(probe.id) ?? null, verdict, `${label}: TS judge`);
    const entry = treehouseDelegationStates("Treehouse.Space", held, probe.replica)
      .find((candidate) => candidate.delegation.id === capability);
    assert.equal(entry === undefined ? "absent" : entry.refusal ?? "usable", state, `${label}: state`);
    assert.equal(memberCapability(held, audience, probe.replica,
      { product: "Treehouse.Space", command: "create_thread" })?.id ?? null, lookup, `${label}: lookup`);
  }
}
for (const frames of [expected.frames, [...expected.frames].reverse()]) {
  const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders("Treehouse.Space"));
  const byId = index(ops);
  const authority = analyzeAuthority(treehouseSpaceSchema, ops, new Set(byId.keys()), canonicalOrder(ops, byId), byId);
  const result = materialize(treehouseSpaceSchema, ops);
  assert.equal(result.state.name, expected.name);
  assert.deepEqual(result.state.threads, expected.threads);
  assert.equal(result.state.admin_actions, expected.adminAction);
  assert.deepEqual(Object.fromEntries(result.quarantineReasons), expected.reasons);
  const acquisition = authority.acquiresByRole.get("admin")!.at(-1)!;
  assert.equal(acquisition.opId, expected.acquisition);
  assert.equal(acquisition.holderPubkey, expected.holder);
  assert.equal(ops.length, frames.length, "ordered effects retain one signed DAG node");
}
console.log("TREEHOUSE_CONTINUATION_PRODUCT_OK");
