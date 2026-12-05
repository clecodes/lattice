import assert from "node:assert/strict";
import { test } from "node:test";

// M1a.7 lifecycle (03, Lifecycle): foreground starts the feed and syncs, background stops it and closes the
// sockets, and neither touches the person's sync setting. The route states are shell-kit's own, over its
// real feed controller and in-process FakeRelays; the relay's log is the reference for what was sent.

async function memberSession() {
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
  const session = createTreehouseSession({
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock: new ManualClock(2_000),
    local,
    link: (host) => (link = feed.link(host)),
  });
  await session.open();
  await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
  return { group, feed, local, session, link: () => link };
}

test("background stops the link and keeps sync on; foreground starts it and sends what was saved", async () => {
  const { group, feed, local, session, link } = await memberSession();
  try {
    assert.ok((await session.goOnline()).ok);
    assert.equal(session.read().linkStatus.pill, "live");

    const away = await session.background();
    assert.ok(away.ok, JSON.stringify(away));
    assert.ok(link().state().routes.every((r) => r.connection === "idle"), "every socket closed in the background");
    assert.equal(local.setting("syncEnabled"), true, "background is not the person turning sync off");

    // A post made while backgrounded (e.g. from a share sheet) stays on this phone until foreground.
    const posted = await session.postMessage(group.thread.replica, "written in the background");
    assert.ok(posted.ok);
    assert.equal(feed.relay(group.thread.replica).log.has(posted.value.id), false, "nothing dials in the background");

    const back = await session.foreground();
    assert.ok(back.ok, JSON.stringify(back));
    assert.equal(session.read().linkStatus.pill, "live");
    assert.ok(feed.relay(group.thread.replica).log.has(posted.value.id), "foreground synced the saved post");
    assert.equal(
      session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === posted.value.id)?.delivery,
      "on_relay",
    );
  } finally {
    await session.close();
  }
});

test("foreground dials nothing while the person has sync off", async () => {
  const { group, feed, session, link } = await memberSession();
  try {
    assert.ok((await session.goOffline()).ok);
    const posted = await session.postMessage(group.thread.replica, "kept on this phone");
    assert.ok(posted.ok);
    const back = await session.foreground();
    assert.ok(back.ok);
    assert.ok(link().state().routes.every((r) => r.connection === "idle"));
    assert.equal(feed.relay(group.thread.replica).log.has(posted.value.id), false);
    assert.equal(session.read().linkStatus.pill, "offline");
  } finally {
    await session.close();
  }
});

test("foreground and background are refused before open", async () => {
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { createFakeFeed } = await import("../support/fake_feed_link");
  const feed = createFakeFeed();
  const session = createTreehouseSession({
    custody: new MemoryKeyCustody(),
    store: new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1)),
    clock: new ManualClock(1),
    local: await openMemoryLocalStore(),
    link: (host) => feed.link(host),
  });
  assert.deepEqual(await session.foreground(), { ok: false, reason: "not_open" });
  assert.deepEqual(await session.background(), { ok: false, reason: "not_open" });
});

/** An AppState stand-in: the binder only needs addEventListener("change") and currentState. */
function fakeAppState(initial: string) {
  const listeners = new Set<(s: string) => void>();
  return {
    currentState: initial,
    addEventListener(_type: "change", listener: (s: string) => void) {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
    emit(state: string) {
      this.currentState = state;
      for (const l of [...listeners]) l(state);
    },
    get count() {
      return listeners.size;
    },
  };
}

test("app state active foregrounds, background backgrounds, inactive does nothing, and transitions run in order", async () => {
  const { bindLifecycle } = await import("../../src/native/lifecycle");
  const appState = fakeAppState("active");
  const calls: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const unbind = bindLifecycle(appState, {
    async foreground() {
      calls.push("foreground:start");
      await Promise.resolve();
      calls.push("foreground:end");
    },
    async background() {
      calls.push("background:start");
      await slow;
      calls.push("background:end");
    },
  });
  appState.emit("inactive");
  appState.emit("background");
  appState.emit("active");
  // The foreground waits for the slower background to finish: the link never starts while it is stopping.
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["background:start"]);
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["background:start", "background:end", "foreground:start", "foreground:end"]);
  // Repeated states collapse: a second active without a background in between does nothing.
  appState.emit("active");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 4);
  unbind();
  assert.equal(appState.count, 0, "unbinding removes the listener");
});

test("a failing transition does not stop the next one", async () => {
  const { bindLifecycle } = await import("../../src/native/lifecycle");
  const appState = fakeAppState("active");
  const calls: string[] = [];
  const unbind = bindLifecycle(appState, {
    async foreground() {
      calls.push("foreground");
    },
    async background() {
      calls.push("background");
      throw new Error("link_failed");
    },
  });
  appState.emit("background");
  appState.emit("active");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["background", "foreground"]);
  unbind();
});

test("a session installed while the app is in the background is backgrounded, in order with transitions", async () => {
  // Review (M1a.7 close): backgrounding while connect() is pending reached no session, and the session that
  // open() then put online kept its sockets in the background. reconcile() re-applies the current state.
  const { bindLifecycle } = await import("../../src/native/lifecycle");
  const appState = fakeAppState("active");
  const calls: string[] = [];
  let installed = false;
  const binding = bindLifecycle(appState, {
    async foreground() {
      if (installed) calls.push("foreground");
    },
    async background() {
      if (installed) calls.push("background");
    },
  });
  appState.emit("background"); // no session yet: a no-op for the target
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, []);
  installed = true;
  binding.reconcile();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["background"], "the new session is stopped because the app is in the background");
  // Active installs do nothing extra: open already went online.
  appState.emit("active");
  binding.reconcile();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["background", "foreground"]);
  binding();
  assert.equal(appState.count, 0);
});

test("a join ceremony's session, open before Open installs it, is the lifecycle target and is reconciled", async () => {
  // Row 624 review round 1: background reached only the installed app session, so the ceremony's own session
  // kept its feed and sockets while the person left to share the acceptance.
  const { bindLifecycle, openSessionTarget } = await import("../../src/native/lifecycle");
  const appState = fakeAppState("active");
  const calls: string[] = [];
  const fake = (name: string) => ({
    async foreground() {
      calls.push(`${name}:foreground`);
    },
    async background() {
      calls.push(`${name}:background`);
    },
  });
  let app: ReturnType<typeof fake> | null = null;
  let ceremony: ReturnType<typeof fake> | null = null;
  const binding = bindLifecycle(appState, openSessionTarget(() => [app, ceremony]));
  appState.emit("background");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [], "nothing open: nothing to stop");
  // Confirm opened the ceremony's session while the app was in the background: reconcile stops it.
  ceremony = fake("ceremony");
  binding.reconcile();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["ceremony:background"]);
  appState.emit("active");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["ceremony:background", "ceremony:foreground"]);
  // Once Open installs a session, that one is the target.
  app = fake("app");
  appState.emit("background");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.slice(2), ["app:background"]);
  binding();
});

test("a join ceremony's session already open when watching starts (resume opened it in the background) is stopped", async () => {
  // Row 624 review round 2: connect's resume opened the saved Group's session while the app was backgrounded;
  // install(null) reconciled nothing and the watcher took that session as already seen, so its sockets stayed.
  // The test drives only the app state and the watcher; it never calls reconcile itself.
  const { bindLifecycle, openSessionTarget, watchCeremonySession } = await import("../../src/native/lifecycle");
  const appState = fakeAppState("active");
  const calls: string[] = [];
  const fake = (name: string) => ({
    async foreground() {
      calls.push(`${name}:foreground`);
    },
    async background() {
      calls.push(`${name}:background`);
    },
  });
  let app: ReturnType<typeof fake> | null = null;
  let ceremony: ReturnType<typeof fake> | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  const binding = bindLifecycle(appState, openSessionTarget(() => [app, ceremony]));
  appState.emit("background"); // during connect: nothing open yet
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, []);
  ceremony = fake("ceremony"); // resume opened the saved Group's session
  const stop = watchCeremonySession({
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    opened: () => ceremony,
    installed: () => app,
    reconcile: binding.reconcile,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["ceremony:background"], "stopped when watching starts");
  notify(); // a later ceremony step with the same session changes nothing
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["ceremony:background"]);
  ceremony = fake("replacement"); // a replacement offer opened a new session, still in the background
  notify();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ["ceremony:background", "replacement:background"]);
  stop();
  assert.equal(listeners.size, 0);
  // In the foreground, a session opened at watch start is left online.
  const active = fakeAppState("active");
  const activeCalls: string[] = [];
  const binding2 = bindLifecycle(active, { foreground: async () => activeCalls.push("f"), background: async () => activeCalls.push("b") });
  watchCeremonySession({ subscribe: () => () => undefined, opened: () => ceremony, installed: () => null, reconcile: binding2.reconcile })();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(activeCalls, []);
  binding();
  binding2();
});

test("a read model source keeps the identical snapshot until the selected model changes", async () => {
  const { readModelSource } = await import("../../src/ui/read_model_source");
  const { group, session } = await memberSession();
  try {
    const source = readModelSource(session, (m) => m.timelines[group.thread.replica] ?? null);
    const first = source.getSnapshot();
    assert.ok(first, "the thread timeline is projected");
    assert.equal(source.getSnapshot(), first, "no change, identical snapshot (useSyncExternalStore must not loop)");
    let notified = 0;
    const off = source.subscribe(() => notified++);
    // A change elsewhere (the Space's route state) does not notify a thread selector whose value is unchanged.
    await session.setPetname(group.admin.pubkey, "Ada");
    assert.equal(notified, 0);
    assert.equal(source.getSnapshot(), first);
    const posted = await session.postMessage(group.thread.replica, "new");
    assert.ok(posted.ok);
    assert.ok(notified > 0, "a post notifies");
    assert.notEqual(source.getSnapshot(), first);
    off();

    // No session yet: a stable null snapshot and a no-op subscription.
    const none = readModelSource(null, (m) => m.threads);
    assert.equal(none.getSnapshot(), null);
    assert.equal(none.getSnapshot(), none.getSnapshot());
    none.subscribe(() => undefined)();
  } finally {
    await session.close();
  }
});

test("dropping a join ceremony closes the app session it opened, once (#267 review)", async () => {
  const { closeJoiner } = await import("../../src/native/lifecycle");
  const log: string[] = [];
  const app = { close: async () => void log.push("app") };
  const joiner = (held: typeof app | null, fail = false) => ({
    ceremony: {
      close: async () => {
        log.push("ceremony");
        if (fail) throw new Error("close_failed");
      },
    },
    app: () => held,
  });
  await closeJoiner(joiner(app), null);
  assert.deepEqual(log, ["ceremony", "app"], "the replica handle is released with the ceremony");
  log.length = 0;
  await closeJoiner(joiner(app), app);
  assert.deepEqual(log, ["ceremony"], "the installed app session is the caller's to close");
  log.length = 0;
  await closeJoiner(joiner(null), null);
  await closeJoiner(null, null);
  assert.deepEqual(log, ["ceremony"]);
  // A session that opens while the ceremony closes (its close waits for the open in flight) is closed too.
  log.length = 0;
  let late: typeof app | null = null;
  await closeJoiner({ ceremony: { close: async () => void ((late = app), log.push("ceremony")) }, app: () => late }, null);
  assert.deepEqual(log, ["ceremony", "app"]);
  log.length = 0;
  await assert.rejects(closeJoiner(joiner(app, true), null), /close_failed/);
  assert.deepEqual(log, ["ceremony", "app"], "the handle is released even when the ceremony's close rejects");
});
