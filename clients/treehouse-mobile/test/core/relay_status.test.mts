import assert from "node:assert/strict";
import { test } from "node:test";

// Rows 658, 659: what the screen says about the relay is what was last compared. "Matches relay: Yes" needs a
// comparison completed on the current feed subscription over as many frames as this phone holds, and the last
// sync time moves only when a comparison completes. Route state is shell-kit's own, over its real feed
// controller and in-process FakeRelays; only the relay's replies are held or failed here.

const START = 2_000;

async function setup() {
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { auditSections, relayRows } = await import("../../src/ui/group_view");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");

  const group = await buildGroup({ members: 2 });
  const [member, other] = [group.members[0]!, group.members[1]!];
  const thread = group.thread.replica;
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  for (const [replica, product, frames] of [
    [group.space.replica, "Treehouse.Space", group.space.frames],
    [thread, "Treehouse.Thread", group.thread.frames],
  ] as const) {
    await store.adopt(replica, product);
    await store.mergeSync(replica, frames, []);
  }
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(thread, group.thread.frames);
  const clock = new ManualClock(START);
  let link!: ReturnType<typeof feed.link>;
  const session = createTreehouseSession({
    local: await openMemoryLocalStore(),
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock,
    link: (host) => (link = feed.link(host)),
  });
  await session.open();
  await link.configure(loopbackRoutes([group.space.replica, thread], member.realm));
  assert.ok((await session.goOnline()).ok);
  assert.ok((await session.syncNow()).ok);

  const audited = () => session.read().audit.replicas.find((r) => r.replica === thread)!;
  const route = () => link.state().routes.find((r) => r.replica === thread)!;
  const shown = () =>
    auditSections(session.read().audit, { spaceReplica: group.space.replica, threads: null, name: (k) => k })
      .find((s) => s.replica === thread)!
      .facts.find((f) => f.key === "matchesRelay")!.value;
  const lastSync = () => session.read().linkStatus.lastSyncMs;
  const row = () => relayRows(session.read().linkStatus, null, group.space.replica).find((r) => r.replica === thread)!;
  const post = await other.post(group.thread.frames, "written by someone else");

  assert.equal(audited().comparisonCurrent, true, "a completed sync is current");
  assert.equal(lastSync(), START);
  return { group, thread, store, feed, relay: feed.relay(thread), link, session, clock, audited, route, shown, row, lastSync, post };
}

/** Holds each advertise reply of this relay until released, one at a time. */
function holdAdvertise(relay: { advertisedIds(): string[] }) {
  const original = relay.advertisedIds;
  const held: (() => void)[] = [];
  let holding = true;
  relay.advertisedIds = function (this: typeof relay) {
    const reply = () => original.call(this);
    if (!holding) return reply();
    // FakeConnection.advertise is async, so a promise returned here is what it resolves with.
    return new Promise<void>((resolve) => held.push(resolve)).then(reply) as unknown as string[];
  };
  return {
    held,
    releaseOne: () => held.shift()?.(),
    releaseAll() {
      holding = false;
      for (const release of held.splice(0)) release();
    },
  };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("frames pulled without a completed comparison leave the match not current (row 659)", async () => {
  const { audit: auditCopy } = await import("../../src/ui/strings");
  const s = await setup();
  try {
    await s.store.mergeSync(s.thread, [s.post], []);
    assert.equal(s.route().pending, 0, "nothing of this phone's waits");
    assert.equal(s.audited().comparisonCurrent, false);
    assert.equal(s.shown(), auditCopy.notCurrent);
  } finally {
    await s.session.close();
  }
});

test("a sync that pulls and then fails moves neither the match nor the last sync time (row 659)", async () => {
  const s = await setup();
  try {
    s.relay.log.set(s.post.id, structuredClone(s.post));
    // Armed by the merge: the closing advertise after the pull is the one refused.
    let armed = false;
    const off = s.store.onChange(() => (armed = true));
    const original = s.relay.advertisedIds;
    s.relay.advertisedIds = function (this: typeof s.relay) {
      if (armed) throw new Error("carrier websocket closed");
      return original.call(this);
    };
    s.clock.advance(60_000);
    assert.ok((await s.session.syncNow()).ok);
    off();
    assert.equal(armed, true, "the post was pulled");
    assert.equal(s.lastSync(), START);
    assert.equal(s.audited().comparisonCurrent, false);
  } finally {
    await s.session.close();
  }
});

test("a failed sync drops the comparison until the next completed one (rows 659, 662)", async () => {
  const { relay: relayCopy } = await import("../../src/ui/strings");
  const s = await setup();
  try {
    const connect = s.relay.connect.bind(s.relay);
    s.relay.connect = () => {
      throw new Error("carrier websocket closed");
    };
    s.clock.advance(60_000);
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.route().connection, "live");
    assert.equal(s.lastSync(), START, "a failed sync is not a last sync");
    assert.equal(s.audited().comparisonCurrent, false);
    assert.equal(s.route().comparison, null);
    assert.equal(s.row().connection, relayCopy.syncFailed);
    assert.equal(s.row().text, relayCopy.row(s.row().label, "Connected, last sync failed", 0));
    assert.equal(s.row().accessibilityLabel, s.row().text);

    s.relay.connect = connect;
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.audited().comparisonCurrent, true);
    assert.equal(s.lastSync(), START + 60_000);
    assert.equal(s.row().connection, relayCopy.connection.live);
  } finally {
    await s.session.close();
  }
});

test("a reconnected subscription does not show the old comparison before its first sync (row 658)", async () => {
  const s = await setup();
  try {
    const hold = holdAdvertise(s.relay);
    s.feed.drop(s.thread);
    await until(() => s.route().connection !== "live", "the drop");
    await until(() => s.route().connection === "live" && hold.held.length === 1, "the new subscription's first sync");
    s.clock.advance(60_000);
    assert.equal(s.audited().comparisonCurrent, false);
    assert.equal(s.lastSync(), START);

    hold.releaseAll();
    await until(() => s.audited().comparisonCurrent, "compared again");
    assert.equal(s.lastSync(), START + 60_000);
  } finally {
    await s.session.close();
  }
});

test("a sync begun before a reconnect does not count as that subscription's comparison (row 658)", async () => {
  const s = await setup();
  try {
    const hold = holdAdvertise(s.relay);
    let done = false;
    const before = s.link.syncNow().then(() => (done = true));
    await until(() => hold.held.length === 1, "the held sync");
    s.feed.drop(s.thread);
    await until(() => s.route().connection !== "live", "the drop");
    await until(() => s.route().connection === "live", "the reconnect");

    await until(() => {
      if (!done) hold.releaseOne();
      return done;
    }, "the old sync");
    await before;
    await until(() => hold.held.length === 1, "the new subscription's first sync");
    assert.equal(s.route().matchesRelay, true, "the old sync did complete");
    assert.equal(s.route().comparison, null);

    hold.releaseAll();
    await until(() => (s.route().comparison ?? null) !== null, "the new comparison");
  } finally {
    await s.session.close();
  }
});

test("a paused and resumed link stamps its first sync again", async () => {
  const s = await setup();
  try {
    assert.ok((await s.session.goOffline()).ok);
    s.clock.advance(60_000);
    assert.ok((await s.session.goOnline()).ok);
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.lastSync(), START + 60_000);
    assert.equal(s.audited().comparisonCurrent, true);
  } finally {
    await s.session.close();
  }
});
