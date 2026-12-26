// Row 769: a frame the BEAM admits is one this client reads. Every history here is written by
// `mix lattice.export_vectors`; one operation in it may get a refusal, the history never does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  authorCarrierDelegation, authorCarrierOp, authorTownshipGenesis, authorTreehouseGrantRevocation, authorTownshipCommand, authorTreehouseCommand, authorTreehouseRoleTransfer, CarrierWebSocketClient, canonicalBytesForCarrierDelegation, canonicalBytesForCarrierOp, canonicalBytesForCarrierTerm,
  carrierDelegationsFromFrames, carrierOpToSemanticOp, carrierOpsToSemanticOps, createJsonLocalOpLogStore,
  decodeCarrierOpFrame, isCarrierOpTooLarge, materialize, syncCarrierOnce, verifyCarrierOp,
} from "../src/index";
import { parseCarrierMessage } from "../src/wire_json";
import { WIRE_VOCABULARY } from "../src/wire_vocabulary";
import type { CarrierOpFrame, CarrierPushReport, CarrierSyncClient, CarrierTerm, Op, ReplicaSchema, TreehouseCommand, Verifier } from "../src/index";

interface Vector {
  schema: ReplicaSchema; replica: string; realmByPubkey: Record<string, string>; oracleCarrierOps: CarrierOpFrame[];
  canonicalOps: { id: string; bytesHex: string }[]; expectAtFullFrontier: { state: unknown; quarantine: string[] };
  capabilityCase: {
    honoredOperationId: string; quarantineReasons: [string, string][];
    wireTextCases?: { name: string; decode: string; textBase64: string }[];
    extremeNumberCases?: { name: string; decode: string; textBase64: string }[];
    readerTextCases?: { name: string; decode: string; textBase64: string }[];
  };
}
import { previousLoad, previousTickVerdict } from "./support/previous_local_log";
const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`./vectors/${name}.json`, import.meta.url), "utf8")) as Vector;

const verifier: Verifier = { verify: async (author, bytes, signature) =>
  ed25519.verify(signature, bytes, Buffer.from(author, "base64"), { zip215: false }) };
const report: CarrierPushReport = { accepted: [], pending: [], quarantined: [], rejected: [] };
class ServedLog implements CarrierSyncClient {
  constructor(private readonly frames: unknown[]) {}
  async advertise(): Promise<string[]> { return []; }
  async pull(): Promise<unknown[]> { return this.frames; }
  async push(): Promise<CarrierPushReport> { return report; }
}
const pull = (frames: unknown[], replica: string, realms: Record<string, string> = {}) =>
  syncCarrierOnce(new ServedLog(frames), [], [], realms, { verifier, expectedReplica: replica });

for (const name of [
  "township_wire_high_ticks", "township_wire_high_dormant_ticks", "township_wire_high_integer_positions",
  "township_wire_high_recovery_claims", "township_wire_high_recovery_policies", "township_delegation_chain",
]) {
  test(`${name}: the history is pulled, judged and re-encoded as on the BEAM`, async () => {
    const v = load(name);
    const { ops } = await pull(structuredClone(v.oracleCarrierOps), v.replica, v.realmByPubkey);
    for (const delivered of [ops, [...ops].reverse()]) {
      const judged = materialize(v.schema, delivered);
      assert.deepEqual([...judged.quarantineReasons].sort(([a], [b]) => (a < b ? -1 : 1)), v.capabilityCase.quarantineReasons);
      assert.equal(judged.quarantineReasons.has(v.capabilityCase.honoredOperationId), false);
      assert.equal(JSON.stringify(judged.state), JSON.stringify(v.expectAtFullFrontier.state));
    }
    const bytes = new Map(v.canonicalOps.map((entry) => [entry.id, entry.bytesHex]));
    for (const frame of v.oracleCarrierOps) {
      const read = decodeCarrierOpFrame(JSON.parse(JSON.stringify(frame)));
      assert.deepEqual(read, frame);
      assert.equal(Buffer.from(canonicalBytesForCarrierOp(read)).toString("hex"), bytes.get(frame.id));
    }
  });
}

test("ticks are bigint evidence with no rounding", () => {
  const v = load("township_wire_high_ticks");
  const ticks = carrierOpsToSemanticOps(v.oracleCarrierOps, v.realmByPubkey).flatMap(({ authority }): unknown[] =>
    authority?.type === "heartbeat" || authority?.type === "transfer" ? [authority.atTick]
      : authority?.type === "succeed" && authority.proof.mode === "legacy" ? [authority.proof.atTick]
        : authority?.type === "genesis" && authority.policies?.clerk?.mode === "legacy" ? [authority.policies.clerk.dormantTicks] : []);
  assert.deepEqual(ticks.slice(0, 4), [9007199254740993n, 9007199254740995n, 18014398509481987n, 18014398509481988n]);
  assert.equal(ticks[4], 18446744073709551615n);
});

test("a stored operation log keeps its ticks, and one stored before this change still reads", async () => {
  for (const name of ["township_wire_high_ticks", "township_succession_w3"]) {
    const v = load(name);
    const ops = carrierOpsToSemanticOps(v.oracleCarrierOps ?? [], v.realmByPubkey);
    const cells = new Map<string, string>();
    const store = createJsonLocalOpLogStore({ getItem: (key) => cells.get(key) ?? null, setItem: (key, value) => { cells.set(key, value); } }, "ops");
    await store.save(ops);
    assert.deepEqual(await store.load(), ops, name);
    assert.deepEqual([...materialize(v.schema, await store.load()).quarantineReasons], [...materialize(v.schema, ops).quarantineReasons]);
  }
  // The bytes an earlier client wrote: a JSON number for every tick it could hold.
  const old = [{ id: "a", deps: [], authority: { type: "heartbeat", role: "clerk", atTick: 7 } },
    { id: "b", deps: [], authority: { type: "succeed", role: "clerk", proof: { mode: "legacy", atTick: 9 } } },
    { id: "c", deps: [], authority: { type: "genesis", policies: { clerk: { mode: "legacy", dormantTicks: 3 } } } }];
  const cells = new Map([["ops", JSON.stringify(old)]]);
  const store = createJsonLocalOpLogStore({ getItem: (key) => cells.get(key) ?? null, setItem: (key, value) => { cells.set(key, value); } }, "ops");
  const [heartbeat, succeed, genesis] = await store.load() as unknown as { authority: { atTick: unknown; proof: { atTick: unknown }; policies: { clerk: { dormantTicks: unknown } } } }[];
  assert.deepEqual([heartbeat!.authority.atTick, succeed!.authority.proof.atTick, genesis!.authority.policies.clerk.dormantTicks], [7n, 9n, 3n]);
  await store.save(await store.load());
  assert.equal(cells.get("ops"), JSON.stringify(old), "an earlier client can still read what this one writes");
  // Loading judges nothing, so evidence without one of these fields still loads as it did.
  const partial = [{ id: "d", deps: [], authority: { type: "heartbeat", role: "clerk" } },
    { id: "e", deps: [], authority: { type: "succeed", role: "clerk" } }];
  cells.set("ops", JSON.stringify(partial));
  assert.equal(JSON.stringify(await store.load()), JSON.stringify(partial));
});

test("the client before this one never accepts a succession from a stored tick that this one refuses", async () => {
  const ticks = [0n, 1n, 9n, 10n, 9007199254740991n, 9007199254740992n, 9007199254740993n, 10000000000000000000n, 18446744073709551614n, 18446744073709551615n];
  const cells = new Map<string, string>();
  const store = createJsonLocalOpLogStore({ getItem: (key) => cells.get(key) ?? null, setItem: (key, value) => { cells.set(key, value); } }, "ops");
  for (const claimed of ticks) for (const active of ticks) for (const dormant of ticks) {
    const ops = [
      { id: "g", deps: [], authority: { type: "genesis", policies: { clerk: { mode: "legacy", dormantTicks: dormant } } } },
      { id: "t", deps: [], authority: { type: "transfer", role: "clerk", atTick: active } },
      { id: "h", deps: [], authority: { type: "heartbeat", role: "clerk", atTick: active } },
      { id: "s", deps: [], authority: { type: "succeed", role: "clerk", proof: { mode: "legacy", atTick: claimed } } },
    ] as unknown as Op[];
    await store.save(ops);
    assert.deepEqual(await store.load(), ops);
    const [genesis, transfer, heartbeat, succeed] = previousLoad(cells.get("ops")!).map((op) => op.authority);
    const label = `${claimed} ${active} ${dormant}`;
    const now = claimed < active + dormant ? "premature_succession" : undefined;
    for (const [acquires, beats] of [[[transfer], []], [[], [heartbeat]]]) {
      const before = previousTickVerdict(succeed.proof.atTick, acquires!, beats!, genesis.policies.clerk.dormantTicks);
      if (now !== undefined) assert.equal(before, now, label);
      if ([claimed, active, dormant].some((tick) => tick > 9007199254740991n)) assert.equal(before, "premature_succession", label);
    }
  }
});

test("the judge gives one verdict for a tick held as a number, a bigint or its decimal text", () => {
  const held = (ops: Op[], as: (tick: bigint) => unknown) =>
    JSON.parse(JSON.stringify(ops, (_key, value: unknown) => typeof value === "bigint" ? as(value) : value)) as Op[];
  for (const name of ["township_wire_high_ticks", "township_wire_high_dormant_ticks", "township_succession_w3"]) {
    const v = load(name);
    const ops = carrierOpsToSemanticOps(v.oracleCarrierOps, v.realmByPubkey);
    const want = [...materialize(v.schema, ops).quarantineReasons];
    assert.deepEqual([...materialize(v.schema, held(ops, String)).quarantineReasons], want, name);
    // A number only holds a tick up to 2^53-1.
    if (name === "township_succession_w3") {
      const numeric = held(ops, Number);
      assert.ok(JSON.stringify(numeric).includes('"atTick":'), "the vector holds a tick");
      assert.deepEqual([...materialize(v.schema, numeric).quarantineReasons], want, name);
    }
  }
  const verdict = (as: (tick: bigint) => unknown, claimed: bigint) => {
    const v = load("township_succession_w3");
    const ops = held(carrierOpsToSemanticOps(v.oracleCarrierOps, v.realmByPubkey), as);
    for (const op of ops) if (op.authority?.type === "succeed" && op.authority.proof.mode === "legacy") op.authority.proof.atTick = as(claimed) as bigint;
    return [...materialize(v.schema, ops).quarantineReasons.values()].filter((reason) => reason === "premature_succession").length;
  };
  // Both sides of the comparison: 0 is early in this vector and a very late tick is not.
  for (const as of [Number, String]) {
    assert.ok(verdict(as, 0n) > 0, "early");
    assert.equal(verdict(as, 9007199254740991n), 0, "late");
  }
});

test("an extreme number spelling is read or refused as Jason does", () => {
  const v = load("township_wire_number_spelling_refusal");
  const cases = v.capabilityCase.extremeNumberCases!;
  assert.ok(cases.length > 30);
  for (const c of cases) {
    const text = Buffer.from(c.textBase64, "base64").toString("utf8");
    let got = "read";
    try { parseCarrierMessage(text); } catch { got = "refuse"; }
    assert.equal(got, c.decode, c.name);
  }
});

test("number spellings the BEAM reads as floats refuse the pull, and only those", async () => {
  const v = load("township_wire_number_spelling_refusal");
  const cases = v.capabilityCase.wireTextCases!;
  assert.ok(cases.length > 50);
  for (const c of cases) {
    const text = Buffer.from(c.textBase64, "base64").toString("utf8");
    for (const data of [text, new TextEncoder().encode(text)]) {
      let receive: (event: { data: unknown }) => void = () => {};
      const socket = {
        send: () => queueMicrotask(() => receive({ data })), close: () => {},
        addEventListener: (type: string, listener: (event: { data: unknown }) => void) => { if (type === "message") receive = listener; },
      };
      const read = new CarrierWebSocketClient(socket as never).pull([]).then((frames) => frames.map(decodeCarrierOpFrame));
      assert.equal(await read.then(() => "admit", () => "malformed_op"), c.decode, c.name);
    }
  }
});

test("repeated entries and text escapes are read or refused as on the BEAM", () => {
  const cases = load("township_wire_reader_agreement").capabilityCase.readerTextCases!;
  assert.ok(cases.length > 150);
  const disagreements = cases.flatMap((c) => {
    const text = Buffer.from(c.textBase64, "base64").toString("utf8");
    let message: { type: string; ops: unknown[] };
    try { message = parseCarrierMessage(text) as typeof message; } catch {
      return c.decode === "refuse" ? [] : [`${c.name}: refused, BEAM ${c.decode}`];
    }
    let got = "admit";
    if (message.type === "ops") {
      try { message.ops.forEach(decodeCarrierOpFrame); } catch { got = "malformed_op"; }
    }
    return got === c.decode ? [] : [`${c.name}: ${got}, BEAM ${c.decode}`];
  });
  assert.deepEqual(disagreements, []);
});

// Row 807: one rule for repeated entries.
test("the reader and the canonical encoder apply one rule for repeated entries", () => {
  const delegation = (ops: string[], roles: string[], extra: object = {}): CarrierTerm => ["delegation", {
    id: "d", replica: "r", issuer: Buffer.alloc(32, 1).toString("base64"), audience: Buffer.alloc(32, 2).toString("base64"),
    parent_id: null, ops, roles, live: false, sig: Buffer.alloc(64, 3).toString("base64"), ...extra,
  }];
  const one: CarrierTerm = ["int", 1];
  const leaves: CarrierTerm[] = [
    ["nil"], ["bool", true], ["bool", false], one, ["int", "1"], ["int", 2], ["int", "18446744073709551615"],
    ["bin", ""], ["bin", "AQ=="], ["atom", "post"], ["atom", "title"],
    delegation(["post", "admit"], []), delegation(["admit", "post", "post"], []), delegation(["post"], []),
    delegation([], ["post"]), delegation(["post"], [], { expires_epoch: 3 }), delegation(["post"], [], { note: 1 }),
    delegation(["post"], [], { parent_id: "p" }), delegation(["post"], [], { live: true }),
  ];
  const nested = (a: CarrierTerm, b: CarrierTerm): CarrierTerm[] => [
    ["list", [a, b]], ["tuple", [a, b]], ["map", [[a, b]]], ["map", [[["int", 2], a], [["int", 3], b]]],
    ["map", [[["int", 3], b], [["int", 2], a]]], ["mapset", [a]], ["mapset", [b]],
  ];
  const terms = [...leaves, ...nested(one, ["int", 2]), ...nested(["int", "2"], one), ...nested(one, ["int", "2"]),
    ["map", [[["int", "3"], ["int", 2]], [["int", 2], ["int", "1"]]]] as CarrierTerm, ["mapset", [one, ["int", 2]]] as CarrierTerm,
    ["mapset", [["int", 2], ["int", "1"]]] as CarrierTerm,
    // A nested value must not be able to imitate the separators around it.
    ["list", [["atom", "post"], ["atom", "title"]]] as CarrierTerm, ["list", [["list", [one]], one]] as CarrierTerm,
    ["list", [["list", [one, one]]]] as CarrierTerm];
  const frame = (body: CarrierTerm) => ({ v: 1, id: "id", replica: "r", author: Buffer.alloc(32, 1).toString("base64"),
    deps: [], kind: "command", body, cap: ["nil"], sig: Buffer.alloc(64, 1).toString("base64") });
  const refuses = (read: () => unknown, message: RegExp) => {
    try { read(); return false; } catch (error) {
      assert.match((error as Error).message, message);
      return true;
    }
  };
  let repeated = 0;
  for (const a of terms) for (const b of terms) {
    for (const term of [["mapset", [a, b]], ["map", [[a, one], [b, ["int", 2]]]]] as CarrierTerm[]) {
      const encoder = refuses(() => canonicalBytesForCarrierTerm(term), /duplicate canonical (map key|mapset element)/);
      const reader = refuses(() => decodeCarrierOpFrame(frame(term)), /^malformed carrier op$/);
      assert.equal(reader, encoder, JSON.stringify(term));
      if (reader) repeated++;
    }
  }
  assert.ok(repeated > terms.length * 2);
});

// Row 807: authoring follows the frame readers' rule for text escapes.
test("authoring follows the frame readers' rule for text escapes", async () => {
  let signed = 0;
  const signer = { publicKey: new Uint8Array(32).fill(1), sign: () => { signed++; return new Uint8Array(64); } };
  const replica = "replica:matter:refuse", cap: CarrierTerm = ["nil"];
  const op = (input: { replica?: string; deps?: string[] }) =>
    authorCarrierOp({ replica, deps: [], kind: "command", body: ["nil"], cap, signer, ...input });
  const delegation = (input: { replica?: string; parentId?: string }) =>
    authorCarrierDelegation({ replica, audiencePubkey: signer.publicKey, signer, ...input });
  for (const bad of ["\ud800", "a\udc00"]) {
    for (const author of [() => op({ replica: bad }), () => op({ deps: [bad] }), () => delegation({ replica: bad }), () => delegation({ parentId: bad })]) {
      await assert.rejects(author(), /unpaired surrogate/);
    }
  }
  assert.equal(signed, 0);
  await op({ replica: "replica:\u{1F600}", deps: ["\\ud800"] });
  await delegation({ parentId: "\u{1F600}" });
  assert.equal(signed, 2);
});

test("a message without op frames keeps its numbers", () => {
  assert.deepEqual(parseCarrierMessage('{"type":"state_result","state":{"a":1.0,"b":2.5,"c":1e3}}'), { type: "state_result", state: { a: 1, b: 2.5, c: 1000 } });
  assert.deepEqual(parseCarrierMessage('{"type":"ops","n":[-0,1.0,2.5,"1.0\\\\",3e1]}'), { type: "ops", n: [-0, 0.5, 2.5, "1.0\\", 0.5] });
});

const signerFor = (label: string) => {
  const seed = createHash("sha256").update(`portable-frames:${label}`).digest();
  return { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
};
const schema = load("township_wire_high_ticks").schema;

test("a command argument the BEAM no longer admits refuses its own operation, not the history", async () => {
  const signer = signerFor("argument");
  const genesis = await authorTownshipGenesis({ replica: "replica:matter:stored-argument", signer, ops: ["post"], roles: ["clerk"] });
  const cap: CarrierTerm = ["bin", Buffer.from(carrierDelegationsFromFrames([genesis])[0]!.id).toString("base64")];
  const { authorCarrierOpUnchecked } = await import("./support/unchecked_author");
  const post = (deps: string[], term: CarrierTerm) => authorCarrierOpUnchecked({ replica: genesis.replica, deps, kind: "command", signer, cap,
    body: ["tuple", [["atom", "post"], ["list", [term]]]] });
  const high = await post([genesis.id], ["int", "18446744073709551615"]);
  const good = await post([high.id], ["bin", Buffer.from("still here").toString("base64")]);
  const { ops } = await pull([genesis, high, good], genesis.replica);
  const judged = materialize(schema, ops);
  assert.deepEqual([...judged.quarantineReasons], [[high.id, "malformed_term"]]);
  assert.deepEqual((judged.state as { posts: unknown }).posts, ["still here"]);
  assert.equal(carrierOpToSemanticOp(high).structuralError, "malformed_term");
});

test("authoring refuses a command argument or cap no carrier would admit, before it signs", async () => {
  let signed = 0;
  const base = signerFor("refuse");
  const signer = { publicKey: base.publicKey, sign: (bytes: Uint8Array) => { signed++; return base.sign(bytes); } };
  const author = (kind: CarrierOpFrame["kind"], body: CarrierTerm, cap: CarrierTerm = ["nil"]) =>
    authorCarrierOp({ replica: "replica:matter:refuse", deps: [], kind, body, cap, signer });
  const args = (term: CarrierTerm): CarrierTerm => ["tuple", [["atom", "post"], ["list", [term]]]];
  for (const high of ["9007199254740992", "18446744073709551615"]) {
    for (const term of [["int", high], ["list", [["int", high]]], ["map", [[["bin", "eA=="], ["int", high]]]]] as CarrierTerm[]) {
      await assert.rejects(author("command", args(term)), /unportable integer/);
    }
    await assert.rejects(author("command", args(["int", 1]), ["int", high]), /unportable integer/);
    await assert.rejects(author("tombstone", ["int", 1], ["list", [["int", high]]]), /unportable integer/);
  }
  assert.equal(signed, 0);
  await author("authority", ["tuple", [["atom", "heartbeat"], ["atom", "clerk"], ["int", "18446744073709551615"]]]);
  await author("command", args(["int", 9007199254740991]));
  assert.equal(signed, 2);
});

test("numbers are found only outside strings, however a string is escaped", () => {
  const quoted = "\\\"1e400 \\\\";
  for (const type of ["ops", "other"]) {
    const message = { type, ops: [], [quoted]: [quoted, "\\\\", "", quoted.repeat(1_000_000)], n: 1.5 };
    assert.deepEqual(parseCarrierMessage(JSON.stringify(message)), message);
    assert.throws(() => parseCarrierMessage(JSON.stringify(message).replace("1.5", "1e400")));
  }
  assert.deepEqual(parseCarrierMessage(`{"type":"ops","3.0":[3.0,"3.0"]}`), { type: "ops", "3.0": [0.5, "3.0"] });
});

// Row 787: an authored operation is one the relay admits. The vector is shared with the BEAM
// (`relay_admission_boundary_test.exs`, `relay_bounds_test.exs`).
test("authorCarrierOp stops at the relay's frame limit, and readers do not", async () => {
  const v = JSON.parse(readFileSync(new URL("./support/relay_admission_boundary.json", import.meta.url), "utf8")) as {
    author: string; replicaPrefix: string; textBytes: number;
    fits: { pad: number; bytes: number; id: string; sig: string }; over: { pad: number; bytes: number; id: string; sig: string };
  };
  let signs = 0;
  const author = (at: typeof v.fits) => authorCarrierOp({
    replica: v.replicaPrefix + "a".repeat(at.pad), deps: [], kind: "command", cap: ["nil"],
    body: ["tuple", [["atom", "post"], ["list", [["bin", Buffer.from("x".repeat(v.textBytes)).toString("base64")]]]]],
    signer: { publicKey: new Uint8Array(Buffer.from(v.author, "base64")),
      sign: () => { signs += 1; return new Uint8Array(Buffer.from(at.sig, "base64")); } },
  });
  const bytes = (frame: CarrierOpFrame) => Buffer.byteLength(JSON.stringify(frame));

  const fits = await author(v.fits);
  assert.equal(fits.id, v.fits.id);
  assert.equal(bytes(fits), 63_450);
  assert.equal(signs, 1);

  await assert.rejects(author(v.over), (error: unknown) => isCarrierOpTooLarge(error));
  assert.equal(signs, 1, "refused before the signer is asked");

  const over: CarrierOpFrame = { ...fits, replica: v.replicaPrefix + "a".repeat(v.over.pad), id: v.over.id, sig: v.over.sig };
  assert.equal(bytes(over), 63_451);
  assert.deepEqual(decodeCarrierOpFrame(JSON.parse(JSON.stringify(over))), over);
  assert.equal((await verifyCarrierOp(over, verifier)).valid, true);
});

// Row 787 with D-1027: the authoring limit never stops an action that takes access away, asked here on a log
// whose next op is over the relay's frame limit.
test("the frame limit never stops taking access away", async () => {
  const { schema } = load("township_delegation_chain");
  const seed = createHash("sha256").update("authoring-limit").digest();
  const signer = { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
  const genesis = await authorTownshipGenesis({ replica: "replica:matter:many-heads", signer, ops: ["post"], roles: ["clerk"] });
  const replica = genesis.replica;
  const grant = await authorCarrierDelegation({ replica, audiencePubkey: signer.publicKey,
    parentId: carrierDelegationsFromFrames([genesis])[0]!.id, ops: ["post"], roles: [], live: false, signer });
  const granted = await authorCarrierOp({ replica, deps: [genesis.id], kind: "authority", cap: ["nil"], signer,
    body: ["tuple", [["atom", "grant"], ["delegation", grant]]] });
  const text = (value: string): CarrierTerm => ["bin", Buffer.from(value).toString("base64")];
  const post = (deps: string[], value: string) => authorCarrierOp({ replica, deps, kind: "command", cap: text(grant.id), signer,
    body: ["tuple", [["atom", "post"], ["list", [text(value)]]]] });
  const heads: CarrierOpFrame[] = [];
  for (let i = 0; i < 1500; i++) heads.push(await post([granted.id], String(i)));
  const deps = heads.map((frame) => frame.id);

  await assert.rejects(post(deps, "one more"), (error: unknown) => isCarrierOpTooLarge(error));
  const revoke = await authorTreehouseGrantRevocation({ replica, deps, signer, delegationId: grant.id });
  const after = await post([revoke.id], "after the revoke");
  const judged = materialize(schema, carrierOpsToSemanticOps([genesis, granted, ...heads, revoke, after]));
  assert.equal(judged.quarantineReasons.get(after.id), "revoked_capability");
  assert.equal(judged.quarantineReasons.has(revoke.id), false);

  // The real authoring calls, so the exempt names are the ones they emit.
  const space = (command: TreehouseCommand) =>
    authorTreehouseCommand({ product: "Treehouse.Space", replica, deps, signer, capId: grant.id, command });
  const thread = (command: TreehouseCommand) =>
    authorTreehouseCommand({ product: "Treehouse.Thread", replica, deps, signer, capId: grant.id, command });
  await space({ command: "revoke_invitation", invitationId: genesis.id });
  await space({ command: "remove_member", recipient: genesis.author });
  await thread({ command: "author_tombstone", postId: genesis.id, targetId: genesis.id });
  await thread({ command: "moderator_tombstone", postId: genesis.id, targetId: genesis.id });
  await authorTreehouseRoleTransfer({ replica, deps, signer, parent: grant, recipient: signer.publicKey, action: "transfer_admin" });
  await authorTownshipCommand({ replica, deps, signer, capId: grant.id, command: { command: "remove_member", member: genesis.author } });
  await authorTownshipCommand({ replica, deps, signer, capId: grant.id, command: { command: "close_matter" } });
  await thread({ command: "archive_thread" });
  await assert.rejects(space({ command: "issue_invitation", recipient: genesis.author, threads: [] }),
    (error: unknown) => isCarrierOpTooLarge(error));

  // Every vocabulary name against the shapes the BEAM suite reads too: the same tag in any other shape is refused.
  const listed = JSON.parse(readFileSync(new URL("./support/size_exempt_shapes.json", import.meta.url), "utf8")) as {
    command: Record<string, string[]>; authority: Record<string, string[][]>; inbox: Record<string, string[][]>;
    max_ref_bytes: number; refused: Record<string, string[]>;
  };
  // One term of each listed type, and the other forms named in the fixture under "refused".
  const long = "x".repeat(50_000);
  const record = (...fields: [string, CarrierTerm][]): CarrierTerm =>
    ["map", fields.map(([key, value]): [CarrierTerm, CarrierTerm] => [["atom", key], value])];
  const claim: [string, CarrierTerm] = ["claim", record()];
  const entry = (signature: string): CarrierTerm => record(["witness", text("w".repeat(32))], ["signature", text(signature)]);
  const signed = (...entries: CarrierTerm[]) => record(claim, ["signatures", ["list", entries]]);
  const certificate = signed(entry("s".repeat(64)));
  const tagged = (tag: string, value: CarrierTerm): CarrierTerm => ["tuple", [["atom", tag], value]];
  const delegation = (change: Partial<typeof grant>): CarrierTerm => ["delegation", { ...grant, ...change }];
  const fill: Record<string, CarrierTerm> = {
    id: text(grant.id), ref: text(`ref:${grant.id}`), role: ["atom", "admin"], delegation: ["delegation", grant], epoch: ["int", 0],
    certificate, witnessed: tagged("witnessed", certificate), continuation: tagged("continuation_v1", certificate),
    any: text("x"), key: text("k".repeat(32)), signature: text("s".repeat(64)), claim: record(),
  };
  const refused: Record<string, Record<string, CarrierTerm>> = {
    claim: { text: text(long), struct: ["mapset", [text(long)]] },
    key: { short: text("x"), oversize: text(long) },
    signature: { short: text("x"), oversize: text(long) },
    certificate: { text: text(long), other_map: record(["claim", text(long)]),
      struct_claim: record(["claim", ["mapset", [text(long)]]], ["signatures", ["list", []]]),
      entry: signed(entry(long)), repeated_entry: signed(...Array.from({ length: 1_000 }, () => entry("s".repeat(64)))),
      extra_key: record(claim, ["signatures", ["list", []]], ["replica", text(long)]) },
    continuation: { text: text(long), tagged_text: tagged("continuation_v1", text(long)) },
    delegation: { text: text(long), other_replica: delegation({ replica: long }), other_parent: delegation({ parent_id: long }),
      other_ops: delegation({ ops: long as unknown as string[] }) },
    epoch: { text: text(long) },
    id: { short: text("x"), oversize: text(long), nil: ["nil"] },
    ref: { oversize: text(`ref:${long}`), nil: ["nil"] },
    role: { text: text(long), nil: ["nil"], true: ["bool", true], false: ["bool", false] },
    witnessed: { text: text(long), tagged_text: tagged("witnessed", text(long)), other_tag: tagged("replica", certificate) },
  };
  const authored = (kind: CarrierOpFrame["kind"], ...terms: CarrierTerm[]) =>
    authorCarrierOp({ replica, deps, kind, cap: ["nil"], signer, body: ["tuple", terms] }).then(() => true,
      (error: unknown) => { if (!isCarrierOpTooLarge(error)) throw error; return false; });
  const wrong: string[] = [];
  for (const name of WIRE_VOCABULARY) {
    const tag: CarrierTerm = ["atom", name];
    const types = Object.hasOwn(listed.command, name) ? listed.command[name]! : null;
    for (const arity of [0, 1, 2, 3, 4]) {
      const exempt = types?.length === arity;
      const args = exempt ? types!.map((type) => fill[type]!) : Array.from({ length: arity }, () => text("x"));
      if (await authored("command", tag, ["list", args]) !== exempt) wrong.push(`command ${name}/${arity}`);
    }
    // An argument a judge reads has one form, and any other form there is content.
    for (const [at, type] of (types ?? []).entries()) {
      if (type === "any") continue;
      for (const label of listed.refused[type]!) {
        const args = types!.map((other, i) => i === at ? refused[type]![label]! : fill[other]!);
        if (await authored("command", tag, ["list", args])) wrong.push(`command ${name} ${type} ${label}`);
      }
    }
    for (const kind of ["authority", "inbox"] as const) {
      const shapes = Object.hasOwn(listed[kind], name) ? listed[kind][name]! : [];
      for (const shape of shapes) {
        const terms = shape.map((type) => fill[type]!);
        if (!await authored(kind, tag, ...terms)) wrong.push(`${kind} ${name} refused ${shape.join()}`);
        // Each term has a fixed form, and any other form there is content.
        for (const [at, type] of shape.entries()) {
          for (const label of listed.refused[type]!) {
            const other = terms.map((term, i) => i === at ? refused[type]![label]! : term);
            if (await authored(kind, tag, ...other)) wrong.push(`${kind} ${name} ${type} ${label}`);
          }
        }
        if (shapes.some((other) => other.length === shape.length + 1)) continue;
        if (await authored(kind, tag, ...terms, text("x"))) wrong.push(`${kind} ${name} longer than ${shape.join()}`);
      }
      if (shapes.length === 0 && (await authored(kind, tag, text("x")) ||
          await authored(kind, tag, ["atom", "admin"], ["delegation", grant], ["int", 0]))) wrong.push(`${kind} ${name}`);
    }
  }
  assert.deepEqual(wrong, []);

  const accepted = (kind: CarrierOpFrame["kind"], body: unknown, cap: unknown = ["nil"], cited: unknown[] = deps) =>
    authorCarrierOp({ replica, deps: cited as string[], kind, cap: cap as CarrierTerm, signer, body: body as CarrierTerm })
      .then(() => true, (error: unknown) => { if (!isCarrierOpTooLarge(error)) throw error; return false; });
  const max = listed.max_ref_bytes;
  for (const ref of [text(""), text("ref:1"), text("r".repeat(max))]) {
    assert.equal(await authored("inbox", ["atom", "response"], ref), true);
  }
  for (const ref of [text("r".repeat(max + 1)), ["int", 7], ["nil"]] as CarrierTerm[]) {
    assert.equal(await authored("inbox", ["atom", "response"], ref), false);
  }

  // An exempt op carries as cap nothing or a delegation id.
  const delivered = ["tuple", [["atom", "delivered"], text(grant.id)]];
  assert.equal(await accepted("inbox", delivered, text(grant.id)), true);
  for (const cap of [text(long), ["list", [text(long)]], ["nil", long], [...text(grant.id), long]]) {
    assert.equal(await accepted("inbox", delivered, cap), false, "cap");
  }

  // Nothing the signed bytes do not carry rides along on an exempt op.
  const transfer = (grown: unknown) => ["tuple", [["atom", "transfer"], ["atom", "admin"], grown, ["int", 0]]];
  const lock = (args: unknown) => ["tuple", [["atom", "lock"], args]];
  const many = (name: string) => Array<string>(10_000).fill(name);
  const padded: [CarrierOpFrame["kind"], unknown][] = [
    ["inbox", ["tuple", delivered[1], long]],
    ["inbox", ["tuple", [["atom", "delivered"], [...text(grant.id), long]]]],
    ["command", lock(["list", [], long])],
    ["command", [...lock(["list", []]), long]],
    ["authority", ["tuple", [["atom", "beacon"], ["int", 0, long]]]],
    ["authority", transfer(["delegation", grant, long])],
    ["authority", transfer(["delegation", { ...grant, extra: long }])],
    ["authority", transfer(["delegation", { ...grant, ops: many("post") }])],
    ["authority", transfer(["delegation", { ...grant, roles: many("admin") }])],
    ["tombstone", ["tuple", [["atom", "tombstone"], text("key")], long]],
  ];
  for (const [index, [kind, body]] of padded.entries()) assert.equal(await accepted(kind, body), false, `padded ${index}`);
  assert.equal(await accepted("inbox", delivered, ["nil"], [...deps, { extra: long }]), false, "dep");

  // The order of an unordered part is the caller's, and either form of an integer: the judge reads them the same.
  const wide = await authorCarrierDelegation({ replica, audiencePubkey: signer.publicKey, parentId: grant.id,
    ops: ["lock", "post"], roles: [], live: false, signer });
  assert.equal(await accepted("authority", transfer(["delegation", { ...wide, ops: ["post", "lock"] }])), true);
  assert.equal(await accepted("authority", ["tuple", [["atom", "beacon"], ["int", "0"]]]), true);
  assert.equal(await accepted("authority", ["tuple", [["atom", "beacon"], ["int", 0], ["map", [
    [["atom", "signatures"], ["list", []]], [["atom", "claim"], ["map", [[text("b"), text("2")], [text("a"), text("1")]]]],
  ]]]]), true);
  // The tag alone, or the right arity around the wrong term, is content.
  assert.equal(await authored("command", ["atom", "lock"], text("x")), false);
  assert.equal(await authored("command", ["atom", "lock"]), false);
  assert.equal(await authored("tombstone", ["atom", "tombstone"], text("key")), true);
  assert.equal(await authored("tombstone", ["atom", "tombstone"], text("key"), text("extra")), true);

  // What the limit judged is what was passed in, whatever the caller changes while the op is hashed.
  let asked = 0;
  const input: Parameters<typeof authorCarrierOp>[0] = { replica, deps, kind: "command", cap: ["nil"],
    body: ["tuple", [["atom", "post"], ["list", [text("late")]]]],
    signer: { publicKey: signer.publicKey, sign: (bytes: Uint8Array) => { asked++; return signer.sign(bytes); } } };
  const pending = authorCarrierOp(input);
  input.kind = "tombstone";
  input.body = ["tuple", [["atom", "tombstone"], text("key")]];
  await assert.rejects(pending, (error: unknown) => isCarrierOpTooLarge(error));
  assert.equal(asked, 0);
});

// The signed and returned op is a copy of what was passed in: nothing the caller changes afterwards reaches it.
// Row 801: the judge reads an audience of any length, and authoring still requires a key.
test("authoring refuses a delegation to an audience that is no key", () => {
  const key = (length: number) => Buffer.alloc(length, 1).toString("base64");
  const to = (audience: string) => () => canonicalBytesForCarrierDelegation(
    { replica: "r", issuer: key(32), audience, parent_id: null, ops: [], roles: [], live: true });
  assert.doesNotThrow(to(key(32)));
  assert.throws(to(key(31)));
  assert.throws(to(key(33)));
});

// Row 823: the limit lifts for a handover only when its delegation is validly signed, as on BEAM.
test("a handover is exempt from the frame limit exactly when Op.authored says so", async () => {
  const v = JSON.parse(readFileSync(new URL("./vectors/size_exempt/handover.json", import.meta.url), "utf8")) as {
    replica: string; depCount: number;
    cases: { name: string; kind: CarrierOpFrame["kind"]; body: CarrierTerm; expected: "authored" | "op_too_large" }[];
  };
  const deps = Array.from({ length: v.depCount }, (_, i) => createHash("sha256").update(`dep:${i}`).digest("base64url"));
  const answers: [string, string][] = [];
  for (const c of v.cases) {
    try {
      await authorCarrierOp({ replica: v.replica, deps, signer: signerFor("handover"), kind: c.kind, body: c.body, cap: ["nil"] });
      answers.push([c.name, "authored"]);
    } catch (error) {
      if (!isCarrierOpTooLarge(error)) throw error;
      answers.push([c.name, "op_too_large"]);
    }
  }
  assert.deepEqual(answers, v.cases.map((c) => [c.name, c.expected]));
});

test("authoring keeps its own copy of the terms", async () => {
  const seed = createHash("sha256").update("authoring-copy").digest();
  const publicKey = ed25519.getPublicKey(seed);
  const cap: CarrierTerm = ["bin", Buffer.from("cap").toString("base64")];
  const deps = ["a"];
  const delegation = await authorCarrierDelegation({ replica: "replica:copy", audiencePubkey: publicKey, parentId: null,
    ops: ["post"], roles: [], live: false, signer: { publicKey, sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) } });
  const ops = [...delegation.ops];
  const grow = () => {
    for (let i = 0; i < 10_000; i++) ops.push("post");
    deps.push("b");
    cap[1] = Buffer.from("changed").toString("base64");
  };
  const body: CarrierTerm = ["tuple", [["atom", "grant"], ["delegation", { ...delegation, ops }]]];
  const expected = JSON.stringify({ body, cap, deps });
  const pending = authorCarrierOp({ replica: "replica:copy", deps, kind: "authority", cap, body,
    signer: { publicKey, sign: (bytes: Uint8Array) => { grow(); return ed25519.sign(bytes, seed); } } });
  grow();
  const frame = await pending;
  assert.equal(JSON.stringify({ body: frame.body, cap: frame.cap, deps: frame.deps }), expected);
});
