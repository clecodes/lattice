// Parity of the ended-log predicate with Lattice.Authority.tombstoned?/1 (row 805).
// `expected` in the vectors is the BEAM judgement of a log that accepted the listed frames.
// Run:  npx tsx test/lifecycle.ts   (from lattice-client/)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  base64ToBytes,
  carrierOpsToSemanticOps,
  decodeCarrierOpFrame,
  replicaTombstoned,
  treehouseCommandDecoders,
  treehouseSpaceSchema,
  treehouseThreadSchema,
  verifyCarrierOp,
  verifyEd25519,
} from "../src/index";
import type { CarrierOpFrame, Verifier } from "../src/index";

interface Case {
  name: string;
  product: "Treehouse.Space" | "Treehouse.Thread";
  replica: string;
  frames: unknown[];
  expected: boolean;
}

const { cases } = JSON.parse(
  readFileSync(new URL("./vectors/lifecycle/tombstoned.json", import.meta.url), "utf8"),
) as { cases: Case[] };

const verifier: Verifier = {
  verify: async (author, bytes, signature) => verifyEd25519(signature, bytes, base64ToBytes(author)),
};

/** What both apps hold: frames that verify, with every dependency also held. */
async function verifiedClosed(frames: unknown[]): Promise<CarrierOpFrame[]> {
  let kept: CarrierOpFrame[] = [];
  for (const raw of frames) {
    const frame = decodeCarrierOpFrame(raw);
    if ((await verifyCarrierOp(frame, verifier)).valid) kept.push(frame);
  }
  for (;;) {
    const ids = new Set(kept.map((frame) => frame.id));
    const closed = kept.filter((frame) => frame.deps.every((dep) => ids.has(dep)));
    if (closed.length === kept.length) return kept;
    kept = closed;
  }
}

assert.ok(cases.length >= 12, "lifecycle vectors are present");
assert.ok(cases.some((c) => c.expected) && cases.some((c) => !c.expected));

for (const c of cases) {
  const schema = c.product === "Treehouse.Space" ? treehouseSpaceSchema : treehouseThreadSchema;
  const held = await verifiedClosed(c.frames);
  const judge = (frames: CarrierOpFrame[]) =>
    replicaTombstoned(schema, carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders(c.product)), c.replica);
  assert.equal(judge(held.filter((frame) => frame.replica === c.replica)), c.expected, c.name);
  // A tombstone of another replica held beside this log never ends this one.
  assert.equal(judge(held), c.expected, `${c.name} (with foreign frames)`);
  console.log(`  PASS ${c.name}: ${c.expected}`);
}
console.log(`lifecycle: ${cases.length} cases agree with the BEAM`);
