import assert from "node:assert/strict";
import { test } from "node:test";

// M1a.5 link commands: goOnline, goOffline, syncNow. The route states are shell-kit's own, over its real
// feed controller and in-process FakeRelays (test/support/fake_feed_link.ts).

test("goOnline starts the link and syncs, goOffline stops it and turns sync off", async () => {
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const group = await buildGroup({ members: 1 });
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(group.thread.replica, group.thread.frames);
  let link!: ReturnType<typeof feed.link>;
  const local = await openMemoryLocalStore();
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  await store.adopt(group.space.replica, "Treehouse.Space");
  await store.mergeSync(group.space.replica, group.space.frames, []);
  await store.adopt(group.thread.replica, "Treehouse.Thread");
  await store.mergeSync(group.thread.replica, group.thread.frames, []);
  const member = group.members[0]!;
  const session = createTreehouseSession({
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock: new ManualClock(2_000),
    local,
    link: (host) => (link = feed.link(host)),
  });
  await session.open();
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
    assert.equal(session.read().linkStatus.pill, "offline", "configured but not started");

    const online = await session.goOnline();
    assert.ok(online.ok, `goOnline refused: ${JSON.stringify(online)}`);
    assert.equal(local.setting("syncEnabled"), true);
    assert.equal(session.read().linkStatus.pill, "live");

    const posted = await session.postMessage(group.thread.replica, "hello");
    assert.ok(posted.ok);
    const synced = await session.syncNow();
    assert.ok(synced.ok);
    assert.ok(feed.relay(group.thread.replica).log.has(posted.value.id), "syncNow submitted the post");

    const offline = await session.goOffline();
    assert.ok(offline.ok);
    assert.equal(local.setting("syncEnabled"), false);
    assert.equal(session.read().linkStatus.pill, "offline");
    assert.ok(link.state().routes.every((r) => r.connection === "idle"), "nothing dials while offline");

    // While sync is off, syncNow dials nothing: a new post stays on this phone.
    const later = await session.postMessage(group.thread.replica, "later");
    assert.ok(later.ok);
    assert.ok((await session.syncNow()).ok);
    assert.equal(feed.relay(group.thread.replica).log.has(later.value.id), false, "offline syncNow submits nothing");
    assert.equal(session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === later.value.id)!.delivery, "saved");
  } finally {
    await session.close();
  }
});

test("goOnline is refused with history_invalid and dials nothing", async () => {
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const group = await buildGroup({ members: 1 });
  const feed = createFakeFeed();
  let link!: ReturnType<typeof feed.link>;
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  const session = createTreehouseSession({
    local: await (await import("../../src/local/local_store")).openMemoryLocalStore(),
    custody: MemoryKeyCustody.holding(group.members[0]!.signer),
    store,
    clock: new ManualClock(2_000),
    link: (host) => (link = feed.link(host)),
    verify: async () => ({ ok: false, replica: group.thread.replica, reason: "invalid_retained_history" as const }),
  });
  await session.open();
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], group.members[0]!.realm));
    assert.deepEqual(await session.goOnline(), { ok: false, reason: "history_invalid" });
    assert.deepEqual(await session.syncNow(), { ok: false, reason: "history_invalid" });
    assert.ok(link.state().routes.every((r) => r.connection === "idle"));
  } finally {
    await session.close();
  }
});

test("lastSyncMs moves on every completed syncNow, even when nothing changed", async () => {
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const group = await buildGroup({ members: 1 });
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(group.thread.replica, group.thread.frames);
  let link!: ReturnType<typeof feed.link>;
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  for (const [replica, product, frames] of [
    [group.space.replica, "Treehouse.Space", group.space.frames],
    [group.thread.replica, "Treehouse.Thread", group.thread.frames],
  ] as const) {
    await store.adopt(replica, product);
    await store.mergeSync(replica, frames, []);
  }
  const clock = new ManualClock(2_000);
  const session = createTreehouseSession({
    custody: MemoryKeyCustody.holding(group.members[0]!.signer),
    store,
    clock,
    link: (host) => (link = feed.link(host)),
    local: await openMemoryLocalStore(),
  });
  await session.open();
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], group.members[0]!.realm));
    assert.ok((await session.goOnline()).ok);
    assert.ok((await session.syncNow()).ok);
    assert.equal(session.read().linkStatus.lastSyncMs, 2_000);
    clock.advance(60_000);
    assert.ok((await session.syncNow()).ok);
    assert.equal(session.read().linkStatus.lastSyncMs, 62_000, "a later completed sync with nothing new still stamps");
  } finally {
    await session.close();
  }
});

test("Sync now restarts a feed whose start failed while sync stayed on", async () => {
  // PR 239 review (Codex): goOnline saves syncEnabled before it starts the link. When that start failed, the
  // switch read as on with no feed, and Sync now only reported the idle state, so nothing but a pause and
  // unpause (or backgrounding the app) could bring the feed back.
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const group = await buildGroup({ members: 1 });
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(group.thread.replica, group.thread.frames);
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  await store.adopt(group.space.replica, "Treehouse.Space");
  await store.mergeSync(group.space.replica, group.space.frames, []);
  await store.adopt(group.thread.replica, "Treehouse.Thread");
  await store.mergeSync(group.thread.replica, group.thread.frames, []);
  const member = group.members[0]!;
  const local = await openMemoryLocalStore();
  let link!: ReturnType<typeof feed.link>;
  let unreachable = true;
  let starts = 0;
  const session = createTreehouseSession({
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock: new ManualClock(2_000),
    local,
    link: (host) => {
      link = feed.link(host);
      const start = link.start.bind(link);
      // The relay cannot be reached: the start fails before any feed runs, as the real link's does.
      link.start = async () => {
        starts++;
        if (unreachable) throw new Error("relay unreachable");
        await start();
      };
      return link;
    },
  });
  await session.open();
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
    assert.deepEqual(await session.goOnline(), { ok: false, reason: "link_failed" });
    assert.equal(local.setting("syncEnabled"), true, "the person's choice was saved before the start failed");
    assert.ok(link.state().routes.every((r) => r.connection === "idle"), "no feed runs");

    // Still unreachable: Sync now tries the start again and says the link failed, not a silent idle state.
    assert.deepEqual(await session.syncNow(), { ok: false, reason: "link_failed" });
    assert.equal(starts, 2);

    unreachable = false;
    const posted = await session.postMessage(group.thread.replica, "after the relay came back");
    assert.ok(posted.ok);
    const synced = await session.syncNow();
    assert.ok(synced.ok, `syncNow refused: ${JSON.stringify(synced)}`);
    assert.equal(session.read().linkStatus.pill, "live", "the feed runs again");
    assert.ok(feed.relay(group.thread.replica).log.has(posted.value.id), "and the saved post reached the relay");
  } finally {
    await session.close();
  }
});

test("a goOnline still saving its setting does not start the link after a background or a close", async () => {
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const idle = (l: { state(): { routes: { connection: string }[] } }) => l.state().routes.every((r) => r.connection === "idle");

  /** A session whose `syncEnabled` write waits for `release()`, as a slow durable store would make it. */
  const open = async () => {
    const feed = createFakeFeed();
    feed.seed(group.space.replica, group.space.frames);
    feed.seed(group.thread.replica, group.thread.frames);
    const inner = await openMemoryLocalStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let writing!: () => void;
    const reached = new Promise<void>((resolve) => (writing = resolve));
    const local: typeof inner = {
      ...inner,
      async setSetting(key, value) {
        if (key === "syncEnabled" && value === true) {
          writing();
          await gate;
        }
        await inner.setSetting(key, value);
      },
    };
    let link!: ReturnType<typeof feed.link>;
    const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
    await store.open();
    await store.adopt(group.space.replica, "Treehouse.Space");
    await store.mergeSync(group.space.replica, group.space.frames, []);
    await store.adopt(group.thread.replica, "Treehouse.Thread");
    await store.mergeSync(group.thread.replica, group.thread.frames, []);
    const session = createTreehouseSession({
      custody: MemoryKeyCustody.holding(member.signer),
      store,
      clock: new ManualClock(2_000),
      local,
      link: (host) => (link = feed.link(host)),
    });
    await session.open();
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
    return { session, link, inner, release, reached };
  };

  // Background while the write is pending: the choice is saved, nothing dials, and the next foreground starts it.
  const a = await open();
  try {
    const resuming = a.session.goOnline();
    await a.reached;
    assert.ok((await a.session.background()).ok);
    a.release();
    assert.ok((await resuming).ok);
    assert.equal(a.inner.setting("syncEnabled"), true, "the person's choice is saved");
    assert.ok(idle(a.link), "the link did not start in the background");
    assert.ok((await a.session.foreground()).ok);
    assert.equal(a.session.read().linkStatus.pill, "live", "the next foreground starts it");
  } finally {
    await a.session.close();
  }

  // Close while the write is pending (a role switch): the closed session's link never starts.
  const b = await open();
  const resuming = b.session.goOnline();
  await b.reached;
  await b.session.close();
  b.release();
  assert.ok((await resuming).ok);
  assert.ok(idle(b.link), "a closed session's link did not start");

  // Back in the foreground before the write settles: goOnline starts the link as usual.
  const c = await open();
  try {
    assert.ok((await c.session.background()).ok);
    const again = c.session.goOnline();
    await c.reached;
    assert.ok((await c.session.foreground()).ok);
    c.release();
    assert.ok((await again).ok);
    assert.equal(c.session.read().linkStatus.pill, "live");
  } finally {
    await c.session.close();
  }
});

test("syncNow in the background dials nothing and the next foreground starts the link", async () => {
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(group.thread.replica, group.thread.frames);
  let link!: ReturnType<typeof feed.link>;
  const local = await openMemoryLocalStore();
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  await store.adopt(group.space.replica, "Treehouse.Space");
  await store.mergeSync(group.space.replica, group.space.frames, []);
  await store.adopt(group.thread.replica, "Treehouse.Thread");
  await store.mergeSync(group.thread.replica, group.thread.frames, []);
  const session = createTreehouseSession({
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock: new ManualClock(2_000),
    local,
    link: (host) => (link = feed.link(host)),
  });
  await session.open();
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
    assert.ok((await session.goOnline()).ok);
    assert.ok((await session.background()).ok);
    assert.ok(link.state().routes.every((r) => r.connection === "idle"), "stopped in the background");
    const synced = await session.syncNow();
    assert.ok(synced.ok, `syncNow refused: ${JSON.stringify(synced)}`);
    assert.equal(local.setting("syncEnabled"), true, "the choice stays saved");
    assert.ok(link.state().routes.every((r) => r.connection === "idle"), "syncNow did not restart the link in the background");
    assert.ok((await session.foreground()).ok);
    assert.equal(session.read().linkStatus.pill, "live", "the next foreground starts it");
  } finally {
    await session.close();
  }
});
