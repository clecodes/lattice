import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { DemoOwnKeyStatus } from "../../src/demo/copy";
import { demoTransportRealm } from "../../src/demo/admission";
import { createDemoOwnKey } from "../../src/demo/own_key";
import { openMemoryLocalStore } from "../../src/local/local_store";
import { openSavedGroup } from "../../src/native/app_session";
import type { AppSession } from "../../src/native/app_session";
import { pubkeyColor, pubkeyFingerprint } from "../../src/native/custody";
import type { MobileIdentity } from "../../src/native/custody";
import { systemClock } from "../../src/session/memory/clock";
import { drive, launchAdmin, PhoneDisks, poolIdentity, withThreadsRefused } from "../support/ceremony_harness";
import { startDemoCeremonyEnv, startOwnKeyJoiner } from "../support/demo_ceremony_env";
import type { DemoCeremonyEnv } from "../support/demo_ceremony_env";
import { nodeSqliteDb } from "../support/node_sqlite";

// Rows 675 and 645 (demo scaffolding; Core evidence): the demo join can reconnect, and redials after a late admit
// answer.

test("the join screen offers Reconnect for the statuses that leave the own join stopped, and no other", async () => {
  const { ownKeyStopped } = await import("../../src/demo/copy");
  const stopped: DemoOwnKeyStatus[] = ["reconnect_needed", "refused", "failed", "no_demo_access", "key_in_use"];
  const running: DemoOwnKeyStatus[] = ["not_asked", "other_relay", "admitting", "admitted", "reconnecting", "read_only", "full", "rate_limited", "no_key"];
  for (const status of stopped) assert.equal(ownKeyStopped(status), true, status);
  for (const status of running) assert.equal(ownKeyStopped(status), false, status);
});

const cleanups: (() => Promise<unknown> | unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
});

// One real local demo-admission relay for the redial tests.
let envPromise: Promise<DemoCeremonyEnv> | null = null;
const relayEnv = () =>
  (envPromise ??= startDemoCeremonyEnv().then((env) => {
    cleanups.push(() => env.stop());
    return env;
  }));

/**
 * A phone on the own-key choice whose key the relay lists in its manifest (the observer), so only the offer's realm
 * is let in. Its first admit answers 502, so the open dials the derived realm and the routes are refused; later
 * admits get `later`.
 */
async function listedKeyBehindALateAnswer(later: (url: string, init: RequestInit) => Promise<Response>) {
  const env = await relayEnv();
  const { pubkey, signer } = env.observer;
  const identity: MobileIdentity = {
    realm: "observer",
    publicKey: signer.publicKey,
    publicKeyBase64: pubkey,
    fingerprint: pubkeyFingerprint(pubkey),
    color: pubkeyColor(pubkey),
    source: "demo-seed",
    signer: signer as MobileIdentity["signer"],
  };
  const root = mkdtempSync(join(tmpdir(), "treehouse-late-answer-"));
  const handles: { close(): void }[] = [];
  const deps = {
    local: await openMemoryLocalStore(),
    clock: systemClock,
    openReplicaDb: async (name: string) => {
      const db = nodeSqliteDb(join(root, name));
      handles.push(db);
      return db;
    },
    readLegacyProfiles: async () => null,
    link: { pollMs: 0 },
  };
  const admits = { count: 0 };
  const ownKey = createDemoOwnKey({
    origin: env.admitOrigin,
    deps,
    readmitIntervalMs: 0,
    fetch: async (url, init) => (++admits.count === 1 ? new Response("", { status: 502 }) : later(url, init as RequestInit)),
  });
  const app = await ownKey.openGroup(identity, { localRealm: "observer", space: env.group.space.replica, routes: env.routes });
  cleanups.push(async () => {
    ownKey.close();
    await app.close().catch(() => undefined);
    for (const db of handles) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { app, ownKey, admits };
}

/** Every route live, or the state they were left in once the deadline passed. */
async function routesLive(app: AppSession): Promise<string[]> {
  const end = Date.now() + 60_000;
  for (;;) {
    const states = app.session.read().link.routes.map((r) => r.connection);
    if ((states.length > 0 && states.every((s) => s === "live")) || Date.now() > end) return states;
    await new Promise((r) => setTimeout(r, 150));
  }
}

test("a late key_in_use redials the saved routes under the offer's realm in the same app session", { timeout: 300_000 }, async () => {
  const { app, ownKey, admits } = await listedKeyBehindALateAnswer((url, init) => fetch(url, init));
  const session = app.session;
  assert.deepEqual(await routesLive(app), ["live", "live"]);
  assert.equal(app.session, session);
  assert.equal(app.routeConfig.localRealm, "observer");
  assert.equal(ownKey.dialedRealm(), "observer");
  assert.equal(ownKey.status(), "key_in_use");
  assert.equal(ownKey.joinStopped(), false, "the join moves again, whatever the answer was");
  assert.equal(admits.count, 2);
});

test("a late no demo access answer redials under the offer's realm too", { timeout: 300_000 }, async () => {
  const { app, ownKey, admits } = await listedKeyBehindALateAnswer(async () => new Response("", { status: 404 }));
  assert.deepEqual(await routesLive(app), ["live", "live"]);
  assert.equal(app.routeConfig.localRealm, "observer");
  assert.equal(ownKey.dialedRealm(), "observer");
  assert.equal(ownKey.status(), "no_demo_access");
  assert.equal(admits.count, 2);
});

/** The observer's key as a phone identity under `realm`, with an app-session environment of its own. */
async function observerPhone(realm: (publicKeyBase64: string) => string = () => "observer", pollMs = 0) {
  const env = await relayEnv();
  const { pubkey, signer } = env.observer;
  const identity: MobileIdentity = {
    realm: realm(pubkey),
    publicKey: signer.publicKey,
    publicKeyBase64: pubkey,
    fingerprint: pubkeyFingerprint(pubkey),
    color: pubkeyColor(pubkey),
    source: "demo-seed",
    signer: signer as MobileIdentity["signer"],
  };
  const root = mkdtempSync(join(tmpdir(), "treehouse-observer-phone-"));
  const handles: { close(): void }[] = [];
  cleanups.push(() => {
    for (const db of handles) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const deps = {
    local: await openMemoryLocalStore(),
    clock: systemClock,
    openReplicaDb: async (name: string) => {
      const db = nodeSqliteDb(join(root, name));
      handles.push(db);
      return db;
    },
    readLegacyProfiles: async () => null,
    link: { pollMs },
  };
  const group = { localRealm: identity.realm, space: env.group.space.replica, routes: env.routes };
  return { env, identity, deps, group };
}

test("a Group on another host never sends the key to the demo origin, whatever realm its offer names", { timeout: 300_000 }, async () => {
  const { identity, deps, group } = await observerPhone(demoTransportRealm);
  const sent: string[] = [];
  const ownKey = createDemoOwnKey({
    origin: "http://demo.elsewhere.example",
    deps,
    readmitIntervalMs: 0,
    fetch: async (url) => (sent.push(url), new Response("", { status: 502 })),
  });
  const app = await ownKey.openGroup(identity, group);
  cleanups.push(async () => {
    ownKey.close();
    await app.close();
  });
  // The relay refuses this realm for this key, which is what would start a re-admission.
  await app.session.syncNow().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1_000));
  assert.ok(app.session.read().link.routes.some((r) => r.connection === "refused"));
  assert.equal(ownKey.status(), "other_relay");
  assert.deepEqual(sent, []);
});

test("a rejected redial leaves the advertised realm as it was", { timeout: 300_000 }, async () => {
  const { identity, deps, group } = await observerPhone();
  const app = await openSavedGroup(deps, identity, group);
  cleanups.push(() => app.close());
  await assert.rejects(app.redial("  "));
  assert.equal(app.routeConfig.localRealm, "observer");
});

test("closing while redials are in flight leaves no feed poll running", { timeout: 300_000 }, async () => {
  const POLL_MS = 4_321;
  const polls = new Set<unknown>();
  const set = globalThis.setInterval;
  const clear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    const handle = set(fn, ms, ...rest);
    if (ms === POLL_MS) polls.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    polls.delete(handle);
    clear(handle);
  }) as typeof clearInterval;
  try {
    const { identity, deps, group } = await observerPhone(undefined, POLL_MS);
    for (const redials of [1, 2]) {
      const app = await openSavedGroup(deps, identity, group);
      assert.deepEqual(await routesLive(app), ["live", "live"]);
      assert.equal(polls.size, 1);
      const running = Array.from({ length: redials }, () => app.redial().catch(() => undefined));
      await app.close();
      await Promise.all(running);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(polls.size, 0, `${redials} redial(s) in flight at close`);
    }
  } finally {
    for (const handle of polls) clear(handle as ReturnType<typeof setInterval>);
    globalThis.setInterval = set;
    globalThis.clearInterval = clear;
  }
});

// Two joiners whose keys the relay lists: one hears 409 at once, the other only after its check was refused.
test("a late answer finishes the join's check without a tap, ending as the answer-first join does", { timeout: 400_000 }, async () => {
  const env = await startDemoCeremonyEnv([poolIdentity(0), poolIdentity(1)]);
  cleanups.push(() => env.stop());
  const admin = await launchAdmin(env, new PhoneDisks());
  cleanups.push(() => admin.close());
  const end = async (slot: number, late: boolean) => {
    let answering = !late;
    const joiner = await startOwnKeyJoiner(env, slot, {
      readmitIntervalMs: 0,
      fetch: async (url, init) => (answering ? fetch(url, init as RequestInit) : new Response("", { status: 502 })),
    });
    cleanups.push(() => joiner.close());
    const run = drive({ joiner: joiner.phone, admin, slot, artifacts: {} }, { deadlineMs: 240_000 });
    if (late) {
      await assert.rejects(run, /verify refused relay_refused/);
      answering = true;
      const deadline = Date.now() + 60_000;
      while (joiner.phone.ceremony.state().step !== "invitation_verified" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 150));
      const view = joiner.phone.ceremony.state();
      assert.deepEqual([view.step, view.refusal], ["invitation_verified", null]);
    } else assert.equal(await run, "ready");
    return { realm: joiner.app()?.routeConfig.localRealm === `j-0${slot}`, status: joiner.ownKey.status() };
  };
  const first = await end(0, false);
  assert.deepEqual(first, { realm: true, status: "key_in_use" });
  assert.deepEqual(await end(1, true), first);
});

/** Waits for `done`, failing by name once the deadline passed. */
async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 60_000;
  while (!done()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const pause = () => new Promise((r) => setTimeout(r, 500));

// The offer names a relay key the Thread routes refuse. Waiting for every route would never check again.
test("a late answer finishes the join's check while a Thread route stays refused", { timeout: 400_000 }, async () => {
  const env = withThreadsRefused(await startDemoCeremonyEnv([poolIdentity(0)]));
  cleanups.push(() => env.stop());
  const admin = await launchAdmin(env, new PhoneDisks());
  cleanups.push(() => admin.close());
  let answering = false;
  const joiner = await startOwnKeyJoiner(env, 0, {
    readmitIntervalMs: 0,
    fetch: async (url, init) => (answering ? fetch(url, init as RequestInit) : new Response("", { status: 502 })),
  });
  cleanups.push(() => joiner.close());
  await assert.rejects(drive({ joiner: joiner.phone, admin, slot: 0, artifacts: {} }, { deadlineMs: 240_000 }), /verify refused relay_refused/);
  answering = true;
  await until(() => joiner.phone.ceremony.state().step === "invitation_verified", "the check");
  const states = joiner.app()!.session.read().link.routes.map((r) => [r.replica === env.group.space.replica, r.connection]);
  assert.ok(states.some(([space, state]) => space && state === "live"));
  assert.ok(states.every(([space, state]) => space || state !== "live"));
});

test("a late answer heard in the background finishes the join once the link runs again", { timeout: 400_000 }, async () => {
  const env = await startDemoCeremonyEnv([poolIdentity(0)]);
  cleanups.push(() => env.stop());
  const admin = await launchAdmin(env, new PhoneDisks());
  cleanups.push(() => admin.close());
  // Every admit fails until the check has been refused; the next one is held, then reaches the relay.
  let hold = false;
  let pending = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const joiner = await startOwnKeyJoiner(env, 0, {
    readmitIntervalMs: 0,
    fetch: async (url, init) => {
      if (!hold) return new Response("", { status: 502 });
      pending = true;
      await held;
      return fetch(url, init as RequestInit);
    },
  });
  cleanups.push(() => joiner.close());
  cleanups.push(release);
  await assert.rejects(drive({ joiner: joiner.phone, admin, slot: 0, artifacts: {} }, { deadlineMs: 240_000 }), /verify refused relay_refused/);
  hold = true;
  await until(() => pending, "the re-admission");
  await joiner.app()!.session.background();
  release();
  await until(() => joiner.ownKey.dialedRealm() === "j-00", "the redial");
  await pause();
  assert.equal(joiner.phone.ceremony.state().step, "routes_saved");
  await joiner.app()!.session.foreground();
  await until(() => joiner.phone.ceremony.state().step === "invitation_verified", "the check");
  assert.equal(joiner.phone.ceremony.state().refusal, null);
});

test("nothing dials after a stop during a redial", { timeout: 300_000 }, async () => {
  const { identity, deps, group } = await observerPhone();
  let dialled = 0;
  class CountingSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      dialled++;
    }
  }
  // The first pulled frame is held in its write, so the reconfigure cannot finish draining.
  let writing = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const slow = {
    ...deps,
    link: { pollMs: 0, webSocket: CountingSocket as never },
    openReplicaDb: async (name: string) => {
      const db = await deps.openReplicaDb(name);
      return {
        ...db,
        async runAsync(sql: string, ...params: (string | number | null)[]) {
          if (sql.startsWith("INSERT INTO frame")) {
            writing = true;
            await held;
          }
          return db.runAsync(sql, ...params);
        },
      };
    },
  };
  const app = await openSavedGroup(slow, identity, group);
  cleanups.push(() => app.close());
  cleanups.push(release);
  await until(() => writing, "a held write");
  const redial = app.redial();
  await new Promise((r) => setImmediate(r));
  const before = dialled;
  const background = app.session.background();
  const close = app.session.close();
  await pause();
  release();
  await Promise.all([redial, background, close]);
  await pause();
  assert.equal(dialled, before);
});

test("closing the own key while its redial is under way stops the link before the session is closed", { timeout: 300_000 }, async () => {
  const { app, ownKey } = await listedKeyBehindALateAnswer(async () => new Response("", { status: 404 }));
  const redial = app.redial.bind(app);
  const background = app.session.background;
  let finish!: () => void;
  const drained = new Promise<void>((resolve) => (finish = resolve));
  let redials = 0;
  let stops = 0;
  app.redial = async (realm) => {
    redials++;
    await drained;
    return redial(realm);
  };
  app.session.background = () => (stops++, background());
  await until(() => redials === 1, "the redial");
  ownKey.close();
  assert.equal(stops, 1);
  finish();
  await pause();
  assert.ok(app.session.read().link.routes.every((r) => r.connection === "idle"));
  assert.notEqual(ownKey.dialedRealm(), "observer", "a closed own key reports nothing more");
});

for (const then of ["cancel", "confirm"] as const) test(`the check waits under a replacement offer in review and runs once after ${then}`, { timeout: 400_000 }, async () => {
  const env = await startDemoCeremonyEnv([poolIdentity(0)]);
  cleanups.push(() => env.stop());
  const admin = await launchAdmin(env, new PhoneDisks());
  cleanups.push(() => admin.close());
  let answering = false;
  const joiner = await startOwnKeyJoiner(env, 0, {
    readmitIntervalMs: 0,
    fetch: async (url, init) => (answering ? fetch(url, init as RequestInit) : new Response("", { status: 502 })),
  });
  cleanups.push(() => joiner.close());
  const run = { joiner: joiner.phone, admin, slot: 0, artifacts: {} as { offer?: string } };
  await assert.rejects(drive(run, { deadlineMs: 240_000 }), /verify refused relay_refused/);
  const { ceremony } = joiner.phone;
  let checks = 0;
  const verify = ceremony.verify;
  ceremony.verify = () => (checks++, verify.call(ceremony));
  assert.ok((await ceremony.reviewOffer(run.artifacts.offer!)).ok);
  answering = true;
  await until(() => joiner.app()!.session.read().link.routes.some((r) => r.replica === env.group.space.replica && r.connection === "live"), "the redialled Space");
  await pause();
  assert.deepEqual([ceremony.state().step, checks], ["offer_reviewed", 0]);
  if (then === "cancel") ceremony.cancel();
  // As the screen does on Confirm.
  else if ((await ceremony.confirmOffer()).ok) await ceremony.verify();
  await until(() => ceremony.state().step === "invitation_verified", "the check");
  await pause();
  assert.equal(checks, 1);
});

test("a replacement's own check that is refused stands for the one waiting under its review", { timeout: 300_000 }, async () => {
  const { app, ownKey } = await listedKeyBehindALateAnswer(async () => new Response("", { status: 404 }));
  const listeners = new Set<() => void>();
  let view = { busy: false, step: "offer_reviewed" };
  const show = (next: typeof view) => {
    view = next;
    for (const listener of [...listeners]) listener();
  };
  let checks = 0;
  const verify = async () => {
    checks++;
    show({ busy: true, step: "routes_saved" });
    await pause();
    show({ busy: false, step: "routes_saved" });
    return { ok: false, reason: "revoked" };
  };
  ownKey.follow({ state: () => view, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)), verify } as never);
  await until(() => ownKey.dialedRealm() === "observer", "the redial");
  await routesLive(app);
  await pause();
  assert.equal(checks, 0);
  // Confirm, as the screen does it: the saved step shows, and its check starts in the same turn.
  show({ busy: false, step: "routes_saved" });
  await verify();
  await pause();
  assert.equal(checks, 1);
});

test("a check that finds the invitation revoked is not run again when the Space comes back", { timeout: 300_000 }, async () => {
  const { app, ownKey } = await listedKeyBehindALateAnswer(async () => new Response("", { status: 404 }));
  let checks = 0;
  const view = { busy: false, step: "routes_saved" };
  ownKey.follow({ state: () => view, subscribe: () => () => undefined, verify: async () => (checks++, { ok: false, reason: "revoked" }) } as never);
  await until(() => checks === 1, "the check");
  await app.session.background();
  await app.session.foreground();
  await routesLive(app);
  await pause();
  assert.equal(checks, 1);
});

test("overlapping redials each report the realm they dialed, and one still queued at close dials nothing", { timeout: 300_000 }, async () => {
  const { identity, deps, group } = await observerPhone();
  const app = await openSavedGroup(deps, identity, group);
  const seen: string[] = [];
  const note = () => void seen.push(app.routeConfig.localRealm);
  await Promise.all([app.redial("alpha").then(note), app.redial().then(note)]);
  assert.deepEqual(seen, ["alpha", "observer"]);
  assert.deepEqual(await routesLive(app), ["live", "live"]);
  const first = app.redial().catch(() => undefined);
  const queued = assert.rejects(app.redial("late"), /session_closed/);
  await Promise.all([app.close(), first, queued]);
  assert.equal(app.routeConfig.localRealm, "observer");
});

test("an offer realm equal to the derived realm is not dialled again after a late answer", { timeout: 300_000 }, async () => {
  const { env, identity, deps, group } = await observerPhone(demoTransportRealm);
  let posts = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const ownKey = createDemoOwnKey({
    origin: env.admitOrigin,
    deps,
    readmitIntervalMs: 0,
    fetch: async () => (++posts === 1 ? new Response("", { status: 502 }) : held.then(() => new Response("", { status: 404 }))),
  });
  const app = await ownKey.openGroup(identity, group);
  cleanups.push(async () => {
    ownKey.close();
    await app.close();
  });
  let redials = 0;
  const redial = app.redial.bind(app);
  app.redial = (realm) => (redials++, redial(realm));
  await until(() => posts === 2, "the re-admission");
  release();
  await until(() => ownKey.status() !== "reconnecting" && ownKey.status() !== "not_asked", "the answer");
  await pause();
  assert.deepEqual([redials, ownKey.status()], [0, "no_demo_access"]);
});
