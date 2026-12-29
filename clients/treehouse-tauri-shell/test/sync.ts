import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  CarrierPeerError,
  authorTreehouseCommand,
  carrierDelegationsFromFrames,
  decodeTreehouseJoinRequest,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { syncTreehouse, syncTreehouseRoute } from "../src/treehouse_host";
import type { SyncTreehouseOptions } from "../src/treehouse_host";
import { TreehouseWorkflow } from "../src/treehouse_workflow";
import { HISTORY_BYTES, byteLength, parseState } from "../src/treehouse_state";
import type { LocalProfile } from "../src/treehouse_state";
import { FakeClock, FakeRelay } from "@treetopdevs/lattice-shell-kit/testing";
import { FaultNative } from "./support/fault_native";

console.log("\n▸ Treehouse relay sync: acknowledgement rules, dependency-closed merge, restart");

const SERVER_KEY = Buffer.alloc(32, 7).toString("base64");
const fresh = async (n: FaultNative) => {
  const w = new TreehouseWorkflow(n);
  await w.open();
  return w;
};
const record = (n: FaultNative) => parseState(n.record);
const profileOf = (n: FaultNative, replica: string): LocalProfile =>
  record(n).profiles.find((p) => p.replica === replica)!;
const spaceOf = (a: TreehouseWorkflow) => a.state.profiles.find((p) => p.product === "Treehouse.Space")!;
const threadOf = (a: TreehouseWorkflow) => a.state.profiles.find((p) => p.product === "Treehouse.Thread")!;
const ids = (frames: CarrierOpFrame[]) => frames.map((f) => f.id).sort();
const routeJson = (a: TreehouseWorkflow, realm: string) =>
  JSON.stringify({
    localRealm: realm,
    routes: a.state.profiles.map((p, i) => ({
      replica: p.replica,
      url: `ws://127.0.0.1:${48000 + i}`,
      expectedPeerRealm: "relay",
      expectedPeerPubkey: SERVER_KEY,
    })),
  });

/** One FakeRelay per replica, the way a hand-written manifest has one route per replica. */
class Relays {
  readonly clock = new FakeClock();
  readonly byReplica = new Map<string, FakeRelay>();
  connectError: Error | null = null;
  for(replica: string): FakeRelay {
    if (!this.byReplica.has(replica)) this.byReplica.set(replica, new FakeRelay(this.clock, replica));
    return this.byReplica.get(replica)!;
  }
  options(extra: Partial<SyncTreehouseOptions> = {}): SyncTreehouseOptions {
    return {
      connect: async (route) => {
        if (this.connectError) throw this.connectError;
        return this.for(route.replica).connect();
      },
      sleep: this.clock.sleep,
      ...extra,
    };
  }
}

async function founder(trace: string[] = []) {
  const native = new FaultNative(trace);
  const app = await fresh(native);
  await app.createSpace("Canopy");
  await app.createThread("Field notes");
  await app.configureRoutes(routeJson(app, "founder"));
  return { native, app, space: spaceOf(app).replica, thread: threadOf(app).replica };
}

// ---- 1. report buckets: only accepted acks; quarantined, rejected and pending never ack --------------
{
  const f = await founder();
  const relays = new Relays();
  const posts: string[] = [];
  for (const text of ["one", "two", "three", "four"]) posts.push(await f.app.command(f.thread, { command: "post", text }));
  const relay = relays.for(f.thread);
  relay.forced.set(posts[1]!, "quarantined");
  relay.forced.set(posts[2]!, "rejected");
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const result = await syncTreehouseRoute(f.app, route, relays.options());
  const profile = profileOf(f.native, f.thread);
  const acked = new Set(profile.acked);
  for (const id of [...profile.outbox.slice(0, 2), posts[0]!]) assert(acked.has(id), `acked ${id}`);
  assert(!acked.has(posts[1]!), "a quarantined id never acks: the relay keeps it as evidence and never serves it");
  assert(!acked.has(posts[2]!), "a rejected id never acks");
  assert(!acked.has(posts[3]!), "a pending id never acks");
  assert.deepEqual(result.rejected.map(([id]) => id), [posts[2]]);
  assert.deepEqual(result.relayPending, [posts[3]]);
  assert.deepEqual(result.quarantined, [[posts[1]!, "bad_signature"]]);
  assert.deepEqual(result.pendingIds.sort(), [posts[1]!, posts[2]!, posts[3]!].sort());
  assert(!relay.log.has(posts[1]!), "the relay does not store a quarantined op in its log");
  assert(!relay.advertisedIds().includes(posts[1]!), "and never advertises it");
  assert.equal(result.matchesRelay, false);
  assert(profile.acked.every((id) => profile.outbox.includes(id)), "every ack is a locally authored id here");
  assert.equal(new Set(profile.acked).size, profile.acked.length);
  // The stuck tail is not retried forever: a repeat sync submits the quarantined frame once more, the relay
  // answers already_quarantined, and nothing is written.
  const attempts = () => relay.events.filter((e) => e === `relay:${posts[1]}`).length;
  assert.equal(attempts(), 1);
  const before = f.native.record;
  const writes = f.native.writes;
  const again = await syncTreehouseRoute(f.app, route, relays.options());
  assert.equal(f.native.record, before, "a no-progress sync leaves the record byte-identical");
  assert.equal(f.native.writes, writes);
  assert.equal(attempts(), 2, "exactly one more submit of the quarantined frame per sync");
  assert.deepEqual(again.quarantined, [[posts[1]!, "already_quarantined"]]);
  assert(!new Set(profileOf(f.native, f.thread).acked).has(posts[1]!));
  console.log("PASS accepted acks; quarantined, rejected and pending never ack; no-progress sync writes nothing");
}

// ---- 1b. a quarantined frame is submitted once per sync, even while the relay rate-limits ------------
{
  const f = await founder();
  const relays = new Relays();
  const posts: string[] = [];
  for (const text of ["a", "b", "c", "d", "e", "f"]) posts.push(await f.app.command(f.thread, { command: "post", text }));
  const relay = relays.for(f.thread);
  relay.forced.set(posts[2]!, "quarantined");
  relay.tokens = 4;
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const result = await syncTreehouseRoute(f.app, route, relays.options());
  // A rate-limited submit is not a verdict, so count what the relay judged.
  const attempts = (id: string) => relay.judged.filter((x) => x === id).length;
  assert(relays.clock.ms > 0, "the relay's refill was waited for");
  assert.equal(result.rateLimited, false);
  assert.equal(attempts(posts[2]!), 1, "the quarantined frame is submitted once in the whole call");
  for (const id of [posts[0]!, posts[1]!]) assert(profileOf(f.native, f.thread).acked.includes(id), `acked ${id}`);
  assert(!profileOf(f.native, f.thread).acked.includes(posts[2]!));
  assert.deepEqual(result.pendingIds.sort(), posts.slice(2).sort(), "the quarantined frame and its dependents stay pending");
  console.log("PASS a quarantined frame mid-outbox is submitted once per sync under rate limiting");
}

// ---- 1c. a relay that later accepts the quarantined frame heals the route ---------------------------
{
  const f = await founder();
  const relays = new Relays();
  const first = await f.app.command(f.thread, { command: "post", text: "stuck" });
  const second = await f.app.command(f.thread, { command: "post", text: "behind it" });
  const relay = relays.for(f.thread);
  relay.forced.set(first, "quarantined");
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const stuck = await syncTreehouseRoute(f.app, route, relays.options());
  assert.deepEqual(stuck.pendingIds.sort(), [first, second].sort());
  relay.forced.delete(first);
  const healed = await syncTreehouseRoute(f.app, route, relays.options());
  assert.deepEqual(healed.pendingIds, []);
  assert.equal(healed.matchesRelay, true);
  const done = profileOf(f.native, f.thread);
  assert.deepEqual([...done.acked].sort(), [...done.outbox].sort());
  assert.equal(new Set(done.acked).size, done.acked.length, "no duplicate ack entries");
  assert.equal(new Set(done.frames.map((x) => x.id)).size, done.frames.length, "no duplicate frames");
  assert.equal(relay.log.size, done.frames.length, "the relay gained no duplicate");
  console.log("PASS a relay that later accepts the quarantined frame acks it on the next sync");
}

// ---- 1c2. a refusal naming an id the round did not submit, or one the relay lists, is ignored ----------
{
  const f = await founder();
  const relays = new Relays();
  const kept = await f.app.command(f.thread, { command: "post", text: "kept" });
  const relay = relays.for(f.thread);
  relay.lie = { quarantined: [[kept, "bad_signature"]], rejected: [["not-submitted", "wrong_replica"]] };
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const result = await syncTreehouseRoute(f.app, route, relays.options());
  assert(relay.log.has(kept), "the relay accepted the post its report also calls quarantined");
  assert.deepEqual(result.rejected, [], "an id this round never submitted is not a refusal");
  assert.deepEqual(result.quarantined, [], "a refusal the closing advertise contradicts is dropped");
  assert.deepEqual(result.pendingIds, []);
  assert(profileOf(f.native, f.thread).acked.includes(kept));
  console.log("PASS refusals bind to this round's submitted frames and yield to the closing advertise");
}

// ---- 1d. a profile saved before quarantined ids stopped acking is not trusted -----------------------
// `acked` never shrinks, so a legacy ack of a quarantined frame stays saved; the relay's live verdict still
// reports the frame pending and refused, and a relay that later accepts it settles it.
{
  const f = await founder();
  const relays = new Relays();
  const stuck = await f.app.command(f.thread, { command: "post", text: "legacy ack" });
  const relay = relays.for(f.thread);
  relay.forced.set(stuck, "quarantined");
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  await syncTreehouseRoute(f.app, route, relays.options());
  assert(!profileOf(f.native, f.thread).acked.includes(stuck));
  // What the old build saved after a `quarantined` reply.
  await f.app.mergeSync(f.thread, [], [stuck]);
  const reopened = await fresh(f.native);
  assert(profileOf(f.native, f.thread).acked.includes(stuck), "the legacy ack is saved");
  const again = await syncTreehouseRoute(reopened, route, relays.options());
  assert.deepEqual(again.quarantined, [[stuck, "already_quarantined"]]);
  assert(again.pendingIds.includes(stuck), "a refused id is pending although the saved set acks it");
  assert.equal(again.matchesRelay, false);
  assert(!relay.log.has(stuck));
  relay.forced.delete(stuck);
  relay.quarantine.delete(stuck);
  const healed = await syncTreehouseRoute(reopened, route, relays.options());
  assert.deepEqual(healed.pendingIds, []);
  assert.equal(healed.matchesRelay, true);
  assert(relay.log.has(stuck));
  console.log("PASS a legacy ack of a quarantined frame is reported pending and heals when the relay accepts it");
}

// ---- 2. persist-after-ack ordering and the restart pending set -------------------------------------
{
  const trace: string[] = [];
  const f = await founder(trace);
  const relays = new Relays();
  const relay = relays.for(f.thread);
  relay.events = trace;
  await f.app.command(f.thread, { command: "post", text: "ordered" });
  trace.length = 0;
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  await syncTreehouseRoute(f.app, route, relays.options());
  const firstCommit = trace.indexOf("commit");
  const lastRelay = trace.map((e, i) => (e.startsWith("relay:") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  assert(lastRelay >= 0 && firstCommit > lastRelay, "no acknowledgement is persisted before the relay replied");
  // Restart: a fresh workflow over the same record sees pending = outbox minus acked and resubmits.
  const g = await founder();
  const post = await g.app.command(g.thread, { command: "post", text: "survives restart" });
  const gRelays = new Relays();
  gRelays.connectError = new Error("relay_unreachable");
  const gRoute = g.app.state.relay!.routes.find((r) => r.replica === g.thread)!;
  await assert.rejects(syncTreehouseRoute(g.app, gRoute, gRelays.options()), /relay_unreachable/);
  const rebooted = await fresh(g.native);
  const prof = rebooted.state.profiles.find((p) => p.replica === g.thread)!;
  assert.deepEqual(prof.outbox.filter((id) => !prof.acked.includes(id)), prof.outbox, "all authored ids are pending");
  gRelays.connectError = null;
  await syncTreehouseRoute(rebooted, gRoute, gRelays.options());
  const after = profileOf(g.native, g.thread);
  assert.deepEqual([...after.acked].sort(), [...after.outbox].sort());
  assert(gRelays.for(g.thread).log.has(post), "the pending frame was resubmitted after restart");
  console.log("PASS ack is persisted only after the relay reply; pending survives restart and resubmits");
}

// ---- 3. failing commit after a successful submit ----------------------------------------------------
{
  const f = await founder();
  const relays = new Relays();
  const relay = relays.for(f.thread);
  const post = await f.app.command(f.thread, { command: "post", text: "fault" });
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const before = f.native.record;
  f.native.failCommit = true;
  await assert.rejects(syncTreehouseRoute(f.app, route, relays.options()), /disk_write_refused/);
  assert.equal(f.native.record, before, "the failed commit changed nothing");
  assert(relay.log.has(post), "the relay did persist the frame");
  const stranded = profileOf(f.native, f.thread);
  assert.equal(stranded.acked.length, 0, "pending survives");
  f.native.failCommit = false;
  const rebooted = await fresh(f.native);
  // The relay advertises stale first (hides the frame from the sync's opening advertise and the duplicate
  // check after the submit), so the frame is resubmitted and the relay answers with an empty report (it already holds the op).
  // The id is acked only through the closing advertise.
  relay.hideOnce = new Set(stranded.outbox);
  relay.hideOnceFor = 2;
  const eventsBefore = relay.events.length;
  await syncTreehouseRoute(rebooted, route, relays.options());
  assert(relay.events.slice(eventsBefore).some((e) => e === `relay:${post}`), "the resubmission happened");
  const healed = profileOf(f.native, f.thread);
  assert.deepEqual([...healed.acked].sort(), [...healed.outbox].sort());
  assert.equal(new Set(healed.acked).size, healed.acked.length, "no duplicate ack entries");
  assert.equal(new Set(healed.frames.map((x) => x.id)).size, healed.frames.length, "no duplicate frames");
  assert.equal(relay.log.size, healed.frames.length, "the relay gained no duplicate");
  // A relay that answers empty and never lists the id does not earn an ack.
  const g = await founder();
  const gRelays = new Relays();
  const lost = await g.app.command(g.thread, { command: "post", text: "silently dropped" });
  gRelays.for(g.thread).forced.set(lost, "empty");
  const gRoute = g.app.state.relay!.routes.find((r) => r.replica === g.thread)!;
  const gResult = await syncTreehouseRoute(g.app, gRoute, gRelays.options());
  assert(!profileOf(g.native, g.thread).acked.includes(lost), "an empty report alone is not a receipt");
  assert.deepEqual(gResult.pendingIds, [lost]);
  console.log("PASS failing commit after submit: pending survives, advertise-path ack, no duplicates, empty report is no receipt");
}

// ---- 4. an outbox larger than the relay burst drains to completion -----------------------------------
{
  const f = await founder();
  const relays = new Relays();
  const profile = threadOf(f.app);
  const cap = carrierDelegationsFromFrames(profile.frames).find(
    (d) => d.issuer === f.app.state.publicKey && d.parent_id === null,
  )!;
  const seed = f.native.seed!;
  const signer = { publicKey: ed25519.getPublicKey(seed), sign: (bytes: Uint8Array) => ed25519.sign(bytes, seed) };
  const state = parseState(f.native.record);
  const target = state.profiles.find((p) => p.replica === f.thread)!;
  for (let i = 0; i < 150; i++) {
    const referenced = new Set(target.frames.flatMap((x) => x.deps));
    const deps = target.frames.filter((x) => !referenced.has(x.id)).map((x) => x.id).sort();
    const frame = await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica: f.thread,
      deps,
      signer,
      capId: cap.id,
      command: { command: "post", text: `bulk ${i}` },
    });
    target.frames.push(frame);
    target.outbox.push(frame.id);
  }
  state.revision += 1;
  f.native.record = JSON.stringify(state);
  const big = await fresh(f.native);
  const route = big.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const result = await syncTreehouseRoute(big, route, relays.options());
  const done = profileOf(f.native, f.thread);
  assert(done.outbox.length > 150);
  assert.equal(relays.for(f.thread).log.size, done.outbox.length);
  assert.deepEqual([...done.acked].sort(), [...done.outbox].sort());
  assert.deepEqual(result.pendingIds, []);
  assert.equal(result.rateLimited, false);
  assert(relays.clock.ms > 0, "the drain waited for the relay's refill");
  console.log("PASS an outbox larger than the relay burst drains to completion");
}

// ---- 5. enrollment over fake relays: join, pull, accept, grant, post, converge -----------------------
const f = await founder();
const relays = new Relays();
const first = await syncTreehouse(f.app, relays.options());
assert.equal(first.routes.every((r) => r.ok), true);
assert.equal(relays.for(f.space).log.size, spaceOf(f.app).frames.length);
assert.equal(relays.for(f.thread).log.size, threadOf(f.app).frames.length);

const jNative = new FaultNative();
const joiner = await fresh(jNative);
const request = await joiner.beginJoin();
assert.equal(decodeTreehouseJoinRequest(request).publicKey, joiner.state.publicKey);
const offer = await f.app.issueInvitation(request, "joiner");
await syncTreehouse(f.app, relays.options());
await joiner.useOffer(offer);
await joiner.confirmOffer();

// Paginated partial pull whose first page has open dependencies: no durable change.
{
  const sRelay = relays.for(f.space);
  const j2 = new FaultNative();
  j2.seed = jNative.seed;
  j2.record = jNative.record;
  const probe = await fresh(j2);
  const spaceRoute = probe.state.relay!.routes.find((r) => r.replica === f.space)!;
  sRelay.pullPage = 2;
  const before = j2.record;
  await assert.rejects(
    syncTreehouseRoute(probe, spaceRoute, relays.options({ maxPullRounds: 1 })),
    /pull_incomplete/,
  );
  assert.equal(j2.record, before, "open dependencies after the page cap leave no durable change");
  assert.equal(probe.state.profiles.length, 0);
  const done = await syncTreehouseRoute(probe, spaceRoute, relays.options());
  assert.equal(done.pulledFrames, sRelay.log.size);
  assert.deepEqual(ids(profileOf(j2, f.space).frames), [...sRelay.log.keys()].sort());
  sRelay.pullPage = null;
  console.log("PASS a partial pull with open dependencies changes nothing; further pages converge");
}

// Corrupt and duplicate pulled frames.
{
  const sRelay = relays.for(f.space);
  const j3 = new FaultNative();
  j3.seed = jNative.seed;
  j3.record = jNative.record;
  const probe = await fresh(j3);
  const route = probe.state.relay!.routes.find((r) => r.replica === f.space)!;
  const real = [...sRelay.log.values()][0]!;
  const forged = structuredClone(real);
  const sig = Buffer.from(forged.sig, "base64");
  sig[0]! ^= 1;
  forged.sig = sig.toString("base64");
  sRelay.servePull = [forged];
  const before = j3.record;
  await assert.rejects(syncTreehouseRoute(probe, route, relays.options()), /verification failed/);
  assert.equal(j3.record, before, "a corrupt pulled frame changes nothing");
  sRelay.servePull = null;
  // Same id with different bytes is refused by the merge itself.
  await syncTreehouseRoute(probe, route, relays.options());
  const held = probe.state.profiles.find((p) => p.replica === f.space)!.frames[0]!;
  const twisted = structuredClone(held);
  twisted.deps = ["x"];
  const mark = j3.record;
  await assert.rejects(probe.mergeSync(f.space, [twisted], []), /frame_conflict/);
  assert.equal(j3.record, mark);
  // Row 794: a copy of a retained op whose dependencies are only laid out differently is a duplicate.
  // The retained copy stays as it is.
  const linked = probe.state.profiles.find((p) => p.replica === f.space)!.frames.find((fr) => fr.deps.length > 0)!;
  const repeated = structuredClone(linked);
  repeated.deps = [...linked.deps, linked.deps[0]!];
  assert.deepEqual(await probe.mergeSync(f.space, [repeated], []), { added: 0, acked: 0 });
  assert.equal(j3.record, mark, "the retained layout is kept and nothing is written");
  // The same layout change does not excuse any other difference.
  const unsigned = { ...structuredClone(repeated), sig: forged.sig };
  await assert.rejects(probe.mergeSync(f.space, [unsigned], []), /frame_conflict/);
  const fewer = { ...structuredClone(linked), deps: [] };
  await assert.rejects(probe.mergeSync(f.space, [fewer], []), /frame_conflict/);
  const unknownVersion = { ...structuredClone(repeated), v: 99 } as unknown as CarrierOpFrame;
  await assert.rejects(probe.mergeSync(f.space, [unknownVersion], []), /frame_conflict/);
  assert.equal(j3.record, mark);
  // In a pull that also brings new frames, the first layout is kept and the rest commits; one bad copy
  // refuses the whole pull.
  const j4 = new FaultNative();
  j4.seed = jNative.seed;
  j4.record = before;
  const mixed = await fresh(j4);
  const served = structuredClone(probe.state.profiles.find((p) => p.replica === f.space)!.frames);
  await assert.rejects(mixed.mergeSync(f.space, [...served, fewer], []), /frame_conflict/);
  assert.equal(j4.record, before, "a refused pull writes no frame and no acknowledgement");
  assert.deepEqual(await mixed.mergeSync(f.space, [...served, repeated], []), { added: served.length, acked: served.length });
  assert.deepEqual(profileOf(j4, f.space).frames.find((fr) => fr.id === linked.id)!.deps, linked.deps);
  // Merging a byte-equal retained frame again is a no-op: no revision bump, no write.
  const writes = j3.writes;
  assert.deepEqual(await probe.mergeSync(f.space, [structuredClone(held)], []), { added: 0, acked: 0 });
  assert.equal(j3.record, mark);
  assert.equal(j3.writes, writes);
  // A relay that re-serves every known frame changes nothing (duplicates are byte-equal).
  // It lists one id it never serves, so the sync has a reason to pull.
  const listing = sRelay.advertisedIds;
  sRelay.advertisedIds = () => [...listing.call(sRelay), "listed-and-never-served"];
  sRelay.ignoreHave = true;
  const asked = sRelay.events.length;
  await syncTreehouseRoute(probe, route, relays.options());
  assert(sRelay.events.slice(asked).includes("pull"), "the whole log was served again");
  assert.equal(j3.record, mark, "byte-equal duplicates are ignored without a write");
  sRelay.ignoreHave = false;
  sRelay.advertisedIds = listing;
  console.log("PASS corrupt pulled frames change nothing; duplicates may differ only in dependency layout");
}

// More than four routes refuses to start.
{
  const f2 = await founder();
  const live = new Relays();
  const real = f2.app.state.relay!;
  f2.app.state.relay = {
    ...real,
    routes: [...real.routes, ...[2, 3, 4].map((n) => ({ ...real.routes[0]!, url: `ws://127.0.0.1:${48100 + n}` }))],
  };
  await assert.rejects(syncTreehouse(f2.app, live.options()), /too_many_routes/);
  assert.equal(live.byReplica.size, 0, "nothing connected");
  const bare = await fresh(new FaultNative());
  await assert.rejects(syncTreehouse(bare, live.options()), /routes_not_configured/);
  console.log("PASS more than four routes, or none, refuses to start before any connection");
}

// Joiner pulls the Space and Thread; foreign frames are never pending.
const pulled = await syncTreehouse(joiner, relays.options());
assert.equal(pulled.routes.every((r) => r.ok), true, JSON.stringify(pulled));
assert.equal(joiner.state.profiles.length, 2);
for (const p of joiner.state.profiles) {
  assert.deepEqual([...p.acked].sort(), ids(p.frames), "every pulled frame is acked in the same commit");
  assert.deepEqual(p.outbox, [], "foreign frames are never in the outbox");
}
assert.equal(joiner.state.active, joiner.state.profiles[1]!.replica);
// The member cannot post yet: no grant.
assert.equal(joiner.canAuthor(f.thread, "post"), false);
const acceptance = await joiner.acceptInvitation(offer);
await f.app.admitAndGrant(acceptance);
await syncTreehouse(f.app, relays.options());
await syncTreehouse(joiner, relays.options());
assert.equal(joiner.canAuthor(f.thread, "post"), true);
const memberPost = await joiner.command(f.thread, { command: "post", text: "hello over the relay" });
const sent = await syncTreehouse(joiner, relays.options());
assert.equal(sent.routes.every((r) => r.ok), true);
await syncTreehouse(f.app, relays.options());
for (const app of [f.app, joiner]) {
  const view = app.views.get(f.thread)!;
  assert.equal(view.posts.at(-1)!.id, memberPost);
  assert.equal(view.quarantineReasons.size, 0);
  for (const p of app.state.profiles) {
    assert.deepEqual([...p.acked].sort(), ids(p.frames), "acked equals the retained id set");
    assert.deepEqual(p.outbox.filter((id) => !p.acked.includes(id)), [], "pending is empty");
  }
}
for (const replica of [f.space, f.thread]) {
  const relayIds = [...relays.for(replica).log.keys()].sort();
  assert.deepEqual(ids(profileOf(f.native, replica).frames), relayIds);
  assert.deepEqual(ids(profileOf(jNative, replica).frames), relayIds);
}
const final = await syncTreehouse(f.app, relays.options());
assert.equal(final.routes.every((r) => r.ok && r.matchesRelay), true, "matches relay after a settled sync");
console.log("PASS fake-relay enrollment: pull, accept, grant, member post and convergence with acked equal retained");

// ---- a route asks the relay only for what it cannot already know -------------------------------------
{
  const f = await founder();
  const relays = new Relays();
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  const relay = relays.for(f.thread);
  const sync = async () => {
    const from = relay.events.length;
    const result = await syncTreehouseRoute(f.app, route, relays.options());
    return { result, asked: relay.events.slice(from).map((e) => e.split(":")[0]) };
  };
  await sync();

  const writes = f.native.writes;
  const idle = await sync();
  assert.deepEqual(idle.asked, ["advertise"], "caught up: one id list and no pull");
  assert.equal(idle.result.matchesRelay, true);
  assert.equal(idle.result.relayIdCount, relay.log.size);
  assert.equal(f.native.writes, writes);

  const post = await f.app.command(f.thread, { command: "post", text: "to send" });
  const send = await sync();
  assert.deepEqual(send.asked, ["advertise", "relay", "advertise"], "a send is settled by a closing list");
  assert.deepEqual(send.result.accepted, [post]);
  assert.equal(send.result.matchesRelay, true);

  // The relay holds a post this device saved as unsent: the opening list settles it.
  const held = await f.app.command(f.thread, { command: "post", text: "already there" });
  const frame = profileOf(f.native, f.thread).frames.find((x) => x.id === held)!;
  relay.log.set(held, structuredClone(frame));
  const late = await sync();
  assert.deepEqual(late.asked, ["advertise"]);
  assert.equal(late.result.ackedSubmissions, 1);
  assert.deepEqual(late.result.pendingIds, []);
  assert(profileOf(f.native, f.thread).acked.includes(held));

  // The relay restored an older copy: the shorter list is seen and the frame goes again.
  relay.log.delete(held);
  const restored = await sync();
  assert.deepEqual(restored.asked, ["advertise", "relay", "advertise"]);
  assert.equal(restored.result.matchesRelay, true);

  // Another device adds a post: pulled in the same sync, then compared with a closing list.
  const twin = new FaultNative();
  twin.seed = f.native.seed;
  twin.record = f.native.record;
  const other = await fresh(twin);
  await other.command(f.thread, { command: "post", text: "from elsewhere" });
  await syncTreehouseRoute(other, route, relays.options());
  const receive = await sync();
  assert.deepEqual(receive.asked, ["advertise", "pull", "advertise"]);
  assert.equal(receive.result.pulledFrames, 1);
  assert.equal(receive.result.matchesRelay, true);

  // The relay gains a post right after the opening list, while this device is sending. The closing list
  // names it, so no match is claimed, and the next sync pulls it.
  await other.command(f.thread, { command: "post", text: "arrives mid-sync" });
  await f.app.command(f.thread, { command: "post", text: "crosses it" });
  const theirs = profileOf(twin, f.thread).frames.at(-1)!;
  const listing = relay.advertisedIds;
  relay.advertisedIds = () => {
    const ids = listing.call(relay);
    relay.advertisedIds = listing;
    relay.log.set(theirs.id, structuredClone(theirs));
    return ids;
  };
  const crossed = await sync();
  assert.equal(crossed.result.matchesRelay, false);
  assert.equal(crossed.result.relayIdCount, relay.log.size);
  const caught = await sync();
  assert.equal(caught.result.pulledFrames, 1);
  assert.equal(caught.result.matchesRelay, true);

  // An idle sync judges the match on its opening list. A post the relay gains after it waits one sync.
  const behind = new FaultNative();
  behind.seed = f.native.seed;
  behind.record = f.native.record;
  await (await fresh(behind)).command(f.thread, { command: "post", text: "after an idle list" });
  const next = profileOf(behind, f.thread).frames.at(-1)!;
  relay.advertisedIds = () => {
    const ids = listing.call(relay);
    relay.advertisedIds = listing;
    relay.log.set(next.id, structuredClone(next));
    return ids;
  };
  const early = await sync();
  assert.deepEqual(early.asked, ["advertise"]);
  assert.equal(early.result.matchesRelay, true);
  assert.equal(early.result.relayIdCount, relay.log.size - 1);
  const follow = await sync();
  assert.equal(follow.result.pulledFrames, 1);
  assert.equal(follow.result.matchesRelay, true);

  // The relay loses a post right after listing it: the ack stands, and the next sync still sends it again.
  const lost = await f.app.command(f.thread, { command: "post", text: "listed then lost" });
  relay.log.set(lost, structuredClone(profileOf(f.native, f.thread).frames.find((x) => x.id === lost)!));
  relay.advertisedIds = () => {
    const ids = listing.call(relay);
    relay.advertisedIds = listing;
    relay.log.delete(lost);
    return ids;
  };
  assert.deepEqual((await sync()).asked, ["advertise"]);
  assert(profileOf(f.native, f.thread).acked.includes(lost));
  const again = await sync();
  assert.deepEqual(again.asked, ["advertise", "relay", "advertise"]);
  assert(relay.log.has(lost));
  assert.equal(again.result.matchesRelay, true);
  console.log("PASS a caught-up sync advertises once and pulls nothing; sends and receives end on a fresh list");
}

// ---- an ack without relay evidence never suppresses delivery ------------------------------------------
{
  const f = await founder();
  const relays = new Relays();
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  await syncTreehouseRoute(f.app, route, relays.options());
  const post = await f.app.command(f.thread, { command: "post", text: "unsent" });
  // Write the ack straight through the record path, with nothing from the relay behind it.
  await f.app.mergeSync(f.thread, [], [post]);
  assert(profileOf(f.native, f.thread).acked.includes(post));
  const relay = relays.for(f.thread);
  assert(!(await relay.connect().advertise()).includes(post), "the relay does not hold it yet");
  const result = await syncTreehouseRoute(f.app, route, relays.options());
  assert((await relay.connect().advertise()).includes(post), "the sync delivered it anyway");
  assert.deepEqual(result.accepted, [post]);
  assert.equal(result.matchesRelay, true);
  console.log("PASS an ack without relay evidence never suppresses delivery");
}

// ---- a relay that stops answering fails the route within the request deadline -------------------------
{
  const f = await founder();
  const relays = new Relays();
  const route = f.app.state.relay!.routes.find((r) => r.replica === f.thread)!;
  let closed = false;
  const silent: SyncTreehouseOptions = relays.options({
    requestTimeoutMs: 30,
    connect: async (r) => {
      const conn = relays.for(r.replica).connect();
      conn.advertise = () => new Promise<string[]>(() => undefined);
      const close = conn.close.bind(conn);
      conn.close = () => {
        closed = true;
        close();
      };
      return conn;
    },
  });
  await assert.rejects(syncTreehouseRoute(f.app, route, silent), /relay_request_timeout/);
  assert.equal(closed, true, "the timed-out connection is closed");
  // A dial that never completes is bounded the same way.
  await assert.rejects(
    syncTreehouseRoute(f.app, route, relays.options({ requestTimeoutMs: 30, connect: () => new Promise(() => undefined) })),
    /relay_request_timeout/,
  );
  console.log("PASS a relay that stops answering fails the route within the request deadline");
}

// ---- 6. a submit error reply keeps the pass's progress (plan 197) -------------------------------------
// The case 5 fixture: a joiner whose posts reach the relay before the founder has pulled them (the foreign
// frame P), and a founder with own frames A and B. Each scenario fails the relay's reply for B only.
{
  const thread = f.thread;
  const relay = relays.for(thread);
  const route = f.app.state.relay!.routes.find((r) => r.replica === thread)!;
  const relaySeen = (id: string) => relay.events.filter((e) => e === `relay:${id}`).length;
  const noDuplicates = () => {
    const p = profileOf(f.native, thread);
    assert.equal(new Set(p.acked).size, p.acked.length, "no duplicate ack entries");
    assert.equal(new Set(p.frames.map((x) => x.id)).size, p.frames.length, "no duplicate frames");
  };
  const stage = async (label: string) => {
    const foreign = await joiner.command(thread, { command: "post", text: `foreign ${label}` });
    await syncTreehouse(joiner, relays.options());
    assert(relay.log.has(foreign), "the foreign frame is on the relay");
    assert(!profileOf(f.native, thread).frames.some((x) => x.id === foreign), "and not yet pulled by the founder");
    const a = await f.app.command(thread, { command: "post", text: `A ${label}` });
    const b = await f.app.command(thread, { command: "post", text: `B ${label}` });
    return { foreign, a, b };
  };

  for (const reason of ["unavailable", "read_only"]) {
    const { foreign, a, b } = await stage(reason);
    relay.errors.set(b, reason);
    const result = await syncTreehouseRoute(f.app, route, relays.options());
    const p = profileOf(f.native, thread);
    assert(p.acked.includes(a), `${reason}: the earlier ack survives the error`);
    assert(p.frames.some((x) => x.id === foreign), `${reason}: the pulled frame was merged`);
    assert.equal(result.pulledFrames, 1);
    assert(result.pendingIds.includes(b) && !p.acked.includes(b));
    assert.deepEqual(result.submitStopped, { id: b, reason });
    assert.equal(relaySeen(b), 1, `${reason}: the failing frame is offered once`);
    relay.errors.delete(b);
    const healed = await syncTreehouseRoute(f.app, route, relays.options());
    assert(profileOf(f.native, thread).acked.includes(b), `${reason}: the next sync acks it`);
    assert.equal(healed.submitStopped, null);
    assert.deepEqual(healed.pendingIds, []);
    assert.equal(healed.matchesRelay, true);
    noDuplicates();
  }
  console.log("PASS unavailable and read_only keep the pulled frames and earlier acks; the next sync acks the rest");

  {
    const { foreign, a, b } = await stage("malformed");
    const c = await f.app.command(thread, { command: "post", text: "C malformed" });
    relay.errors.set(b, "malformed");
    const result = await syncTreehouseRoute(f.app, route, relays.options());
    const p = profileOf(f.native, thread);
    assert(p.acked.includes(a) && p.frames.some((x) => x.id === foreign));
    assert.deepEqual(result.rejected, [[b, "malformed"]]);
    assert.deepEqual(result.relayPending, [c], "the dependent answers pending");
    assert.equal(result.submitStopped, null);
    assert.equal(relaySeen(b), 1, "a malformed frame is not retried inside the sync");
    assert.deepEqual(result.pendingIds.sort(), [b, c].sort());
    relay.errors.delete(b);
    const healed = await syncTreehouseRoute(f.app, route, relays.options());
    assert.deepEqual(healed.pendingIds, []);
    noDuplicates();
    console.log("PASS a malformed reply rejects that frame once and continues with the rest");
  }

  // A stop reply is kept while the pulled set still has open dependencies: the pull-only rounds do not
  // resubmit, and the stop is applied once the set closes.
  {
    const twin = new FaultNative();
    twin.seed = f.native.seed;
    twin.record = f.native.record;
    const other = await fresh(twin);
    const otherRoute = other.state.relay!.routes.find((r) => r.replica === thread)!;
    await syncTreehouseRoute(other, otherRoute, relays.options());
    const chain: string[] = [];
    for (const text of ["x1", "x2", "x3"]) chain.push(await other.command(thread, { command: "post", text }));
    await syncTreehouseRoute(other, otherRoute, relays.options());
    const mine = await f.app.command(thread, { command: "post", text: "mine open deps" });
    relay.errors.set(mine, "read_only");
    relay.pullPage = 1;
    const result = await syncTreehouseRoute(f.app, route, relays.options());
    relay.pullPage = null;
    assert.deepEqual(result.submitStopped, { id: mine, reason: "read_only" });
    assert.equal(relaySeen(mine), 1, "pull-only rounds under a stop never resubmit");
    const p = profileOf(f.native, thread);
    for (const id of chain) assert(p.frames.some((x) => x.id === id), "every pulled frame merged despite the stop");
    assert(result.pendingIds.includes(mine));
    relay.errors.delete(mine);
    assert.deepEqual((await syncTreehouseRoute(f.app, route, relays.options())).pendingIds, []);
    noDuplicates();
    console.log("PASS a stop reply is kept across open-dependency pull rounds and applied once the set closes");
  }

  // A relay that keeps rate-limiting one frame ends the sync with rateLimited set; nothing is lost.
  {
    const clock = relays.clock.ms;
    const mine = await f.app.command(thread, { command: "post", text: "always limited" });
    relay.errors.set(mine, "rate_limited");
    const before = relaySeen(mine);
    const result = await syncTreehouseRoute(f.app, route, relays.options());
    assert.equal(result.rateLimited, true);
    assert.equal(result.submitStopped, null);
    assert(result.pendingIds.includes(mine));
    assert.equal(relaySeen(mine) - before, 40, "one offer per stall, bounded by MAX_STALLS");
    assert(relays.clock.ms > clock, "each stall waited for a refill");
    relay.errors.delete(mine);
    const healed = await syncTreehouseRoute(f.app, route, relays.options());
    assert.equal(healed.rateLimited, false);
    assert.deepEqual(healed.pendingIds, []);
    noDuplicates();
    console.log("PASS persistent rate limiting exhausts the stall bound with rateLimited set and settles later");
  }

  for (const reason of ["unauthenticated", "weird"]) {
    const { foreign, a, b } = await stage(reason);
    relay.errors.set(b, reason);
    await assert.rejects(
      syncTreehouseRoute(f.app, route, relays.options()),
      (error: unknown) =>
        error instanceof CarrierPeerError &&
        error.reason === reason &&
        error.message === `carrier peer error: ${reason}`,
    );
    const p = profileOf(f.native, thread);
    assert(p.acked.includes(a), `${reason}: the earlier ack is committed before the throw`);
    assert(p.frames.some((x) => x.id === foreign), `${reason}: so is the pulled frame`);
    assert(!p.acked.includes(b));
    relay.errors.delete(b);
    assert.deepEqual((await syncTreehouseRoute(f.app, route, relays.options())).pendingIds, []);
    noDuplicates();
  }
  console.log("PASS unauthenticated and unknown reasons still reject, after committing the pass's progress");
}


// ---- 7. row 257: the largest merge the record holds commits; the next padding step writes nothing ------
{
  const f = await founder();
  const relays = new Relays();
  const copy = (from: FaultNative) => {
    const n = new FaultNative();
    n.seed = from.seed;
    n.record = from.record;
    return n;
  };
  const base = copy(f.native);
  // A second device with the same key fills the Thread on the relay to within one padding post of the cap.
  const twin = await fresh(copy(base));
  const route = twin.state.relay!.routes.find((r) => r.replica === f.thread)!;
  while (byteLength(JSON.stringify(twin.state)) < HISTORY_BYTES - 50_000)
    await twin.command(f.thread, { command: "post", text: "r".repeat(30_000) });
  await syncTreehouseRoute(twin, route, relays.options());
  const local = new Set(profileOf(base, f.thread).frames.map((x) => x.id));
  const pulled = threadOf(twin).frames.filter((x) => !local.has(x.id));
  assert(pulled.length > 1);
  // Post text is stored as base64, so three more characters are four more record bytes. One probe sizes
  // the local padding post that leaves the merged record within one such step of the cap.
  const padded = async (text: number) => {
    const native = copy(base);
    const app = await fresh(native);
    await app.command(f.thread, { command: "post", text: "p".repeat(text) });
    return { native, app };
  };
  const probe = await padded(3_000);
  await probe.app.mergeSync(f.thread, pulled, []);
  const steps = Math.floor((HISTORY_BYTES - byteLength(probe.native.record!)) / 4);
  const largest = 3_000 + 3 * steps;
  assert(steps > 0 && largest < 45_000, `padding ${largest} stays a single signable post`);

  const full = await padded(largest);
  assert.deepEqual(await full.app.mergeSync(f.thread, pulled, []), { added: pulled.length, acked: pulled.length });
  const size = byteLength(full.native.record!);
  assert(size <= HISTORY_BYTES && size > HISTORY_BYTES - 4, `the merged record (${size} bytes) is at the cap`);
  assert.equal(parseState(full.native.record).revision, full.app.state.revision, "and it reopens");
  // Full means full: a post that would grow the record past the cap is refused and writes nothing.
  const saved = full.native.record;
  await assert.rejects(full.app.command(f.thread, { command: "post", text: "x" }), /preview_storage_limit/);
  assert.equal(full.native.record, saved);

  const over = await padded(largest + 3);
  const before = over.native.record;
  const writes = over.native.writes;
  await assert.rejects(over.app.mergeSync(f.thread, pulled, []), /preview_storage_limit/);
  assert.equal(over.native.record, before, "the next step over the cap writes nothing");
  assert.equal(over.native.writes, writes);
  assert(!threadOf(over.app).frames.some((x) => x.id === pulled.at(-1)!.id), "and holds none of the pull");
  console.log("PASS the largest merge the 1 MiB record holds commits; the next padding step refuses before any write");
}
