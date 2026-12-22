// Row 336: wire uint64s above 2^53 - 1 in Treehouse Space and Thread command arguments get BEAM's
// Authority reason from the semantic judge, through both src and the committed package entry.
// The frame reader admits them everywhere, as BEAM Wire.decode_ops does (row 769), so an authenticated
// Space history holding one quarantines only that op; the catalog reader keeps the narrower
// pre-row-336 rule, as BEAM's CatalogProductReader does; the numeric form refuses everywhere.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as source from "../src/index";
import type { CarrierOpFrame } from "../src/carrier";
import { decodeCatalogCarrierOpFrame } from "../src/treehouse_catalog_frame_reader";
import type { TreehouseProduct } from "../src/treehouse";

type Api = typeof source;
interface Case { name: string; product: TreehouseProduct; frame: CarrierOpFrame; reason: string | null }
interface WireCase { name: string; frame: CarrierOpFrame; decode: string }

const vector = JSON.parse(readFileSync(new URL("./vectors/treehouse_command/high_integer_v1.json", import.meta.url), "utf8")) as {
  space: { replica: string; frames: CarrierOpFrame[] }; thread: { frames: CarrierOpFrame[] }; cases: Case[]; good: CarrierOpFrame; wireCases: WireCase[];
};
const history = (product: TreehouseProduct) => product === "Treehouse.Space" ? vector.space.frames : vector.thread.frames;
const high = vector.cases.filter((c) => c.name.endsWith("-high"));

// The specifier is a runtime string so tsc, which also builds this file into dist, never needs dist to exist.
const packageEntry = "../dist/src/index.js";
const runtimes: [string, () => Promise<Api>][] = [["src", async () => source], ["dist", async () => await import(packageEntry) as Api]];

for (const [label, load] of runtimes) {
  test(`${label}: every Space and Thread case gets BEAM's reason from the Treehouse judge`, async () => {
    const api = await load();
    assert.ok(high.length >= 20);
    for (const product of ["Treehouse.Space", "Treehouse.Thread"] as const) {
      assert.equal(api.observeTreehouse(product, api.carrierOpsToSemanticOps(history(product), {}, api.treehouseCommandDecoders(product))).quarantineReasons.size, 0);
    }
    for (const c of vector.cases) {
      const ops = api.carrierOpsToSemanticOps([...history(c.product), c.frame], {}, api.treehouseCommandDecoders(c.product));
      assert.equal(api.observeTreehouse(c.product, ops).quarantineReasons.get(c.frame.id) ?? null, c.reason, c.name);
    }
  });

  test(`${label}: both frame readers admit every case frame; the catalog reader keeps its narrower rule`, async () => {
    const api = await load();
    for (const c of vector.cases) {
      assert.deepEqual(api.decodeCarrierCommandJudgeFrame(c.frame), c.frame, c.name);
      assert.deepEqual(api.decodeCarrierOpFrame(c.frame), c.frame, c.name);
      // Catalog trust still refuses a high argument outside replace_catalog_v1.
      if (c.name.endsWith("-high") && c.name !== "replace_catalog_v1-high") {
        assert.throws(() => decodeCatalogCarrierOpFrame(c.frame), /malformed carrier op/, c.name);
      } else assert.deepEqual(decodeCatalogCarrierOpFrame(c.frame), c.frame, c.name);
    }
  });

  test(`${label}: authenticated Space entry points quarantine only the case op, as BEAM observe does`, async () => {
    const api = await load();
    const space = vector.cases.filter((c) => c.product === "Treehouse.Space");
    assert.ok(space.some((c) => c.name === "attest-claim-epoch-high") && space.some((c) => c.name === "replace_catalog_v1-high"));
    for (const c of space) {
      const frames = [...vector.space.frames, c.frame];
      const observed = await api.observeMemberContinuityFromFrames({replica: vector.space.replica, frames});
      assert.equal(observed.ok, true, c.name);
      if (!observed.ok) continue;
      assert.equal(observed.quarantine.find((item) => item.opId === c.frame.id)?.reason ?? null, c.reason, c.name);
      assert.equal((await api.treehouseCatalogBootstrapsFromFrames({replica: vector.space.replica, frames})).ok, true, c.name);
    }
  });

  test(`${label}: without an injected decoder map only the built-in command tables judge a high argument`, async () => {
    const api = await load();
    for (const c of high) {
      const op = api.carrierOpToSemanticOp(c.frame);
      const builtIn = /^(remove_member|space-post-unknown|thread-post)/.test(c.name);
      assert.equal(op.structuralError, builtIn ? "malformed_term" : undefined, c.name);
    }
  });

  test(`${label}: numeric and non-canonical integer forms refuse with and without decoders`, async () => {
    const api = await load();
    assert.deepEqual(api.decodeCarrierOpFrame(vector.good), vector.good);
    assert.equal(vector.wireCases.length, 5);
    for (const c of vector.wireCases) {
      assert.equal(c.decode, "malformed_op");
      for (const read of [api.decodeCarrierOpFrame, api.decodeCarrierCommandJudgeFrame]) assert.throws(() => read(c.frame), /malformed carrier op/, c.name);
      for (const decoders of [undefined, api.treehouseCommandDecoders("Treehouse.Space")]) {
        assert.equal(api.carrierOpToSemanticOp(c.frame, {}, decoders).structuralError, "malformed_term", c.name);
      }
    }
  });

  test(`${label}: a non-atom command head with a high argument gets the same reason as with a safe one`, async () => {
    const api = await load();
    const base = vector.cases.find((c) => c.name === "create_space-high")!.frame;
    const decoders = api.treehouseCommandDecoders("Treehouse.Space");
    const reasonFor = (frame: CarrierOpFrame) => api.observeTreehouse("Treehouse.Space",
      api.carrierOpsToSemanticOps([...vector.space.frames, frame], {}, decoders)).quarantineReasons.get(frame.id);
    for (const head of [["nil"], ["bin", "cG9zdA=="], ["int", 1]] as CarrierOpFrame["body"][]) {
      const highFrame = {...base, body: ["tuple", [head, ["list", [["int", "9007199254740992"]]]]]} as CarrierOpFrame;
      const safeFrame = {...base, body: ["tuple", [head, ["list", [["int", 1]]]]]} as CarrierOpFrame;
      assert.deepEqual(api.decodeCarrierCommandJudgeFrame(highFrame), highFrame, JSON.stringify(head));
      assert.deepEqual(api.decodeCarrierOpFrame(highFrame), highFrame, JSON.stringify(head));
      assert.throws(() => decodeCatalogCarrierOpFrame(highFrame), /malformed carrier op/, JSON.stringify(head));
      const safe = reasonFor(safeFrame);
      assert.ok(safe === "malformed_command" || safe === "unknown_command", JSON.stringify(head));
      assert.equal(reasonFor(highFrame), safe, JSON.stringify(head));
    }
  });
}
