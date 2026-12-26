import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGroup, testIdentity } from "../support/group_fixture";
import { startLocalRelay } from "../support/local_relay";
import { advertised, allLive, observe, openRelayPhone, routeFor, until } from "../support/relay_loss";
import type { Phone } from "../support/relay_loss";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { createFakeFeed, loopbackRoutes } from "../support/fake_feed_link";
import type { FakeFeed } from "../support/fake_feed_link";
import type { Group, TestIdentity } from "../support/group_fixture";
import { causalOrder } from "../../src/session/commands/send_held_copy";
import { createTreehouseSession } from "../../src/session/session";
import { verifyHeld } from "../../src/session/verify_held";
import type { TreehouseSession } from "../../src/session/session";
import { MemoryReplicaDisk, MemoryReplicaStore } from "../../src/session/memory/replica_store";
import { MemoryKeyCustody } from "../../src/session/memory/key_custody";
import { ManualClock } from "../../src/session/memory/clock";
import { openMemoryLocalStore } from "../../src/local/local_store";
import type { LocalStore } from "../../src/local/local_store";
import type { RouteCopyConnection } from "../../src/session/ports";

// Row 625 (AF-1 relay loss, Core tier): a relay that lost its copy takes a member phone's held, checked frames back
// on the same routes and the same relay key, through the `relay` message, one frame at a time. The reference is
// an independent observer's own pull of the relay, judged by lattice-client's observeTreehouse (not Lattice.Sim;
// that comparison stays open). The FakeRelay cases below are deterministic; these two run the local BEAM relay
// (`MIX_ENV=test ~/.asdf/shims/mix compile` once from the repo root).

/** Resolves once every route has left `live` and come back to it (a redial after the relay restarted). */
function redialed(phone: Phone): { done: () => boolean; off: () => void } {
  let wentDown = false;
  const off = phone.app.session.subscribe(
    (m) => m.link,
    (link) => {
      if (link.routes.some((r) => r.connection !== "live")) wentDown = true;
    },
  );
  return { done: () => wentDown && allLive(phone), off };
}

test("an emptied relay on the same routes takes this phone's held copy back; a fresh member and an observer read the same group", { timeout: 600_000 }, async (t) => {
  const group = await buildGroup({ members: 2 });
  const [a, b] = group.members as [(typeof group.members)[0], (typeof group.members)[0]];
  const observer = testIdentity("observer");
  const relay = await startLocalRelay(group, [group.admin, a, b, observer]);
  t.after(() => relay.kill());
  const space = routeFor(relay, group.space.replica);
  const thread = routeFor(relay, group.thread.replica);

  const phoneA = await openRelayPhone(a, group, relay);
  t.after(() => phoneA.close());
  await until(
    "A pulled the group",
    async () => {
      await phoneA.app.session.syncNow();
      return (await phoneA.held(thread.replica)).length === group.thread.frames.length && (await phoneA.held(space.replica)).length === group.space.frames.length;
    },
    120_000,
  );
  const posted = await phoneA.app.session.postMessage(group.thread.replica, "written before the relay lost its copy");
  assert.ok(posted.ok, JSON.stringify(posted));
  const postId = posted.ok ? posted.value.id : "";
  // Earned, not assumed: A holds exactly what the relay advertises on both routes before the loss.
  await until(
    "A's held ids equal the relay's",
    async () => {
      await phoneA.app.session.syncNow();
      return (
        JSON.stringify(await phoneA.held(space.replica)) === JSON.stringify(await advertised(observer, space)) &&
        JSON.stringify(await phoneA.held(thread.replica)) === JSON.stringify(await advertised(observer, thread)) &&
        (await advertised(observer, thread)).includes(postId)
      );
    },
    120_000,
  );
  const before = await observe(observer, group, relay);
  assert.ok(before.posts.some((p) => p.author === a.pubkey), "A's post is judged on the relay before the loss");

  const watch = redialed(phoneA);
  await relay.wipeAndRestart();
  const emptied = await observe(observer, group, relay);
  assert.deepEqual([emptied.space.length, emptied.thread.length], [0, 0], "the observer sees an empty relay");
  await until("A redialed", watch.done, 180_000);
  watch.off();

  // Negative control: ordinary sync re-offers only A's own outbox, whose deps the relay no longer holds.
  const synced = await phoneA.app.session.syncNow();
  assert.ok(synced.ok);
  const heldSpace = await phoneA.held(space.replica);
  const heldThread = await phoneA.held(thread.replica);
  const afterSyncThread = await advertised(observer, thread);
  assert.ok((await advertised(observer, space)).length < heldSpace.length, "ordinary sync does not reseed the Space");
  assert.ok(afterSyncThread.length < heldThread.length, "ordinary sync does not reseed the Thread");
  assert.ok(!afterSyncThread.includes(postId), "A's own post is not taken (its deps are missing)");

  const check = await phoneA.app.session.checkRelayCopy();
  assert.ok(check.ok, JSON.stringify(check));
  assert.deepEqual(check.ok && check.value.routes.map((r) => [r.replica, r.verdict]), [
    [space.replica, "relay_empty"],
    [thread.replica, "relay_empty"],
  ]);
  assert.equal(check.ok && check.value.overall, "can_send");

  const sent = await phoneA.app.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  for (const route of sent.value.routes) {
    assert.ok(route.complete, `${route.replica} complete`);
    // A's own feed may submit its outbox post in the same window: that frame is accepted or already there.
    assert.equal(route.offered, route.accepted + route.alreadyThere);
  }

  const phoneB = await openRelayPhone(b, group, relay);
  t.after(() => phoneB.close());
  await until(
    "B pulled everything",
    async () => {
      await phoneB.app.session.syncNow();
      return (
        JSON.stringify(await phoneB.held(space.replica)) === JSON.stringify(before.space) &&
        JSON.stringify(await phoneB.held(thread.replica)) === JSON.stringify(before.thread)
      );
    },
    120_000,
  );
  const after = await observe(observer, group, relay);
  assert.deepEqual(after.space, before.space, "Space ids are byte-identical to before");
  assert.deepEqual(after.thread, before.thread, "Thread ids are byte-identical to before");
  assert.deepEqual(after.posts, before.posts);
  assert.deepEqual(after.members, before.members);
  assert.deepEqual(after.grants, before.grants);

  const fromB = await phoneB.app.session.postMessage(group.thread.replica, "after the reseed");
  assert.ok(fromB.ok, JSON.stringify(fromB));
  const bId = fromB.ok ? fromB.value.id : "";
  await until(
    "A receives B's post",
    async () => {
      await phoneB.app.session.syncNow();
      await phoneA.app.session.syncNow();
      return (await phoneA.held(thread.replica)).includes(bId);
    },
    120_000,
  );
});

test("a phone the relay lets read but not send is refused read_only with nothing accepted", { timeout: 600_000 }, async (t) => {
  const group = await buildGroup({ members: 1 });
  const a = group.members[0]!;
  const observer = testIdentity("observer");
  const relay = await startLocalRelay(group, [group.admin, observer], { readOnly: [a] });
  t.after(() => relay.kill());
  const space = routeFor(relay, group.space.replica);

  const phoneA = await openRelayPhone(a, group, relay);
  t.after(() => phoneA.close());
  await until(
    "A pulled the Space",
    async () => {
      await phoneA.app.session.syncNow();
      return (await phoneA.held(space.replica)).length === group.space.frames.length;
    },
    120_000,
  );
  const watch = redialed(phoneA);
  await relay.wipeAndRestart();
  await until("A redialed", watch.done, 180_000);
  watch.off();

  const sent = await phoneA.app.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  assert.deepEqual(sent.ok && sent.value.stopped, { replica: space.replica, reason: "read_only", acceptedBeforeStop: 0 });
  const seen = await observe(observer, group, relay);
  assert.deepEqual([seen.space.length, seen.thread.length], [0, 0]);
});

// ---- FakeRelay (deterministic) ------------------------------------------------------------------------------

interface FakePhone {
  session: TreehouseSession;
  store: MemoryReplicaStore;
  feed: FakeFeed;
  local: LocalStore;
  signs: { count: number };
  connects(): number;
}

/** One phone holding `space` and `thread` frames, its link over FakeRelays seeded with `relay`; not started. */
async function fakePhone(
  group: Group,
  opts: {
    as?: TestIdentity;
    space?: readonly CarrierOpFrame[];
    thread?: readonly CarrierOpFrame[];
    relay?: { space?: readonly CarrierOpFrame[]; thread?: readonly CarrierOpFrame[] };
    authored?: CarrierOpFrame;
    open?: boolean;
    /** Replaces withRoute's dial with this failure (a refused hello, a dropped socket). */
    dialError?: Error;
    /** Replaces the fake clock's sleep between rate-limited retries. */
    sleep?: (ms: number) => Promise<void>;
    /** Called on every withRoute dial with the route's connection; may return a wrapped one. */
    wrap?: (replica: string, connection: RouteCopyConnection) => RouteCopyConnection;
    /** The replicas given a route (default: Space and Thread). */
    routes?: string[];
    /** Replaces the session's held-history check (open and every held-copy run). */
    verify?: (held: Parameters<typeof verifyHeld>[0], verifier: NonNullable<Parameters<typeof verifyHeld>[1]>["verifier"]) => ReturnType<typeof verifyHeld>;
  } = {},
): Promise<FakePhone> {
  const who = opts.as ?? group.members[0]!;
  const feed = createFakeFeed();
  feed.seed(group.space.replica, opts.relay?.space ?? []);
  feed.seed(group.thread.replica, opts.relay?.thread ?? []);
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  await store.adopt(group.space.replica, "Treehouse.Space");
  await store.mergeSync(group.space.replica, [...(opts.space ?? group.space.frames)], []);
  await store.adopt(group.thread.replica, "Treehouse.Thread");
  await store.mergeSync(group.thread.replica, [...(opts.thread ?? group.thread.frames)], []);
  if (opts.authored) await store.appendAuthored(group.thread.replica, opts.authored);
  const inner = MemoryKeyCustody.holding(who.signer);
  const signs = { count: 0 };
  const local = await openMemoryLocalStore();
  let link!: ReturnType<FakeFeed["link"]>;
  const session = createTreehouseSession({
    custody: {
      status: () => inner.status(),
      publicKey: () => inner.publicKey(),
      create: () => inner.create(),
      async sign(bytes) {
        signs.count++;
        return inner.sign(bytes);
      },
    },
    store,
    clock: new ManualClock(2_000),
    local,
    link: (host) => {
      link = feed.link(host);
      const error = opts.dialError;
      if (error) link.withRoute = async () => Promise.reject(error);
      const wrap = opts.wrap;
      if (wrap) {
        const inner = link.withRoute.bind(link);
        link.withRoute = (replica, run) => inner(replica, (c) => run(wrap(replica, c)));
      }
      return link;
    },
    sleep: opts.sleep ?? feed.clock.sleep,
    ...(opts.verify ? { verify: opts.verify } : {}),
  });
  if (opts.open !== false) await session.open();
  await link.configure(loopbackRoutes(opts.routes ?? [group.space.replica, group.thread.replica], who.realm));
  return {
    session,
    store,
    feed,
    local,
    signs,
    connects: () => [...feed.relays.values()].reduce((n, r) => n + r.connects, 0),
  };
}

const ids = (frames: readonly CarrierOpFrame[]) => frames.map((f) => f.id).sort();
const relayIds = (phone: FakePhone, replica: string) => [...phone.feed.relay(replica).log.keys()].sort();

/** `count` posts by `who`, each on the fixture Thread (concurrent, so authoring does not re-judge a growing chain). */
async function posts(group: Group, who: TestIdentity, count: number): Promise<CarrierOpFrame[]> {
  return Promise.all(Array.from({ length: count }, (_, i) => who.post(group.thread.frames, `post ${i}`)));
}

test("causalOrder puts every frame after its deps and breaks ties by id", async () => {
  const group = await buildGroup({ members: 2 });
  const frames = [...group.space.frames].reverse();
  const ordered = causalOrder(frames);
  assert.equal(ordered.length, frames.length);
  const at = new Map(ordered.map((f, i) => [f.id, i]));
  for (const f of ordered) for (const dep of f.deps) if (at.has(dep)) assert.ok(at.get(dep)! < at.get(f.id)!, "dep first");
  // Concurrent frames (all citing the same heads) come out by id.
  const concurrent = await posts(group, group.members[0]!, 5);
  const tail = causalOrder([...concurrent].reverse());
  assert.deepEqual(tail.map((f) => f.id), ids(concurrent));
  // A dep outside the set counts as held by the relay; the order is the same whatever the input order.
  assert.deepEqual(causalOrder(group.thread.frames.slice(1)).map((f) => f.id), causalOrder([...group.thread.frames.slice(1)].reverse()).map((f) => f.id));
});

test("causalOrder on wide fan-out: 20,000 frames citing one root come out root first, then by id", () => {
  // Row 625 review: building the dependents map copied the array per edge (quadratic). Shapes only: ids and deps.
  const frame = (id: string, deps: string[]) => ({ id, deps }) as unknown as CarrierOpFrame;
  const leaves = Array.from({ length: 20_000 }, (_, i) => frame(`b${String(i).padStart(5, "0")}`, ["a-root"]));
  const ordered = causalOrder([...leaves].reverse().concat(frame("a-root", [])));
  assert.equal(ordered[0]!.id, "a-root");
  assert.deepEqual(ordered.slice(1).map((f) => f.id), leaves.map((f) => f.id));
});

test("a relay holding anything this phone lacks is a difference: nothing is sent on any route, counts both ways", async () => {
  const group = await buildGroup({ members: 2 });
  const [extra] = await posts(group, group.members[1]!, 1);
  // The Space route is empty on the relay; the Thread route holds one post this phone does not.
  const phone = await fakePhone(group, { relay: { thread: [...group.thread.frames, extra!] } });
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok);
  if (!check.ok) return;
  assert.equal(check.value.overall, "relay_differs");
  const [space, thread] = check.value.routes;
  assert.deepEqual(
    { verdict: space!.verdict, held: space!.held, relayHolds: space!.relayHolds, missing: space!.missingOnRelay },
    { verdict: "relay_empty", held: group.space.frames.length, relayHolds: 0, missing: group.space.frames.length },
  );
  assert.deepEqual(
    { verdict: thread!.verdict, held: thread!.held, relayHolds: thread!.relayHolds, relayOnly: thread!.relayOnly, missing: thread!.missingOnRelay },
    { verdict: "relay_differs", held: group.thread.frames.length, relayHolds: group.thread.frames.length + 1, relayOnly: [extra!.id], missing: 0 },
  );
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "relay_differs" });
  for (const relay of phone.feed.relays.values()) assert.deepEqual(relay.judged, [], `${relay.replica}: nothing sent`);
});

test("a relay holding a strict subset (a founder re-sent its own frames) gets only what it lacks", async () => {
  const group = await buildGroup({ members: 2 });
  const prefix = group.space.frames.slice(0, 2);
  const phone = await fakePhone(group, { relay: { space: prefix, thread: group.thread.frames } });
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok && check.value.overall === "can_send");
  assert.deepEqual(check.ok && check.value.routes.map((r) => r.verdict), ["relay_behind", "same"]);
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  const [space, thread] = sent.value.routes;
  assert.deepEqual(space, {
    replica: group.space.replica,
    offered: group.space.frames.length - 2,
    accepted: group.space.frames.length - 2,
    alreadyThere: 0,
    relayNowHolds: group.space.frames.length,
    complete: true,
  });
  assert.equal(thread!.offered, 0);
  assert.deepEqual(phone.feed.relay(group.space.replica).judged.sort(), ids(group.space.frames.slice(2)));
  assert.deepEqual(phone.feed.relay(group.thread.replica).judged, []);
});

test("a confirmed send carries only the checked frames: one authored after the check stays on this phone", async () => {
  const group = await buildGroup({ members: 2 });
  const prefix = group.space.frames.slice(0, 2);
  const phone = await fakePhone(group, { relay: { space: prefix, thread: group.thread.frames } });
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok && check.value.overall === "can_send");
  if (!check.ok) return;
  const approved = check.value.routes.flatMap((r) => r.missingIds);
  assert.deepEqual(approved.sort(), ids(group.space.frames.slice(2)));
  // While the confirmation is open the member posts on the Thread: the relay lacks it, but it was never approved.
  const [late] = await posts(group, group.members[0]!, 1);
  await phone.store.appendAuthored(group.thread.replica, late!);
  const sent = await phone.session.sendHeldCopyToRelay(approved);
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.routes[1]!.offered, 0, "the unapproved Thread post is not offered");
  assert.equal(sent.value.routes[1]!.complete, false);
  assert.ok(!relayIds(phone, group.thread.replica).includes(late!.id));
  assert.deepEqual(phone.feed.relay(group.space.replica).judged.sort(), approved.sort());
});

test("frames go in causal order, Space first", async () => {
  const group = await buildGroup({ members: 3 });
  const extra = await posts(group, group.members[0]!, 4);
  const shuffle = <T,>(list: readonly T[]) => [...list].sort(() => (Math.random() < 0.5 ? -1 : 1));
  const thread = [...group.thread.frames, ...extra];
  const phone = await fakePhone(group, { space: shuffle(group.space.frames), thread: shuffle(thread) });
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  const space = phone.feed.relay(group.space.replica);
  const threadRelay = phone.feed.relay(group.thread.replica);
  assert.equal(space.judged.length + threadRelay.judged.length, group.space.frames.length + thread.length);
  assert.deepEqual(relayIds(phone, group.space.replica), ids(group.space.frames));
  assert.deepEqual(relayIds(phone, group.thread.replica), ids(thread), "the fake reported nothing pending");
  assert.ok(sent.value.routes.every((r) => r.complete && r.accepted === r.offered));
  assert.equal(sent.value.routes[0]!.replica, group.space.replica, "Space first");
});

test("past the 120-frame burst, rate_limited waits and continues", async () => {
  const group = await buildGroup({ members: 1 });
  const extra = await posts(group, group.members[0]!, 132);
  const thread = [...group.thread.frames, ...extra];
  const phone = await fakePhone(group, { thread, relay: { space: group.space.frames } });
  phone.feed.relay(group.thread.replica).rateLimit = true;
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  const route = sent.value.routes.find((r) => r.replica === group.thread.replica)!;
  assert.equal(route.complete, true);
  assert.equal(route.offered, thread.length);
  assert.equal(route.accepted, thread.length);
  assert.ok(phone.feed.clock.ms > 0, "it waited on the fake clock");
  assert.deepEqual(relayIds(phone, group.thread.replica), ids(thread));
});

test("the relay stops taking after some frames: read_only after accepted is reported as stopped part way, and what it took stays", async () => {
  const group = await buildGroup({ members: 2 });
  const phone = await fakePhone(group);
  const order = causalOrder(group.space.frames);
  phone.feed.relay(group.space.replica).errors.set(order[3]!.id, "read_only");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.deepEqual(sent.value.stopped, { replica: group.space.replica, reason: "read_only", acceptedBeforeStop: 3 });
  assert.deepEqual(sent.value.routes.map((r) => [r.accepted, r.complete]), [[3, false]], "the Thread route is not reached");
  assert.deepEqual(relayIds(phone, group.space.replica), ids(order.slice(0, 3)), "what it took stays");
  assert.deepEqual(phone.feed.relay(group.thread.replica).judged, []);
});

test("a full log stops the send with its own line, and what the relay took stays", async () => {
  const { relayCopyResultLine } = await import("../../src/demo/copy");
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  const order = causalOrder(group.space.frames);
  phone.feed.relay(group.space.replica).errors.set(order[2]!.id, "log_full");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.deepEqual(sent.value.stopped, { replica: group.space.replica, reason: "log_full", acceptedBeforeStop: 2 });
  assert.deepEqual(relayIds(phone, group.space.replica), ids(order.slice(0, 2)), "what it took stays");
  const stopped = sent.value.stopped!;
  assert.notEqual(relayCopyResultLine(0, false, stopped), relayCopyResultLine(0, false, { ...stopped, reason: "read_only" }));
});

test("unavailable stops and says so", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  phone.feed.relay(group.space.replica).errors.set("*", "unavailable");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok);
  assert.deepEqual(sent.ok && sent.value.stopped, { replica: group.space.replica, reason: "unavailable", acceptedBeforeStop: 0 });
  assert.deepEqual(relayIds(phone, group.space.replica), []);
});

test("a pending reply stops the send with pending", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  const order = causalOrder(group.space.frames);
  phone.feed.relay(group.space.replica).forced.set(order[1]!.id, "pending");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok);
  assert.deepEqual(sent.ok && sent.value.stopped, { replica: group.space.replica, reason: "pending", acceptedBeforeStop: 1 });
});

test("refused before any connection: not open, no Space, sync paused, history_invalid (tampered frame), identity_mismatch", async () => {
  const group = await buildGroup({ members: 2 });

  const notOpen = await fakePhone(group, { open: false });
  assert.deepEqual(await notOpen.session.checkRelayCopy(), { ok: false, reason: "not_open" });
  assert.deepEqual(await notOpen.session.sendHeldCopyToRelay(), { ok: false, reason: "not_open" });
  assert.equal(notOpen.connects(), 0);

  const noSpace = await fakePhone(group, { space: [], thread: [] });
  assert.deepEqual(await noSpace.session.sendHeldCopyToRelay(), { ok: false, reason: "no_space" });
  assert.equal(noSpace.connects(), 0);

  const paused = await fakePhone(group);
  await paused.local.setSetting("syncEnabled", false);
  assert.deepEqual(await paused.session.checkRelayCopy(), { ok: false, reason: "sync_paused" });
  assert.deepEqual(await paused.session.sendHeldCopyToRelay(), { ok: false, reason: "sync_paused" });
  assert.equal(paused.connects(), 0);

  // A frame changed on disk after open: the opened verdict passed, the check run again on the current store fails.
  const tampered = await fakePhone(group);
  const [post] = await posts(group, group.members[1]!, 1);
  const bad = { ...post!, body: ["string", "not what was signed"] } as unknown as CarrierOpFrame;
  await tampered.store.mergeSync(group.thread.replica, [bad], []);
  assert.deepEqual(await tampered.session.sendHeldCopyToRelay(), { ok: false, reason: "history_invalid" });
  assert.equal(tampered.connects(), 0);

  // This phone's outbox holds a frame another key authored.
  const [foreign] = await posts(group, group.members[1]!, 1);
  const mismatch = await fakePhone(group, { as: group.members[0]!, authored: foreign! });
  assert.deepEqual(await mismatch.session.checkRelayCopy(), { ok: false, reason: "identity_mismatch" });
  assert.deepEqual(await mismatch.session.sendHeldCopyToRelay(), { ok: false, reason: "identity_mismatch" });
  assert.equal(mismatch.connects(), 0);
});

test("a held Thread with no route is reported as unrouted, never sent, and no line claims the relay holds everything", async () => {
  // Row 625 review round 2: a later manifest drops the Thread's route; the store still holds it.
  const group = await buildGroup({ members: 2 });
  const phone = await fakePhone(group, { routes: [group.space.replica] });
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok, JSON.stringify(check));
  if (!check.ok) return;
  assert.equal(check.value.overall, "can_send");
  assert.deepEqual(check.value.routes.map((r) => r.replica), [group.space.replica]);
  assert.deepEqual(check.value.unrouted, [group.thread.replica]);
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  assert.deepEqual(sent.value.routes.map((r) => [r.replica, r.complete]), [[group.space.replica, true]]);
  assert.deepEqual(sent.value.unrouted, [group.thread.replica]);
  assert.deepEqual(phone.feed.relay(group.thread.replica).judged, [], "the Thread is not sent");
  const { relayCopyResultLine, relayCopyRefusalLine, relayCopyUnroutedLine } = await import("../../src/demo/copy");
  const sentCount = sent.value.routes.reduce((n, r) => n + r.offered, 0);
  const line = relayCopyResultLine(sentCount, true, null, sent.value.unrouted.length);
  assert.notEqual(line, relayCopyResultLine(sentCount, true, null));
  assert.ok(line.includes("everything this phone held on its routes") && line.endsWith(relayCopyUnroutedLine(1)), line);
  assert.ok(relayCopyRefusalLine("nothing_to_send", 1).endsWith(relayCopyUnroutedLine(1)));
  // Once every held replica is routed and the relay holds it all, the full claim comes back.
  const full = await fakePhone(group, { relay: { space: group.space.frames, thread: group.thread.frames } });
  const same = await full.session.checkRelayCopy();
  assert.deepEqual(same.ok && same.value.unrouted, []);
});

test("a relay that already holds everything: nothing_to_send", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group, { relay: { space: group.space.frames, thread: group.thread.frames } });
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok && check.value.overall === "nothing_to_send");
  assert.deepEqual(check.ok && check.value.routes.map((r) => r.verdict), ["same", "same"]);
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "nothing_to_send", unrouted: 0 });
  for (const relay of phone.feed.relays.values()) assert.deepEqual(relay.judged, []);
});

test("the check and the send sign nothing and write nothing to the store or outbox", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  const before = [group.space.replica, group.thread.replica].map((r) => structuredClone(phone.store.profile(r)));
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok);
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok && sent.value.stopped === null);
  const after = [group.space.replica, group.thread.replica].map((r) => structuredClone(phone.store.profile(r)));
  // Frames and outbox are unchanged; the trailing ordinary sync may only add acks for this phone's own frames.
  assert.deepEqual(after.map((p) => [p?.frames, p?.outbox]), before.map((p) => [p?.frames, p?.outbox]));
  assert.equal(phone.signs.count, 0);
  for (const relay of phone.feed.relays.values()) {
    const held = new Set(phone.store.profile(relay.replica)!.frames.map((f) => f.id));
    assert.ok(relay.judged.every((id) => held.has(id)), "only held frames were sent");
  }
});

test("one check or send at a time: a second call while one runs is busy", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  const [first, second] = await Promise.all([phone.session.checkRelayCopy(), phone.session.sendHeldCopyToRelay()]);
  assert.ok(first.ok);
  assert.deepEqual(second, { ok: false, reason: "busy" });
});

test("a relay that refuses this key at the hello is no_relay_access; a dropped socket is link_failed", async () => {
  const group = await buildGroup({ members: 1 });
  const refused = await fakePhone(group, { dialError: new Error("carrier peer error: unauthenticated") });
  assert.deepEqual(await refused.session.checkRelayCopy(), { ok: false, reason: "no_relay_access" });
  assert.deepEqual(await refused.session.sendHeldCopyToRelay(), { ok: false, reason: "no_relay_access" });
  const dropped = await fakePhone(group, { dialError: new Error("carrier websocket closed") });
  assert.deepEqual(await dropped.session.sendHeldCopyToRelay(), { ok: false, reason: "link_failed" });
});

test("a relay that keeps rate-limiting stops after 40 stalls in a row, 250 ms apart", async () => {
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group);
  phone.feed.relay(group.space.replica).errors.set("*", "rate_limited");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok);
  assert.deepEqual(sent.ok && sent.value.stopped, { replica: group.space.replica, reason: "rate_limited", acceptedBeforeStop: 0 });
  assert.equal(phone.feed.clock.ms, 39 * 250, "39 waits of 250 ms between 40 tries");
});

test("a relay that gains an id this phone lacks after the check is a difference: nothing more is sent", async () => {
  const group = await buildGroup({ members: 2 });
  const [extra] = await posts(group, group.members[1]!, 1);
  const phone = await fakePhone(group, { relay: { space: group.space.frames, thread: [...group.thread.frames.slice(0, 2), extra!] } });
  // The check's advertise does not list the new post; the send's own advertise on the route does.
  const threadRelay = phone.feed.relay(group.thread.replica);
  threadRelay.hideOnce = new Set([extra!.id]);
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "relay_differs" });
  assert.deepEqual(threadRelay.judged, [], "nothing sent on the route");
});

test("a later route that gains an id this phone lacks keeps what earlier routes sent: the result stops with relay_differs (row 680)", async () => {
  // Row 680: the Space is sent whole, then the Thread's own advertise lists a post this phone lacks. The send used
  // to return the bare relay_differs refusal, dropping the Space result, and the copy said nothing was sent.
  const group = await buildGroup({ members: 2 });
  const [extra] = await posts(group, group.members[1]!, 1);
  const phone = await fakePhone(group, { relay: { thread: [...group.thread.frames, extra!] } });
  const threadRelay = phone.feed.relay(group.thread.replica);
  threadRelay.hideOnce = new Set([extra!.id]);
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.deepEqual(sent.value.stopped, { replica: group.thread.replica, reason: "relay_differs", acceptedBeforeStop: group.space.frames.length });
  assert.deepEqual(
    sent.value.routes.map((r) => [r.replica, r.offered, r.accepted, r.complete]),
    [[group.space.replica, group.space.frames.length, group.space.frames.length, true]],
  );
  assert.deepEqual(relayIds(phone, group.space.replica), ids(group.space.frames), "what the Space relay took stays");
  assert.deepEqual(threadRelay.judged, [], "nothing sent on the Thread route");
  const { relayCopyResultLine, RELAY_COPY } = await import("../../src/demo/copy");
  const line = relayCopyResultLine(group.space.frames.length, false, sent.value.stopped);
  assert.notEqual(line, RELAY_COPY.differs, "the line does not say nothing was sent");
  assert.match(line, new RegExp(`after ${group.space.frames.length} items`));
});

test("a nothing_to_send refusal carries the send's own unrouted count (row 681a)", async () => {
  // Row 681(a): the card used the displayed check's count; the send's own check may differ, so it returns its own.
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group, { routes: [group.space.replica], relay: { space: group.space.frames, thread: group.thread.frames } });
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "nothing_to_send", unrouted: 1 });
  const full = await fakePhone(group, { relay: { space: group.space.frames, thread: group.thread.frames } });
  assert.deepEqual(await full.session.sendHeldCopyToRelay(), { ok: false, reason: "nothing_to_send", unrouted: 0 });
});

for (const kind of ["check", "send"] as const) {
  test(`a close and reopen while the ${kind} awaits history verification refuses not_open and dials nothing (row 683)`, async () => {
    // Row 683: close() then open() during the held-copy verification left `opened` true and the background epoch
    // unchanged, so the old run went on to dial (and send) on a confirmation from before the close.
    const group = await buildGroup({ members: 1 });
    let hold: (() => Promise<void>) | null = null;
    let phone: FakePhone | null = null;
    phone = await fakePhone(group, {
      async verify(held, verifier) {
        const h = hold;
        hold = null;
        if (h) await h();
        return verifyHeld(held, { verifier });
      },
    });
    const dials = phone.connects();
    hold = async () => {
      await phone!.session.close();
      await phone!.session.open();
    };
    const outcome = kind === "check" ? await phone.session.checkRelayCopy() : await phone.session.sendHeldCopyToRelay();
    assert.deepEqual(outcome, { ok: false, reason: "not_open" });
    assert.equal(phone.connects(), dials, "no route was dialled");
    for (const relay of phone.feed.relays.values()) assert.deepEqual(relay.judged, [], `${relay.replica}: nothing sent`);
    const again = await phone.session.checkRelayCopy();
    assert.ok(again.ok, "a new call on the reopened session runs");
  });
}

test("a close and reopen during a send stops it at the next frame (row 683)", async () => {
  const group = await buildGroup({ members: 1 });
  let phone: FakePhone | null = null;
  let waits = 0;
  phone = await fakePhone(group, {
    async sleep() {
      if (++waits === 1) {
        await phone!.session.close();
        await phone!.session.open();
      }
    },
  });
  phone.feed.relay(group.space.replica).errors.set("*", "rate_limited");
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "not_open" });
  assert.equal(phone.feed.relay(group.space.replica).events.filter((e) => e.startsWith("relay:")).length, 1, "one try, then stopped");
});

test("pausing sync during a send stops it at the next frame", async () => {
  const group = await buildGroup({ members: 1 });
  let phone: FakePhone | null = null;
  let waits = 0;
  phone = await fakePhone(group, {
    async sleep() {
      if (++waits === 1) await phone!.local.setSetting("syncEnabled", false);
    },
  });
  phone.feed.relay(group.space.replica).errors.set("*", "rate_limited");
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "sync_paused" });
  assert.equal(waits, 1);
  assert.equal(phone.feed.relay(group.space.replica).events.filter((e) => e.startsWith("relay:")).length, 1, "one try, then stopped");
});

test("a route the check found the same is checked again before the result: one that lost its copy meanwhile is sent", async () => {
  // Row 625 review: the check sees the Space the same and the Thread empty; the Space log is lost while the send's
  // own check dials the Thread. The result may not repeat the earlier observation: the Space is dialled and sent.
  const group = await buildGroup({ members: 1 });
  let threadDials = 0;
  let phone: FakePhone | null = null;
  phone = await fakePhone(group, {
    relay: { space: group.space.frames },
    wrap(replica, c) {
      if (replica === group.thread.replica && ++threadDials === 2) phone!.feed.relay(group.space.replica).log.clear();
      return c;
    },
  });
  const check = await phone.session.checkRelayCopy();
  assert.deepEqual(check.ok && check.value.routes.map((r) => r.verdict), ["same", "relay_empty"]);
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.equal(sent.value.stopped, null);
  const [space, thread] = sent.value.routes;
  assert.equal(space!.replica, group.space.replica);
  assert.equal(space!.offered, group.space.frames.length, "the lost Space is sent again");
  assert.equal(space!.relayNowHolds, group.space.frames.length);
  assert.ok(space!.complete && thread!.complete);
  assert.deepEqual(relayIds(phone, group.space.replica), ids(group.space.frames), "the relay holds the Space");
  assert.deepEqual(relayIds(phone, group.thread.replica), ids(group.thread.frames));
});

test("a stop on a later route survives a failed last advertise: the typed stop and the earlier route are kept", async () => {
  // Row 625 review: the Space is sent whole, the Thread's first frame is unavailable, and the Thread's last
  // advertise fails on the same connection. The run still reports the stop, not link_failed.
  const group = await buildGroup({ members: 1 });
  const phone = await fakePhone(group, {
    wrap(replica, c) {
      if (replica !== group.thread.replica) return c;
      let relayed = false;
      return {
        advertise: async () => {
          if (relayed) throw new Error("carrier websocket closed");
          return c.advertise();
        },
        relay: (op) => {
          relayed = true;
          return c.relay(op);
        },
      };
    },
  });
  phone.feed.relay(group.thread.replica).errors.set("*", "unavailable");
  const sent = await phone.session.sendHeldCopyToRelay();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (!sent.ok) return;
  assert.deepEqual(sent.value.stopped, { replica: group.thread.replica, reason: "unavailable", acceptedBeforeStop: group.space.frames.length });
  const [space, thread] = sent.value.routes;
  assert.deepEqual([space!.accepted, space!.complete], [group.space.frames.length, true]);
  assert.deepEqual([thread!.accepted, thread!.relayNowHolds, thread!.complete], [0, null, false]);
});

test("backgrounding the app during a send stops it at the next frame; a later call is refused until foreground", async () => {
  // 03 Lifecycle: no background work. Backgrounding keeps `opened` and `syncEnabled`, so it is its own stop.
  const group = await buildGroup({ members: 1 });
  let phone: FakePhone | null = null;
  let waits = 0;
  phone = await fakePhone(group, {
    async sleep() {
      if (++waits === 1) await phone!.session.background();
    },
  });
  phone.feed.relay(group.space.replica).errors.set("*", "rate_limited");
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "backgrounded" });
  assert.equal(waits, 1);
  assert.equal(phone.feed.relay(group.space.replica).events.filter((e) => e.startsWith("relay:")).length, 1, "one try, then stopped");
  const connects = phone.connects();
  assert.deepEqual(await phone.session.checkRelayCopy(), { ok: false, reason: "backgrounded" });
  assert.equal(phone.connects(), connects, "nothing dialled in the background");
  phone.feed.relay(group.space.replica).errors.clear();
  await phone.session.foreground();
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok, JSON.stringify(check));
});

test("a background and foreground pair during a send still stops it: no send continues without a fresh confirmation", async () => {
  const group = await buildGroup({ members: 1 });
  let phone: FakePhone | null = null;
  let waits = 0;
  phone = await fakePhone(group, {
    async sleep() {
      if (++waits === 1) {
        await phone!.session.background();
        await phone!.session.foreground();
      }
    },
  });
  phone.feed.relay(group.space.replica).errors.set("*", "rate_limited");
  assert.deepEqual(await phone.session.sendHeldCopyToRelay(), { ok: false, reason: "backgrounded" });
  assert.equal(phone.feed.relay(group.space.replica).events.filter((e) => e.startsWith("relay:")).length, 1, "one try, then stopped");
  phone.feed.relay(group.space.replica).errors.clear();
  const check = await phone.session.checkRelayCopy();
  assert.ok(check.ok, "a new call after foreground runs");
});

test("the feed link's stop closes an open withRoute connection and refuses a dial still in flight", { timeout: 600_000 }, async (t) => {
  // The real link, against the local BEAM relay: backgrounding (link.stop) must not leave the copy socket open.
  const L = await import("../../src/session/session");
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  let link: ReturnType<typeof L.createFeedRelayLink> | null = null;
  const session = L.createTreehouseSession({
    local: await openMemoryLocalStore(),
    custody: MemoryKeyCustody.holding(member.signer),
    store: new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000)),
    clock: new ManualClock(2_000),
    link: (host) => (link = L.createFeedRelayLink(host, { pollMs: 0 })),
  });
  await session.open();
  t.after(() => session.close());
  await link!.configure({ localRealm: member.realm, routes: relay.routes });

  const outcome = await link!.withRoute(group.space.replica, async (c) => {
    const first = await c.advertise();
    await link!.stop();
    const second = await c.advertise().then(
      () => "answered",
      () => "closed",
    );
    return { first: first.length, second };
  });
  assert.deepEqual(outcome, { first: group.space.frames.length, second: "closed" });

  const dialing = link!.withRoute(group.space.replica, async () => "served");
  await link!.stop();
  await assert.rejects(dialing);
});

test("a background or foreground refused not_open leaves the held copy check as the session's own state (agy confirming review)", async () => {
  // One background flag since the merge with main: a background() before open() is refused and changes nothing,
  // so the opened session checks.
  const group = await buildGroup({ members: 1 });
  const early = await fakePhone(group, { open: false, relay: { space: group.space.frames, thread: group.thread.frames } });
  assert.deepEqual(await early.session.background(), { ok: false, reason: "not_open" });
  await early.session.open();
  const check = await early.session.checkRelayCopy();
  assert.ok(check.ok, JSON.stringify(check));
});
