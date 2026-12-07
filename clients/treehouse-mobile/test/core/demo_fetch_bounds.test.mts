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

const PEER_KEY = `${"A".repeat(43)}=`;
const SPACE = "replica:treehouse:space:AAAAAAAAAAAAAAAA";
const thread = (n: number) => `replica:treehouse:thread:AAAAAAAAAAAAAAA${n}`;
const endpoint = (url: string, extra: Record<string, unknown> = {}) => ({
  name: "n",
  product: "Treehouse.Space",
  replica: SPACE,
  ws_url: url,
  peer_realm: "relay",
  peer_pubkey: PEER_KEY,
  relay_realms: [],
  initial_ops: 0,
  ...extra,
});
/** The first URL is the Space's, every later one a Thread's. */
const manifest = (...urls: string[]) => ({
  mode: "m",
  notice: "",
  manifest_path: "",
  health: { livez: "", readyz: "" },
  participants: {},
  treehouse_routes: [],
  endpoints: urls.map((u, i) => (i === 0 ? endpoint(u) : endpoint(u, { product: "Treehouse.Thread", replica: thread(i) }))),
});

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
});

/** A reply with no body stream (React Native's fetch), and no content-length (a chunked reply), or the one given. */
const native = (body: string, length: string | null = null): FetchLike => async () => ({
  status: 200,
  headers: { get: (name) => (name.toLowerCase() === "content-length" ? length : null) },
  text: async () => body,
  body: null,
});

test("without a body stream, a chunked reply with no length is read and then bounded", async () => {
  const { fetchDemoEndpoints, MAX_MANIFEST_BYTES, MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const own = manifest("wss://demo.example/carrier");
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example", native(JSON.stringify(own))), own);
  const hex = "cd".repeat(32);
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "founder", native(JSON.stringify({ realm: "r", seedHex: hex }))), { realm: "r", seedHex: hex });
  await assert.rejects(fetchDemoEndpoints("https://demo.example", native(JSON.stringify({ ...own, pad: "x".repeat(MAX_MANIFEST_BYTES) }))), /demo_endpoints_fetch_failed:too_large/);
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", native(JSON.stringify({ realm: "r", seedHex: hex, pad: "x".repeat(MAX_SEED_BYTES) }))), /too_large/);
});

test("text read without a stream is bounded in UTF-8 bytes, not UTF-16 code units, whatever length was announced", async () => {
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  // 3,000 two-byte characters: about 6,100 bytes, but only about 3,100 code units, under a small (compressed) length.
  const body = JSON.stringify({ realm: "r", seedHex: "ab".repeat(32), pad: "\u00e9".repeat(3_000) });
  assert.ok(body.length < MAX_SEED_BYTES && Buffer.byteLength(body) > MAX_SEED_BYTES);
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", native(body, "85")), /demo_seed_fetch_failed:founder:too_large/);
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", native(body)), /too_large/);
});

test("the admit reply keeps failing closed on a reply with no length and no stream", async () => {
  const { boundedText } = await import("../../src/demo/admission");
  const reply = { status: 200, headers: { get: () => null }, text: async () => "{}", body: null };
  assert.equal(await boundedText(reply), null);
  assert.equal(await boundedText(reply, 16, true), "{}");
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

test("a manifest with no route the app dials rejects: no endpoints, or only other products", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ endpoints: [] })), /demo_endpoints_fetch_failed:invalid_shape/);
  const township = { ...manifest(), endpoints: [endpoint("wss://demo.example/carrier", { product: "Township.Matter" })] };
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(township)), /demo_endpoints_fetch_failed:invalid_shape/);
  // One Treehouse endpoint among others is enough.
  const mixed = { ...manifest(), endpoints: [...township.endpoints, endpoint("wss://demo.example/carrier")] };
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example", serving(mixed)), mixed);
});

test("an endpoint whose port is out of range or not canonical rejects with invalid_shape", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  for (const url of ["wss://demo.example:70000/carrier", "wss://demo.example:0/c", "wss://demo.example:0443/c", "wss://demo.example:44a/c"])
    await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest(url))), /demo_endpoints_fetch_failed:invalid_shape/, url);
  const edge = manifest("wss://demo.example:65535/carrier", "wss://demo.example:/c");
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example", serving(edge)), edge);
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

test("a manifest whose dialled endpoints the session would refuse, or adopt under the wrong product, rejects", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const url = "wss://demo.example/carrier";
  const reject = (m: unknown, why: string) => assert.rejects(fetchDemoEndpoints("https://demo.example", serving(m)), /demo_endpoints_fetch_failed:invalid_shape/, why);
  // One Thread and no Space: the route set needs exactly one Space.
  await reject({ ...manifest(), endpoints: [endpoint(url, { product: "Treehouse.Thread", replica: thread(1) })] }, "no Space");
  // A Thread replica labelled Treehouse.Space: it would be adopted as a second Space.
  await reject({ ...manifest(), endpoints: [endpoint(url), endpoint(url, { replica: thread(1) })] }, "mislabelled Thread");
  // A Space replica labelled Treehouse.Thread.
  await reject({ ...manifest(), endpoints: [endpoint(url, { product: "Treehouse.Thread" })] }, "mislabelled Space");
  await reject({ ...manifest(), endpoints: [endpoint(url), endpoint(url)] }, "duplicate replica");
  await reject({ ...manifest(), endpoints: [endpoint(url, { peer_pubkey: "pk" })] }, "a peer key that is not 32 bytes");
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example", serving(manifest(url, url))), manifest(url, url));
});

test("a manifest whose mode is not a string rejects before anything is opened", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  for (const mode of [{ toString: null }, 1, null, undefined])
    await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ ...manifest("wss://demo.example/c"), mode })), /demo_endpoints_fetch_failed:invalid_shape/);
});

test("an endpoint URL with a backslash or userinfo rejects, whatever host a parser would read", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  for (const url of ["wss://evil.example\\@demo.example/carrier", "wss://evil.example\\demo.example/c", "wss://user@demo.example/c"])
    await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest(url))), /demo_endpoints_fetch_failed:invalid_shape/, url);
  // Also on an endpoint the app does not dial.
  const other = { ...manifest("wss://demo.example/c"), endpoints: [endpoint("wss://demo.example/c"), endpoint("wss://evil.example\\@demo.example/x", { product: "Township.Matter", replica: "replica:township:x" })] };
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(other)), /invalid_shape/);
});

/** A streamed reply that counts reads and cancellations, and records the request's signal. */
function streamed(status: number, length: string | null) {
  const seen = { reads: 0, cancels: 0, signal: null as AbortSignal | null };
  const fetchImpl: FetchLike = async (_url, init) => {
    seen.signal = init?.signal ?? null;
    return {
      status,
      headers: { get: (name) => (name.toLowerCase() === "content-length" ? length : null) },
      text: async () => "",
      body: {
        getReader: () => ({
          read: async () => {
            seen.reads++;
            return { done: true };
          },
          cancel: async () => {
            seen.cancels++;
          },
        }),
      },
    };
  };
  return { seen, fetchImpl };
}

test("an early rejection releases the body stream and aborts the request", async () => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const large = streamed(200, String(MAX_SEED_BYTES + 1));
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", large.fetchImpl), /too_large/);
  assert.deepEqual([large.seen.reads, large.seen.cancels, large.seen.signal?.aborted], [0, 1, true]);
  const failed = streamed(503, null);
  await assert.rejects(fetchDemoSeed("https://demo.example", "founder", failed.fetchImpl), /demo_seed_fetch_failed:founder:503/);
  assert.deepEqual([failed.seen.reads, failed.seen.cancels, failed.seen.signal?.aborted], [0, 1, true]);
});
