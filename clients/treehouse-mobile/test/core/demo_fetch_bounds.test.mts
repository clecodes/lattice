import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchLike, FetchReply } from "../../src/demo/admission";

// Plan 693 step 4: the public-demo manifest and seed fetches are bounded (timeout, size, shape). A fake fetch
// stands in for the relay; nothing here reads source text.

const reply = (body: string, status = 200, extra: Record<string, string> = {}): FetchReply => {
  const headers: Record<string, string> = { "content-length": String(Buffer.byteLength(body)), ...extra };
  return { status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, text: async () => body, body: null };
};
const serving = (body: unknown, status = 200): FetchLike => async () => reply(typeof body === "string" ? body : JSON.stringify(body), status);

const endpoint = (url: string, extra: Record<string, unknown> = {}) => ({
  name: "n",
  product: "Treehouse.Space",
  replica: "replica:treehouse:space:AAAAAAAAAAAAAAAA",
  ws_url: url,
  peer_realm: "relay",
  peer_pubkey: "pk",
  relay_realms: [],
  initial_ops: 0,
  ...extra,
});
const manifest = (...urls: string[]) => ({ mode: "m", notice: "", manifest_path: "", health: { livez: "", readyz: "" }, participants: {}, treehouse_routes: [], endpoints: urls.map((u) => endpoint(u)) });

test("a manifest reply that never resolves rejects after the timeout", async (t) => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hang: FetchLike = () => new Promise<FetchReply>(() => undefined);
  const pending = fetchDemoEndpoints("https://demo.example", hang);
  const settled = assert.rejects(pending, /^Error: demo_endpoints_fetch_failed:timeout$/);
  t.mock.timers.tick(10_000);
  await settled;
});

test("a seed reply that never resolves rejects after the timeout", async (t) => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = fetchDemoSeed("https://demo.example", "founder", () => new Promise<FetchReply>(() => undefined));
  const settled = assert.rejects(pending, /^Error: demo_seed_fetch_failed:founder:timeout$/);
  t.mock.timers.tick(10_000);
  await settled;
});

test("an oversized manifest or seed body rejects", async () => {
  const { fetchDemoEndpoints, MAX_MANIFEST_BYTES, MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const big = JSON.stringify({ endpoints: [], pad: "x".repeat(MAX_MANIFEST_BYTES) });
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(big)), /demo_endpoints_fetch_failed:too_large/);
  const bigSeed = JSON.stringify({ realm: "r", seedHex: "a".repeat(64), pad: "x".repeat(MAX_SEED_BYTES) });
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", serving(bigSeed)), /demo_seed_fetch_failed:founder:too_large/);
  // No announced length is never read (fail closed).
  const noLength: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => "{}", body: null });
  await assert.rejects(fetchDemoEndpoints("https://demo.example", noLength), /too_large/);
});

test("non-2xx, non-JSON and wrong-shaped manifest replies reject with their reason", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({}, 503)), /demo_endpoints_fetch_failed:503/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving("not json")), /demo_endpoints_fetch_failed:invalid_json/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ nothing: true })), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ endpoints: [endpoint("wss://demo.example/c", { peer_pubkey: 7 })] })), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ endpoints: ["x"] })), /invalid_shape/);
  const failing: FetchLike = async () => {
    throw new TypeError("Network request failed");
  };
  await assert.rejects(fetchDemoEndpoints("https://demo.example", failing), /demo_endpoints_fetch_failed:network/);
});

test("an endpoint whose ws_url is on another host or another scheme rejects", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest("wss://evil.example/carrier"))), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest("ws://demo.example/carrier"))), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest("wss://demo.example/ok", "wss://evil.example/x"))), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("http://localhost:4177", serving(manifest("ws://example.test/carrier"))), /invalid_shape/);
});

test("a valid manifest is accepted when its relay port differs, and on the loopback aliases", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const own = manifest("wss://demo.example:8443/carrier", "wss://DEMO.example/carrier");
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example", serving(own)), own);
  const loopback = manifest("ws://127.0.0.1:4010/carrier");
  assert.deepEqual(await fetchDemoEndpoints("http://localhost:4177", serving(loopback)), loopback);
});

test("a seed reply needs a string realm and a 64-character hex seed", async () => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const hex = "ab".repeat(32);
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "founder", serving({ realm: "r", seedHex: hex })), { realm: "r", seedHex: hex });
  for (const bad of [{ realm: "r" }, { realm: 1, seedHex: hex }, { realm: "r", seedHex: "abc" }, { realm: "r", seedHex: "zz".repeat(32) }, null, []]) {
    await assert.rejects(fetchDemoSeed("https://demo.example", "founder", serving(bad as never)), /demo_seed_fetch_failed:founder:invalid_shape/);
  }
});
