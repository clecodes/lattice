import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Row 632 (demo scaffolding): the phone side of the demo relay's open admission, without a BEAM relay. The
// references are the relay's own literals (demo_admission_test.exs's realm_for vector, the admit endpoint's
// status codes in demo_admission.ex), a node:http stub for each reply, and a manual clock.

const APP = join(dirname(fileURLToPath(import.meta.url)), "../..");

const keyOf = (byte: number) => Buffer.alloc(32, byte).toString("base64");

test("demoTransportRealm equals the relay's realm_for literal", async () => {
  const { demoTransportRealm } = await import("../../src/demo/admission");
  const { sessionRouteValidators } = await import("../../src/session/route_validators");
  // apps/lattice_carrier_server/test/demo_admission_test.exs: realm_for(<<1::256 repeated>>).
  assert.equal(demoTransportRealm(keyOf(0x01)), "demo-key-AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE");
  // 0xfb bytes hit '+' and '/' in std base64: the realm is url-safe with no padding.
  const std = keyOf(0xfb);
  assert.match(std, /[+/=]/);
  const realm = demoTransportRealm(std);
  assert.equal(realm.length, 52);
  assert.doesNotMatch(realm, /[+/=]/);
  assert.equal(realm, `demo-key-${Buffer.alloc(32, 0xfb).toString("base64url")}`);
  // The session's own route validators accept it as a transport realm.
  assert.equal(sessionRouteValidators().validateLocalRealm(realm), realm);
  assert.throws(() => demoTransportRealm("not a key"), /invalid_public_key/);
});

type Reply = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function stub(reply: Reply): Promise<{ origin: string; bodies: string[]; close(): Promise<void> }> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(body);
      reply(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

test("requestDemoAdmission reads 200 and treats 404, 405 and non-JSON as no demo access", async (t) => {
  const { requestDemoAdmission, demoTransportRealm, DEMO_ADMIT_PATH } = await import("../../src/demo/admission");
  const key = keyOf(0x07);
  const realm = demoTransportRealm(key);
  const cases: [string, Reply, Record<string, unknown>][] = [
    ["200 good", json(200, { realm, expires_in_s: 86_400, budget_left_bytes: 32_768, scaffolding: "demo" }), { ok: true, realm, budgetLeftBytes: 32_768, expiresInS: 86_400 }],
    ["200 no share named", json(200, { realm, expires_in_s: 60, scaffolding: "demo" }), { ok: true, realm, budgetLeftBytes: null, expiresInS: 60 }],
    ["200 another realm", json(200, { realm: demoTransportRealm(keyOf(0x08)), expires_in_s: 1, budget_left_bytes: 1, scaffolding: "demo" }), { ok: false, reason: "realm_mismatch", status: 200 }],
    ["404", json(404, { error: "not_found" }), { ok: false, reason: "no_demo_access", status: 404 }],
    ["405", (_q, res) => (res.writeHead(405, { allow: "POST" }), res.end()), { ok: false, reason: "no_demo_access", status: 405 }],
    ["200 html", (_q, res) => (res.writeHead(200, { "content-type": "text/html" }), res.end("<html>app</html>")), { ok: false, reason: "no_demo_access", status: 200 }],
    ["503 full", json(503, { error: "full" }), { ok: false, reason: "full", status: 503 }],
    ["502 html", (_q, res) => (res.writeHead(502, { "content-type": "text/html" }), res.end("<h1>bad gateway</h1>")), { ok: false, reason: "unreachable", status: 502 }],
    ["429", json(429, { error: "rate_limited" }, { "retry-after": "7" }), { ok: false, reason: "rate_limited", status: 429, retryAfterS: 7 }],
    ["409 key_in_use", json(409, { error: "key_in_use" }), { ok: false, reason: "key_in_use", status: 409 }],
    ["409 other", json(409, { error: "conflict" }), { ok: false, reason: "refused", status: 409 }],
    ["400", json(400, { error: "malformed" }), { ok: false, reason: "refused", status: 400 }],
  ];
  for (const [name, reply, expected] of cases) {
    const server = await stub((req, res, body) => {
      if (req.method !== "POST" || req.url !== DEMO_ADMIT_PATH) return json(400, { error: "wrong request" })(req, res, body);
      reply(req, res, body);
    });
    t.after(() => server.close());
    assert.deepEqual(await requestDemoAdmission(server.origin, key), expected, name);
    // The body is exactly the server's shape: one std base64 public key.
    assert.deepEqual(JSON.parse(server.bodies[0]!), { pubkey: key }, name);
    await server.close();
  }
  // A closed port.
  const gone = await stub(json(200, {}));
  await gone.close();
  assert.deepEqual(await requestDemoAdmission(gone.origin, key), { ok: false, reason: "unreachable" });
});

function countingFetch(replies: { status: number; body: unknown; headers?: Record<string, string> }[]) {
  const calls: string[] = [];
  let release: (() => void) | null = null;
  const fetchImpl = async (url: string) => {
    calls.push(url);
    await new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 5);
    });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    const text = JSON.stringify(reply.body);
    // React Native's fetch has no body stream; the length header is what bounds the read (review round 2).
    const headers: Record<string, string> = { "content-length": String(Buffer.byteLength(text)), ...reply.headers };
    return {
      status: reply.status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => text,
    };
  };
  return { fetchImpl, calls, release: () => release?.() };
}

type FakeReply = { status: number; headers?: Record<string, string>; chunks?: number; text?: string };

/** A fetch reply that records what was read: a body stream of `chunks` 8 KiB chunks, or only text(). */
function fakeReply(reply: FakeReply) {
  const seen = { reads: 0, cancelled: false, textCalls: 0 };
  const headers = reply.headers ?? {};
  const res = {
    status: reply.status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    async text() {
      seen.textCalls++;
      return reply.text ?? "";
    },
    ...(reply.chunks === undefined
      ? {}
      : {
          body: {
            getReader: () => ({
              async read() {
                if (seen.reads >= reply.chunks!) return { done: true, value: undefined };
                seen.reads++;
                return { done: false, value: new Uint8Array(8_192).fill(0x3c) };
              },
              async cancel() {
                seen.cancelled = true;
              },
            }),
          },
        }),
  };
  return { fetchImpl: async () => res, seen };
}

test("admission replies are read only as far as a small bound, and a status that needs no body is never read", async () => {
  const { requestDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x10);
  // 100 MiB of HTML with a 404: the body is never read.
  const notFound = fakeReply({ status: 404, chunks: 12_800 });
  assert.deepEqual(await requestDemoAdmission("http://127.0.0.1:1", key, notFound.fetchImpl as never), { ok: false, reason: "no_demo_access", status: 404 });
  assert.equal(notFound.seen.reads, 0);
  assert.equal(notFound.seen.textCalls, 0);
  // 100 MiB with a 200 over a body stream: reading stops past the bound and the stream is cancelled.
  const huge = fakeReply({ status: 200, chunks: 12_800 });
  assert.deepEqual(await requestDemoAdmission("http://127.0.0.1:1", key, huge.fetchImpl as never), { ok: false, reason: "no_demo_access", status: 200 });
  assert.ok(huge.seen.reads <= 3, `read ${huge.seen.reads} chunks`);
  assert.ok(huge.seen.cancelled);
  // No body stream (React Native): a length over the bound, or no length at all, is never read (fail closed).
  for (const headers of [{ "content-length": String(100 * 1_048_576) }, {}] as Record<string, string>[]) {
    const noStream = fakeReply({ status: 200, headers, text: "x" });
    assert.deepEqual(await requestDemoAdmission("http://127.0.0.1:1", key, noStream.fetchImpl as never), { ok: false, reason: "no_demo_access", status: 200 });
    assert.equal(noStream.seen.textCalls, 0, JSON.stringify(headers));
  }
  // A 5xx with no length is unreachable, not full, and is not read either.
  const gateway = fakeReply({ status: 502, text: '{"error":"full"}' });
  assert.deepEqual(await requestDemoAdmission("http://127.0.0.1:1", key, gateway.fetchImpl as never), { ok: false, reason: "unreachable", status: 502 });
  assert.equal(gateway.seen.textCalls, 0);
  // A small reply with its length is read as before.
  const body = JSON.stringify({ realm: demoTransportRealm(key), expires_in_s: 60, budget_left_bytes: 1, scaffolding: "demo" });
  const small = fakeReply({ status: 200, headers: { "content-length": String(body.length) }, text: body });
  assert.ok((await requestDemoAdmission("http://127.0.0.1:1", key, small.fetchImpl as never)).ok);
  // A 1 MiB HTML 404 from a real server is no demo access.
  const server = await stub((_q, res) => (res.writeHead(404, { "content-type": "text/html" }), res.end("<p>".repeat(349_526))));
  try {
    assert.deepEqual(await requestDemoAdmission(server.origin, key), { ok: false, reason: "no_demo_access", status: 404 });
  } finally {
    await server.close();
  }
});

test("a huge retry-after is capped at an hour, and the watch never hands a timer more than 2^31-1 ms", async () => {
  const { requestDemoAdmission, MAX_RETRY_AFTER_S } = await import("../../src/demo/admission");
  const { watchReadmission } = await import("../../src/demo/own_key");
  const key = keyOf(0x11);
  assert.equal(MAX_RETRY_AFTER_S, 3_600);
  const limited = fakeReply({ status: 429, headers: { "retry-after": "2147484" } });
  assert.deepEqual(await requestDemoAdmission("http://127.0.0.1:1", key, limited.fetchImpl as never), { ok: false, reason: "rate_limited", status: 429, retryAfterS: 3_600 });

  // The watch clamps whatever it is given: a throttle window and a retry-after past the 32-bit timer range.
  const forgotten = link([{ connection: "refused", message: "Relay refused: carrier peer error: unauthenticated" }]);
  const answers = [
    { ok: false, reason: "throttled", retryInMs: 2_147_484_000 },
    { ok: false, reason: "rate_limited", status: 429, retryAfterS: 10_000_000 },
  ];
  for (const answer of answers) {
    const delays: number[] = [];
    const admission = { state: () => ({ status: "rate_limited" }), readmit: async () => answer } as never;
    const session = { read: () => ({ link: forgotten }), subscribe: () => () => undefined, syncNow: async () => ({ ok: true }) } as never;
    const stop = watchReadmission(session, admission, { setTimer: (_fn, ms) => (delays.push(ms), 1), clearTimer: () => undefined });
    await new Promise((r) => setTimeout(r, 20));
    stop();
    assert.equal(delays.length, 1, answer.reason);
    assert.ok(delays[0]! > 0 && delays[0]! <= 2_147_483_647, `${answer.reason}: ${delays[0]}`);
  }
});

test("the own-key status is not 'asking' when nothing was asked, and names a link that needs Reconnect", async () => {
  const { createDemoOwnKey, ownKeyStatus } = await import("../../src/demo/own_key");
  const { ownKeyStatusLine } = await import("../../src/demo/copy");
  const idle = { status: "idle" as const, realm: null, budgetLeftBytes: null, expiresAtMs: null, posts: 0, noKey: false };
  assert.equal(ownKeyStatus(idle, null), "not_asked");
  assert.equal(ownKeyStatus({ ...idle, noKey: true }, null), "no_key");
  assert.equal(ownKeyStatus({ ...idle, status: "admitting" }, null), "admitting");
  // A Group on another host: no request, and the line says why.
  const counter = countingFetch([{ status: 500, body: {} }]);
  const ownKey = createDemoOwnKey({ origin: "https://lattice-demo-wss.fly.dev", deps: {} as never, fetch: counter.fetchImpl });
  ownKey.custody({ publicKey: async () => keyOf(0x12) } as never);
  assert.equal(ownKey.status(), "not_asked");
  await ownKey.admitFor({ routes: [{ url: "wss://other-relay.example/carrier" }] } as never);
  assert.equal(counter.calls.length, 0);
  assert.equal(ownKey.status(), "other_relay");
  assert.doesNotMatch(ownKeyStatusLine(ownKey.status(), { expiresAtMs: null }), /asking/i);
  ownKey.close();
  // No key yet: the connect-time admitFor records it and sends nothing.
  const keyless = createDemoOwnKey({ origin: "https://lattice-demo-wss.fly.dev", deps: {} as never, fetch: counter.fetchImpl });
  keyless.custody({ publicKey: async () => null } as never);
  await keyless.admitFor(null);
  assert.equal(counter.calls.length, 0);
  assert.equal(keyless.status(), "no_key");
  keyless.close();
  // A late answer that would pick the offer's realm while the link dials the derived one (a 502 at open, a 409
  // key_in_use or a 404 at a later readmit): the line says the link is stopped and Reconnect is needed. The same
  // answer at open (the offer's realm was dialed) keeps its own line.
  for (const status of ["key_in_use", "no_demo_access"] as const) {
    const state = { ...idle, status };
    assert.equal(ownKeyStatus(state, null, { dialedDerived: true }), "reconnect_needed", status);
    assert.equal(ownKeyStatus(state, null, { dialedDerived: false }), status, status);
    assert.equal(ownKeyStatus(state, null), status, status);
  }
  assert.match(ownKeyStatusLine("reconnect_needed", { expiresAtMs: null }), /Reconnect/);
  assert.equal(ownKeyStatus({ ...idle, status: "refused" }, null, { dialedDerived: true }), "refused");
});

test("re-admission is single flight and at most once a minute", async () => {
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x09);
  const realm = demoTransportRealm(key);
  const ok = { status: 200, body: { realm, expires_in_s: 86_400, budget_left_bytes: 32_768, scaffolding: "demo" } };
  const limited = { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "120" } };
  const counter = countingFetch([ok, ok, limited, ok]);
  let clock = 1_000_000;
  const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: counter.fetchImpl, now: () => clock });

  const [a, b] = await Promise.all([admission.readmit(), admission.readmit()]);
  assert.equal(counter.calls.length, 1, "two concurrent readmits make one POST");
  assert.ok(a.ok && b.ok);
  assert.equal(admission.state().posts, 1);
  assert.equal(admission.state().status, "admitted");

  clock += 59_000;
  const early = await admission.readmit();
  assert.deepEqual(early, { ok: false, reason: "throttled", retryInMs: 1_000 });
  assert.equal(counter.calls.length, 1);

  clock += 1_000;
  assert.ok((await admission.readmit()).ok);
  assert.equal(counter.calls.length, 2, "a readmit at +60 s posts");

  clock += 60_000;
  const refused = await admission.readmit();
  assert.deepEqual(refused, { ok: false, reason: "rate_limited", status: 429, retryAfterS: 120 });
  assert.equal(admission.state().status, "rate_limited");
  clock += 60_000;
  const held = await admission.readmit();
  assert.ok(!held.ok && held.reason === "throttled" && held.retryInMs === 60_000, "retry-after 120 s holds it past the minute");
  clock += 60_000;
  assert.ok((await admission.readmit()).ok);
  assert.equal(counter.calls.length, 4);

  // ensure() reuses a live cached admission and posts nothing.
  assert.ok((await admission.ensure()).ok);
  assert.equal(counter.calls.length, 4);
  // No key: nothing is sent.
  const keyless = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => null, fetch: counter.fetchImpl });
  assert.deepEqual(await keyless.ensure(), { ok: false, reason: "no_key" });
  assert.equal(keyless.state().noKey, true);
  assert.equal(counter.calls.length, 4);
});

test("a terminal refusal is sent once: ensure and readmit return it, and the watch sets no timer", async () => {
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const { watchReadmission } = await import("../../src/demo/own_key");
  const key = keyOf(0x0b);
  const replies: [string, { status: number; body: unknown }][] = [
    ["key_in_use", { status: 409, body: { error: "key_in_use" } }],
    ["refused", { status: 400, body: { error: "malformed" } }],
    ["realm_mismatch", { status: 200, body: { realm: demoTransportRealm(keyOf(0x0c)), expires_in_s: 1, budget_left_bytes: 1, scaffolding: "demo" } }],
    ["no_demo_access", { status: 404, body: { error: "not_found" } }],
  ];
  for (const [reason, reply] of replies) {
    const counter = countingFetch([reply]);
    let clock = 1_000_000;
    const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: counter.fetchImpl, now: () => clock });
    const first = await admission.ensure();
    assert.ok(!first.ok && first.reason === reason, reason);
    clock += 10 * 60_000;
    assert.deepEqual(await admission.ensure(), first, `${reason}: ensure returns the refusal`);
    assert.deepEqual(await admission.readmit(), first, `${reason}: readmit returns the refusal`);
    assert.equal(counter.calls.length, 1, `${reason}: one POST`);

    // The watch over a route the relay refuses: one check meets the refusal, sets no timer, and later link changes
    // past the minute send nothing either.
    const forgotten = link([{ connection: "refused", message: "Relay refused: carrier peer error: unauthenticated" }]);
    let listener: (() => void) | null = null;
    const session = {
      read: () => ({ link: forgotten }),
      subscribe: (_select: unknown, l: () => void) => ((listener = l), () => (listener = null)),
      async syncNow() {
        return { ok: true };
      },
    } as never;
    const stop = watchReadmission(session, admission, { setTimer: () => assert.fail(`${reason}: no timer`), clearTimer: () => undefined });
    for (let i = 0; i < 3; i++) {
      clock += 2 * 60_000;
      listener!();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(counter.calls.length, 1, `${reason}: still one POST`);
    stop();
    admission.close();
  }
});

test("ensure keeps the last failure for its retry window, then asks again", async () => {
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x0d);
  const limited = { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "120" } };
  const gone = { status: 502, body: "bad gateway" };
  const ok = { status: 200, body: { realm: demoTransportRealm(key), expires_in_s: 86_400, budget_left_bytes: 1, scaffolding: "demo" } };
  const counter = countingFetch([limited, gone, ok]);
  let clock = 1_000_000;
  const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: counter.fetchImpl, now: () => clock });
  const first = await admission.ensure();
  assert.ok(!first.ok && first.reason === "rate_limited");
  assert.deepEqual(await admission.ensure(), first, "a second ensure at once sends nothing");
  clock += 119_000;
  assert.deepEqual(await admission.ensure(), first, "retry-after 120 s holds past the minute");
  assert.equal(counter.calls.length, 1);
  clock += 1_000;
  const second = await admission.ensure();
  assert.ok(!second.ok && second.reason === "unreachable");
  assert.equal(counter.calls.length, 2);
  clock += 59_000;
  assert.deepEqual(await admission.ensure(), second, "an unreachable relay is asked again only after the minute");
  clock += 1_000;
  assert.ok((await admission.ensure()).ok);
  assert.equal(counter.calls.length, 3);
});

test("a 429 holds from the reply, not from the POST, and never less than the minute after the POST", async () => {
  const { createDemoAdmission } = await import("../../src/demo/admission");
  const key = keyOf(0x1a);
  let clock = 1_000_000;
  let posts = 0;
  let slowMs = 30_000;
  let retryAfter = "120";
  const fetchImpl = async () => {
    posts++;
    clock += slowMs;
    return { status: 429, headers: { get: (n: string) => (n.toLowerCase() === "retry-after" ? retryAfter : null) }, text: async () => "" };
  };
  const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: fetchImpl, now: () => clock });
  await admission.readmit();
  clock += 119_000;
  assert.deepEqual(await admission.readmit(), { ok: false, reason: "throttled", retryInMs: 1_000 });
  assert.equal(posts, 1);
  clock += 1_000;
  slowMs = 0;
  retryAfter = "1";
  await admission.readmit();
  assert.equal(posts, 2);
  clock += 59_000;
  assert.deepEqual(await admission.readmit(), { ok: false, reason: "throttled", retryInMs: 1_000 });
  clock += 1_000;
  await admission.readmit();
  assert.equal(posts, 3);
});

test("a caller that joins a lookup which found no key gets one new lookup", async () => {
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x1b);
  const ok = { status: 200, body: { realm: demoTransportRealm(key), expires_in_s: 86_400, budget_left_bytes: 1, scaffolding: "demo" } };
  for (const joiner of ["ensure", "readmit"] as const) {
    for (const second of [key, null]) {
      const counter = countingFetch([ok]);
      const lookups: ((value: string | null) => void)[] = [];
      const admission = createDemoAdmission({
        origin: "http://127.0.0.1:1",
        publicKey: () => new Promise<string | null>((resolve) => void lookups.push(resolve)),
        fetch: counter.fetchImpl,
      });
      const first = admission.ensure();
      const joined = admission[joiner]();
      assert.equal(lookups.length, 1, "single flight while the lookup is pending");
      lookups[0]!(null);
      assert.deepEqual(await first, { ok: false, reason: "no_key" });
      await new Promise((r) => setImmediate(r));
      assert.equal(lookups.length, 2, `${joiner}: one new lookup`);
      lookups[1]!(second);
      const result = await joined;
      assert.equal(result.ok, second !== null, joiner);
      assert.equal(counter.calls.length, second === null ? 0 : 1);
      assert.equal(lookups.length, 2, "no further lookup");
    }
  }
});

test("a short-lived admission is reused within the post window, so ensure then readmit sends one POST", async () => {
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x0e);
  const short = { status: 200, body: { realm: demoTransportRealm(key), expires_in_s: 30, budget_left_bytes: 1, scaffolding: "demo" } };
  const counter = countingFetch([short, short]);
  let clock = 1_000_000;
  const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: counter.fetchImpl, now: () => clock });
  assert.ok((await admission.ensure()).ok);
  const again = await admission.ensure();
  assert.ok(again.ok && again.expiresInS === 30, "a second ensure reuses the 30 s admission");
  assert.equal(counter.calls.length, 1);
  clock += 59_000;
  assert.ok((await admission.ensure()).ok, "still reused (expired, but inside the minute)");
  assert.equal(counter.calls.length, 1);
  clock += 1_000;
  assert.ok((await admission.readmit()).ok, "the expiry readmit at +60 s is not throttled");
  assert.equal(counter.calls.length, 2);
});

test("routesOnOrigin equates the loopback names localhost and 127.0.0.1, and nothing else", async () => {
  const { routesOnOrigin } = await import("../../src/demo/own_key");
  assert.ok(routesOnOrigin("http://localhost:4177", [{ url: "ws://127.0.0.1:54321/carrier" }]));
  assert.ok(routesOnOrigin("http://127.0.0.1:4177", [{ url: "ws://localhost:54321/carrier" }]));
  assert.ok(!routesOnOrigin("http://localhost:4177", [{ url: "wss://lattice-demo-wss.fly.dev/carrier" }]));
  assert.ok(!routesOnOrigin("https://lattice-demo-wss.fly.dev", [{ url: "ws://127.0.0.1:1/carrier" }]));
  assert.ok(!routesOnOrigin("http://localhost:4177", [{ url: "ws://127.0.0.2:1/carrier" }]));
});

test("routesOnOrigin names no host for an authority holding userinfo or a backslash", async () => {
  const { routesOnOrigin } = await import("../../src/demo/own_key");
  for (const url of ["wss://evil.example\\@demo.example/c", "wss://user@demo.example/c", "wss://demo.example\\x/c"])
    assert.ok(!routesOnOrigin("https://demo.example", [{ url }]), url);
  assert.ok(!routesOnOrigin("https://user@demo.example", [{ url: "wss://demo.example/c" }]));
  for (const url of ["wss://demo.example/a@b", "wss://demo.example?x=a@b", "wss://demo.example#\\"])
    assert.ok(routesOnOrigin("https://demo.example", [{ url }]), url);
});

test("the realm to dial: the offer's after no demo access or a key the relay already lists, else the derived one", async () => {
  const { dialRealm } = await import("../../src/demo/own_key");
  const { demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x0e);
  const derived = demoTransportRealm(key);
  assert.equal(dialRealm({ ok: false, reason: "no_demo_access" }, key), undefined);
  assert.equal(dialRealm({ ok: false, reason: "key_in_use", status: 409 }, key), undefined);
  assert.equal(dialRealm({ ok: true, realm: derived, budgetLeftBytes: 1, expiresInS: 1 }, key), derived);
  for (const reason of ["full", "rate_limited", "unreachable", "refused", "realm_mismatch"] as const)
    assert.equal(dialRealm({ ok: false, reason }, key), derived, reason);
});

test("admitFor asks only for a saved Group on the demo origin, or before any Group is saved", async () => {
  const { createDemoOwnKey } = await import("../../src/demo/own_key");
  const { demoTransportRealm } = await import("../../src/demo/admission");
  const key = keyOf(0x0f);
  const counter = countingFetch([{ status: 200, body: { realm: demoTransportRealm(key), expires_in_s: 86_400, budget_left_bytes: 1, scaffolding: "demo" } }]);
  const ownKey = createDemoOwnKey({ origin: "https://lattice-demo-wss.fly.dev", deps: {} as never, fetch: counter.fetchImpl });
  ownKey.custody({ publicKey: async () => key } as never);
  const elsewhere = { routes: [{ url: "wss://other-relay.example/carrier" }] } as never;
  await ownKey.admitFor(elsewhere);
  assert.equal(counter.calls.length, 0, "a Group on another host never sends this key to the demo origin");
  await ownKey.admitFor(null);
  assert.equal(counter.calls.length, 1, "before a Group is saved, an existing key asks");
  ownKey.close();
});

function link(routes: { connection: string; message: string; submitStopped?: string | null }[]) {
  return {
    configured: true,
    routes: routes.map((r, i) => ({
      replica: `replica:treehouse:${i === 0 ? "space" : "thread"}:x`,
      connection: r.connection,
      pending: 0,
      acked: 0,
      generation: null,
      matchesRelay: null,
      refused: [],
      submitStopped: r.submitStopped ?? null,
      message: r.message,
    })),
  } as never;
}

test("ownKeyStatus shows read_only as a plain state", async () => {
  const { ownKeyStatus, watchReadmission } = await import("../../src/demo/own_key");
  const { createDemoAdmission, demoTransportRealm } = await import("../../src/demo/admission");
  const admitted = { status: "admitted" as const, realm: "demo-key-x", budgetLeftBytes: 0, expiresAtMs: 1, posts: 1, noKey: false };
  const live = "Relay subscription is live.";
  const readOnly = link([
    { connection: "live", message: live },
    { connection: "live", message: `${live} Submit stopped: read_only`, submitStopped: "read_only" },
  ]);
  // shell-kit's feed text for a hello the relay refused (sync/feed.ts refusal()).
  const forgotten = link([
    { connection: "refused", message: "Relay refused: carrier peer error: unauthenticated" },
    { connection: "live", message: live },
  ]);
  assert.equal(ownKeyStatus(admitted, link([{ connection: "live", message: live }])), "admitted");
  assert.equal(ownKeyStatus(admitted, readOnly), "read_only", "read_only on any route, the Thread included");
  assert.equal(ownKeyStatus(admitted, forgotten), "reconnecting");
  assert.equal(ownKeyStatus({ ...admitted, status: "readmitting" }, null), "reconnecting");
  assert.equal(ownKeyStatus({ ...admitted, status: "idle", noKey: true }, null), "no_key");

  // The watch over a read_only link never posts; over an unauthenticated refusal it posts once and syncs.
  const key = keyOf(0x0a);
  const counter = countingFetch([{ status: 200, body: { realm: demoTransportRealm(key), expires_in_s: 86_400, budget_left_bytes: 1, scaffolding: "demo" } }]);
  const admission = createDemoAdmission({ origin: "http://127.0.0.1:1", publicKey: async () => key, fetch: counter.fetchImpl, minIntervalMs: 0 });
  let current = readOnly;
  let listener: (() => void) | null = null;
  let syncs = 0;
  const session = {
    read: () => ({ link: current }),
    subscribe: (_select: unknown, l: () => void) => ((listener = l), () => (listener = null)),
    async syncNow() {
      syncs++;
      if (current === forgotten) current = readOnly;
      listener?.();
      return { ok: true };
    },
  } as never;
  const stop = watchReadmission(session, admission, { setTimer: () => assert.fail("no timer"), clearTimer: () => undefined });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(counter.calls.length, 0, "read_only posts nothing");
  assert.equal(syncs, 0, "read_only does not sync either");
  current = forgotten;
  listener!();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(counter.calls.length, 1, "one POST for the refusal");
  assert.equal(syncs, 1);
  stop();
  admission.close();
});

test("demo copy: anyone can join, the operator can read and withhold, admission is not membership", async () => {
  const { DEMO_RELAY_OPEN, ownKeyStatusLine } = await import("../../src/demo/copy");
  assert.match(DEMO_RELAY_OPEN, /anyone can join/i);
  assert.match(DEMO_RELAY_OPEN, /operator can read everything/i);
  assert.match(DEMO_RELAY_OPEN, /withhold/i);
  assert.match(DEMO_RELAY_OPEN, /not getting into a group/i);
  const statuses = ["admitting", "not_asked", "other_relay", "reconnect_needed", "admitted", "reconnecting", "read_only", "no_demo_access", "key_in_use", "refused", "full", "rate_limited", "failed", "no_key"] as const;
  const now = 1_000_000;
  for (const status of statuses) {
    const line = ownKeyStatusLine(status, { expiresAtMs: now + 20 * 3_600_000 }, now);
    assert.ok(line.length > 0);
    assert.doesNotMatch(line, /\b(joined|members?|invited)\b/i, `${status}: ${line}`);
  }
  assert.match(ownKeyStatusLine("admitted", { expiresAtMs: now + 20 * 3_600_000 }, now), /about 20 more hours/);
  assert.match(ownKeyStatusLine("admitted", { expiresAtMs: now + 20 * 3_600_000 }, now), /not the same as being in a group/);
  // A lapsed admission never claims time left.
  for (const expiresAtMs of [now, now - 1])
    assert.doesNotMatch(ownKeyStatusLine("admitted", { expiresAtMs }, now), /can connect|more hours?|hour more/, String(expiresAtMs));
  // A relay that answered is never called unreachable; no demo access does not claim the key cannot connect.
  for (const status of ["key_in_use", "refused", "no_demo_access"] as const)
    assert.doesNotMatch(ownKeyStatusLine(status, { expiresAtMs: null }, now), /could not reach|cannot connect/i, status);
  // Plan 178's prohibited phrases over src/demo are strings.test's scan (it reads every src/demo file).
});

test("the public admit smoke never relays", () => {
  const text = readFileSync(join(APP, "test/smoke/demo_admit.mts"), "utf8");
  for (const banned of [".relay(", "postMessage", "openAppSession"]) assert.ok(!text.includes(banned), `smoke uses ${banned}`);
  assert.ok(text.includes(".advertise()"), "the smoke reads frontiers only");
});

test("closing the own key settles an open still waiting on the key store, so a reconnect never waits on it", async () => {
  const { createDemoOwnKey } = await import("../../src/demo/own_key");
  const counter = countingFetch([{ status: 500, body: {} }]);
  const origin = "https://lattice-demo-wss.fly.dev";
  const ownKey = createDemoOwnKey({ origin, deps: {} as never, fetch: counter.fetchImpl });
  ownKey.custody({ publicKey: () => new Promise<never>(() => undefined) } as never);
  const group = { routes: [{ url: "wss://lattice-demo-wss.fly.dev/carrier" }] } as never;
  const opening = ownKey.openGroup({ publicKeyBase64: keyOf(0x11) } as never, group);
  ownKey.close();
  let timer!: ReturnType<typeof setTimeout>;
  const hung = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("still waiting")), 1_000)));
  await assert.rejects(Promise.race([opening, hung]), /own_key_closed/);
  clearTimeout(timer);
  await assert.rejects(ownKey.openGroup({ publicKeyBase64: keyOf(0x11) } as never, group), /own_key_closed/, "nor after");
  assert.equal(counter.calls.length, 0);
});
