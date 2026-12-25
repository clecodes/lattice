import assert from "node:assert/strict";
import { test } from "node:test";

// Rows 658, 659: what the screen says about the relay is what was last compared. "Matches relay: Yes" needs a
// comparison completed on the current feed subscription over as many frames as this phone holds, and the last
// sync time moves only when a comparison completes. Route state is shell-kit's own, over its real feed
// controller and in-process FakeRelays; only the relay's replies are held or failed here.

const START = 2_000;

type Session = import("../../src/session/session").TreehouseSession;

async function setup() {
  // Only the Space pre-sync test clears this: that branch runs while no Space profile is held.
  let anchorHeld = true;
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
    link: (host) =>
      (link = feed.link({ ...host, holdsAnchorProfile: () => anchorHeld && host.holdsAnchorProfile() })),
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
  const loseAnchorProfile = () => (anchorHeld = false);
  return { group, thread, store, feed, relay: feed.relay(thread), link, session, clock, audited, route, shown, row, lastSync, post, loseAnchorProfile };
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
    assert.equal(s.row().text, relayCopy.row(s.row().label, relayCopy.syncFailed, 0));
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

test("a comparison recorded while reconnecting does not count for the new subscription (row 658)", async () => {
  const s = await setup();
  let release = () => {};
  let fresh = () => {};
  try {
    release = s.feed.holdConnect(s.thread);
    s.feed.drop(s.thread);
    await until(() => s.route().connection === "reconnecting", "the drop");
    assert.equal(s.route().comparison, null, "the drop ends the old comparison");
    s.clock.advance(60_000);
    await s.link.syncNow();
    assert.notEqual(s.route().comparison, null, "a sync completed with no subscription");
    assert.equal(s.lastSync(), START, "a route that is not live does not stamp");
    assert.equal(s.audited().comparisonCurrent, false);

    const hold = holdAdvertise(s.relay);
    fresh = hold.releaseAll;
    release();
    await until(() => s.route().connection === "live" && hold.held.length === 1, "the new subscription's first sync");
    assert.equal(s.route().comparison, null);
    assert.equal(s.audited().comparisonCurrent, false);
    assert.equal(s.lastSync(), START);

    hold.releaseAll();
    await until(() => s.audited().comparisonCurrent, "compared again");
    assert.equal(s.lastSync(), START + 60_000);
  } finally {
    release();
    fresh();
    await s.session.close();
  }
});

test("a state with no new comparison leaves the last sync time where it was (row 659)", async () => {
  const s = await setup();
  try {
    // Registered after the session's own listener: time passes between the link's state and the recompute
    // that follows the command, which sees the same comparisons.
    const off = s.link.onState(() => s.clock.advance(1_000));
    s.clock.advance(60_000);
    assert.ok((await s.session.syncNow()).ok);
    off();
    assert.ok(s.clock.now() > START + 60_000, "time passed after the comparison");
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

test("a paused and resumed link stamps its first sync again, under a new comparison number", async () => {
  const s = await setup();
  try {
    const before = s.route().comparison!.seq;
    assert.ok((await s.session.goOffline()).ok);
    s.clock.advance(60_000);
    assert.ok((await s.session.goOnline()).ok);
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.lastSync(), START + 60_000);
    assert.equal(s.audited().comparisonCurrent, true);
    // A rebuilt controller that numbered from the start again could repeat the last stamped mark.
    assert.ok(s.route().comparison!.seq > before, "a rebuilt controller does not reuse a number");
  } finally {
    await s.session.close();
  }
});

for (const [name, stop] of [
  ["going to the background", (session: Session) => session.background()],
  ["going offline", (session: Session) => session.goOffline()],
] as const) {
  test(`${name} during a sync leaves the screen showing a stopped link`, async () => {
    const { audit: auditCopy, relay: relayCopy } = await import("../../src/ui/strings");
    const s = await setup();
    try {
      const hold = holdAdvertise(s.relay);
      s.clock.advance(60_000);
      const pending = s.session.syncNow();
      await until(() => hold.held.length === 1, "the held sync");
      assert.ok((await stop(s.session)).ok);
      hold.releaseAll();
      const outcome = await pending;
      assert.ok(outcome.ok);

      // Both what the sync returned and what the session holds: a stopped link is not live.
      for (const state of [outcome.value, s.session.read().link])
        assert.deepEqual(
          state.routes.map((r) => [r.connection, r.comparison]),
          [["idle", null], ["idle", null]],
        );
      assert.equal(s.row().connection, relayCopy.connection.idle);
      assert.equal(s.audited().comparisonCurrent, false);
      assert.notEqual(s.shown(), auditCopy.yes);
      assert.equal(s.lastSync(), START);
    } finally {
      await s.session.close();
    }
  });
}

test("a sync that started before the link restarted does not replace the new link state", async () => {
  const s = await setup();
  const hold = holdAdvertise(s.relay);
  let fresh = () => {};
  try {
    const pending = s.session.syncNow();
    await until(() => hold.held.length === 1, "the old sync");
    assert.ok((await s.session.goOffline()).ok);
    assert.ok((await s.session.goOnline()).ok);
    await until(() => hold.held.length === 2, "the new link's first sync");
    // Keep the new link held, and release only the replies the old sync waits for.
    fresh = hold.held.splice(1, 1)[0]!;
    let done = false;
    const old = pending.finally(() => (done = true));
    await until(() => {
      if (!done) hold.releaseOne();
      return done;
    }, "the old sync");
    assert.ok((await old).ok);
    assert.equal(s.route().connection, "live");
    const held = s.session.read().link.routes.find((r) => r.replica === s.thread)!;
    assert.equal(held.connection, "live");
    // The new subscription has compared nothing yet, so the old link's comparison must not stand in for it.
    assert.equal(held.comparison, null);
    assert.equal(s.audited().comparisonCurrent, false);
    fresh();
    hold.releaseAll();
    await until(() => s.audited().comparisonCurrent, "compared again");
  } finally {
    fresh();
    hold.releaseAll();
    await s.session.close();
  }
});

test("a Thread whose sync ends in the Space pre-sync says it failed (rows 659, 662)", async () => {
  const { relay: relayCopy } = await import("../../src/ui/strings");
  const s = await setup();
  try {
    s.loseAnchorProfile();
    s.feed.relay(s.group.space.replica).connect = () => {
      throw new Error("carrier websocket closed");
    };
    s.clock.advance(60_000);
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.route().connection, "live");
    assert.equal(s.route().comparison, null);
    assert.equal(s.audited().comparisonCurrent, false);
    assert.equal(s.row().connection, relayCopy.syncFailed);
    assert.equal(s.lastSync(), START);
  } finally {
    await s.session.close();
  }
});

for (const [name, spoil, failed] of [
  [
    "fails",
    (relay: import("@treetopdevs/lattice-shell-kit/testing").FakeRelay) => {
      relay.connect = () => {
        throw new Error("carrier websocket closed");
      };
    },
    true,
  ],
  [
    "does not match",
    (relay: import("@treetopdevs/lattice-shell-kit/testing").FakeRelay) => {
      const ids = relay.advertisedIds.bind(relay);
      relay.advertisedIds = () => [...ids(), "advertised-and-never-served"];
    },
    false,
  ],
] as const) {
  test(`a Space sync that ${name} is shown while the Thread sync is still in flight (rows 658, 662)`, async () => {
    const { relay: relayCopy } = await import("../../src/ui/strings");
    const { relayRows } = await import("../../src/ui/group_view");
    const s = await setup();
    const space = s.group.space.replica;
    const hold = holdAdvertise(s.relay);
    try {
      spoil(s.feed.relay(space));
      const pending = s.session.syncNow();
      await until(() => hold.held.length === 1, "the held Thread sync");
      const audited = s.session.read().audit.replicas.find((r) => r.replica === space)!;
      assert.equal(audited.matchesRelay === true && audited.comparisonCurrent, false, "no standing Yes");
      if (failed) {
        const row = relayRows(s.session.read().linkStatus, null, space).find((r) => r.replica === space)!;
        assert.equal(row.connection, relayCopy.syncFailed);
      }
      hold.releaseAll();
      assert.ok((await pending).ok);
    } finally {
      hold.releaseAll();
      await s.session.close();
    }
  });
}

test("changing the routes during a poll stamps no sync and shows no closed comparison (rows 658, 659)", async () => {
  const { loopbackRoutes } = await import("../support/fake_feed_link");
  const s = await setup();
  const space = s.group.space.replica;
  const hold = holdAdvertise(s.feed.relay(space));
  try {
    s.feed.poll();
    await until(() => hold.held.length === 1, "the held Space poll");
    s.clock.advance(60_000);
    const changed = s.link.configure(loopbackRoutes([space], s.group.members[0]!.realm));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.lastSync(), START, "no route compared since");
    assert.equal(s.session.read().audit.replicas.find((r) => r.replica === space)!.comparisonCurrent, false);
    hold.releaseOne();
    await until(() => hold.held.length === 1, "the first sync of the new route set");
    assert.equal(s.lastSync(), START);
    hold.releaseAll();
    await changed;
    await until(() => s.lastSync() === START + 60_000, "the new comparison");
  } finally {
    hold.releaseAll();
    await s.session.close();
  }
});

test("a Thread that recovers after a Space pull says so at once (rows 659, 662)", async () => {
  const { authorTreehouseIssueInvitation } = await import("@treetopdevs/lattice-client");
  const { testIdentity } = await import("../support/group_fixture");
  const { relay: relayCopy } = await import("../../src/ui/strings");
  const s = await setup();
  try {
    const connect = s.relay.connect.bind(s.relay);
    s.relay.connect = () => {
      throw new Error("carrier websocket closed");
    };
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.row().connection, relayCopy.syncFailed);
    s.relay.connect = connect;
    s.clock.advance(60_000);
    const issued = await authorTreehouseIssueInvitation({
      signer: s.group.admin.signer,
      replica: s.group.space.replica,
      frames: s.group.space.frames,
      threadFrames: { [s.thread]: s.group.thread.frames },
      routes: [{ replica: s.thread }],
      recipient: testIdentity("newcomer").pubkey,
    });
    s.feed.seed(s.group.space.replica, [issued.frame]);
    s.feed.hint(s.group.space.replica);
    await until(() => (s.route().comparison ?? null) !== null, "the follow-up Thread sync");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.row().connection, relayCopy.connection.live);
    assert.equal(s.audited().comparisonCurrent, true);
    assert.equal(s.lastSync(), START + 60_000);
  } finally {
    await s.session.close();
  }
});

for (const [name, restart] of [
  [
    "pausing and resuming sync",
    async (s: Awaited<ReturnType<typeof setup>>) => {
      assert.ok((await s.session.goOffline()).ok);
      assert.ok((await s.session.goOnline()).ok);
    },
  ],
  [
    "saving the routes again",
    async (s: Awaited<ReturnType<typeof setup>>) => {
      const { loopbackRoutes } = await import("../support/fake_feed_link");
      await s.link.configure(loopbackRoutes([s.group.space.replica, s.thread], s.group.members[0]!.realm));
    },
  ],
] as const) {
  test(`${name} keeps the last failure until a sync completes (row 662)`, async () => {
    const { relay: relayCopy } = await import("../../src/ui/strings");
    const s = await setup();
    let release = () => {};
    try {
      const connect = s.relay.connect.bind(s.relay);
      s.relay.connect = () => {
        throw new Error("carrier websocket closed");
      };
      assert.ok((await s.session.syncNow()).ok);
      s.relay.connect = connect;
      const hold = holdAdvertise(s.relay);
      release = hold.releaseAll;
      await restart(s);
      await until(() => s.route().connection === "live" && hold.held.length === 1, "the first sync after");
      assert.equal(s.row().connection, relayCopy.syncFailed);
      hold.releaseAll();
      await until(() => s.row().connection === relayCopy.connection.live, "the completed sync");
    } finally {
      release();
      await s.session.close();
    }
  });
}

test("a stopped link reports the refusals its counts use", async () => {
  const s = await setup();
  let release = () => {};
  try {
    assert.ok((await s.session.goOffline()).ok);
    const posted = await s.session.postMessage(s.thread, "refused by the relay");
    assert.ok(posted.ok);
    const id = posted.value.id;
    s.relay.forced.set(id, "rejected");
    assert.ok((await s.session.goOnline()).ok);
    assert.ok((await s.session.syncNow()).ok);
    assert.equal(s.route().refused.length, 1);
    // As a profile written by an older client: the refused id is also in the saved acknowledged set.
    await s.store.mergeSync(s.thread, [], [id]);
    const held = holdAdvertise(s.relay);
    release = held.releaseAll;
    const pending = s.session.syncNow();
    await until(() => held.held.length === 1, "the held sync");
    assert.ok((await s.session.goOffline()).ok);
    held.releaseAll();
    const outcome = await pending;
    assert.ok(outcome.ok);
    const route = outcome.value.routes.find((r) => r.replica === s.thread)!;
    assert.equal(route.pending, 1);
    assert.deepEqual(route.refused.map(([refused]) => refused), [id]);
  } finally {
    release();
    await s.session.close();
  }
});
