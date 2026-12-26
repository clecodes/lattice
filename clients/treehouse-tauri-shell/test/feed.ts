import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import { carrierTranscriptBytes } from "@treetopdevs/lattice-client";
import type {
  CarrierAvailability,
  CarrierAvailabilitySubscription,
  CarrierOpFrame,
} from "@treetopdevs/lattice-client";
import {
  createTreehouseFeedController,
  describeSyncStatus,
  treehouseFeedEnv,
} from "../src/treehouse_host";
import type {
  TreehouseFeedController,
  TreehouseFeedSession,
  TreehouseFeedState,
} from "../src/treehouse_host";
import {
  createTreehouseRelayConnector,
  treehouseCarrierSigner,
} from "../src/treehouse_host";
import { syncTreehouseRoute } from "../src/treehouse_host";
import type { SyncTreehouseOptions } from "../src/treehouse_host";
import { TreehouseWorkflow } from "../src/treehouse_workflow";
import { HISTORY_BYTES, byteLength, parseState } from "../src/treehouse_state";
import type { RelayRoute } from "../src/treehouse_state";
import { FakeClock, FakeRelay } from "@treetopdevs/lattice-shell-kit/testing";
import { FaultNative } from "./support/fault_native";

console.log("\n▸ Treehouse relay feed: availability hints, coalescing, reconnect, refusal, relay client");

const SERVER_SEED = Buffer.alloc(32, 9);
const SERVER_PUB = ed25519.getPublicKey(SERVER_SEED);
const SERVER_KEY = Buffer.from(SERVER_PUB).toString("base64");
const fresh = async (n: FaultNative) => {
  const w = new TreehouseWorkflow(n);
  await w.open();
  return w;
};
const routeJson = (a: TreehouseWorkflow, realm: string) =>
  JSON.stringify({
    localRealm: realm,
    routes: a.state.profiles.map((p, i) => ({
      replica: p.replica,
      url: `ws://127.0.0.1:${48200 + i}`,
      expectedPeerRealm: "relay",
      expectedPeerPubkey: SERVER_KEY,
    })),
  });
const until = async (check: () => boolean, label: string, ms = 3000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) assert.fail(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};
const quiet = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function founder() {
  const native = new FaultNative();
  const app = await fresh(native);
  await app.createSpace("Canopy");
  await app.createThread("Field notes");
  await app.configureRoutes(routeJson(app, "founder"));
  const space = app.state.profiles.find((p) => p.product === "Treehouse.Space")!.replica;
  const thread = app.state.profiles.find((p) => p.product === "Treehouse.Thread")!.replica;
  return { native, app, space, thread };
}

// ---- fakes: one relay per replica, a hand-driven subscription, counted pulls and syncs ----------------
class Hints implements CarrierAvailabilitySubscription {
  baseline: CarrierAvailability;
  private queue: CarrierAvailability[] = [];
  private waiter: { resolve(a: CarrierAvailability): void; reject(e: unknown): void } | null = null;
  private failure: unknown = null;
  unsubscribed = false;
  constructor(generation: number) {
    this.baseline = { generation, frontier: [], frontierTruncated: false };
  }
  push(generation: number) {
    const hint = { generation, frontier: [], frontierTruncated: false };
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(hint);
    } else this.queue.push(hint);
  }
  fail(error: unknown) {
    this.failure = error;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(error);
    }
  }
  next(): Promise<CarrierAvailability> {
    const hint = this.queue.shift();
    if (hint) return Promise.resolve(hint);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
  async unsubscribe() {
    this.unsubscribed = true;
  }
}

class FeedSession implements TreehouseFeedSession {
  closed = false;
  constructor(readonly hints: Hints) {}
  async subscribeAvailability() {
    return this.hints;
  }
  close() {
    this.closed = true;
    this.hints.fail(new Error("carrier websocket closed"));
  }
}

class Harness {
  readonly clock = new FakeClock();
  readonly relays = new Map<string, FakeRelay>();
  readonly sessions = new Map<string, FeedSession[]>();
  readonly connectErrors = new Map<string, Error[]>();
  readonly delays: number[] = [];
  syncs: string[] = [];
  pulls: string[] = [];
  syncLatch: Promise<void> | null = null;
  /** Pulls wait until their connection is closed, like a relay that stops answering. */
  stallPulls = false;
  /** Replicas whose sync fails with a non-refusal error (a relay pull the local check rejects). */
  syncFailures = new Map<string, Error>();
  /** A held feed connect per replica, so a test can choose which worker subscribes first. */
  connectLatch = new Map<string, Promise<void>>();
  states: TreehouseFeedState[] = [];
  generation = 1;
  timerFns: (() => void)[] = [];
  timersSet: number[] = [];
  timersCleared = 0;
  relay(replica: string) {
    if (!this.relays.has(replica)) this.relays.set(replica, new FakeRelay(this.clock, replica));
    return this.relays.get(replica)!;
  }
  sessionsOf(replica: string) {
    return this.sessions.get(replica) ?? [];
  }
  syncOptions(): SyncTreehouseOptions {
    return {
      connect: async (route) => {
        this.syncs.push(route.replica);
        if (this.syncLatch) await this.syncLatch;
        const failure = this.syncFailures.get(route.replica);
        if (failure) throw failure;
        const conn = this.relay(route.replica).connect();
        const pull = conn.pull.bind(conn);
        // Like the real carrier client, closing rejects every request still waiting on the relay.
        const stalled: ((reason: unknown) => void)[] = [];
        const close = conn.close.bind(conn);
        conn.close = () => {
          close();
          for (const reject of stalled.splice(0)) reject(new Error("carrier websocket closed"));
        };
        conn.pull = async (have: string[]) => {
          this.pulls.push(route.replica);
          if (this.stallPulls) return new Promise<never>((_resolve, reject) => stalled.push(reject));
          return pull(have);
        };
        return conn;
      },
      sleep: this.clock.sleep,
    };
  }
  controller(
    app: TreehouseWorkflow,
    extra: { autosyncOnMount?: boolean; pollMs?: number } = {},
  ): TreehouseFeedController {
    return createTreehouseFeedController({
      workflow: app,
      sync: this.syncOptions(),
      connect: async (route: RelayRoute) => {
        const queued = this.connectErrors.get(route.replica);
        if (queued && queued.length > 0) throw queued.shift()!;
        const held = this.connectLatch.get(route.replica);
        if (held) await held;
        const session = new FeedSession(new Hints(this.generation));
        const list = this.sessions.get(route.replica) ?? [];
        list.push(session);
        this.sessions.set(route.replica, list);
        return session;
      },
      sleep: async (ms) => {
        this.delays.push(ms);
        await quiet(1);
      },
      timers: {
        set: (fn, ms) => {
          this.timerFns.push(fn);
          this.timersSet.push(ms);
          return this.timerFns.length;
        },
        clear: () => {
          this.timersCleared++;
        },
      },
      autosyncOnMount: extra.autosyncOnMount ?? true,
      pollMs: extra.pollMs ?? 0,
      onState: (s) => this.states.push(s),
    });
  }
  last() {
    return this.states.at(-1)!;
  }
  routeState(replica: string) {
    return this.last().routes.find((r) => r.replica === replica)!;
  }
}

const live = (h: Harness, replica: string) => h.routeState(replica)?.connection === "live";

// ---- 1. a hint triggers exactly one pull; the baseline syncs once -----------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space), "both routes live");
  await until(() => h.syncs.length === 2, "baseline syncs");
  await quiet();
  assert.equal(h.syncs.filter((r) => r === f.thread).length, 1, "the baseline is one sync of the Thread");
  assert.equal(h.syncs.filter((r) => r === f.space).length, 1);
  // The unsynced local frames drained through the baseline sync. A sync is counted when it starts, so
  // wait for it to finish rather than for a fixed time.
  await until(
    () => h.routeState(f.thread).pending === 0 && h.routeState(f.thread).matchesRelay === true,
    "baseline sync drains the local frames",
  );
  assert.equal(h.routeState(f.thread).pending, 0);
  assert.equal(h.routeState(f.thread).matchesRelay, true);
  const count = (all: string[]) => all.filter((r) => r === f.thread).length;
  let syncs = count(h.syncs);
  let pulls = count(h.pulls);
  h.sessions.get(f.thread)![0]!.hints.push(2);
  await until(() => count(h.syncs) === syncs + 1, "hint triggers a sync");
  await quiet();
  assert.equal(count(h.syncs), syncs + 1, "exactly one more sync");
  assert.equal(count(h.pulls), pulls, "a caught-up route pulls nothing");
  await until(() => h.routeState(f.thread).generation === 2, "the hint sync records its generation");
  assert.equal(h.routeState(f.thread).generation, 2);
  // Another device with the same key adds a post to the relay: the next hint pulls it, once.
  const twin = new FaultNative();
  twin.seed = f.native.seed;
  twin.record = f.native.record;
  const other = await fresh(twin);
  await other.command(f.thread, { command: "post", text: "from the other device" });
  await syncTreehouseRoute(other, other.state.relay!.routes.find((r) => r.replica === f.thread)!, h.syncOptions());
  syncs = count(h.syncs);
  pulls = count(h.pulls);
  h.sessions.get(f.thread)![0]!.hints.push(3);
  await until(() => h.routeState(f.thread).generation === 3, "the second hint sync records its generation");
  await quiet();
  assert.equal(count(h.syncs), syncs + 1, "exactly one more sync");
  assert.equal(count(h.pulls), pulls + 1, "exactly one pull for the hint");
  assert.equal(h.syncs.filter((r) => r === f.space).length, 1, "the other route is not synced");
  await feed.stop();
  console.log("PASS baseline syncs once; a hint pulls its own route once, and only when the relay lists something new");
}

// ---- 2. hints coalesce into one trailing sync -------------------------------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  await quiet();
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hints = h.sessions.get(f.thread)![0]!.hints;
  hints.push(2);
  await until(() => h.syncs.length === 3, "first hint starts a sync that is held");
  hints.push(3);
  hints.push(4);
  hints.push(5);
  await quiet();
  assert.equal(h.syncs.length, 3, "hints during an in-flight sync do not start another");
  h.syncLatch = null;
  release();
  await until(() => h.syncs.length === 4, "one trailing sync");
  await quiet();
  assert.equal(h.syncs.length, 4, "three queued hints coalesce into one trailing sync");
  await until(() => h.routeState(f.thread).generation === 5, "the trailing sync records its generation");
  assert.equal(h.routeState(f.thread).generation, 5, "the trailing sync carries the latest generation");
  await feed.stop();
  console.log("PASS hints during an in-flight sync coalesce into one trailing sync");
}

// ---- 3. hint alone converges (poll disabled), pulling a frame another device authored ---------------
{
  const f = await founder();
  const h = new Harness();
  // A second device with the same key authors a post and syncs it to the relay.
  const twin = new FaultNative();
  twin.seed = f.native.seed;
  twin.record = f.native.record;
  const other = await fresh(twin);
  const route = other.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const feed = h.controller(f.app, { pollMs: 0 });
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  assert.deepEqual(h.timersSet, [], "a poll interval of 0 creates no timer");
  const post = await other.command(f.thread, { command: "post", text: "from the other device" });
  await syncTreehouseRoute(other, route, h.syncOptions());
  assert(h.relay(f.thread).log.has(post));
  assert(!f.app.state.profiles.find((p) => p.replica === f.thread)!.frames.some((x: CarrierOpFrame) => x.id === post));
  h.sessions.get(f.thread)![0]!.hints.push(2);
  await until(
    () => f.app.state.profiles.find((p) => p.replica === f.thread)!.frames.some((x: CarrierOpFrame) => x.id === post),
    "hint alone pulls the new frame",
  );
  const profile = parseState(f.native.record).profiles.find((p) => p.replica === f.thread)!;
  assert(profile.acked.includes(post), "the pulled frame is acked in the same commit");
  assert.equal(f.app.views.get(f.thread)!.posts.at(-1)!.id, post);
  assert.equal(h.routeState(f.thread).matchesRelay, true);
  await feed.stop();
  console.log("PASS with the poll disabled a hint alone converges");
}

// ---- 4. malformed or regressed hint fails the socket closed; reconnect resumes -------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  const first = h.sessions.get(f.thread)![0]!;
  first.hints.fail(new Error("carrier availability generation regressed"));
  await until(() => first.closed, "the failing session is closed");
  await until(() => h.sessions.get(f.thread)!.length === 2, "reconnect opens a new session");
  await until(() => live(h, f.thread), "live again");
  await until(() => h.syncs.length === 3, "reconnect baseline syncs");
  assert(h.delays.length >= 1 && h.delays.every((d) => d >= 100 && d <= 5000), "backoff is 100 to 5000 ms");
  assert.equal(h.sessions.get(f.space)!.length, 1, "the healthy route stays on its session");
  // A later hint on the new session still converges.
  h.sessions.get(f.thread)![1]!.hints.push(9);
  await until(() => h.syncs.length === 4, "resumed");
  await feed.stop();
  assert(h.sessions.get(f.thread)!.every((s) => s.closed), "stop closes every session");
  console.log("PASS a failed hint stream closes its socket, backs off, reconnects and resumes");
}

// ---- 4b. a sync failure after subscribe backs off; the delay resets only after a good sync ------------------
{
  const f = await founder();
  const h = new Harness();
  h.syncFailures.set(f.thread, new Error("frame_conflict"));
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => h.delays.length >= 6, "six failed sessions back off");
  assert.deepEqual(h.delays.slice(0, 6), [100, 250, 500, 1000, 2000, 5000], "a repeating sync failure walks the whole backoff table");
  assert.match(h.routeState(f.thread).message, /frame_conflict/);
  h.syncFailures.delete(f.thread);
  await until(() => live(h, f.thread) && h.routeState(f.thread).matchesRelay === true, "a good sync recovers");
  const delays = h.delays.length;
  const sessions = h.sessions.get(f.thread)!;
  sessions.at(-1)!.hints.fail(new Error("carrier websocket closed"));
  await until(() => h.delays.length > delays, "the next drop backs off");
  assert.equal(h.delays[delays], 100, "a good sync resets the backoff");
  await feed.stop();
  console.log("PASS a repeating sync failure backs off, and only a completed sync resets the delay");
}

// ---- 4c. a relay that refuses submits stops the submit, not the route: no redial storm (plan 197) --------
// The twin puts a foreign frame and the initial frames on the Thread relay; the founder then has one own post
// the relay does not hold. Only the Thread relay answers every submit with an error reply.
async function submitErrorFixture(reason: string, pollMs: number) {
  const f = await founder();
  const h = new Harness();
  const twin = new FaultNative();
  twin.seed = f.native.seed;
  twin.record = f.native.record;
  const other = await fresh(twin);
  const route = other.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const foreign = await other.command(f.thread, { command: "post", text: "foreign" });
  await syncTreehouseRoute(other, route, h.syncOptions());
  assert(h.relay(f.thread).log.has(foreign));
  const mine = await f.app.command(f.thread, { command: "post", text: "mine" });
  h.relay(f.thread).errors.set("*", reason);
  const feed = h.controller(f.app, { pollMs });
  const attempts = () => h.relay(f.thread).events.filter((e) => e === `relay:${mine}`).length;
  const holds = (id: string) =>
    f.app.state.profiles.find((p) => p.replica === f.thread)!.frames.some((x: CarrierOpFrame) => x.id === id);
  return { f, h, feed, foreign, mine, attempts, holds };
}

for (const reason of ["read_only", "unavailable"]) {
  const { f, h, feed, foreign, attempts, holds } = await submitErrorFixture(reason, 0);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space), `${reason}: both routes live`);
  await until(() => h.routeState(f.thread).submitStopped === reason, `${reason}: the stop is reported`);
  await quiet(40);
  const state = h.routeState(f.thread);
  assert.equal(state.connection, "live", `${reason}: the route stays live`);
  assert.equal(state.submitStopped, reason);
  assert(state.pending > 0, `${reason}: the unsent post stays pending`);
  assert.deepEqual(state.refused, []);
  assert.deepEqual(h.delays, [], `${reason}: no redial delay was ever taken`);
  assert.equal(h.sessionsOf(f.thread).length, 1, `${reason}: no new session`);
  assert(holds(foreign), `${reason}: the foreign frame was pulled despite the stop`);
  assert.equal(attempts(), 1);
  assert.equal(h.routeState(f.space).submitStopped, null, "the healthy route is unaffected");
  await feed.stop();
  console.log(`PASS a ${reason} submit reply keeps the route live: no redial, the pull half merged`);
}

{
  const { f, h, feed, attempts } = await submitErrorFixture("read_only", 60000);
  await feed.start();
  await until(() => h.routeState(f.thread)?.submitStopped === "read_only" && live(h, f.space), "stopped");
  await quiet(40);
  const syncs = h.syncs.filter((r) => r === f.thread).length;
  assert.equal(attempts(), 1);
  h.timerFns[0]!();
  await until(() => h.syncs.filter((r) => r === f.thread).length === syncs + 1, "the poll tick syncs the Thread");
  await quiet(40);
  assert.equal(h.syncs.filter((r) => r === f.thread).length, syncs + 1, "exactly one more sync");
  assert.equal(attempts(), 2, "exactly one more submit attempt");
  assert.equal(h.sessionsOf(f.thread).length, 1, "and still no new session");
  assert.deepEqual(h.delays, []);
  await feed.stop();
  console.log("PASS the poll tick after a stopped submit retries exactly once on the same session");
}

{
  const { f, h, feed, mine, attempts } = await submitErrorFixture("malformed", 0);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space), "malformed: both routes live");
  await until(() => h.routeState(f.thread).refused.length > 0, "malformed: the frame is reported refused");
  await quiet(40);
  const state = h.routeState(f.thread);
  assert.deepEqual(state.refused, [[mine, "malformed"]]);
  assert.equal(state.submitStopped, null, "a malformed frame is a verdict, not a stop");
  assert(state.pending > 0, "the refused frame stays pending");
  assert.equal(attempts(), 1, "offered once");
  assert.deepEqual(h.delays, [], "no redial");
  assert.equal(h.sessionsOf(f.thread).length, 1);
  await feed.stop();
  console.log("PASS a malformed submit reply is shown as refused, with no stop and no redial");
}

{
  // A saved ack of a quarantined frame (written before quarantined ids stopped acking) does not count.
  const { f, h, feed, mine } = await submitErrorFixture("read_only", 0);
  h.relay(f.thread).errors.clear();
  h.relay(f.thread).forced.set(mine, "quarantined");
  await f.app.mergeSync(f.thread, [], [mine]);
  await feed.start();
  await until(() => h.routeState(f.thread)?.refused.length > 0, "the quarantine verdict is reported");
  const state = h.routeState(f.thread);
  assert.deepEqual(state.refused, [[mine, "bad_signature"]]);
  assert(state.pending >= 1, "the legacy-acked refused frame counts as pending");
  const saved = f.app.state.profiles.find((p) => p.replica === f.thread)!;
  assert(saved.acked.includes(mine) && state.acked < saved.acked.length, "and not as acknowledged");
  await feed.stop();
  console.log("PASS a legacy ack of a refused frame is shown as pending, not acknowledged");
}

{
  // The last completed sync's verdict is not shown once a later sync fails.
  const { f, h, feed } = await submitErrorFixture("read_only", 60000);
  await feed.start();
  await until(() => h.routeState(f.thread)?.submitStopped === "read_only" && live(h, f.space), "stopped");
  await quiet(40);
  h.syncFailures.set(f.thread, new Error("frame_conflict"));
  h.timerFns[0]!();
  await until(() => h.routeState(f.thread).submitStopped === null, "a failed sync clears the stale stop");
  assert.deepEqual(h.routeState(f.thread).refused, []);
  await feed.stop();
  console.log("PASS a failed sync clears the previous submit verdict instead of showing it stale");
}

{
  const { f, h, feed } = await submitErrorFixture("unauthenticated", 0);
  await feed.start();
  await until(() => h.routeState(f.thread)?.connection === "refused", "unauthenticated settles in refused");
  await quiet(40);
  assert.deepEqual(h.delays, [], "a refusal is not redialed");
  assert.equal(h.sessionsOf(f.thread).length, 1);
  assert.match(h.routeState(f.thread).message, /unauthenticated/);
  await feed.stop();
}

{
  const { f, h, feed } = await submitErrorFixture("weird", 0);
  await feed.start();
  await until(() => h.delays.length >= 2, "an unexpected reason backs off like any sync failure");
  assert.deepEqual(h.delays.slice(0, 2), [100, 250]);
  assert.notEqual(h.routeState(f.thread).connection, "refused");
  await feed.stop();
  console.log("PASS unauthenticated still refuses without redial; an unknown reason still backs off");
}

// ---- 5. refused route does not retry; manual sync retries --------------------------------------------
{
  const f = await founder();
  const h = new Harness();
  h.connectErrors.set(f.thread, [new Error("carrier hello pubkey mismatch")]);
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => h.routeState(f.thread)?.connection === "refused", "refused");
  await until(() => live(h, f.space), "space live");
  await quiet(40);
  assert.equal(h.sessions.get(f.thread)?.length ?? 0, 0, "a refused route is not retried");
  assert.match(h.routeState(f.thread).message, /pubkey mismatch/);
  const settled = await feed.syncNow();
  assert.equal(settled.routes.find((r) => r.replica === f.thread)!.connection, "live", "manual sync retries a refused route");
  await feed.stop();
  console.log("PASS a refused route stops retrying until a manual sync");
}

// ---- 5b. nonce and protocol-version failures are permanent refusals too -------------------------------
for (const message of [
  "malformed carrier nonce",
  "unsupported carrier operation wire version",
  "unsupported carrier session version",
]) {
  const f = await founder();
  const h = new Harness();
  h.connectErrors.set(f.thread, [new Error(message)]);
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => h.routeState(f.thread)?.connection === "refused", `refused on ${message}`);
  await quiet(40);
  assert.equal(h.sessions.get(f.thread)?.length ?? 0, 0, `${message} is not redialed`);
  await feed.stop();
}
console.log("PASS nonce and protocol-version failures settle in refused instead of redialing");

// ---- 6. autosync off: nothing connects at boot; manual sync syncs and starts the subscription ----------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app, { autosyncOnMount: false, pollMs: 60000 });
  await feed.start();
  await quiet(30);
  assert.equal(h.syncs.length, 0, "nothing syncs at boot");
  assert.equal(h.sessions.size, 0, "nothing connects at boot");
  assert.deepEqual(h.timersSet, [], "no poll timer without a started feed");
  assert.equal(h.last().routes.every((r) => r.connection === "idle"), true);
  const state = await feed.syncNow();
  assert.equal(state.routes.every((r) => r.connection === "live"), true);
  assert.equal(h.syncs.length, 2, "one verified sync per route");
  assert.equal(h.sessions.get(f.thread)!.length, 1, "the subscription starts for the session");
  assert.deepEqual(h.timersSet, [60000], "the poll fallback starts with the feed");
  assert.equal(state.routes.find((r) => r.replica === f.thread)!.pending, 0);
  // A manual sync on a running feed is another single sync per route, not a reconnect.
  await feed.syncNow();
  assert.equal(h.syncs.length, 4);
  assert.equal(h.sessions.get(f.thread)!.length, 1);
  // A manually started feed keeps running across a route reconfiguration.
  await feed.reconfigure();
  await until(() => h.sessions.get(f.thread)!.length === 2 && live(h, f.thread), "manual feed relaunched");
  assert.deepEqual(h.timersSet, [60000, 60000], "the poll fallback restarts with the feed");
  await feed.stop();
  assert.equal(h.timersCleared, 2, "reconfigure and stop each clear the poll timer");
  console.log("PASS autosync off connects nothing at boot; manual sync syncs once and starts the feed");
}

// ---- 7. poll fallback ------------------------------------------------------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app, { pollMs: 60000 });
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  assert.deepEqual(h.timersSet, [60000]);
  h.timerFns[0]!();
  await until(() => h.syncs.length === 4, "the tick syncs every route");
  await feed.stop();
  const emitted = h.states.length;
  h.timerFns[0]!();
  await quiet();
  assert.equal(h.syncs.length, 4, "a tick after stop syncs nothing");
  assert.equal(h.states.length, emitted, "a tick after stop emits nothing");
  console.log("PASS the poll fallback syncs every route on its tick");
}

// ---- 8. Space first, and Threads re-sync after the Space pulls frames ----------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => h.syncs.length === 2, "baseline");
  assert.equal(h.syncs[0], f.space, "the Space syncs before the Thread");
  await until(() => live(h, f.thread) && live(h, f.space), "live");
  await quiet();
  // A Space pull that brings new frames re-syncs the Thread routes: a joiner's Thread cannot verify
  // before its Space, so a Thread that ran early must run again.
  const twin = new FaultNative();
  twin.seed = f.native.seed;
  twin.record = f.native.record;
  const other = await fresh(twin);
  await other.createThread("Second");
  const spaceRoute = other.state.relay!.routes.find((r) => r.replica === f.space)!;
  await syncTreehouseRoute(other, spaceRoute, h.syncOptions());
  const base = h.syncs.length;
  h.sessions.get(f.space)![0]!.hints.push(2);
  await until(() => h.syncs.length >= base + 2, "the Space hint and the Thread follow-up");
  assert.deepEqual(h.syncs.slice(base, base + 2), [f.space, f.thread], "the Thread is re-synced after the Space pulled frames");
  await quiet();
  assert.equal(h.syncs.length, base + 2, "no further syncs once the Space pulls nothing new");
  await feed.stop();
  console.log("PASS the Space route syncs first and Threads re-sync after the Space pulls frames");
}

// ---- 8b. a queued Space sync outranks queued Thread syncs -----------------------------------------------
{
  const native = new FaultNative();
  const app = await fresh(native);
  await app.createSpace("Canopy");
  await app.createThread("One");
  await app.createThread("Two");
  await app.configureRoutes(routeJson(app, "founder"));
  const space = app.state.profiles.find((p) => p.product === "Treehouse.Space")!.replica;
  const [one, two] = app.state.profiles.filter((p) => p.product === "Treehouse.Thread").map((p) => p.replica) as [string, string];
  const h = new Harness();
  const feed = h.controller(app);
  await feed.start();
  await until(() => [space, one, two].every((r) => live(h, r)) && h.syncs.length === 3, "settled");
  await quiet();
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  const at = h.syncs.length;
  h.sessions.get(one)![0]!.hints.push(5);
  await until(() => h.syncs.length === at + 1, "Thread One syncs and is held");
  h.sessions.get(two)![0]!.hints.push(5);
  await quiet();
  h.sessions.get(space)![0]!.hints.push(5);
  await quiet();
  h.syncLatch = null;
  release();
  await until(() => h.syncs.length === at + 3, "queued syncs run");
  assert.deepEqual(h.syncs.slice(at, at + 3), [one, space, two], "the Space jumps the queued Thread");
  await feed.stop();
  console.log("PASS a queued Space sync outranks a queued Thread sync");
}

// ---- 8c. a Thread worker that subscribes before the Space still syncs the Space first ---------------------------
{
  const f = await founder();
  const h = new Harness();
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.space)!, h.syncOptions());
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.thread)!, h.syncOptions());
  const joiner = await fresh(new FaultNative());
  const request = await joiner.beginJoin();
  const offer = await f.app.issueInvitation(request, "joiner");
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.space)!, h.syncOptions());
  await joiner.useOffer(offer);
  await joiner.confirmOffer();
  assert.equal(joiner.state.profiles.length, 0, "the joiner holds nothing before its first sync");
  let release!: () => void;
  h.connectLatch.set(f.space, new Promise<void>((resolve) => {
    release = resolve;
  }));
  h.syncs = [];
  const feed = h.controller(joiner);
  await feed.start();
  await until(() => live(h, f.thread), "the Thread subscribes while the Space is still held");
  await until(() => joiner.state.profiles.length === 2, "the Thread sync pulled the Space first, then itself");
  assert.equal(h.syncs[0], f.space, "the Space is synced before the Thread");
  await quiet();
  assert(
    h.states.every((s) => s.routes.every((r) => !r.message.includes("invalid_space_profiles"))),
    "no route ever reports invalid_space_profiles",
  );
  assert.equal(h.sessions.get(f.thread)!.length, 1, "no reconnect was needed");
  release();
  await until(() => live(h, f.space), "the Space worker connects afterwards");
  await feed.stop();
  console.log("PASS a Thread that subscribes before the Space syncs the Space first");
}

// ---- 8d. a stop during the Space pre-sync ends the old sync before it dials the Thread --------------------
{
  const f = await founder();
  const h = new Harness();
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.space)!, h.syncOptions());
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.thread)!, h.syncOptions());
  const joiner = await fresh(new FaultNative());
  const offer = await f.app.issueInvitation(await joiner.beginJoin(), "joiner");
  await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === f.space)!, h.syncOptions());
  await joiner.useOffer(offer);
  await joiner.confirmOffer();
  let releaseConnect!: () => void;
  h.connectLatch.set(f.space, new Promise<void>((resolve) => {
    releaseConnect = resolve;
  }));
  let releaseSync!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  h.syncs = [];
  const feed = h.controller(joiner);
  await feed.start();
  await until(() => h.syncs.length === 1, "the Thread's Space pre-sync is in flight");
  assert.equal(h.syncs[0], f.space);
  const stopping = feed.stop();
  releaseConnect();
  await stopping;
  h.syncLatch = null;
  releaseSync();
  await quiet(50);
  assert.deepEqual(h.syncs, [f.space], "the stopped feed never dialed the Thread after its Space pre-sync");
  console.log("PASS a stop during the Space pre-sync ends the old sync before the Thread");
}

// ---- 9. stop cancels the epoch: no state after stop, no late sync ---------------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  const hints = h.sessions.get(f.thread)![0]!.hints;
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  hints.push(2);
  await until(() => h.syncs.length === 3, "a sync is in flight");
  const emitted = h.states.length;
  await feed.stop();
  h.syncLatch = null;
  release();
  await quiet(40);
  assert.equal(h.states.length, emitted, "a stopped feed emits no further state");
  hints.push(3);
  await quiet();
  assert.equal(h.syncs.length, 3, "a stopped feed starts no further sync");
  await assert.rejects(feed.syncNow(), /feed_stopped/);
  console.log("PASS stop cancels the epoch: no late state and no late sync");
}

// ---- 10. reconfigure replaces the route set ------------------------------------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  const stale = h.sessions.get(f.thread)![0]!;
  await feed.reconfigure();
  assert(stale.closed, "reconfigure closes the old sessions");
  await until(() => h.sessions.get(f.thread)!.length === 2 && live(h, f.thread), "fresh session");
  await until(() => h.syncs.length === 4, "fresh baselines");
  await quiet();
  const count = h.syncs.length;
  stale.hints.push(77);
  await quiet();
  assert.equal(h.syncs.length, count, "a hint from the old epoch does nothing");
  await feed.stop();
  console.log("PASS reconfigure cancels the old epoch and starts a fresh one");
}

// ---- 10b. reconfigure aborts an in-flight sync; its result never lands in the next epoch -----------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.sessions.get(f.thread)![0]!.hints.push(5);
  await until(() => h.syncs.length === 3, "a hint sync is in flight");
  // The dial never completes on its own: reconfigure aborts it instead of waiting forever.
  await feed.reconfigure();
  assert.equal(h.routeState(f.thread).matchesRelay, null, "the old sync wrote no state into the new epoch");
  h.syncLatch = null;
  release();
  await quiet(30);
  assert.equal(h.routeState(f.thread).matchesRelay === true || h.routeState(f.thread).matchesRelay === null, true);
  await until(() => live(h, f.thread) && live(h, f.space), "fresh epoch live");
  await feed.stop();
  console.log("PASS reconfigure aborts an in-flight sync and keeps its result out of the next epoch");
}

// ---- 10e. a relay that never answers a pull cannot hold reconfigure open --------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  h.stallPulls = true;
  const pulls = h.pulls.length;
  // A sync pulls only when the relay lists an id it does not hold.
  h.relay(f.thread).log.set("unheld", { id: "unheld" } as CarrierOpFrame);
  h.sessions.get(f.thread)![0]!.hints.push(5);
  await until(() => h.pulls.length > pulls, "a pull is waiting on a silent relay");
  let reconfigured = false;
  const done = feed.reconfigure().then(() => {
    reconfigured = true;
  });
  await quiet(30);
  assert.equal(reconfigured, true, "reconfigure closed the stalled sync connection instead of waiting on it");
  await done;
  h.stallPulls = false;
  await until(() => live(h, f.thread) && live(h, f.space), "fresh epoch live");
  await feed.stop();
  console.log("PASS a relay that never answers a pull cannot hold reconfigure open");
}

// ---- 10c. reconfigure clears the poll before it waits on a slow drain ----------------------------------
{
  const f = await founder();
  const h = new Harness();
  const feed = h.controller(f.app, { pollMs: 60000 });
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.sessions.get(f.thread)![0]!.hints.push(5);
  await until(() => h.syncs.length === 3, "a slow sync is in flight");
  const done = feed.reconfigure();
  await quiet(10);
  assert.equal(h.timersCleared, 1, "the poll is cleared before reconfigure waits on the drain");
  h.syncLatch = null;
  release();
  await done;
  await feed.stop();
  console.log("PASS reconfigure clears the poll before it waits on a slow drain");
}

// ---- 10d. a dial that never completes does not hold teardown open; a late session is closed -----------
{
  const f = await founder();
  const h = new Harness();
  let releaseConnect!: () => void;
  h.connectLatch.set(f.thread, new Promise<void>((resolve) => {
    releaseConnect = resolve;
  }));
  const feed = h.controller(f.app);
  await feed.start();
  await until(() => live(h, f.space), "the Space connects while the Thread dial hangs");
  let stopped = false;
  const stopping = feed.stop().then(() => {
    stopped = true;
  });
  await quiet(20);
  assert.equal(stopped, true, "stop returns although the Thread handshake never completed");
  releaseConnect();
  await stopping;
  await until(() => (h.sessions.get(f.thread) ?? []).length === 1, "the late session arrives");
  assert.equal(h.sessions.get(f.thread)![0]!.closed, true, "a session that arrives after cancellation is closed");
  console.log("PASS a dial that never completes does not hold teardown open, and a late session is closed");
}

// ---- 11. unconfigured and over-cap refuse before any connection ---------------------------------------------
{
  const bare = await fresh(new FaultNative());
  const h = new Harness();
  const feed = h.controller(bare);
  await feed.start();
  assert.equal(h.last().configured, false);
  assert.deepEqual(h.last().routes, []);
  await assert.rejects(feed.syncNow(), /routes_not_configured/);
  await feed.stop();
  const f = await founder();
  const real = f.app.state.relay!;
  f.app.state.relay = {
    ...real,
    routes: [...real.routes, ...[2, 3, 4].map((n) => ({ ...real.routes[0]!, url: `ws://127.0.0.1:${48300 + n}` }))],
  };
  const g = new Harness();
  const over = g.controller(f.app);
  await assert.rejects(over.start(), /too_many_routes/);
  assert.equal(g.sessions.size, 0);
  assert.equal(g.syncs.length, 0);
  console.log("PASS no routes or more than four routes refuses before any connection");
}

// ---- 11b. row 257: a pull the local record cannot hold pauses the route instead of redialling it --------
{
  const f = await founder();
  const h = new Harness();
  // A second device with the same key fills the Thread on the relay to near the record cap.
  const twinNative = new FaultNative();
  twinNative.seed = f.native.seed;
  twinNative.record = f.native.record;
  const twin = await fresh(twinNative);
  const route = twin.state.relay!.routes.find((r) => r.replica === f.thread)!;
  while (byteLength(JSON.stringify(twin.state)) < HISTORY_BYTES - 50_000)
    await twin.command(f.thread, { command: "post", text: "r".repeat(30_000) });
  await syncTreehouseRoute(twin, route, h.syncOptions());
  // This device's own unsynced post leaves no room for the twin's history.
  const mine = await f.app.command(f.thread, { command: "post", text: "m".repeat(30_000) });
  const saved = f.native.record;
  h.syncs = [];
  const feed = h.controller(f.app, { pollMs: 60_000 });
  await feed.start();
  await until(() => h.routeState(f.thread)?.connection === "full", "the Thread route pauses at full");
  await until(() => live(h, f.space), "the Space route stays live");
  const paused = h.routeState(f.thread);
  assert.match(paused.message, /local storage is full \(preview_storage_limit\)/);
  assert.match(paused.message, /refused merge writes nothing/);
  assert.match(paused.message, /earlier committed progress survives/);
  const thread = parseState(f.native.record).profiles.find((p) => p.replica === f.thread)!;
  assert(thread.outbox.includes(mine) && !thread.acked.includes(mine), "the refused merge did not save that round's ack");
  assert.equal(paused.pending, thread.outbox.length - thread.acked.length);
  const savedThread = parseState(saved).profiles.find((p) => p.replica === f.thread)!;
  assert.deepEqual(thread, savedThread, "the refused merge writes nothing of the pull");
  assert.equal(f.app.views.get(f.thread)!.posts.at(-1)!.id, mine, "history remains readable");
  const status = describeSyncStatus(h.last());
  assert.match(status.routes.find((r) => r.replica === f.thread)!.connectionLabel, /^Paused/);
  assert.match(status.summary, /refused merge writes nothing/);
  assert.match(status.summary, /earlier committed progress survives/);

  // Paused means no redial, no hint sync and no poll sync of that route.
  const opened = h.sessionsOf(f.thread).length;
  const last = h.sessionsOf(f.thread).at(-1)!;
  await until(() => last.closed, "the paused route's subscription is closed");
  last.hints.push(9);
  await quiet(60);
  assert.equal(h.sessionsOf(f.thread).length, opened, "no reconnect");
  const threadSyncs = () => h.syncs.filter((r) => r === f.thread).length;
  const synced = threadSyncs();
  for (const tick of h.timerFns) tick();
  await until(() => h.syncs.filter((r) => r === f.space).length >= 2, "the poll still syncs the Space");
  await quiet();
  assert.equal(threadSyncs(), synced, "neither a hint nor the poll pulls the paused route");
  assert.equal(h.routeState(f.thread).connection, "full");

  // Sync now is the explicit retry: one fresh subscription, one sync, and it pauses again.
  await feed.syncNow();
  assert.equal(h.sessionsOf(f.thread).length, opened + 1);
  assert.equal(threadSyncs(), synced + 1);
  assert.equal(h.routeState(f.thread).connection, "full");
  assert.deepEqual(parseState(f.native.record).profiles.find((p) => p.replica === f.thread), savedThread);
  await feed.stop();
  console.log("PASS a pull past the record cap pauses its route: no redial, hint or poll sync; Sync now retries once");
}

// ---- 11c. a sync queued behind the one that pauses never runs; reconfigure clears the pause --------------
{
  const f = await founder();
  const h = new Harness();
  const twinNative = new FaultNative();
  twinNative.seed = f.native.seed;
  twinNative.record = f.native.record;
  const twin = await fresh(twinNative);
  const feed = h.controller(f.app, { pollMs: 60_000 });
  await feed.start();
  await until(() => live(h, f.thread) && live(h, f.space) && h.syncs.length === 2, "settled");
  await until(() => h.routeState(f.thread).pending === 0, "baseline drained");
  const committed = f.native.record;
  const route = twin.state.relay!.routes.find((r) => r.replica === f.thread)!;
  await twin.command(f.thread, { command: "post", text: "pulled later" });
  await syncTreehouseRoute(twin, route, h.syncOptions());
  const threadSyncs = () => h.syncs.filter((r) => r === f.thread).length;
  const before = threadSyncs();
  let release!: () => void;
  h.syncLatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.native.commitError = "preview_storage_limit";
  h.sessionsOf(f.thread).at(-1)!.hints.push(2);
  await until(() => threadSyncs() === before + 1, "the hint sync is held in flight");
  for (const tick of h.timerFns) tick();
  h.syncLatch = null;
  release();
  await until(() => h.routeState(f.thread).connection === "full", "the in-flight sync pauses the route");
  await quiet(60);
  assert.equal(threadSyncs(), before + 1, "the poll's queued Thread sync never dials");
  assert.equal(f.native.record, committed, "earlier committed progress survives the refused merge");

  f.native.commitError = null;
  await feed.reconfigure();
  await until(() => live(h, f.thread), "reconfigure clears the pause");
  await until(
    () => f.app.state.profiles.find((p) => p.replica === f.thread)!.frames.length === twin.state.profiles.find((p) => p.replica === f.thread)!.frames.length,
    "and the next baseline pulls what the pause held back",
  );
  await feed.stop();
  console.log("PASS a queued sync behind the pausing one never runs; reconfigure clears the pause and syncs");
}

// ---- 11d. a Thread that must sync its Space first waits on a paused Space instead of blaming itself -------
{
  const f = await founder();
  const h = new Harness();
  for (const replica of [f.space, f.thread])
    await syncTreehouseRoute(f.app, f.app.state.relay!.routes.find((r) => r.replica === replica)!, h.syncOptions());
  // A confirmed joiner holding this key: routes saved, no profile yet.
  const joined = parseState(f.native.record);
  const joiner = new FaultNative();
  joiner.seed = f.native.seed;
  joiner.record = JSON.stringify({ ...joined, profiles: [], active: null, clearedDrafts: {} });
  joiner.commitError = "preview_storage_limit";
  const app = await fresh(joiner);
  h.syncs = [];
  const feed = h.controller(app);
  await feed.start();
  await until(
    () => h.routeState(f.space)?.connection === "full" && h.routeState(f.thread)?.connection === "full",
    "both routes pause",
  );
  await quiet(60);
  assert.match(h.routeState(f.space).message, /local storage is full \(preview_storage_limit\)/);
  assert.match(h.routeState(f.thread).message, /after its anchor route/, "the Thread names the paused Space");
  assert.equal(h.syncs.filter((r) => r === f.thread).length, 0, "the Thread's own history is never dialled");
  assert.equal(h.syncs.filter((r) => r === f.space).length, 1, "the paused Space is not retried by the Thread");

  joiner.commitError = null;
  await feed.syncNow();
  await until(() => live(h, f.space) && live(h, f.thread), "Sync now restarts both routes");
  await until(() => app.state.profiles.length === 2, "and both histories arrive");
  await feed.stop();
  console.log("PASS a Thread behind a paused Space pauses as dependent, never dials, and Sync now recovers both");
}

// ---- 12. build-time flags ------------------------------------------------------------------------------
{
  assert.deepEqual(treehouseFeedEnv({}), { pollMs: 60000, autosyncOnMount: true });
  assert.deepEqual(treehouseFeedEnv({ VITE_TREEHOUSE_POLL_MS: "0", VITE_TREEHOUSE_AUTOSYNC_ON_MOUNT: "0" }), {
    pollMs: 0,
    autosyncOnMount: false,
  });
  assert.equal(treehouseFeedEnv({ VITE_TREEHOUSE_POLL_MS: "2500" }).pollMs, 2500);
  assert.equal(treehouseFeedEnv({ VITE_TREEHOUSE_POLL_MS: "nope" }).pollMs, 60000, "an unparsable value keeps the default");
  assert.equal(treehouseFeedEnv({ VITE_TREEHOUSE_POLL_MS: "-5" }).pollMs, 60000);
  assert.equal(treehouseFeedEnv({ VITE_TREEHOUSE_AUTOSYNC_ON_MOUNT: "1" }).autosyncOnMount, true);
  console.log("PASS build-time poll and autosync flags parse, 0 disables");
}

// ---- 13. relay client: route validation, signer, scripted handshake -----------------------------------------
class ScriptedServer {
  static constructed: string[] = [];
  static serverSeed = SERVER_SEED;
  static realm = "relay";
  static answerWith: Uint8Array | null = null;
  /** Replaces the hello's pubkey text, to send undecodable base64. */
  static helloPubkey: string | null = null;
  /** Replaces the hello's signature text, to send a decodable signature of the wrong length. */
  static helloSignature: string | null = null;
  static sockets: ScriptedServer[] = [];
  private listeners = new Map<string, ((event?: unknown) => void)[]>();
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  constructor(readonly url: string) {
    ScriptedServer.constructed.push(url);
    ScriptedServer.sockets.push(this);
    setTimeout(() => {
      this.emit("open");
      this.emit("message", {
        data: JSON.stringify({
          type: "carrier_nonce",
          nonce: Buffer.alloc(32, 5).toString("base64url"),
          wire_version: 1,
          session_version: 2,
        }),
      });
    }, 0);
  }
  addEventListener(type: string, listener: (event?: unknown) => void) {
    const l = this.listeners.get(type) ?? [];
    l.push(listener);
    this.listeners.set(type, l);
  }
  private emit(type: string, event?: unknown) {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
  send(data: string) {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    setTimeout(() => {
      if (message.type === "carrier_challenge") {
        const pub = ed25519.getPublicKey(ScriptedServer.serverSeed);
        const transcript = carrierTranscriptBytes(message as never, ScriptedServer.realm, pub);
        const signature = ed25519.sign(transcript, ScriptedServer.serverSeed);
        this.emit("message", {
          data: JSON.stringify({
            type: "carrier_hello",
            realm: ScriptedServer.realm,
            pubkey: ScriptedServer.helloPubkey ?? Buffer.from(pub).toString("base64"),
            signature: ScriptedServer.helloSignature ?? Buffer.from(signature).toString("base64"),
          }),
        });
      } else if (message.type === "frontier") {
        this.emit("message", { data: JSON.stringify({ type: "frontier_result", ids: ["a", "b"] }) });
      } else if (message.type === "subscribe") {
        this.emit("message", {
          data: JSON.stringify({ type: "subscribe_result", generation: 4, frontier: [], frontier_truncated: false }),
        });
      }
    }, 0);
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
}
{
  const f = await founder();
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const connector = createTreehouseRelayConnector({
    workflow: f.app,
    webSocket: ScriptedServer as never,
  });

  // The signer is the workflow's own key through native signing; no seed is held here.
  const signer = treehouseCarrierSigner(f.app);
  assert.deepEqual(Buffer.from(signer.publicKey).toString("base64"), f.app.state.publicKey);
  const proof = new Uint8Array([1, 2, 3]);
  assert(ed25519.verify(await signer.sign(proof), proof, signer.publicKey));
  const unkeyed = await fresh(new FaultNative());
  assert.throws(() => treehouseCarrierSigner(unkeyed), /identity_unavailable/);

  // Route validation fails closed before any socket is constructed.
  for (const bad of [
    { ...route, url: "ws://example.com:9" },
    { ...route, url: "http://127.0.0.1:9" },
    { ...route, expectedPeerPubkey: "AAAA" },
    { ...route, replica: "replica:township:matter" },
  ]) {
    await assert.rejects(connector.connect(bad as RelayRoute, "founder"), /invalid_route/);
    await assert.rejects(connector.connectFeed(bad as RelayRoute, "founder"), /invalid_route/);
  }
  assert.deepEqual(ScriptedServer.constructed, [], "no socket for an invalid route");
  await assert.rejects(connector.connect(route, ""), /invalid_local_realm/);
  assert.deepEqual(ScriptedServer.constructed, []);

  // A route that is not in the saved relay is refused even when it validates.
  const stranger: RelayRoute = { ...route, replica: route.replica.replace(/.$/, route.replica.endsWith("A") ? "E" : "A") };
  await assert.rejects(connector.connect(stranger, "founder"), /unknown_route_replica/);
  assert.deepEqual(ScriptedServer.constructed, []);

  // Happy path: authenticated hello, then the sync surface answers.
  const conn = await connector.connect(route, "founder");
  assert.deepEqual(ScriptedServer.constructed, [route.url]);
  const challenge = ScriptedServer.sockets[0]!.sent[0]!;
  assert.equal(challenge.local_realm, "founder");
  assert.equal(challenge.replica, route.replica);
  assert.equal(challenge.pubkey, f.app.state.publicKey);
  assert.deepEqual(await conn.advertise(), ["a", "b"]);
  assert.equal(typeof conn.relay, "function");
  conn.close();
  assert.equal(ScriptedServer.sockets[0]!.closed, true);

  // The feed session is pull-only by type: it exposes the subscription and close, nothing that submits.
  const session = await connector.connectFeed(route, "founder");
  assert.deepEqual(Object.keys(session).sort(), ["close", "subscribeAvailability"]);
  const sub = await session.subscribeAvailability();
  assert.equal(sub.baseline.generation, 4);
  session.close();

  // A server that is not the pinned peer is refused and the socket is closed.
  ScriptedServer.serverSeed = Buffer.alloc(32, 77);
  const before = ScriptedServer.sockets.length;
  await assert.rejects(connector.connect(route, "founder"), /carrier hello pubkey mismatch/);
  assert.equal(ScriptedServer.sockets[before]!.closed, true, "a mismatched server socket is closed");
  ScriptedServer.serverSeed = SERVER_SEED;
  // A different pinned realm is refused too.
  ScriptedServer.realm = "impostor";
  await assert.rejects(connector.connect(route, "founder"), /malformed carrier hello/);
  ScriptedServer.realm = "relay";
  // Undecodable key text is a malformed hello too, so the feed refuses the route instead of redialing it.
  for (const text of ["not base64!", "AAAA="]) {
    ScriptedServer.helloPubkey = text;
    await assert.rejects(connector.connect(route, "founder"), /^Error: malformed carrier hello$/);
  }
  ScriptedServer.helloPubkey = null;
  // A canonical signature of the wrong length never reaches the verifier: it is a malformed hello as well.
  ScriptedServer.helloSignature = "AAAA";
  await assert.rejects(connector.connect(route, "founder"), /^Error: malformed carrier hello$/);
  ScriptedServer.helloSignature = null;
  console.log("PASS relay client: fail-closed route validation, native signer, pinned-peer handshake, pull-only feed session");
}
