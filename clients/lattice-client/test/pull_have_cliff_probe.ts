// Plan 696 measurement probe (prints numbers, asserts nothing about time).
//
// Runs the real CarrierWebSocketClient and the real syncCarrierOnce against an in-process
// stand-in for the relay's read path. The stand-in mirrors holder.ex build_read_page and
// fill_read_page: exact set difference over the log in causal order, pages filled until
// the 64,000-byte reply budget, and the same cursor shape. It is a model of the server,
// not the Elixir server: server-side cost is not measured here.
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CarrierWebSocketClient,
  authorCarrierOp,
  carrierOpsToSemanticOps,
  syncCarrierOnce,
  type CarrierOpFrame,
  type CarrierTerm,
  type Verifier,
} from "../src/index";

interface CarrierVector {
  replica: string;
  realmByPubkey: Record<string, string>;
  client: { realm: string; sessionSeed: string };
  clientDivergedCarrierOps: CarrierOpFrame[];
}

const readFrameBudget = 64_000; // holder.ex @read_frame_budget
const serverMaxFrame = 64_000; // web_socket.ex @max_frame_size
const encoder = new TextEncoder();
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

const here = dirname(fileURLToPath(import.meta.url));
const vector = JSON.parse(
  readFileSync(join(here, "vectors", "township_carrier_w1.json"), "utf8"),
) as CarrierVector;
const postTemplate = vector.clientDivergedCarrierOps.find(
  (frame) => frame.kind === "command" && JSON.stringify(frame.body).includes('"post"'),
);
if (!postTemplate) throw new Error("missing post fixture frame");

const privateSeed = createHash("sha256")
  .update(`${vector.client.sessionSeed}:${vector.client.realm}`)
  .digest();
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), privateSeed]),
  format: "der",
  type: "pkcs8",
});
const publicKey = new Uint8Array(
  Buffer.from(
    (createPublicKey as (key: unknown) => ReturnType<typeof createPublicKey>)(privateKey).export({ format: "der", type: "spki" }),
  ).subarray(12),
);
const signer = {
  publicKey,
  sign: (bytes: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(bytes), privateKey)),
};

let verifyCalls = 0;
const verifier: Verifier = {
  async verify(author, bytes, signature) {
    verifyCalls++;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(author, "base64")]),
      format: "der",
      type: "spki",
    });
    return edVerify(null, Buffer.from(bytes), key, Buffer.from(signature));
  },
};

async function buildChain(count: number, textFor = (index: number) => `probe post ${index}`): Promise<CarrierOpFrame[]> {
  const frames: CarrierOpFrame[] = [];
  for (let index = 0; index < count; index++) {
    const text = Buffer.from(textFor(index)).toString("base64");
    frames.push(
      await authorCarrierOp({
        replica: postTemplate!.replica,
        deps: index === 0 ? [] : [frames[index - 1]!.id],
        kind: "command",
        body: ["tuple", [["atom", "post"], ["list", [["bin", text]]]]] as CarrierTerm,
        cap: postTemplate!.cap,
        signer,
      }),
    );
  }
  return frames;
}

interface ReadStats {
  requests: number;
  requestBytes: number;
  responseBytes: number;
}

// In-process relay read path. Records every request and reply it sees, per request type.
// Both read kinds mirror holder.ex build_read_page: `frontier` (what advertise() asks for)
// serves EVERY op id in the log, sorted, paged; `pull` serves the exact set difference in
// causal order. Both fill pages to the 64,000-byte budget. Only `pull` cursors carry `have`.
class ModelRelaySocket {
  readonly stats: Record<"frontier" | "pull", ReadStats> = {
    frontier: { requests: 0, requestBytes: 0, responseBytes: 0 },
    pull: { requests: 0, requestBytes: 0, responseBytes: 0 },
  };
  // The `have` list of the first page of each pull, exactly as the socket received it.
  readonly firstPullHaves: string[][] = [];
  // Pull requests without a `have` list, answered with read_only as the relay does.
  malformedPulls = 0;
  private readonly listeners: Record<string, ((event?: unknown) => void)[]> = {};

  constructor(private readonly log: CarrierOpFrame[]) {}

  send(data: string): void {
    const size = encoder.encode(data).length;
    if (size > serverMaxFrame) throw new Error("model relay: request over frame limit");
    const request = JSON.parse(data) as { type: string; have?: string[]; cursor?: { offset: number } };
    if (request.type !== "frontier" && request.type !== "pull") throw new Error(`model relay: unexpected ${request.type}`);
    const kind = request.type;
    // web_socket.ex only routes a pull whose `have` is a list; any other pull falls to the
    // catch-all clause and gets a read_only error. Mirror that instead of defaulting to [].
    const haveIsList = Array.isArray(request.have) && request.have.every((id) => typeof id === "string");
    if (kind === "pull" && !haveIsList) {
      const text = JSON.stringify({ type: "error", reason: "read_only" });
      this.malformedPulls++;
      queueMicrotask(() => this.emit("message", { data: text }));
      return;
    }
    if (kind === "pull" && !request.cursor) this.firstPullHaves.push(request.have!);
    const reply = this.readPage(kind, kind === "pull" ? request.have! : [], request.cursor?.offset ?? 0);
    const text = JSON.stringify(reply);
    this.stats[kind].requests++;
    this.stats[kind].requestBytes += size;
    this.stats[kind].responseBytes += encoder.encode(text).length;
    queueMicrotask(() => this.emit("message", { data: text }));
  }

  private readPage(kind: "frontier" | "pull", haveIds: string[], offset: number) {
    const ids = this.log.map((frame) => frame.id).sort();
    const have = new Set(haveIds);
    const token: Record<string, unknown> = { version: 1, snapshot: sha256Hex(`${kind}:${ids.join(",")}`) };
    if (kind === "pull") token.have = sha256Hex([...have].sort().join(","));
    // Sync.missing: exact set difference in causal order (the chain is already causal).
    const entries: (string | CarrierOpFrame)[] =
      kind === "pull" ? this.log.filter((frame) => !have.has(frame.id)) : ids;
    const idOf = (entry: string | CarrierOpFrame) => (typeof entry === "string" ? entry : entry.id);
    const reply = (values: unknown[], cursor: Record<string, unknown> | null) => ({
      ...(kind === "pull" ? { type: "ops", ops: values } : { type: "frontier_result", ids: values }),
      ...(cursor ? { next_cursor: cursor } : {}),
    });
    const cursorFor = (at: number, after: string) => ({ ...token, offset: at, after });

    const encoded: unknown[] = [];
    let valueBytes = 0;
    const rest = entries.slice(offset);
    for (let index = 0; index < rest.length; index++) {
      const entry = rest[index]!;
      const count = encoded.length + 1;
      const candidate = valueBytes + bytesOf(entry);
      const next = index === rest.length - 1 ? null : cursorFor(offset + count, idOf(entry));
      const frameSize = bytesOf(reply([], next)) + candidate + count - 1;
      if (frameSize <= readFrameBudget) {
        encoded.push(entry);
        valueBytes = candidate;
        continue;
      }
      if (encoded.length === 0) return reply([entry], next); // one oversized entry, emitted alone
      return reply(encoded, cursorFor(offset + encoded.length, idOf(rest[index - 1]!)));
    }
    return reply(encoded, null);
  }

  close(): void {
    this.emit("close");
  }

  addEventListener(type: string, listener: unknown): void {
    (this.listeners[type] ??= []).push(listener as (event?: unknown) => void);
  }

  private emit(type: string, event?: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

const loadAverage = () => loadavg().map((n) => n.toFixed(2)).join(" ");

// Self-check: the model must refuse a pull without a `have` list as the relay does, so a client
// that dropped the field could not pass as the empty-have fallback.
{
  const socket = new ModelRelaySocket([]);
  const replies: string[] = [];
  socket.addEventListener("message", (event: unknown) => replies.push((event as { data: string }).data));
  for (const malformed of [{ type: "pull" }, { type: "pull", have: null }, { type: "pull", have: "x" }]) {
    socket.send(JSON.stringify(malformed));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (replies.length !== 3 || replies.some((reply) => JSON.parse(reply).reason !== "read_only")) {
    throw new Error(`model relay served a malformed pull: ${replies.join(" ")}`);
  }
}

console.log("\n> Plan 696: pull have-list cliff probe (model relay, real TS client)");
console.log(`  node ${process.version}, load average at start ${loadAverage()}`);
console.log("  one syncCarrierOnce (advertise + pull), client already holds the whole log, nothing new\n");

// 1,042 and 1,043 bracket the client's 48,000-byte exact-have threshold (24 + 46 * n bytes).
const lastExact = 1042;
const firstFallback = 1043;
const sizes = [500, 1000, lastExact, firstFallback, 1100, 2000, 4000];
const rows: Record<string, string | number>[] = [];
const all = await buildChain(Math.max(...sizes));

for (const size of sizes) {
  const log = all.slice(0, size);
  const localOps = carrierOpsToSemanticOps(log, vector.realmByPubkey);
  const haveRequestBytes = bytesOf({ type: "pull", have: [...localOps.map((op) => op.id)].sort() });

  // Structural self-check: the model's advertise reply must be the whole sorted id list,
  // as holder.ex serves it, or the advertise columns below understate real traffic.
  const checkSocket = new ModelRelaySocket(log);
  const checkClient = new CarrierWebSocketClient(checkSocket, { requestTimeoutMs: 120_000 });
  const advertised = await checkClient.advertise();
  checkClient.close();
  const expected = log.map((frame) => frame.id).sort();
  if (advertised.length !== expected.length || advertised.some((id, index) => id !== expected[index])) {
    throw new Error(`model relay advertise returned ${advertised.length} ids for a ${size}-op log`);
  }

  const socket = new ModelRelaySocket(log);
  const client = new CarrierWebSocketClient(socket, { requestTimeoutMs: 120_000 });
  verifyCalls = 0;
  const started = performance.now();
  const result = await syncCarrierOnce(client, localOps, [], vector.realmByPubkey, {
    verifier,
    expectedReplica: postTemplate.replica,
  });
  const wallMs = performance.now() - started;
  client.close();

  const sentHave = socket.firstPullHaves[0];
  if (socket.malformedPulls !== 0) throw new Error(`${size} ops: client sent a pull without a have list`);
  if (socket.firstPullHaves.length !== 1 || !sentHave) throw new Error("expected exactly one pull");
  // The cliff, checked on the wire: the last size that fits sends its whole have list and gets
  // nothing back; the first size over the threshold sends have: [] and gets the whole log.
  if (size === lastExact && (sentHave.length !== size || result.pulledFrames.length !== 0)) {
    throw new Error(`${size} ops: expected the exact have list (${sentHave.length} ids sent, ${result.pulledFrames.length} frames returned)`);
  }
  if (size === firstFallback && (sentHave.length !== 0 || result.pulledFrames.length !== size)) {
    throw new Error(`${size} ops: expected the empty-have fallback (${sentHave.length} ids sent, ${result.pulledFrames.length} frames returned)`);
  }
  const { frontier: adv, pull } = socket.stats;
  rows.push({
    ops: size,
    "have list bytes": haveRequestBytes,
    "pull have ids sent": sentHave.length,
    "adv pages": adv.requests,
    "adv resp bytes": adv.responseBytes,
    "pull pages": pull.requests,
    "pull req bytes": pull.requestBytes,
    "pull resp bytes": pull.responseBytes,
    "frames verified": verifyCalls,
    "frames returned": result.pulledFrames.length,
    "wall ms": Math.round(wallMs),
  });
}

console.table(rows);

// Compatibility checks for the frontier design (docs/research/pull_have_cliff.md). To an old
// relay, a frontier request is a plain pull with whatever `have` it carries: the old relay
// ignores the extra key. So `pull([])` is what an old relay answers for a client that
// switched to `have: [], frontier: [...]`.
console.log("\n> Old relay meets a frontier-only request (it ignores `frontier`, sees `have: []`)");
const compat: Record<string, string | number>[] = [];
async function compareAgainstOldRelay(label: string, log: CarrierOpFrame[]) {
  const ids = log.map((frame) => frame.id);
  const outcome = async (have: string[]) => {
    const socket = new ModelRelaySocket(log);
    const client = new CarrierWebSocketClient(socket, { requestTimeoutMs: 120_000 });
    try {
      const frames = await client.pull(have);
      return `${frames.length} frames, ${socket.stats.pull.requests} pages, ${socket.stats.pull.responseBytes} bytes`;
    } catch (error) {
      return `error after ${socket.stats.pull.requests} pages: ${(error as Error).message}`;
    } finally {
      client.close();
    }
  };
  compat.push({
    case: label,
    "have list bytes": bytesOf({ type: "pull", have: [...ids].sort() }),
    "today: exact have": await outcome(ids),
    "frontier-only: have []": await outcome([]),
    "exact have, tip id only": await outcome(ids.slice(-1)),
  });
}
await compareAgainstOldRelay("500 small ops", all.slice(0, 500));
const bigText = "x".repeat(30_000); // about 40 KB base64 body: one frame per 64,000-byte page
await compareAgainstOldRelay("1,025 ops of ~40 KB", await buildChain(1_025, (index) => `${index}:${bigText}`));
console.table(compat);

// The causal-closure rule. A frontier claim means "I hold this op and every ancestor". The
// relay holds A -> B; the client restored a snapshot holding only A, but remembers B as a
// peer tip. Claiming B makes a frontier-honoring relay treat both ops as held.
console.log("\n> Causal-closure rule (relay holds A -> B, client holds only A)");
const [opA, opB] = all.slice(0, 2) as [CarrierOpFrame, CarrierOpFrame];
const relayLog = [opA, opB];
const ancestorsOf = (claim: string[]) => {
  const held = new Set<string>();
  const byId = new Map(relayLog.map((frame) => [frame.id, frame]));
  const stack = claim.filter((id) => byId.has(id)); // unknown ids are ignored
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (held.has(id)) continue;
    held.add(id);
    stack.push(...(byId.get(id)!.deps as string[]).filter((dep) => byId.has(dep)));
  }
  return relayLog.filter((frame) => !held.has(frame.id)).length;
};
console.table([
  { claim: "remembered peer tip B (not held)", "ops returned": ancestorsOf([opB.id]), "client gets B": ancestorsOf([opB.id]) > 0 ? "yes" : "no" },
  { claim: "own held frontier A", "ops returned": ancestorsOf([opA.id]), "client gets B": ancestorsOf([opA.id]) > 0 ? "yes" : "no" },
]);

console.log(`  load average at end ${loadAverage()}`);
console.log("  server-side cost is not measured: the relay here is a model of holder.ex paging.");
