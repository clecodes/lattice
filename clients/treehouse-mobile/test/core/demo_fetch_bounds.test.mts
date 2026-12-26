import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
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
  const pending = fetchDemoSeed("https://demo.example", "steward", () => new Promise<FetchReply>(() => undefined));
  const settled = assert.rejects(pending, /^Error: demo_seed_fetch_failed:steward:timeout$/);
  t.mock.timers.tick(10_000);
  await settled;
});

test("an oversized manifest or seed body rejects", async () => {
  const { fetchDemoEndpoints, MAX_MANIFEST_BYTES, MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const big = JSON.stringify({ endpoints: [], pad: "x".repeat(MAX_MANIFEST_BYTES) });
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(big)), /demo_endpoints_fetch_failed:too_large/);
  const bigSeed = JSON.stringify({ realm: "r", seedHex: "a".repeat(64), pad: "x".repeat(MAX_SEED_BYTES) });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", serving(bigSeed)), /demo_seed_fetch_failed:steward:too_large/);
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
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "steward", native(JSON.stringify({ realm: "r", seedHex: hex }))), { realm: "r", seedHex: hex });
  await assert.rejects(fetchDemoEndpoints("https://demo.example", native(JSON.stringify({ ...own, pad: "x".repeat(MAX_MANIFEST_BYTES) }))), /demo_endpoints_fetch_failed:too_large/);
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", native(JSON.stringify({ realm: "r", seedHex: hex, pad: "x".repeat(MAX_SEED_BYTES) }))), /too_large/);
});

test("text read without a stream is bounded in UTF-8 bytes, not UTF-16 code units, whatever length was announced", async () => {
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  // 3,000 two-byte characters: about 6,100 bytes, but only about 3,100 code units, under a small (compressed) length.
  const body = JSON.stringify({ realm: "r", seedHex: "ab".repeat(32), pad: "\u00e9".repeat(3_000) });
  assert.ok(body.length < MAX_SEED_BYTES && Buffer.byteLength(body) > MAX_SEED_BYTES);
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", native(body, "85")), /demo_seed_fetch_failed:steward:too_large/);
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", native(body)), /too_large/);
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
  // Each otherwise valid (manifest()), so only the named field rejects it.
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ ...manifest(), endpoints: [endpoint("wss://demo.example/c", { peer_pubkey: 7 })] })), /invalid_shape/);
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving({ ...manifest(), endpoints: ["x"] })), /invalid_shape/);
  const failing: FetchLike = async () => {
    throw new TypeError("Network request failed");
  };
  await assert.rejects(fetchDemoEndpoints("https://demo.example", failing), /demo_endpoints_fetch_failed:network/);
});

test("a manifest with no route the app dials rejects: no endpoints, or only other products", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  // Otherwise valid (a string mode and every other field): only the empty endpoint list rejects it.
  await assert.rejects(fetchDemoEndpoints("https://demo.example", serving(manifest())), /demo_endpoints_fetch_failed:invalid_shape/);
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

test("an HTTP-served manifest accepts ws and wss routes, an HTTPS one still needs wss", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const secure = manifest("wss://localhost:8443/carrier");
  assert.deepEqual(await fetchDemoEndpoints("http://localhost:4177", serving(secure)), secure);
  const plain = manifest("ws://localhost:8443/carrier");
  assert.deepEqual(await fetchDemoEndpoints("http://localhost:4177", serving(plain)), plain);
  await assert.rejects(fetchDemoEndpoints("https://localhost:4177", serving(plain)), /demo_endpoints_fetch_failed:invalid_shape/);
});

test("a seed reply needs a string realm and a 64-character hex seed", async () => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const hex = "ab".repeat(32);
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "steward", serving({ realm: "r", seedHex: hex })), { realm: "r", seedHex: hex });
  for (const bad of [{ realm: "r" }, { realm: 1, seedHex: hex }, { realm: "r", seedHex: "abc" }, { realm: "r", seedHex: "zz".repeat(32) }, null, []]) {
    await assert.rejects(fetchDemoSeed("https://demo.example", "steward", serving(bad as never)), /demo_seed_fetch_failed:steward:invalid_shape/);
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
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", large.fetchImpl), /too_large/);
  assert.deepEqual([large.seen.reads, large.seen.cancels, large.seen.signal?.aborted], [0, 1, true]);
  const failed = streamed(503, null);
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", failed.fetchImpl), /demo_seed_fetch_failed:steward:503/);
  assert.deepEqual([failed.seen.reads, failed.seen.cancels, failed.seen.signal?.aborted], [0, 1, true]);
});

test("an @ after the authority (in the path or query) is accepted", async () => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  for (const url of ["wss://demo.example/carrier?label=ops@example", "wss://demo.example/a@b/carrier"]) {
    const own = manifest(url);
    assert.deepEqual(await fetchDemoEndpoints("https://demo.example", serving(own)), own, url);
  }
});

test("a seed with surrounding whitespace is accepted, as the identity loader trims it", async () => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const hex = "ab".repeat(32);
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "steward", serving({ realm: "r", seedHex: ` ${hex}\n` })), { realm: "r", seedHex: hex });
});

test("a streamed seed reply with no length one byte over the seed bound rejects as too_large", async () => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const hex = "ab".repeat(32);
  const head = JSON.stringify({ realm: "r", seedHex: hex, pad: "" });
  const body = JSON.stringify({ realm: "r", seedHex: hex, pad: "x".repeat(MAX_SEED_BYTES + 1 - Buffer.byteLength(head)) });
  assert.equal(Buffer.byteLength(body), MAX_SEED_BYTES + 1);
  const bytes = new Uint8Array(Buffer.from(body));
  let sent = false;
  const fetchImpl: FetchLike = async () => ({
    status: 200,
    headers: { get: () => null },
    text: async () => body,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: bytes };
        },
        cancel: async () => undefined,
      }),
    },
  });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward", fetchImpl), /demo_seed_fetch_failed:steward:too_large/);
});

// Row 674: every demo reply is bounded in UTF-8 bytes (this reverses plan 693, which kept UTF-16 for the admit reply).
test("an admit or claim reply over 16,384 UTF-8 bytes is not parsed, however few code units it has", async (t) => {
  const { boundedText, requestDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const MAX_REPLY_BYTES = 16_384; // admission.ts's admit reply bound
  const key = Buffer.alloc(32, 0x21).toString("base64");
  const text = JSON.stringify({ scaffolding: "demo", realm: demoTransportRealm(key), note: "\u00e9".repeat(10_000) });
  assert.ok(text.length <= MAX_REPLY_BYTES && Buffer.byteLength(text) > MAX_REPLY_BYTES);
  const res: FetchReply = { status: 200, headers: { get: (n) => (n.toLowerCase() === "content-length" ? "900" : null) }, text: async () => text, body: null };
  assert.equal(await boundedText(res), null);
  const { requestDemoSlotClaim } = await import("../../src/demo/slots");
  const parse = t.mock.method(JSON, "parse");
  assert.deepEqual(await requestDemoAdmission("https://demo.example", key, async () => res), { ok: false, reason: "no_demo_access", status: 200 });
  assert.deepEqual(await requestDemoSlotClaim("https://demo.example", { replica: "replica:treehouse:space:x" } as never, async () => res), { ok: false, reason: "no_slots", maybeClaimed: true });
  assert.equal(parse.mock.callCount(), 0, "an over-bound reply is never parsed");
});

/** Whether `p` settles within a number of event-loop turns (no timer runs: the tests that use it mock setTimeout). */
async function settles<T>(p: Promise<T>, turns = 50): Promise<{ value?: T; error?: unknown } | null> {
  let out: { value?: T; error?: unknown } | null = null;
  p.then(
    (value) => (out = { value }),
    (error) => (out = { error }),
  );
  for (let i = 0; i < turns && out === null; i++) await new Promise((r) => setImmediate(r));
  return out;
}

/** A streamed reply whose cancel() never settles (a cloned body whose other branch is unread), of `chunk` bytes. */
function stuckCancel(status: number, length: string | null, chunk = 0): FetchLike {
  let sent = false;
  return async () => ({
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-length" ? length : null) },
    text: async () => "",
    body: {
      getReader: () => ({
        read: async () => {
          if (sent || chunk === 0) return { done: true };
          sent = true;
          return { done: false, value: new Uint8Array(chunk).fill(0x20) };
        },
        cancel: () => new Promise<void>(() => undefined),
      }),
    },
  });
}

test("a stream whose cancel never settles still reports its HTTP status or too_large at once, not a timeout", async (t) => {
  const { fetchDemoEndpoints, MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failed = await settles(fetchDemoEndpoints("https://demo.example", stuckCancel(503, null)));
  assert.match(String((failed?.error as Error | undefined)?.message), /^demo_endpoints_fetch_failed:503$/);
  const announced = await settles(fetchDemoSeed("https://demo.example", "steward", stuckCancel(200, String(MAX_SEED_BYTES + 1))));
  assert.match(String((announced?.error as Error | undefined)?.message), /^demo_seed_fetch_failed:steward:too_large$/);
  const streamedOver = await settles(fetchDemoSeed("https://demo.example", "steward", stuckCancel(200, null, MAX_SEED_BYTES + 1)));
  assert.match(String((streamedOver?.error as Error | undefined)?.message), /^demo_seed_fetch_failed:steward:too_large$/);
});

test("a steward seed that is not served is an error: the retired founder seed is never requested", async (t) => {
  const { createServer } = await import("node:http");
  const { randomBytes } = await import("node:crypto");
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const { loadDemoIdentity } = await import("../../src/demo/identities");
  // A loopback server of this test's own (never a public host): the two seeds are random and disposable, and only
  // public keys are compared.
  const seeds = { steward: randomBytes(32), founder: randomBytes(32) };
  const publicKey = (seed: Uint8Array) => Buffer.from(ed25519.getPublicKey(seed)).toString("base64");
  let stewardReply: { status: number; body: string } = { status: 404, body: "{}" };
  const requested: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    requested.push(path);
    const send = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
      res.end(body);
    };
    if (path === "/demo-seed/steward") return send(stewardReply.status, stewardReply.body);
    if (path === "/demo-seed/founder") return send(200, JSON.stringify({ realm: "demo-founder", seedHex: seeds.founder.toString("hex") }));
    send(404, "{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const load = async () => (await loadDemoIdentity(origin, "steward")).publicKeyBase64;

  // A valid reply is the steward.
  stewardReply = { status: 200, body: JSON.stringify({ realm: "demo-steward", seedHex: seeds.steward.toString("hex") }) };
  requested.length = 0;
  assert.equal(await load(), publicKey(seeds.steward));
  assert.deepEqual(requested, ["/demo-seed/steward"]);
  // Anything else fails naming the steward seed and the reason, although this host would serve a founder seed.
  for (const [reply, reason] of [
    [{ status: 404, body: "{}" }, "404"],
    [{ status: 200, body: "<html>app shell</html>" }, "invalid_json"],
    [{ status: 503, body: "{}" }, "503"],
    [{ status: 200, body: JSON.stringify({ realm: "demo-steward", seedHex: "not hex" }) }, "invalid_shape"],
    [{ status: 200, body: JSON.stringify({ pad: "x".repeat(8_192) }) }, "too_large"],
  ] as const) {
    stewardReply = reply;
    requested.length = 0;
    await assert.rejects(load(), new RegExp(`^Error: demo_seed_fetch_failed:steward:${reason}$`));
    assert.deepEqual(requested, ["/demo-seed/steward"], reason);
  }
});

// Row 732: with no injected fetch, the manifest and seed downloads go through XMLHttpRequest, which reports progress, so
// an over-cap body is cut off while it arrives. This fake dispatches as React Native does: abort() fires the DONE state
// change and `abort` inline. In text mode it loses data as React Native's Android does (an undecodable chunk adds no
// text and `loaded` stays where it was); as an arraybuffer it hands over every byte and counts them.
interface Script {
  status?: number;
  length?: string;
  chunks?: (string | Uint8Array)[];
  quiet?: boolean;
  fail?: boolean;
  hang?: boolean;
  encoding?: string;
}

// Captured once: a test may install several fakes, and each restore must give back the real globals.
const realGlobals = globalThis as { XMLHttpRequest?: unknown; fetch: unknown };
const real = { xhr: realGlobals.XMLHttpRequest, fetch: realGlobals.fetch };

function fakeXhr(t: import("node:test").TestContext, script: Script) {
  const seen = { aborts: 0, delivered: 0, bodyReads: 0, url: "", headers: {} as Record<string, string> };
  class Xhr {
    readyState = 0;
    status = 0;
    responseType = "";
    onreadystatechange: (() => void) | null = null;
    onprogress: ((event: { loaded: number }) => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    private parts: Buffer[] = [];
    private aborted = false;
    get responseText() {
      seen.bodyReads++;
      assert.equal(this.responseType, "");
      return this.parts.map((p) => (isUtf8(p) ? p.toString("utf8") : "")).join("");
    }
    get response() {
      seen.bodyReads++;
      return this.responseType === "arraybuffer" && this.readyState === 4 ? new Uint8Array(Buffer.concat(this.parts)).buffer : null;
    }
    open(_method: string, url: string) {
      seen.url = url;
      this.readyState = 1;
    }
    setRequestHeader(name: string, value: string) {
      seen.headers[name.toLowerCase()] = value;
    }
    getResponseHeader(name: string) {
      if (name.toLowerCase() === "content-encoding") return script.encoding ?? null;
      return name.toLowerCase() === "content-length" ? (script.length ?? null) : null;
    }
    private state(next: number) {
      this.readyState = next;
      this.onreadystatechange?.();
    }
    send() {
      if (script.hang) return;
      setImmediate(() => {
        if (this.aborted) return;
        if (script.fail) {
          this.state(4);
          this.onerror?.();
          return;
        }
        this.status = script.status ?? 200;
        this.state(2);
        let loaded = 0;
        for (const chunk of script.chunks ?? []) {
          if (this.aborted) return;
          seen.delivered++;
          this.parts.push(Buffer.from(chunk));
          loaded += this.parts.at(-1)!.length;
          if (script.quiet) continue;
          this.state(3);
          this.onprogress?.({ loaded: this.responseType === "arraybuffer" ? loaded : 0 });
        }
        if (this.aborted) return;
        this.state(4);
        this.onload?.();
      });
    }
    abort() {
      seen.aborts++;
      if (this.aborted || this.readyState === 4) return;
      this.aborted = true;
      this.state(4);
      this.onabort?.();
    }
  }
  realGlobals.XMLHttpRequest = Xhr;
  realGlobals.fetch = async () => assert.fail("fetch must not be used where XMLHttpRequest exists");
  t.after(() => {
    realGlobals.XMLHttpRequest = real.xhr;
    realGlobals.fetch = real.fetch;
  });
  return seen;
}

const seedHex = "ab".repeat(32);

test("an over-cap download with no length is aborted at the first progress event past the cap", async (t) => {
  const { fetchDemoEndpoints, MAX_MANIFEST_BYTES, MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  for (const unit of ["x", "\u00e9"]) {
      // Each chunk is just over half the cap in bytes, so the second one passes it.
      const half = (max: number) => unit.repeat(Math.floor(max / 2 / Buffer.byteLength(unit)) + 1);
    let seen = fakeXhr(t, { chunks: Array(8).fill(half(MAX_MANIFEST_BYTES)) });
      await assert.rejects(fetchDemoEndpoints("https://demo.example"), /demo_endpoints_fetch_failed:too_large/);
    assert.deepEqual([seen.delivered, seen.aborts], [2, 1], `manifest ${unit}`);
    seen = fakeXhr(t, { chunks: Array(8).fill(half(MAX_SEED_BYTES)) });
      await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
    assert.deepEqual([seen.delivered, seen.aborts], [2, 1], `seed ${unit}`);
  }
});

test("bytes that do not decode still count against the cap, and within it are refused", async (t) => {
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const body = JSON.stringify({ realm: "r", seedHex });
  fakeXhr(t, { chunks: [body, new Uint8Array(MAX_SEED_BYTES + 1).fill(0xff)] });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
  fakeXhr(t, { chunks: [body, new Uint8Array(8).fill(0xff)] });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:invalid_json/);
});

test("a download within the cap is read through XMLHttpRequest, sending no request header of its own", async (t) => {
  const { fetchDemoEndpoints } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const own = manifest("wss://demo.example/carrier");
  const body = JSON.stringify(own);
  let seen = fakeXhr(t, { chunks: [body.slice(0, 20), body.slice(20)] });
  assert.deepEqual(await fetchDemoEndpoints("https://demo.example"), own);
  // No request header: a header would make a browser preflight the GET.
  assert.equal(seen.url, "https://demo.example/demo-endpoints.json");
  assert.deepEqual(seen.headers, {});
  seen = fakeXhr(t, { chunks: [JSON.stringify({ realm: "r", seedHex })] });
  assert.deepEqual(await fetchDemoSeed("https://demo.example", "steward"), { realm: "r", seedHex });
});

test("the finished XMLHttpRequest text is still bounded in UTF-8 bytes", async (t) => {
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const body = JSON.stringify({ realm: "r", seedHex, pad: "\u00e9".repeat(3_000) });
  assert.ok(body.length < MAX_SEED_BYTES && Buffer.byteLength(body) > MAX_SEED_BYTES);
  fakeXhr(t, { chunks: [body], quiet: true });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
});

test("a non-2xx status or an announced over-cap length aborts before the body is read", async (t) => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  let seen = fakeXhr(t, { status: 503, chunks: ["x"] });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:503/);
  assert.deepEqual([seen.delivered, seen.bodyReads, seen.aborts], [0, 0, 1]);
  seen = fakeXhr(t, { length: String(MAX_SEED_BYTES + 1), chunks: ["x"] });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
  assert.deepEqual([seen.delivered, seen.bodyReads, seen.aborts], [0, 0, 1]);
});

test("an XMLHttpRequest error is a network failure, and the timeout aborts the request", async (t) => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  fakeXhr(t, { fail: true });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:network/);
  const seen = fakeXhr(t, { hang: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settled = assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:timeout/);
  t.mock.timers.tick(10_000);
  await settled;
  assert.equal(seen.aborts, 1);
});

/** Run as React Native for one test: its `navigator.product` is what tells it from a browser. */
function onReactNative(t: import("node:test").TestContext) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { product: "ReactNative" }, configurable: true });
  t.after(() => void (before ? Object.defineProperty(globalThis, "navigator", before) : delete (globalThis as { navigator?: unknown }).navigator));
}

test("on a phone a download asks for no compression and no cache", async (t) => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  onReactNative(t);
  for (const encoding of [undefined, "identity"]) {
    const seen = fakeXhr(t, { chunks: [JSON.stringify({ realm: "r", seedHex })], ...(encoding ? { encoding } : {}) });
    await fetchDemoSeed("https://demo.example", "steward");
    assert.deepEqual(seen.headers, { "accept-encoding": "identity", "cache-control": "no-cache" });
  }
});

test("on a phone a compressed reply is aborted at the headers", async (t) => {
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  onReactNative(t);
  for (const encoding of ["gzip", "br", "deflate"]) {
    // Few bytes on the wire: progress never passes the cap.
    const seen = fakeXhr(t, { encoding, chunks: ["x"] });
    await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
    assert.deepEqual([seen.delivered, seen.bodyReads, seen.aborts], [0, 0, 1], encoding);
  }
});

test("the finished bytes are bounded before a byte-order mark is dropped", async (t) => {
  const { MAX_SEED_BYTES } = await import("../../src/demo/manifest");
  const { fetchDemoSeed } = await import("../../src/demo/identities");
  const body = JSON.stringify({ realm: "r", seedHex });
  fakeXhr(t, { chunks: ["\uFEFF" + body + " ".repeat(MAX_SEED_BYTES - body.length)], quiet: true });
  await assert.rejects(fetchDemoSeed("https://demo.example", "steward"), /demo_seed_fetch_failed:steward:too_large/);
});
