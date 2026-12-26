import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";

// PR 239 review fixes on the thread screen, Composer, SessionBanner, Group tab and the timeline, list and audit
// projections. References: shell-kit's own pending rule (a refused id is never acknowledged), the UTF-8 bytes
// the replica store writes, and shell-kit's real feed controller over FakeRelay for a failed sync.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const profileOf = (frames: CarrierOpFrame[], outbox: string[] = [], acked: string[] = []) => ({ frames, outbox, acked });
const routeOf = (replica: string, refused: [string, string][]) => ({
  replica,
  connection: "live" as const,
  pending: 0,
  acked: 1,
  generation: 2,
  matchesRelay: true,
  refused,
  submitStopped: null,
  message: "",
});

test("a current relay refusal wins over a carried-over acknowledgment, in the timeline and the waiting count", async () => {
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const { projectThreadTimeline } = await import("../../src/session/projections/thread_timeline");
  const { projectThreadList } = await import("../../src/session/projections/thread_list");
  const { buildGroup } = await import("../support/group_fixture");
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const post = await member.post(group.thread.frames, "refused after a saved ack");
  // Carry-over: the id is in the outbox and in the saved acknowledged set.
  const profile = profileOf([...group.thread.frames, post], [post.id], [post.id]);
  const space = viewReplica(group.space.replica, "Treehouse.Space", group.space.frames);

  for (const [refused, delivery, waiting] of [
    [[], "on_relay", 0],
    [[[post.id, "quarantined"]], "relay_refused", 1],
  ] as const) {
    const route = routeOf(group.thread.replica, refused.map(([id, reason]) => [id, reason] as [string, string]));
    const timeline = projectThreadTimeline({ replica: group.thread.replica, profile, myKey: member.pubkey, route });
    assert.equal(timeline.messages.find((m) => m.id === post.id)!.delivery, delivery, `refused: ${refused.length}`);
    const list = projectThreadList({
      space,
      timelines: { [group.thread.replica]: timeline },
      profiles: { [group.thread.replica]: profile },
      feed: { configured: true, routes: [route] },
    });
    assert.equal(list.threads.find((t) => t.replica === group.thread.replica)!.waitingCount, waiting, `refused: ${refused.length}`);
  }
});

test("Thread info's size equals the UTF-8 bytes the store writes, even for non-ASCII text", async () => {
  const { projectThreadTimeline } = await import("../../src/session/projections/thread_timeline");
  const { buildGroup } = await import("../support/group_fixture");
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const post = await member.post(group.thread.frames, "木曜日に会いましょう 🌳🌳🌳 é");
  const frames = [...group.thread.frames, post];
  const timeline = projectThreadTimeline({ replica: group.thread.replica, profile: profileOf(frames), myKey: member.pubkey, route: null });
  // The sqlite store writes JSON.stringify(frame) as TEXT (UTF-8). Message text travels as a base64 binary term
  // (["bin", ...]), so the frame JSON is ASCII and its code-unit length is its byte length. Guard: if raw text
  // ever appears in a frame, this fails and the measure must change.
  const stored = frames.reduce((sum, f) => sum + Buffer.byteLength(JSON.stringify(f), "utf8"), 0);
  assert.doesNotMatch(JSON.stringify(post), /[^\x00-\x7f]/, "the frame JSON is ASCII");
  assert.equal(timeline.health.bytes, stored);
  // The same over the Space and the Sim vectors (the membership vector's thread titles are BMP and
  // supplementary-plane text).
  const { loadTreehouseVector } = await import("../support/vectors");
  const vectors = ["treehouse_space_membership", "treehouse_space_roles", "treehouse_thread_conflicts", "treehouse_thread_archive"];
  for (const frame of [...group.space.frames, ...vectors.flatMap((n) => loadTreehouseVector(n).frames)])
    assert.doesNotMatch(JSON.stringify(frame), /[^\x00-\x7f]/, `frame ${frame.id} JSON is ASCII`);
});

test("a failed sync on a live route makes a retained match not current until the next completed sync", async () => {
  const { createTreehouseSession } = await import("../../src/session/session");
  const { MemoryReplicaStore, MemoryReplicaDisk } = await import("../../src/session/memory/replica_store");
  const { MemoryKeyCustody } = await import("../../src/session/memory/key_custody");
  const { ManualClock } = await import("../../src/session/memory/clock");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { buildGroup } = await import("../support/group_fixture");
  const { createFakeFeed, loopbackRoutes } = await import("../support/fake_feed_link");

  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const store = new MemoryReplicaStore(new MemoryReplicaDisk(), new ManualClock(1_000));
  await store.open();
  for (const [replica, product, frames] of [
    [group.space.replica, "Treehouse.Space", group.space.frames],
    [group.thread.replica, "Treehouse.Thread", group.thread.frames],
  ] as const) {
    await store.adopt(replica, product);
    await store.mergeSync(replica, frames, []);
  }
  const feed = createFakeFeed();
  feed.seed(group.space.replica, group.space.frames);
  feed.seed(group.thread.replica, group.thread.frames);
  let link!: ReturnType<typeof feed.link>;
  const session = createTreehouseSession({
    local: await openMemoryLocalStore(),
    custody: MemoryKeyCustody.holding(member.signer),
    store,
    clock: new ManualClock(2_000),
    link: (host) => (link = feed.link(host)),
  });
  await session.open();
  const audited = () => session.read().audit.replicas.find((r) => r.replica === group.thread.replica)!;
  const route = () => link.state().routes.find((r) => r.replica === group.thread.replica)!;
  try {
    await link.configure(loopbackRoutes([group.space.replica, group.thread.replica], member.realm));
    await link.start();
    await link.syncNow();
    assert.equal(audited().matchesRelay, true);
    assert.equal(audited().comparisonCurrent, true, "a completed sync is current");

    // The relay socket fails on the next Sync now; the subscription stays live and shell-kit keeps the old match.
    const relay = feed.relay(group.thread.replica);
    const connect = relay.connect.bind(relay);
    relay.connect = () => {
      throw new Error("carrier websocket closed");
    };
    await link.syncNow();
    assert.equal(route().connection, "live");
    assert.equal(route().pending, 0);
    assert.equal(route().matchesRelay, true, "shell-kit retains the last result");
    assert.equal(audited().comparisonCurrent, false, "a failed sync leaves the old match not current");

    relay.connect = connect;
    await link.syncNow();
    assert.equal(audited().comparisonCurrent, true, "the next completed sync restores it");
  } finally {
    await session.close();
  }

  // "Yes" needs a comparison over the frames the view holds; the route message says nothing about it.
  const { projectAuditView } = await import("../../src/session/projections/audit_view");
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const view = viewReplica(group.thread.replica, "Treehouse.Thread", group.thread.frames);
  const current = (comparison?: { seq: number; heldFrames: number } | null) =>
    projectAuditView({ views: [view], feed: { configured: true, routes: [{ ...routeOf(group.thread.replica, []), comparison }] } }).replicas[0]!.comparisonCurrent;
  assert.equal(current({ seq: 1, heldFrames: view.frames.length }), true);
  assert.equal(current({ seq: 1, heldFrames: view.frames.length - 1 }), false);
  assert.equal(current(null), false);
  assert.equal(current(), false);
});

test("Edit is offered only where the editor can open, and the thread screen uses one condition for both", async () => {
  const { sheetFor, sheetItems } = await import("../../src/ui/message_sheet");
  const { threadFooter } = await import("../../src/ui/refusal_view");
  type Message = import("../../src/session/projections/thread_timeline").MessageView;
  const mine: Message = {
    id: "m",
    ref: { root: "m", latest: "m" },
    author: "me",
    text: "hello",
    edited: false,
    removed: null,
    mine: true,
    delivery: "on_relay",
    standing: "honored",
    notCountedReason: null,
    firstSeenMs: null,
    unread: false,
    arrivedLate: false,
  };
  // A live grant with author_edit and author_tombstone but no post (e.g. the post grant was revoked).
  const abilities = { author_edit: { allowed: true as const }, author_tombstone: { allowed: true as const }, post: { allowed: false as const, reason: "no_capability" as const } };
  const footer = threadFooter({ timeline: { archived: false, postRefusal: "revoked_capability" }, phase: "member" });
  const composerShown = footer.kind === "composer";
  assert.equal(footer.kind, "cannot_post");
  assert.deepEqual(sheetItems(mine, abilities, composerShown), ["copy", "details", "delete"], "no Edit under the cannot-post bar");
  assert.deepEqual(sheetItems(mine, abilities), ["copy", "edit", "details", "delete"], "with the composer, Edit stays");
  const timeline = { messages: [mine] } as unknown as import("../../src/session/projections/thread_timeline").ThreadTimeline;
  assert.deepEqual(sheetFor(timeline, abilities, "m", false)?.items, ["copy", "details", "delete"]);

  const screen = read("src/app/thread/[replica].tsx");
  assert.match(screen, /const composerShown = footer\?\.kind === "composer"/);
  assert.equal((screen.match(/sheetFor\(timeline, abilities, [^)]*composerShown\)/g) ?? []).length, 2, "the open sheet and the edit in progress");
  assert.match(screen, /sheetItems\(m, abilities, composerShown\)/);
});

test("the composer flushes its draft when the app leaves the foreground", async () => {
  const { flushWhenBackgrounded } = await import("../../src/ui/thread_view");
  let listener: ((state: string) => void) | null = null;
  let removed = 0;
  const appState = {
    addEventListener: (_type: "change", fn: (state: string) => void) => {
      listener = fn;
      return { remove: () => void removed++ };
    },
  };
  let flushes = 0;
  const unbind = flushWhenBackgrounded(appState, { flush: async () => void flushes++ });
  listener!("inactive");
  listener!("background");
  listener!("active");
  assert.equal(flushes, 2, "flushed on inactive and background, not on active");
  unbind();
  assert.equal(removed, 1);
  assert.match(read("src/ui/Composer.tsx"), /flushWhenBackgrounded\(AppState, saver\)/);
});

test("an error stays visible beside the no-relay-access banner, and a replaced session drops a late export", () => {
  const banner = read("src/ui/SessionBanner.tsx");
  assert.match(banner, /\{error \? <Text/);
  assert.doesNotMatch(banner, /error && access !== "no_relay_access"/);
  const group = read("src/app/(tabs)/group.tsx");
  assert.match(group, /if \(currentSession\.current === from\) setExported\(fileName\)/);
});

// Review round 3 (Codex, CodeRabbit).

test("the Group waiting total counts an id the relay currently refuses, saved ack or not", async () => {
  // Review: the Relay card said "Nothing waiting to send" beside a route row with one pending item.
  const { waitingIds } = await import("../../src/session/session");
  const profile = { outbox: ["a", "b", "c"], acked: ["a", "b"] };
  assert.deepEqual(waitingIds(profile, null), ["c"], "no route: every unacknowledged id");
  assert.deepEqual(waitingIds(profile, { refused: [] }), ["c"]);
  assert.deepEqual(waitingIds(profile, { refused: [["a", "quarantined"]] }), ["a", "c"], "a refused id waits despite its saved ack");
  assert.deepEqual(waitingIds(profile, { refused: [["x", "rejected"]] }), ["c"], "a refusal of an id that is not in the outbox adds nothing");
  assert.deepEqual(waitingIds(undefined, { refused: [["a", "quarantined"]] }), []);
});

test("the composer caps a message at 4,000 code points, as the post command does (O-10)", async () => {
  // Review: the native maxLength counts UTF-16 units, so a draft of emoji stopped at 2,000.
  const { clampMessageText } = await import("../../src/ui/message_sheet");
  const { MESSAGE_MAX_CHARS } = await import("../../src/session/outcomes");
  const emoji = "\u{1F333}";
  assert.equal(emoji.length, 2);
  const full = emoji.repeat(MESSAGE_MAX_CHARS);
  assert.equal(clampMessageText(full), full, "4,000 emoji are 8,000 units and are kept whole");
  assert.equal(clampMessageText(full + emoji + "x"), full);
  assert.equal(clampMessageText("a".repeat(MESSAGE_MAX_CHARS + 5)), "a".repeat(MESSAGE_MAX_CHARS));
  assert.equal(clampMessageText("a" + full), "a" + emoji.repeat(MESSAGE_MAX_CHARS - 1), "never cut inside a surrogate pair");
  assert.equal(clampMessageText("short"), "short");
  assert.doesNotMatch(read("src/ui/Composer.tsx"), /maxLength=/, "no native UTF-16 cap beside it");
});

test("a database whose setup fails is closed before the error is rethrown", async () => {
  // Review: Reconnect after a failed PRAGMA or schema load opened another native handle each time.
  const { closeOnSetupFailure } = await import("../../src/native/sqlite_replica_store");
  let closes = 0;
  const db = { closeAsync: async () => void closes++ };
  assert.equal(await closeOnSetupFailure(db, async () => "ready"), "ready");
  assert.equal(closes, 0, "a handle that was handed over stays open");
  await assert.rejects(closeOnSetupFailure(db, async () => Promise.reject(new Error("wal_failed"))), /wal_failed/);
  assert.equal(closes, 1);
  const stuck = { closeAsync: async () => Promise.reject(new Error("close_failed")) };
  await assert.rejects(closeOnSetupFailure(stuck, async () => Promise.reject(new Error("schema_failed"))), /schema_failed/, "the setup error is the one reported");
  assert.match(read("src/native/sqlite_replica_store.ts"), /closeOnSetupFailure\(await openDatabaseAsync\(/, "the replica adapter opens through it");
  // src/local imports nothing outside itself, so its adapter carries the same close inline.
  assert.match(read("src/local/sqlite_local_store.ts"), /catch \(error\) \{[^}]*await db\.closeAsync\(\)\.catch\(\(\) => undefined\);\s*throw error;/);
});
