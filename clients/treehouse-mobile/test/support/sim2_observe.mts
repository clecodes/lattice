// Row 644 simulator pass (sim2): an independent, read-only observer of the local loopback relay's Treehouse Space
// and Thread, for beats A (own-key join over demo admission) and B (relay loss).
//
// It authors no ops and writes nothing; it signs only the carrier connection handshake, as the loopback demo's
// founder identity, whose seed it fetches from the loopback server at run time (never printed). It pulls every
// frame of both routes, prints every frame id in full (sorted) with a sha256 of the sorted id list, the frames'
// total size, and what lattice-client's observeTreehouse honors. It imports no app code and nothing from
// test/support. The phones use the same lattice-client judge, so the judge itself is shared with the app and not
// checked independently; this is not Lattice.Sim. Modelled on m2_exit_observe.mts.
//
//   node_modules/.bin/tsx --preserve-symlinks test/support/sim2_observe.mts http://127.0.0.1:4187 <label> [joinerKey]
import WebSocket from "ws";
import {
  base64ToBytes,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  connectCarrierWebSocket,
  decodeCarrierOpFrame,
  observeTreehouse,
  treehouseCommandDecoders,
  verifyEd25519,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createHash } from "node:crypto";

const origin = (process.argv[2] || "http://127.0.0.1:4177").replace(/\/$/, "");
const beat = process.argv[3] ?? "unlabelled";
const joiner = process.argv[4];

interface Endpoint {
  name: string;
  product: string;
  replica: string;
  ws_url: string;
  peer_realm: string;
  peer_pubkey: string;
}
interface Manifest {
  endpoints: Endpoint[];
  participants: Record<string, { pubkey: string; realm: string }>;
}

const manifest = (await (await fetch(`${origin}/demo-endpoints.json`, { cache: "no-store" })).json()) as Manifest;
const seed = (await (await fetch(`${origin}/demo-seed/founder`, { cache: "no-store" })).json()) as {
  realm: string;
  seedHex: string;
};
const secret = Uint8Array.from(Buffer.from(seed.seedHex, "hex"));
const signer = { publicKey: ed25519.getPublicKey(secret), sign: (msg: Uint8Array) => ed25519.sign(msg, secret) };
const verifier = { verify: (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => verifyEd25519(sig, msg, pk) };
const names: Record<string, string> = {};
for (const [role, info] of Object.entries(manifest.participants)) names[info.pubkey] = `demo-${role}`;
if (joiner) names[joiner] = "joiner";
const who = (key: unknown) => names[String(key)] ?? `key ${String(key).slice(0, 10)}`;

let rawBytes = 0;
async function pull(ep: Endpoint): Promise<CarrierOpFrame[]> {
  const client = await connectCarrierWebSocket({
    url: ep.ws_url,
    localRealm: seed.realm,
    replica: ep.replica,
    signer,
    expectedPeerRealm: ep.peer_realm,
    expectedPeerPubkey: base64ToBytes(ep.peer_pubkey),
    verifier,
    webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  try {
    const raw = await client.pull([]);
    rawBytes = raw.reduce((n: number, f: unknown) => n + Buffer.byteLength(typeof f === "string" ? f : JSON.stringify(f)), 0);
    return raw.map(decodeCarrierOpFrame);
  } finally {
    client.close();
  }
}

console.log(`sim2 observer (lattice-client observeTreehouse over its own pull; imports no app code)`);
console.log(`beat: ${beat}`);
console.log(`origin: ${origin}`);
console.log(`at: ${new Date().toISOString()}`);
if (joiner) console.log(`joiner key: ${joiner}`);

for (const label of ["space", "thread"]) {
  const ep = manifest.endpoints.find((e) => e.name === `treehouse-${label}`);
  if (!ep) throw new Error(`route treehouse-${label} missing from manifest`);
  const product = ep.product as "Treehouse.Space" | "Treehouse.Thread";
  const frames = await pull(ep);
  const ops = carrierOpsToSemanticOps(frames, {}, treehouseCommandDecoders(product));
  const observed = observeTreehouse(product, ops);
  console.log(`\n== ${label} (${product})`);
  console.log(`replica: ${ep.replica}`);
  console.log(`frames pulled: ${frames.length}; judge operationCount: ${observed.operationCount}; pulled frame bytes ${rawBytes}`);
  const ids = frames.map((f) => f.id).sort();
  console.log(`frame ids sorted (${ids.length}), sha256 of the newline-joined list: ${createHash("sha256").update(ids.join("\\n")).digest("hex")}`);
  for (const id of ids) console.log(`  id ${id}`);
  const honored = ops.filter((op) => !observed.quarantineReasons.has(op.id));
  const counts: Record<string, number> = {};
  console.log(`honored ops in pull order:`);
  for (const op of honored) {
    const cmd = (op as { command?: string }).command;
    const key = `${op.kind}${cmd ? ` ${cmd}` : ""}`;
    counts[key] = (counts[key] ?? 0) + 1;
    const args = (op.commandArgs ?? []).map((a) => (typeof a === "string" && a.length > 44 ? `${a.slice(0, 44)}…` : a));
    const named = (op.commandArgs ?? []).map((a) => (typeof a === "string" && names[a] ? names[a] : null)).filter(Boolean);
    console.log(`  ${op.id.slice(0, 16)} by ${who(op.authorPubkey ?? op.author)}: ${key} ${cmd ? JSON.stringify(args) : ""}${named.length ? ` (names ${named.join(", ")})` : ""}`);
  }
  console.log(`honored counts: ${JSON.stringify(counts)}`);
  const delegations = carrierDelegationsFromFrames(frames);
  console.log(`delegations (grants) in frames: ${delegations.length}`);
  for (const d of delegations) {
    const dd = d as { audience?: string; issuer?: string; ops?: unknown; role?: unknown };
    console.log(`  to ${who(dd.audience)} from ${who(dd.issuer)} ops ${JSON.stringify(dd.ops ?? null)}`);
  }
  if (product === "Treehouse.Space") {
    const st = observed.state as { members?: unknown };
    console.log(`members (judge state): ${JSON.stringify(Array.isArray(st.members) ? (st.members as unknown[]).map(who) : st.members ?? null)}`);
    if (joiner) {
      const inv = honored.filter((op) => op.command === "issue_invitation" && op.commandArgs?.[0] === joiner);
      const invIds = new Set(inv.map((op) => op.id));
      const revokes = honored.filter((op) => op.command === "revoke_invitation");
      console.log(`joiner: issue_invitation ${inv.length}, admit_member ${honored.filter((op) => op.command === "admit_member" && op.commandArgs?.[1] === joiner).length}, revokes of the joiner's invitation ${revokes.filter((op) => invIds.has(op.commandArgs?.[0] as string)).length}; revoke_invitation in the Space ${revokes.length}`);
      for (const r of revokes) {
        const target = honored.find((op) => op.id === r.commandArgs?.[0]);
        console.log(`  revoke ${r.id.slice(0, 16)} revokes invitation ${String(r.commandArgs?.[0]).slice(0, 16)} issued to ${target ? who(target.commandArgs?.[0]) : "(not found among honored ops)"}`);
      }
    }
  } else {
    console.log(`thread grants with joiner audience: ${joiner ? delegations.filter((d) => (d as { audience?: string }).audience === joiner).length : "n/a"}`);
    console.log(`live posts in order (${observed.posts.length}):`);
    observed.posts.forEach((p, i) => console.log(`  ${i + 1}. ${p.id.slice(0, 16)} ${who(p.author)}: ${JSON.stringify(p.text)}`));
  }
  console.log(`not counted (${observed.quarantineReasons.size}):`);
  for (const [id, reason] of observed.quarantineReasons) console.log(`  ${id.slice(0, 16)}: ${reason}`);
}
