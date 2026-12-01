import assert from "node:assert/strict";
import { test } from "node:test";

// PR 239 review: the session's open/close lifecycle and its change fan-out. A close that lands while open() is
// still awaiting, two concurrent opens, a subscriber that throws, and a feed start that fails. Memory adapters
// only; no relay. Modules load inside each test so a missing layer fails its own named test.

async function layers() {
  const session = await import("../../src/session/session");
  const store = await import("../../src/session/memory/replica_store");
  const custody = await import("../../src/session/memory/key_custody");
  const clock = await import("../../src/session/memory/clock");
  const link = await import("../../src/session/memory/relay_link");
  const local = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  return { ...session, ...store, ...custody, ...clock, ...link, ...local, buildGroup };
}

/** A group-seeded memory store whose onChange counts the subscriptions still attached. */
async function seeded(L: Awaited<ReturnType<typeof layers>>) {
  const group = await L.buildGroup({ members: 1 });
  const store = new L.MemoryReplicaStore(new L.MemoryReplicaDisk(), new L.ManualClock(1_000));
  await store.open();
  await store.adopt(group.space.replica, "Treehouse.Space");
  await store.mergeSync(group.space.replica, group.space.frames, []);
  await store.adopt(group.thread.replica, "Treehouse.Thread");
  await store.mergeSync(group.thread.replica, group.thread.frames, []);
  const attached = { count: 0 };
  const onChange = store.onChange.bind(store);
  store.onChange = (listener) => {
    attached.count++;
    const off = onChange(listener);
    return () => {
      attached.count--;
      return off();
    };
  };
  return { group, store, attached };
}

/** Custody whose status() waits for `release`, so a test can act while open() is pending. */
function gatedCustody(inner: { status(): Promise<"none" | "available" | "unavailable">; publicKey(): Promise<string | null>; create(): Promise<string>; sign(b: Uint8Array): Promise<Uint8Array> }) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return {
    release: () => release(),
    custody: {
      status: async () => {
        await gate;
        return inner.status();
      },
      publicKey: () => inner.publicKey(),
      create: () => inner.create(),
      sign: (bytes: Uint8Array) => inner.sign(bytes),
    },
  };
}

test("a close while open() is pending wins: the late open installs nothing and accepts no command", async () => {
  // Review (CodeRabbit, Major): close() returned while open() awaited custody or the store; open() then set
  // opened, subscribed, and accepted signed commands after close() had resolved.
  const L = await layers();
  const { group, store, attached } = await seeded(L);
  const gated = gatedCustody(L.MemoryKeyCustody.holding(group.admin.signer));
  const session = L.createTreehouseSession({
    custody: gated.custody,
    store,
    clock: new L.ManualClock(2_000),
    link: () => new L.MemoryRelayLink(),
    local: await L.openMemoryLocalStore(),
  });
  const opening = session.open();
  await session.close();
  gated.release();
  await opening;
  assert.equal(attached.count, 0, "no store subscription was installed");
  assert.deepEqual(await session.postMessage(group.thread.replica, "after close"), { ok: false, reason: "identity_unavailable" });
  assert.deepEqual(await session.markRead(group.thread.replica, ["x"]), { ok: false, reason: "not_open" });
  assert.deepEqual(session.read().timelines, {}, "nothing held is shown");

  // A later open() still opens normally.
  await session.open();
  assert.equal(attached.count, 1);
  assert.equal(session.read().status.phase === "history_invalid", false);
  await session.close();
  assert.equal(attached.count, 0);
});

test("two concurrent opens share one activation and install one set of subscriptions", async () => {
  // Review (CodeRabbit): both callers passed the opened guard, each subscribed, and close() detached only the
  // second set.
  const L = await layers();
  const { group, store, attached } = await seeded(L);
  const gated = gatedCustody(L.MemoryKeyCustody.holding(group.admin.signer));
  const session = L.createTreehouseSession({
    custody: gated.custody,
    store,
    clock: new L.ManualClock(2_000),
    link: () => new L.MemoryRelayLink(),
    local: await L.openMemoryLocalStore(),
  });
  const first = session.open();
  const second = session.open();
  gated.release();
  await Promise.all([first, second]);
  assert.equal(attached.count, 1, "one store subscription");
  assert.ok(session.read().timelines[group.thread.replica], "opened");
  await session.close();
  assert.equal(attached.count, 0, "close detaches it");
});

test("a subscriber that throws is reported; the store write resolves and other subscribers are told", async (t) => {
  // Review (CodeRabbit): publish ran inside the store's change event, so a throwing selector or listener
  // rejected a write that had already committed and skipped the remaining subscribers.
  const L = await layers();
  const { group, store } = await seeded(L);
  const session = L.createTreehouseSession({
    custody: L.MemoryKeyCustody.holding(group.admin.signer),
    store,
    clock: new L.ManualClock(2_000),
    link: () => new L.MemoryRelayLink(),
    local: await L.openMemoryLocalStore(),
  });
  await session.open();
  t.after(() => session.close());
  const reported = t.mock.method(console, "error", () => undefined);
  session.subscribe(
    (m) => m.timelines,
    () => {
      throw new Error("listener broke");
    },
  );
  // subscribe() reads the selector once itself; it breaks only on the change.
  let selects = 0;
  session.subscribe(
    (m) => {
      if (selects++ > 0) throw new Error("selector broke");
      return m.timelines;
    },
    () => undefined,
  );
  const heard: unknown[] = [];
  session.subscribe((m) => m.timelines[group.thread.replica], (v) => heard.push(v));
  const member = group.members[0]!;
  const post = await member.post(group.thread.frames, "arrives while a subscriber is broken");
  assert.equal(await store.mergeSync(group.thread.replica, [post], []), true, "the write resolves");
  assert.equal(heard.length, 1, "the healthy subscriber heard the change");
  assert.ok(reported.mock.callCount() >= 2, "both failures were reported");
});

test("a feed start that fails leaves no controller behind, so the next start runs it", async () => {
  // Review (CodeRabbit): start() kept the failed controller, so every later start() returned at once and reported
  // success while no route feed ran.
  const L = await layers();
  const { group, store } = await seeded(L);
  let link!: ReturnType<typeof L.createFeedRelayLink>;
  const session = L.createTreehouseSession({
    custody: L.MemoryKeyCustody.holding(group.admin.signer),
    store,
    clock: new L.ManualClock(2_000),
    link: (host) => (link = L.createFeedRelayLink(host, { pollMs: 0 })),
    local: await L.openMemoryLocalStore(),
  });
  await session.open();
  let notified = 0;
  let broken = true;
  link.onState(() => {
    notified++;
    if (broken) throw new Error("listener broke");
  });
  await assert.rejects(link.start(), /listener broke/);
  assert.equal(notified, 1);
  broken = false;
  await link.start();
  assert.equal(notified, 2, "the second start built and started a feed (it reported its state)");
  await session.close();
});

test("close() waits for an activation inside the store, and one closed before the store never opens it", async () => {
  // PR 239 review round 2 (CodeRabbit): close() returned while activate() was still inside store.open(), so the
  // store's owner could close the SQLite store and the pending open then took a new handle. close() now waits
  // for store work already running; an activation closed while it still waits on custody never opens the store.
  const L = await layers();
  const { group, store } = await seeded(L);
  let opens = 0;
  let release!: () => void;
  let gate: Promise<void> | null = null;
  const open = store.open.bind(store);
  store.open = async () => {
    opens++;
    if (gate) await gate;
    return open();
  };
  const custody = L.MemoryKeyCustody.holding(group.admin.signer);
  const build = async (c: Parameters<typeof L.createTreehouseSession>[0]["custody"]) =>
    L.createTreehouseSession({ custody: c, store, clock: new L.ManualClock(2_000), link: () => new L.MemoryRelayLink(), local: await L.openMemoryLocalStore() });

  // Inside store.open(): close() does not resolve until the open has settled.
  gate = new Promise<void>((resolve) => (release = resolve));
  const inStore = await build(custody);
  const opening = inStore.open();
  while (opens === 0) await new Promise((resolve) => setImmediate(resolve));
  let closed = false;
  const closing = inStore.close().then(() => (closed = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, "close() is still waiting for the store open");
  release();
  await closing;
  await opening;
  assert.equal(opens, 1);
  assert.deepEqual(await inStore.markRead(group.thread.replica, ["x"]), { ok: false, reason: "not_open" }, "the late open installed nothing");

  // Still waiting on custody: close() returns at once, and the released activation leaves the store alone.
  gate = null;
  const gated = gatedCustody(custody);
  const early = await build(gated.custody);
  const pending = early.open();
  await early.close();
  gated.release();
  await pending;
  assert.equal(opens, 1, "the store was not opened after close()");
});
