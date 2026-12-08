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

async function buildChain(count: number): Promise<CarrierOpFrame[]> {
  const frames: CarrierOpFrame[] = [];
  for (let index = 0; index < count; index++) {
    const text = Buffer.from(`probe post ${index}`).toString("base64");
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

// In-process relay read path. Records every request and reply it sees.
class ModelRelaySocket {
  requestBytes = 0;
  responseBytes = 0;
  pullRequests = 0;
  pages = 0;
  private readonly listeners: Record<string, ((event?: unknown) => void)[]> = {};

  constructor(private readonly log: CarrierOpFrame[]) {}

  send(data: string): void {
    if (encoder.encode(data).length > serverMaxFrame) throw new Error("model relay: request over frame limit");
    const request = JSON.parse(data) as { type: string; have?: string[]; cursor?: { offset: number } };
    const reply = request.type === "frontier" ? this.frontier() : this.pull(request, encoder.encode(data).length);
    const text = JSON.stringify(reply);
    if (request.type === "pull") this.responseBytes += encoder.encode(text).length;
    queueMicrotask(() => this.emit("message", { data: text }));
  }

  private frontier() {
    // Every op in this chain is a dependency of the next, so the frontier is the last op.
    return { type: "frontier_result", ids: this.log.length === 0 ? [] : [this.log.at(-1)!.id] };
  }

  private pull(request: { have?: string[]; cursor?: { offset: number } }, size: number) {
    this.pullRequests++;
    this.requestBytes += size;
    this.pages++;
    const have = new Set(request.have ?? []);
    const entries = this.log.filter((frame) => !have.has(frame.id)); // Sync.missing: exact set difference
    const snapshot = sha256Hex(this.log.map((frame) => frame.id).sort().join(","));
    const haveDigest = sha256Hex([...have].sort().join(","));
    const offset = request.cursor?.offset ?? 0;
    const cursorFor = (at: number, after: string) => ({ version: 1, snapshot, have: haveDigest, offset: at, after });

    const encoded: CarrierOpFrame[] = [];
    let valueBytes = 0;
    const rest = entries.slice(offset);
    for (let index = 0; index < rest.length; index++) {
      const entry = rest[index]!;
      const count = encoded.length + 1;
      const candidate = valueBytes + bytesOf(entry);
      const remaining = index === rest.length - 1;
      const next = remaining ? null : cursorFor(offset + count, entry.id);
      const frameSize = bytesOf({ type: "ops", ops: [], ...(next ? { next_cursor: next } : {}) }) + candidate + count - 1;
      if (frameSize <= readFrameBudget || encoded.length === 0) {
        encoded.push(entry);
        valueBytes = candidate;
        continue;
      }
      return { type: "ops", ops: encoded, next_cursor: cursorFor(offset + encoded.length, encoded.at(-1)!.id) };
    }
    return { type: "ops", ops: encoded };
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

console.log("\n> Plan 696: pull have-list cliff probe (model relay, real TS client)");
console.log(`  node ${process.version}, load average at start ${loadavg().map((n) => n.toFixed(2)).join(" ")}`);
console.log("  one sync, client already holds the whole log, nothing new to fetch\n");

const sizes = [500, 1000, 1100, 2000, 4000];
const rows: Record<string, string | number>[] = [];
const all = await buildChain(Math.max(...sizes));

for (const size of sizes) {
  const log = all.slice(0, size);
  const localOps = carrierOpsToSemanticOps(log, vector.realmByPubkey);
  const haveRequestBytes = bytesOf({ type: "pull", have: [...localOps.map((op) => op.id)].sort() });
  const socket = new ModelRelaySocket(log);
  const client = new CarrierWebSocketClient(socket, { requestTimeoutMs: 120_000 });

  verifyCalls = 0;
  const started = performance.now();
  const result = await syncCarrierOnce(client, localOps, [], vector.realmByPubkey, {
    verifier,
    expectedReplica: postTemplate.replica,
  });
  const wallMs = performance.now() - started;

  rows.push({
    ops: size,
    "have list bytes": haveRequestBytes,
    "sent empty have": haveRequestBytes > 48_000 ? "yes" : "no",
    pages: socket.pages,
    "request bytes": socket.requestBytes,
    "response bytes": socket.responseBytes,
    "frames returned": result.pulledFrames.length,
    "frames verified": verifyCalls,
    "wall ms": Math.round(wallMs),
  });
  client.close();
}

console.table(rows);
console.log(`  load average at end ${loadavg().map((n) => n.toFixed(2)).join(" ")}`);
console.log("  server-side cost is not measured: the relay here is a model of holder.ex paging.");
