import assert from "node:assert/strict";
import WebSocket from "ws";
import {
  base64ToBytes,
  connectCarrierWebSocket,
  verifyEd25519,
} from "@treetopdevs/lattice-client";
import { createIdentityFromSeedHex } from "../src/lib/custody";
import type { DemoEndpointsManifest } from "../src/lib/browser_host";

const origin = (process.argv[2] || process.env.DEMO_WSS_ORIGIN || "https://lattice-demo-wss.fly.dev").replace(
  /\/$/,
  "",
);

const manifestRes = await fetch(`${origin}/demo-endpoints.json`, { cache: "no-store" });
assert.equal(manifestRes.status, 200, `GET ${origin}/demo-endpoints.json failed`);
const manifest = (await manifestRes.json()) as DemoEndpointsManifest;

// The endpoint file names no filesystem path. Public key fields are base64 and may begin with "/".
const pathLike = (value: unknown, key = ""): boolean => {
  if (Array.isArray(value)) return value.some((item) => pathLike(item, key));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([k, v]) => k === "manifest_path" || k === "seed_file" || pathLike(v, k),
    );
  }
  return typeof value === "string" && !/pubkey$/i.test(key) && value.startsWith("/");
};
assert.equal(pathLike(manifest), false, "demo-endpoints.json holds no filesystem path");

// The retired founder seed is an explicit 404, never the SPA's index.html.
const retiredRes = await fetch(`${origin}/demo-seed/founder`, { cache: "no-store" });
assert.equal(retiredRes.status, 404, `GET ${origin}/demo-seed/founder must be 404`);

// The observer is a trusted peer that is not a relay realm: this smoke only handshakes and advertises.
const seedRes = await fetch(`${origin}/demo-seed/observer`, { cache: "no-store" });
assert.equal(seedRes.status, 200, `GET ${origin}/demo-seed/observer failed`);
const seedJson = (await seedRes.json()) as { realm: string; seedHex: string };
const observer = createIdentityFromSeedHex(seedJson.realm, seedJson.seedHex);

const verifier = {
  verify: (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => verifyEd25519(sig, msg, pk),
};

for (const ep of manifest.endpoints) {
  assert.ok(ep.ws_url.startsWith("wss://"), `expected wss:// URL for ${ep.name}, got ${ep.ws_url}`);
  const client = await connectCarrierWebSocket({
    url: ep.ws_url,
    localRealm: observer.realm,
    replica: ep.replica,
    signer: observer.signer,
    expectedPeerRealm: ep.peer_realm,
    expectedPeerPubkey: base64ToBytes(ep.peer_pubkey),
    verifier,
    webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  const ids = await client.advertise();
  client.close();
  assert.ok(ids.length >= ep.initial_ops, `expected >= ${ep.initial_ops} ops on ${ep.name}, got ${ids.length}`);
  console.log(`WSS OK: ${ep.name} (${ep.ws_url}) -> ${ids.length} ops`);
}

console.log(`PASS: all ${manifest.endpoints.length} authenticated WSS carrier routes verified on ${origin}!`);
