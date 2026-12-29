import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppSession } from "../../src/native/app_session";
import type { AppStateLike } from "../../src/native/lifecycle";
import type { Connected, Lease } from "../../src/native/session_owner";

// The session owner (03, One owner, one lease): every race a reconnect, a role switch, a re-sync or an unmount can
// lose, over fake sessions and ceremonies. Each connect closes what it made and nothing else.

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

async function setup() {
  const { createSessionOwner, LeaseEnded } = await import("../../src/native/session_owner");
  const log: string[] = [];
  let reconciled = 0;
  const owner = createSessionOwner({
    stage: null,
    error: null,
    describe: (app) => ({ error: null, notice: `installed ${app.storeName}` }),
    opened: () => void reconciled++,
  });
  const fakeApp = (name: string, opts: { close?: () => Promise<void>; resync?: AppSession["resync"] } = {}): AppSession => {
    let closing: Promise<void> | null = null;
    return {
      storeName: name,
      session: {
        foreground: async () => void log.push(`${name}:foreground`),
        background: async () => void log.push(`${name}:background`),
      },
      // One shared close, as openAppSession gives.
      close: () =>
        (closing ??= (async () => {
          log.push(`${name}:closing`);
          await opts.close?.();
          log.push(`${name}:closed`);
        })()),
      resync: opts.resync ?? (async () => assert.fail("no re-sync expected")),
    } as unknown as AppSession;
  };
  const fakeJoiner = (name: string, app: () => AppSession | null, finish: () => Promise<{ ok: boolean }> = async () => ({ ok: true })) =>
    ({
      ceremony: { finish, close: async () => void log.push(`${name}:closed`) },
      custody: { identity: () => ({ publicKeyBase64: `${name}-key` }) },
      app,
    }) as unknown as NonNullable<Connected["joiner"]>;
  const connected = (part: Partial<Connected>): Connected => ({ identity: null, app: null, detail: null, stage: "group", joiner: null, openAdmin: null, ...part });
  /** A connect that opens one app session. */
  const opens = (app: AppSession) => async (lease: Lease) => connected({ app: await lease.open(async () => app) });
  return { owner, LeaseEnded, log, fakeApp, fakeJoiner, connected, opens, reconciled: () => reconciled };
}

test("a later connect replaces the first at once and opens only after its session has closed", async () => {
  const t = await setup();
  const closing = gate();
  await t.owner.connect(t.opens(t.fakeApp("a", { close: () => closing.wait })));
  assert.equal(t.owner.snapshot().app?.storeName, "a");
  assert.equal(t.owner.snapshot().notice, "installed a");
  const first = t.owner.snapshot().lease;

  const next = t.owner.connect(async (lease) => {
    t.log.push("b:building");
    return t.opens(t.fakeApp("b"))(lease);
  });
  assert.deepEqual([t.owner.snapshot().app, t.owner.snapshot().loading, t.owner.snapshot().notice], [null, true, null], "nothing of the first stays shown");
  assert.notEqual(t.owner.snapshot().lease, first);
  await settle();
  assert.deepEqual(t.log, ["a:closing"], "the replica file is still held");
  closing.open();
  await next;
  assert.deepEqual(t.log, ["a:closing", "a:closed", "b:building"]);
  assert.equal(t.owner.snapshot().app?.storeName, "b");
  assert.equal(t.owner.snapshot().loading, false);
});

test("a superseded connect publishes nothing, closes only what it made, and never touches the newer joiner", async () => {
  const t = await setup();
  const manifest = gate();
  let late: unknown = null;
  const slow = t.owner.connect(async (lease) => {
    await manifest.wait; // a manifest fetch that hangs: it must not block the Reconnect meant to rescue it
    try {
      lease.hold(t.fakeJoiner("old", () => null).ceremony);
    } catch (error) {
      late = error;
      throw error;
    }
    return t.connected({ detail: "old" });
  });
  await settle();
  const joiner = t.fakeJoiner("new", () => null);
  await t.owner.connect(async (lease) => {
    lease.hold(joiner.ceremony);
    return t.connected({ stage: "joining", detail: "new", joiner });
  });
  manifest.open();
  await slow;
  await settle();
  assert.ok(late instanceof t.LeaseEnded);
  assert.deepEqual(t.log, ["old:closed"], "the newer ceremony is open");
  assert.equal(t.owner.snapshot().joiner, joiner.ceremony);
  assert.equal(t.owner.snapshot().detail, "new");
  assert.equal(t.owner.snapshot().error, null, "a superseded connect is not an error");
});

test("a connect hears that it is shown once it is, and never when it was superseded or failed", async () => {
  const t = await setup();
  const heard: string[] = [];
  const named = (name: string) => t.connected({ detail: name, shown: () => void heard.push(`${name}:${t.owner.snapshot().detail}`) });
  await t.owner.connect(async () => named("a"));
  const slow = gate();
  const superseded = t.owner.connect(async () => (await slow.wait, named("b")));
  await settle();
  const failed = t.owner.connect(async () => Promise.reject(new Error("offline")));
  slow.open();
  await Promise.all([superseded, failed]);
  assert.deepEqual(heard, ["a:a"]);
});

test("a session still opening when its connect is replaced is closed before the next one opens", async () => {
  const t = await setup();
  const opening = gate();
  const first = t.owner.connect((lease) =>
    lease
      .open(async () => {
        await opening.wait;
        t.log.push("a:opened");
        return t.fakeApp("a");
      })
      .then((app) => t.connected({ app })),
  );
  await settle();
  const second = t.owner.connect(t.opens(t.fakeApp("b")));
  // A third connect before the second ever waited its turn still waits for the first one's file.
  const third = t.owner.connect(async (lease) => {
    t.log.push("c:building");
    return t.opens(t.fakeApp("c"))(lease);
  });
  await settle();
  assert.deepEqual(t.log, []);
  opening.open();
  await Promise.all([first, second, third]);
  assert.deepEqual(t.log, ["a:opened", "a:closing", "a:closed", "c:building"], "b was superseded and never opened");
  assert.equal(t.owner.snapshot().app?.storeName, "c");
});

test("an ended lease opens nothing", async () => {
  const t = await setup();
  let kept!: Lease;
  await t.owner.connect(async (lease) => {
    kept = lease;
    return t.connected({});
  });
  assert.equal(kept.live, true);
  await t.owner.end();
  assert.equal(kept.live, false);
  await assert.rejects(kept.open(async () => assert.fail("opened")), t.LeaseEnded);
  assert.equal(t.owner.snapshot().loading, false);
});

test("Open installs the ceremony's session, unless a reconnect came while it finished", async () => {
  const t = await setup();
  const app = t.fakeApp("a");
  const joined = async (lease: Lease, finish?: () => Promise<{ ok: boolean }>) => {
    const joiner = t.fakeJoiner("join", () => app, finish);
    lease.hold(joiner.ceremony);
    await lease.open(async () => app);
    return t.connected({ stage: "joining", joiner });
  };
  await t.owner.connect((lease) => joined(lease));
  assert.equal(t.owner.snapshot().app, null, "not installed before Open");
  t.owner.keyCreated();
  assert.equal(t.owner.snapshot().identity?.publicKeyBase64, "join-key");
  assert.equal(await t.owner.finishJoin(), true);
  assert.equal(t.owner.snapshot().app, app);
  assert.equal(t.owner.snapshot().stage, "group");
  // The ceremony is closed first, then the app session it opened, once.
  await t.owner.end();
  assert.deepEqual(t.log, ["join:closed", "a:closing", "a:closed"]);

  const u = await setup();
  const finishing = gate();
  const stale = u.fakeApp("a");
  await u.owner.connect(async (lease) => {
    const joiner = u.fakeJoiner("join", () => stale, async () => (await finishing.wait, { ok: true }));
    lease.hold(joiner.ceremony);
    await lease.open(async () => stale);
    return u.connected({ stage: "joining", joiner });
  });
  const opened = u.owner.finishJoin();
  await u.owner.connect(u.opens(u.fakeApp("b")));
  finishing.open();
  assert.equal(await opened, false);
  assert.equal(u.owner.snapshot().app?.storeName, "b", "the reconnect's session stays installed");
  assert.equal(await u.owner.finishJoin(), false, "no ceremony in the new lease");
});

test("a re-sync installs the fresh session, and one that is superseded or stale installs nothing", async () => {
  const t = await setup();
  const fresh = t.fakeApp("a.1");
  const a = t.fakeApp("a", { resync: async () => (await a.close(), fresh) });
  await t.owner.connect(t.opens(a));
  const run = t.owner.resync(a);
  assert.equal(t.owner.snapshot().resyncing, true);
  await Promise.all([run, t.owner.resync(a)]); // a second confirmation is ignored
  assert.equal(t.owner.snapshot().app, fresh);
  assert.equal(t.owner.snapshot().resyncing, false);
  await t.owner.resync(a); // an alert left open over the replaced session
  assert.equal(t.owner.snapshot().app, fresh);

  // Replaced while it runs: the pointer check says no, and the next connect waits until it has settled.
  const u = await setup();
  const running = gate();
  const b = u.fakeApp("b", {
    resync: async (current) => {
      await running.wait;
      u.log.push(`current:${current!()}`);
      throw new Error("resync_superseded");
    },
  });
  await u.owner.connect(u.opens(b));
  const resync = u.owner.resync(b);
  await settle();
  const next = u.owner.connect(async (lease) => {
    u.log.push("c:building");
    return u.opens(u.fakeApp("c"))(lease);
  });
  await settle();
  running.open();
  await Promise.all([resync, next]);
  assert.deepEqual(u.log, ["b:closing", "b:closed", "current:false", "c:building"]);
  assert.deepEqual([u.owner.snapshot().error, u.owner.snapshot().resyncing], [null, false]);

  // Replaced in the same turn the fresh session arrives: the owner asks again after its own await.
  for (let turns = 0; turns < 8; turns++) {
    const w = await setup();
    const arrives = gate();
    const e = w.fakeApp("e", { resync: async () => (await arrives.wait, w.fakeApp("e.1")) });
    await w.owner.connect(w.opens(e));
    const stale = w.owner.resync(e);
    arrives.open();
    for (let i = 0; i < turns; i++) await Promise.resolve();
    const later = w.owner.connect(async () => w.connected({ stage: "joining" }));
    await Promise.all([stale, later]);
    assert.deepEqual([w.owner.snapshot().app, w.owner.snapshot().notice], [null, null], `reconnect after ${turns} turns`);
  }

  // A failed one keeps the session and says why.
  const v = await setup();
  const d = v.fakeApp("d", { resync: async () => Promise.reject(new Error("no_relay")) });
  await v.owner.connect(v.opens(d));
  await v.owner.resync(d);
  assert.deepEqual([v.owner.snapshot().app, v.owner.snapshot().error, v.owner.snapshot().resyncing], [d, "no_relay", false]);
  assert.deepEqual(v.log, []);
});

test("a connect that fails closes what it had made; a failed close is reported once and the next connect works", async () => {
  const t = await setup();
  await t.owner.connect(async (lease) => {
    lease.hold(t.fakeJoiner("join", () => null).ceremony);
    await lease.open(async () => t.fakeApp("a"));
    throw new Error("manifest_unreachable");
  });
  assert.deepEqual([t.owner.snapshot().failed, t.owner.snapshot().loading, t.owner.snapshot().error], [true, false, "manifest_unreachable"]);
  await t.owner.connect(t.opens(t.fakeApp("b", { close: async () => Promise.reject(new Error("close_failed")) })));
  assert.deepEqual(t.log, ["join:closed", "a:closing", "a:closed"]);
  assert.equal(t.owner.snapshot().failed, false);

  await t.owner.connect(async () => assert.fail("built over a file that did not close"));
  assert.equal(t.owner.snapshot().error, "close_failed");
  await t.owner.connect(t.opens(t.fakeApp("c")));
  assert.equal(t.owner.snapshot().app?.storeName, "c");
});

test("a ceremony whose close fails still releases the app session it opened", async () => {
  const t = await setup();
  await t.owner.connect(async (lease) => {
    lease.hold({ close: () => Promise.reject(new Error("ceremony_failed")) });
    await lease.open(async () => t.fakeApp("a"));
    return t.connected({ stage: "joining" });
  });
  await assert.rejects(t.owner.end(), /ceremony_failed/);
  assert.deepEqual(t.log, ["a:closing", "a:closed"]);
});

test("each installed session gets its own Invite ceremony, queued behind the last one's drain, which never holds up a reconnect", async () => {
  const t = await setup();
  const step = gate();
  const afters: (Promise<void> | undefined)[] = [];
  const openAdmin = ((app: AppSession, after?: Promise<void>) => {
    afters.push(after);
    return {
      resume: async () => void t.log.push(`${app.storeName}:invite`),
      close: () => (t.log.push(`${app.storeName}:invite closing`), step.wait),
    };
  }) as unknown as NonNullable<Connected["openAdmin"]>;
  const opens = (name: string) => async (lease: Lease) => t.connected({ app: await lease.open(async () => t.fakeApp(name)), openAdmin });
  await t.owner.connect(opens("a"));
  // The old one's step waits on custody for good; the reconnect goes ahead.
  await t.owner.connect(opens("b"));
  assert.equal(t.owner.snapshot().app?.storeName, "b");
  assert.deepEqual(t.log, ["a:invite", "a:invite closing", "a:closing", "a:closed", "b:invite"]);
  assert.equal(afters[0], undefined);
  assert.equal(afters[1], step.wait);
  step.open();
});

test("a lease closes its session before it opens another, and what borrows it sees the one open now", async () => {
  const t = await setup();
  let lease!: Lease;
  const fresh = t.fakeApp("a.1");
  const a = t.fakeApp("a", { resync: async () => (await a.close(), fresh) });
  await t.owner.connect(async (held) => ((lease = held), t.opens(a)(held)));
  assert.equal(lease.session, a);
  await t.owner.resync(a);
  assert.equal(lease.session, fresh, "a re-sync's fresh session");

  t.log.length = 0;
  const b = t.fakeApp("b");
  await lease.replace(async () => (t.log.push("b:opening"), b));
  assert.deepEqual(t.log, ["a.1:closing", "a.1:closed", "b:opening"], "never two on one replica file");
  assert.equal(lease.session, b);
  await lease.closeSession();
  assert.equal(lease.session, null, "a left Group leaves none");
  await lease.open(async () => t.fakeApp("c"));
  await t.owner.end();
  assert.equal(lease.session, null);
  await assert.rejects(lease.replace(async () => assert.fail("opened on an ended lease")), t.LeaseEnded);

  // Two at once take turns, and a close asked for meanwhile leaves nothing open.
  const w = await setup();
  const first = gate();
  await w.owner.connect(async (held) => ((lease = held), w.opens(w.fakeApp("a"))(held)));
  const one = lease.replace(async () => (w.log.push("b:opening"), await first.wait, w.fakeApp("b")));
  const two = lease.replace(async () => (w.log.push("c:opening"), w.fakeApp("c")));
  const left = lease.closeSession();
  await settle();
  first.open();
  await Promise.all([one, two, left]);
  assert.deepEqual(w.log, ["a:closing", "a:closed", "b:opening", "b:closing", "b:closed", "c:opening", "c:closing", "c:closed"]);
  assert.equal(lease.session, null);

  // One that cannot close may still hold its file: nothing opens beside it, and the end of the lease reports it.
  const u = await setup();
  await u.owner.connect(async (held) => ((lease = held), u.opens(u.fakeApp("stuck", { close: () => Promise.reject(new Error("close_failed")) }))(held)));
  for (let i = 0; i < 2; i++) await assert.rejects(lease.replace(async () => assert.fail("opened beside it")), /close_failed/);
  await assert.rejects(u.owner.end(), /close_failed/);

  // Ended while the old one closes: nothing opens, and the next connect waits for that close.
  const v = await setup();
  const closing = gate();
  await v.owner.connect(async (held) => ((lease = held), v.opens(v.fakeApp("d", { close: () => closing.wait }))(held)));
  const replacing = lease.replace(async () => assert.fail("opened on an ended lease"));
  const next = v.owner.connect(v.opens(v.fakeApp("e")));
  closing.open();
  await assert.rejects(replacing, v.LeaseEnded);
  await next;
  assert.equal(v.owner.snapshot().app?.storeName, "e");

  // A close still waiting its turn when the lease ends starts nothing beside the drain.
  const x = await setup();
  const held1 = gate();
  await x.owner.connect(async (held) => ((lease = held), x.opens(x.fakeApp("a", { close: async () => (await held1.wait, Promise.reject(new Error("close_failed"))) }))(held)));
  const queued = [lease.replace(async () => assert.fail("opened on an ended lease")), lease.closeSession()];
  await settle();
  const ended = x.owner.end();
  held1.open();
  await assert.rejects(ended, /close_failed/);
  await assert.rejects(queued[0]!, /close_failed/);
  await assert.rejects(queued[1]!, x.LeaseEnded);
  assert.deepEqual(x.log, ["a:closing"]);
});

test("the lifecycle reaches the session opened last, before Open installs it too, and stops one opened in the background", async () => {
  const { bindLifecycle } = await import("../../src/native/lifecycle");
  const { createSessionOwner } = await import("../../src/native/session_owner");
  const t = await setup();
  const listeners = new Set<(state: string) => void>();
  const appState: AppStateLike = { currentState: "active", addEventListener: (_type, l) => (listeners.add(l), { remove: () => void listeners.delete(l) }) };
  const emit = (state: string) => listeners.forEach((l) => l(state));
  const owner = createSessionOwner({ stage: null, error: null, describe: () => ({ error: null, notice: null }), opened: () => binding.reconcile() });
  const binding = bindLifecycle(appState, owner.target);
  emit("background"); // during connect, with nothing open
  let lease!: Lease;
  const joiner = t.fakeJoiner("join", () => null);
  await owner.connect(async (held) => {
    lease = held;
    // resume opens the saved Group's session before the connect has returned
    await held.open(async () => t.fakeApp("saved"));
    emit("active");
    emit("background");
    await settle();
    assert.deepEqual(t.log, [], "left alone while resume still uses it");
    return t.connected({ stage: "joining", joiner });
  });
  await settle();
  assert.deepEqual(t.log, ["saved:background"]);
  await lease.open(async () => t.fakeApp("replacement")); // a replacement offer opened a new session
  await settle();
  assert.deepEqual(t.log, ["saved:background", "saved:closing", "saved:closed", "replacement:background"]);
  emit("active");
  await settle();
  assert.deepEqual(t.log.slice(4), ["replacement:foreground"]);
  await owner.end();
  t.log.length = 0;
  emit("background");
  await settle();
  assert.deepEqual(t.log, [], "nothing is open after the lease ended");
  // A problem screen (the key could not be read once the session was open): coming back never takes it online.
  await owner.connect(async (held) => {
    await held.open(async () => t.fakeApp("problem"));
    return t.connected({ stage: "key_mismatch" });
  });
  emit("active");
  await settle();
  assert.deepEqual(t.log, ["problem:closing", "problem:closed"], "nor is it left open behind the screen");
  binding();
});

test("a connect given a stage shows it at once and keeps it when it fails; one without keeps the stage before", async () => {
  const t = await setup();
  await t.owner.connect(async () => t.connected({ stage: "joining" }));
  const offline = async () => {
    throw new Error("offline");
  };
  await t.owner.connect(offline);
  assert.equal(t.owner.snapshot().stage, "joining");
  const next = t.owner.connect(offline, "group");
  assert.equal(t.owner.snapshot().stage, "group");
  await next;
  assert.deepEqual([t.owner.snapshot().stage, t.owner.snapshot().error], ["group", "offline"]);
});

test("a rejoin is told each time another session is installed, before the screens see that session", async () => {
  const t = await setup();
  const seen: (string | undefined)[] = [];
  const fresh = t.fakeApp("fresh");
  const from = t.fakeApp("from", { resync: async () => fresh });
  await t.owner.connect(async (lease) => {
    await lease.open(async () => from);
    const rejoin = { refresh: () => void seen.push(lease.session?.storeName) } as unknown as NonNullable<Connected["rejoin"]>;
    return t.connected({ app: from, rejoin });
  });
  assert.deepEqual(seen, ["from"]);
  assert.ok(t.owner.snapshot().rejoin);
  await t.owner.resync(from);
  assert.deepEqual(seen, ["from", "fresh"], "the re-synced session, not the closed one");
  await t.owner.end();
  assert.equal(t.owner.snapshot().rejoin, null);
});
