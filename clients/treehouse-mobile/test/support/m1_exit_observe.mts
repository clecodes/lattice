// M1 exit check: an independent observer of the public demo relay's Treehouse Space and Thread.
//
// It authors no ops and writes nothing; it signs only the carrier connection handshake, as a public demo identity
// whose seed it fetches from the relay at run time. It pulls every frame of the Space and Thread routes and
// materializes them with lattice-client's own observeTreehouse (the reference library the Core suite checks against
// Sim vectors). It never imports the app's session, store, outbox, read models or timeline wrapper, so a fault there
// cannot repeat here. The app's own projection (replica_view.ts, verify_held.ts) calls the same observeTreehouse, so
// the judge, order and winning text are shared with the app, not checked independently by this script; it is not
// Lattice.Sim. Output: per live post its order, id, author realm and winning text, the
// edits and tombstones the judge honored, and every op the judge does not count with its reason.
//
//   NODE_OPTIONS="--network-family-autoselection-attempt-timeout=5000 --dns-result-order=ipv4first" \
//     npx tsx --preserve-symlinks test/support/m1_exit_observe.mts [origin]
//
// The NODE_OPTIONS line is only for a heavily loaded machine, where Node's default 250 ms happy-eyeballs attempt
// timeout gave ETIMEDOUT against the Fly address.
import WebSocket from "ws";
import {
  base64ToBytes,
  carrierOpsToSemanticOps,
  connectCarrierWebSocket,
  decodeCarrierOpFrame,
  memberCapability,
  observeTreehouse,
  treehouseCommandDecoders,
  verifyEd25519,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { ed25519 } from "@noble/curves/ed25519.js";

const origin = (process.argv[2] || "https://lattice-demo-wss.fly.dev").replace(/\/$/, "");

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
const seed = (await (await fetch(`${origin}/demo-seed/observer`, { cache: "no-store" })).json()) as {
  realm: string;
  seedHex: string;
};
const secret = Uint8Array.from(Buffer.from(seed.seedHex, "hex"));
const signer = {
  publicKey: ed25519.getPublicKey(secret),
  sign: (msg: Uint8Array) => ed25519.sign(msg, secret),
};
const verifier = { verify: (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => verifyEd25519(sig, msg, pk) };
const realmByPubkey: Record<string, string> = {};
for (const info of Object.values(manifest.participants)) realmByPubkey[info.pubkey] = info.realm;
const who = (author: unknown) => realmByPubkey[String(author)] ?? `key ${String(author).slice(0, 8)}`;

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
    return (await client.pull([])).map(decodeCarrierOpFrame);
  } finally {
    client.close();
  }
}

console.log(`M1 exit observer (lattice-client observeTreehouse; not the app's projection)`);
console.log(`origin: ${origin}`);
console.log(`at: ${new Date().toISOString()}`);

for (const name of ["treehouse_space", "treehouse_thread"]) {
  const ep = manifest.endpoints.find((e) => e.name === name);
  if (!ep) throw new Error(`route ${name} missing from manifest`);
  const product = ep.product as "Treehouse.Space" | "Treehouse.Thread";
  const frames = await pull(ep);
  const ops = carrierOpsToSemanticOps(frames, realmByPubkey, treehouseCommandDecoders(product));
  const observed = observeTreehouse(product, ops);
  console.log(`\n== ${name} (${product})`);
  console.log(`replica: ${ep.replica}`);
  console.log(`frames pulled: ${frames.length}; judge operationCount: ${observed.operationCount}`);
  if (product === "Treehouse.Space") {
    console.log(`state: ${JSON.stringify(observed.state)}`);
  } else {
    const st = observed.state as { archived?: unknown };
    console.log(`archived (judge): ${st.archived === true}`);
    console.log(`live posts in order (${observed.posts.length}):`);
    observed.posts.forEach((p, i) => {
      console.log(`  ${String(i + 1).padStart(2)}. ${p.id.slice(0, 16)} ${who(p.author)}: ${JSON.stringify(p.text)}`);
    });
    console.log(`honored commands other than post:`);
    for (const op of ops) {
      if (observed.quarantineReasons.has(op.id)) continue;
      const cmd = (op as { command?: string }).command;
      if (op.kind === "command" && cmd === "post") continue;
      const args = cmd === "author_edit" || cmd?.endsWith("_tombstone") ? JSON.stringify(op.commandArgs ?? []) : "";
      console.log(`  ${op.id} ${who(op.authorPubkey ?? op.author)} ${op.kind}${cmd ? ` ${cmd}` : ""} ${args}`);
    }
    console.log(`full post ids:`);
    observed.posts.forEach((p, i) => console.log(`  ${i + 1}. ${p.id}`));
    for (const role of ["steward", "neighbor"]) {
      const info = manifest.participants[role];
      if (!info) continue;
      for (const command of ["post", "author_edit", "author_tombstone"]) {
        const cap = memberCapability(frames, info.pubkey, ep.replica, { product, command });
        console.log(`capability ${role} ${command}: ${cap ? "yes" : "NONE"}`);
      }
    }
  }
  console.log(`not counted (${observed.quarantineReasons.size}):`);
  for (const [id, reason] of observed.quarantineReasons) console.log(`  ${id.slice(0, 16)}: ${reason}`);
}
