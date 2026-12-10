import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// M1a.7 stage 1: the dev-build pointer to a loopback relay. A script under test/support serves the two routes
// the demo code fetches (/demo-endpoints.json, /demo-seed/<role>) in front of the local BEAM relay fixture, so
// a simulator run can post without touching the public demo relay. References: the manifest's public keys
// (never a seed value), and the relay's own advertised ids.

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(APP, "src");

test("the loopback demo server serves the manifest and seeds the demo code reads, in front of the local relay", async (t) => {
  const { startLoopbackDemo } = await import("../support/loopback_demo");
  const { fetchDemoEndpoints, demoRealmByPubkey } = await import("../../src/demo/manifest");
  const { loadDemoIdentity } = await import("../../src/demo/identities");
  const server = await startLoopbackDemo({ port: 0 });
  t.after(() => server.stop());
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  const manifest = await fetchDemoEndpoints(server.origin);
  assert.equal(manifest.mode, "loopback");
  const products = manifest.endpoints.map((e) => e.product).sort();
  assert.deepEqual(products, ["Treehouse.Space", "Treehouse.Thread"]);
  for (const ep of manifest.endpoints) assert.match(ep.ws_url, /^ws:\/\/127\.0\.0\.1:\d+\/carrier$/);

  // Each served seed yields the key the manifest names (compared by public key, never by seed).
  for (const role of ["steward", "neighbor"] as const) {
    const identity = await loadDemoIdentity(server.origin, role);
    assert.equal(identity.publicKeyBase64, manifest.participants[role]!.pubkey);
    assert.equal(demoRealmByPubkey(manifest)[identity.publicKeyBase64], identity.realm);
  }
  const missing = await fetch(`${server.origin}/demo-seed/observer`);
  assert.equal(missing.status, 404);
  // Row 632: without demo admission the loopback server answers any POST, /demo/admit included, with 405.
  const noAdmit = await fetch(`${server.origin}/demo/admit`, { method: "POST", body: JSON.stringify({ pubkey: Buffer.alloc(32, 3).toString("base64") }) });
  assert.equal(noAdmit.status, 405);

  // The neighbor posts through the app session; the relay (through the server's own peer) holds it.
  const { openAppSession } = await import("../../src/native/app_session");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { nodeSqliteDb } = await import("../support/node_sqlite");
  const root = mkdtempSync(join(tmpdir(), "treehouse-loopback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const neighbor = await loadDemoIdentity(server.origin, "neighbor");
  const routes = manifest.endpoints.map((ep) => ({
    replica: ep.replica,
    product: ep.product as "Treehouse.Space" | "Treehouse.Thread",
    url: ep.ws_url,
    expectedPeerRealm: ep.peer_realm,
    expectedPeerPubkey: ep.peer_pubkey,
  }));
  const opened = await openAppSession(
    {
      local: await openMemoryLocalStore(),
      clock: { now: () => Date.now() },
      openReplicaDb: async (name) => nodeSqliteDb(join(root, name)),
      readLegacyProfiles: async () => null,
      link: { pollMs: 0 },
    },
    { identity: neighbor, routes },
  );
  t.after(() => opened.close());
  const thread = routes.find((r) => r.product === "Treehouse.Thread")!.replica;
  const end = Date.now() + 15_000;
  while (opened.session.read().linkStatus.pill !== "live" || !opened.session.read().timelines[thread]?.canPost) {
    if (Date.now() > end) throw new Error(`not live: ${JSON.stringify(opened.session.read().linkStatus)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const posted = await opened.session.postMessage(thread, "loopback check");
  assert.ok(posted.ok, JSON.stringify(posted));
  const id = posted.value.id;
  while (!(await server.relayIds("thread")).includes(id)) {
    if (Date.now() > end + 15_000) throw new Error("post never reached the loopback relay");
    await new Promise((r) => setTimeout(r, 50));
  }
});

test("the demo origin pointer is loopback only, and is read only inside src/demo", async () => {
  const { DEFAULT_DEMO_WSS_ORIGIN, demoOrigin } = await import("../../src/demo/manifest");
  assert.equal(demoOrigin(undefined), DEFAULT_DEMO_WSS_ORIGIN);
  assert.equal(demoOrigin(""), DEFAULT_DEMO_WSS_ORIGIN);
  assert.equal(demoOrigin("http://127.0.0.1:4100"), "http://127.0.0.1:4100");
  assert.equal(demoOrigin("http://localhost:4100/"), "http://localhost:4100");
  // Never a fallback to the public relay: a pointer that is not loopback is refused outright.
  assert.throws(() => demoOrigin("https://lattice-demo-wss.fly.dev"), /loopback/);
  assert.throws(() => demoOrigin("http://192.168.1.5:4100"), /loopback/);

  const files = (function walk(d: string): string[] {
    return readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : /\.(ts|tsx)$/.test(n) ? [join(d, n)] : []));
  })(SRC);
  const readers = files.filter((f) => readFileSync(f, "utf8").includes("EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN")).map((f) => relative(APP, f));
  assert.deepEqual(readers, ["src/demo/manifest.ts"]);
  // The pointer is read by dot notation, so Metro inlines it (and only into a bundle that requires src/demo).
  assert.match(readFileSync(join(SRC, "demo", "manifest.ts"), "utf8"), /process\.env\.EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN\b/);
  assert.ok(existsSync(join(APP, "test", "support", "loopback_demo_server.mts")), "the runnable server script exists");
});

test("a join request's key in admit can dial the loopback relay with its default realm, and an absent key is refused", { timeout: 120_000 }, async (t) => {
  const { startLoopbackDemo } = await import("../support/loopback_demo");
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const { decodeTreehouseJoinRequest, encodeTreehouseJoinRequest } = await import("@treetopdevs/lattice-client");
  const { defaultJoinerRealm } = await import("../../src/session/ceremony/offer_routes");
  const { testIdentity } = await import("../support/group_fixture");
  const { connectAs } = await import("../support/local_relay");
  const joiner = testIdentity("ignored");
  const absent = testIdentity("absent");
  const request = encodeTreehouseJoinRequest({ publicKey: joiner.pubkey });
  const pubkey = decodeTreehouseJoinRequest(request).publicKey;
  const realm = defaultJoinerRealm(pubkey);
  const server = await startLoopbackDemo({ port: 0, admit: [{ realm, pubkey }], observer: true });
  t.after(() => server.stop());
  const manifest = await fetchDemoEndpoints(server.origin);
  const space = manifest.endpoints.find((e) => e.product === "Treehouse.Space")!;
  const route = { replica: space.replica, url: space.ws_url, expectedPeerRealm: space.peer_realm, expectedPeerPubkey: space.peer_pubkey };
  const client = await connectAs({ ...joiner, realm }, route);
  try {
    assert.ok([...(await client.advertise())].length > 0, "the admitted key completes the hello and sees the seeded Space");
  } finally {
    client.close();
  }
  await assert.rejects(async () => {
    // The admitted realm with a key the manifest does not name: the relay checks the key, not only the realm.
    const refused = await connectAs({ ...absent, realm }, route);
    try {
      await refused.advertise();
    } finally {
      refused.close();
    }
  }, "a key absent from the manifest is refused");
  // The observer is admitted too, and judges the log over its own pull.
  const seen = await server.observe(pubkey);
  assert.equal(seen.honoredInvitations, 0);
  assert.ok(seen.spaceFrames.length > 0);
});

test("the loopback demo server forwards POST /demo/admit, and answers 405 without demo admission", { timeout: 180_000 }, async (t) => {
  // The 405 half runs in the first test of this file, over its relay without demo admission.
  const { startLoopbackDemo } = await import("../support/loopback_demo");
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const { demoTransportRealm, requestDemoAdmission } = await import("../../src/demo/admission");
  const { testIdentity } = await import("../support/group_fixture");
  const { connectAs } = await import("../support/local_relay");
  const server = await startLoopbackDemo({ port: 0, demoAdmission: true });
  t.after(() => server.stop());
  const manifest = await fetchDemoEndpoints(server.origin);
  assert.match(manifest.notice, /anyone on this machine can admit a key/);
  const key = testIdentity("ignored");
  const realm = demoTransportRealm(key.pubkey);
  const admitted = await requestDemoAdmission(server.origin, key.pubkey);
  assert.ok(admitted.ok, JSON.stringify(admitted));
  assert.equal(admitted.realm, realm);
  assert.equal(admitted.budgetLeftBytes, 32 * 1024);
  // A body over 256 bytes is refused before it reaches the relay; a malformed one passes the relay's 400 through.
  const big = await fetch(`${server.origin}/demo/admit`, { method: "POST", body: "x".repeat(300) });
  assert.equal(big.status, 413);
  const malformed = await fetch(`${server.origin}/demo/admit`, { method: "POST", body: "{}" });
  assert.equal(malformed.status, 400);
  // React Native's fetch has no body stream, so the app reads a reply only when its length is announced (agy
  // confirming review): every forwarded reply, the 413 included, says how long it is.
  for (const reply of [big, malformed]) assert.equal(reply.headers.get("content-length"), String((await reply.text()).length));
  const streamless = (async (url: string, init?: unknown) => {
    const res = await fetch(url, init as RequestInit);
    return { ok: res.ok, status: res.status, headers: res.headers, body: null, text: () => res.text() };
  }) as unknown as Parameters<typeof requestDemoAdmission>[2];
  const second = testIdentity("streamless");
  const viaNative = await requestDemoAdmission(server.origin, second.pubkey, streamless);
  assert.ok(viaNative.ok, JSON.stringify(viaNative));
  const space = manifest.endpoints.find((e) => e.product === "Treehouse.Space")!;
  const client = await connectAs(
    { ...key, realm },
    { replica: space.replica, url: space.ws_url, expectedPeerRealm: space.peer_realm, expectedPeerPubkey: space.peer_pubkey },
  );
  try {
    assert.ok([...(await client.advertise())].length > 0, "the admitted key reads the Space");
  } finally {
    client.close();
  }
});

test("the loopback server serves steward and neighbor, answers 404 for founder, and its steward is not the Space root", async (t) => {
  const { startLoopbackDemo } = await import("../support/loopback_demo");
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const { loadDemoIdentity } = await import("../../src/demo/identities");
  const server = await startLoopbackDemo({ port: 0, observer: true });
  t.after(() => server.stop());
  const manifest = await fetchDemoEndpoints(server.origin);
  for (const role of ["steward", "neighbor"] as const) {
    const identity = await loadDemoIdentity(server.origin, role);
    assert.equal(identity.publicKeyBase64, manifest.participants[role]!.pubkey, role);
  }
  assert.equal((await fetch(`${server.origin}/demo-seed/founder`)).status, 404);
  // The root is listed so clients can label its ops, and its seed is not served.
  assert.equal((await fetch(`${server.origin}/demo-seed/root`)).status, 404);
  // The Space's genesis author is the unpublished root, not the published steward.
  const steward = manifest.participants["steward"]!.pubkey;
  const seen = await server.observe(steward);
  assert.ok(seen.spaceFrames.length > 0);
  assert.notEqual(seen.spaceFrames[0]!.author, steward);
  assert.notEqual(seen.spaceFrames[0]!.author, manifest.participants["neighbor"]!.pubkey);
  assert.equal(seen.spaceFrames[0]!.author, manifest.participants["root"]!.pubkey);
});
