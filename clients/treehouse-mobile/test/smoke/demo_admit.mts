import { randomBytes } from "node:crypto";
import { connectCarrierWebSocket, verifyEd25519 } from "@treetopdevs/lattice-client";
import { createIdentityFromSeedHex } from "../../src/native/custody";
import { requestDemoAdmission } from "../../src/demo/admission";
import { DEFAULT_DEMO_WSS_ORIGIN, fetchDemoEndpoints } from "../../src/demo/manifest";
import { routesOnOrigin } from "../../src/demo/own_key";

// Row 632 (demo scaffolding): a read-only check that a phone's own key can reach a demo relay with admission on.
// Run once by hand, outside CI and outside the Core glob:
//
//   npm run test:smoke:admit -- https://lattice-demo-wss.fly.dev
//
// It admits one disposable in-memory key (one admission row on that relay, which lapses on its own), fetches the
// endpoint manifest, checks that the route hosts equal the origin's host, then, for each Treehouse route, opens
// one carrier session under the realm the relay returned, reads the frontier only and closes. It authors and
// sends no operation, opens no app session, and prints no key material. Exit 0 only when admitted and every
// route answered.

const origin = (process.argv[2] || DEFAULT_DEMO_WSS_ORIGIN).replace(/\/$/, "");
const fromBase64 = (value: string) => Uint8Array.from(Buffer.from(value, "base64"));

async function run(): Promise<number> {
  // A disposable key: generated here, held in memory only, never written or printed.
  const identity = createIdentityFromSeedHex("smoke", randomBytes(32).toString("hex"), "demo-seed");
  const admitted = await requestDemoAdmission(origin, identity.publicKeyBase64);
  if (!admitted.ok) {
    console.log(`NOT ADMITTED ${admitted.reason}${admitted.status ? ` (HTTP ${admitted.status})` : ""}`);
    return 1;
  }
  console.log(`ADMITTED ${admitted.realm.slice(0, 17)}… budget_left_bytes ${admitted.budgetLeftBytes} expires_in_s ${admitted.expiresInS}`);
  const manifest = await fetchDemoEndpoints(origin);
  const routes = manifest.endpoints.filter((ep) => ep.product === "Treehouse.Space" || ep.product === "Treehouse.Thread");
  if (routes.length === 0) {
    console.log("NO TREEHOUSE ROUTES");
    return 1;
  }
  if (!routesOnOrigin(origin, routes.map((ep) => ({ url: ep.ws_url })))) {
    console.log("ROUTE HOST DIFFERS FROM ORIGIN");
    return 1;
  }
  console.log(`ROUTES on ${new URL(origin).hostname}: ${routes.length}`);
  for (const ep of routes) {
    const client = await connectCarrierWebSocket({
      url: ep.ws_url,
      localRealm: admitted.realm,
      replica: ep.replica,
      signer: identity.signer,
      expectedPeerRealm: ep.peer_realm,
      expectedPeerPubkey: fromBase64(ep.peer_pubkey),
      verifier: { verify: (pubkey, bytes, sig) => verifyEd25519(sig, bytes, pubkey) },
    });
    try {
      const frontier = await client.advertise();
      console.log(`${ep.product} frontier ${[...frontier].length} ids`);
    } finally {
      client.close();
    }
  }
  console.log("ADMIT_SMOKE OK (read only: nothing authored or sent)");
  return 0;
}

run().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.log(`ADMIT_SMOKE FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
