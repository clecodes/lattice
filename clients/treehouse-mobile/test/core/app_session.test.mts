import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { SPACE_EXPORT_FORMAT } from "@treetopdevs/lattice-client";
import { buildGroup, heads } from "../support/group_fixture";
import type { Group, TestIdentity } from "../support/group_fixture";
import { connectAs, startLocalRelay } from "../support/local_relay";
import type { LocalRelay } from "../support/local_relay";
import { nodeSqliteDb } from "../support/node_sqlite";
import type { NodeSqliteDb } from "../support/node_sqlite";

// M1a.7 stage 1: the app's composition root over the real adapters. The app session opens a SqliteReplicaStore
// (node:sqlite here, expo-sqlite on the phone), carries the M0 snapshot over before the session opens, and
// syncs only through the session's gated mergeSync. References: the local BEAM relay's own advertised ids
// (a separate client, not the app), the fixture's Space frame ids, and the bytes of the database file.

type AppModule = typeof import("../../src/native/app_session");

async function load(): Promise<AppModule> {
  return import("../../src/native/app_session");
}

function mobile(identity: TestIdentity) {
  return {
    realm: identity.realm,
    publicKey: identity.signer.publicKey,
    publicKeyBase64: identity.pubkey,
    fingerprint: identity.pubkey.replace(/[^A-Za-z0-9]/g, "").slice(0, 10),
    color: "#000000",
    source: "demo-seed" as const,
    signer: identity.signer as never,
  };
}

function routesOf(group: Group, relay: LocalRelay) {
  return relay.routes.map((r: CarrierRoute) => ({
    ...r,
    product: r.replica === group.space.replica ? ("Treehouse.Space" as const) : ("Treehouse.Thread" as const),
  }));
}

async function relayIds(identity: TestIdentity, route: CarrierRoute): Promise<string[]> {
  const client = await connectAs(identity, route);
  try {
    return [...(await client.advertise())].sort();
  } finally {
    client.close();
  }
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function dir(t: { after(fn: () => void): void }): string {
  const path = mkdtempSync(join(tmpdir(), "treehouse-app-session-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function deps(root: string, legacy: NodeSqliteDb | null, localDisk?: unknown) {
  const { openMemoryLocalStore, MemoryLocalDisk } = await import("../../src/local/local_store");
  const { readLegacyProfiles } = await import("../../src/native/legacy_snapshot");
  const opened: NodeSqliteDb[] = [];
  return {
    opened,
    deps: {
      local: await openMemoryLocalStore((localDisk as InstanceType<typeof MemoryLocalDisk>) ?? new MemoryLocalDisk()),
      clock: { now: () => Date.now() },
      openReplicaDb: async (name: string) => {
        const db = nodeSqliteDb(join(root, name));
        opened.push(db);
        return db;
      },
      readLegacyProfiles: async (namespace: string) => (legacy ? readLegacyProfiles(legacy, namespace) : null),
      link: { pollMs: 0 } as import("../../src/session/session").FeedRelayLinkOptions,
    },
  };
}

/** The M0 host's snapshot table, as src/native/storage.ts wrote it (namespace, payload, updated_at). */
function writeLegacy(path: string, namespace: string, profiles: Record<string, unknown>): NodeSqliteDb {
  const db = nodeSqliteDb(path);
  void db.execAsync(
    "CREATE TABLE IF NOT EXISTS snapshots (namespace TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);",
  );
  void db.runAsync(
    "INSERT INTO snapshots (namespace, payload, updated_at) VALUES (?, ?, ?)",
    namespace,
    JSON.stringify({ version: 1, namespace, profiles }),
    1,
  );
  return db;
}

async function dumpReplicaFile(path: string): Promise<string> {
  const db = nodeSqliteDb(path);
  try {
    const replicas = await db.getAllAsync("SELECT replica, product FROM replica ORDER BY rowid");
    const frames = await db.getAllAsync("SELECT replica, id, seq, json, authored, acked, first_seen_ms FROM frame ORDER BY replica, seq");
    const meta = await db.getAllAsync("SELECT key, value FROM meta ORDER BY key");
    return JSON.stringify({ replicas, frames, meta });
  } finally {
    db.close();
  }
}

test("the app session carries an unsynced M0 post over before open, and it reaches the relay", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);

  // The M0 host saved a post offline: in the thread profile and its outbox, never sent.
  const post = await member.post(group.thread.frames, "written before the store switch");
  const identity = mobile(member);
  const legacy = writeLegacy(join(root, "treehouse_mobile_v1.db"), app.legacyNamespace(identity), {
    [group.space.replica]: { frames: group.space.frames, outbox: [], acked: [] },
    [group.thread.replica]: { frames: [...group.thread.frames, post], outbox: [post.id], acked: [] },
  });
  const legacyBefore = JSON.stringify(await legacy.getAllAsync("SELECT namespace, payload, updated_at FROM snapshots"));
  const threadRoute = relay.routes.find((r) => r.replica === group.thread.replica)!;
  assert.ok(!(await relayIds(group.admin, threadRoute)).includes(post.id), "the relay does not hold the M0 post yet");

  const { deps: d } = await deps(root, legacy);
  const opened = await app.openAppSession(d, { identity, routes: routesOf(group, relay) });
  t.after(() => opened.close());
  assert.deepEqual(opened.carryOver && opened.carryOver.ok, true);
  assert.equal(opened.session.read().status.phase, "member");

  await until(async () => (await relayIds(group.admin, threadRoute)).includes(post.id), "the carried post on the relay");
  await until(() => opened.session.read().linkStatus.waiting === 0, "the outbox to be acknowledged");
  const mine = opened.session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === post.id);
  assert.equal(mine?.delivery, "on_relay");
  // The M0 snapshot is read, never written.
  assert.equal(JSON.stringify(await legacy.getAllAsync("SELECT namespace, payload, updated_at FROM snapshots")), legacyBefore);
});

test("a post survives a relaunch over the same replica file and then reaches the relay", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const identity = mobile(member);
  const threadRoute = relay.routes.find((r) => r.replica === group.thread.replica)!;
  const fixtureThreadIds = group.thread.frames.map((f) => f.id).sort();
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();

  const { deps: first } = await deps(root, null, localDisk);
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  await until(() => a.session.read().timelines[group.thread.replica]?.canPost === true, "the thread pulled and postable");
  const off = await a.session.goOffline();
  assert.equal(off.ok, true);
  const posted = await a.session.postMessage(group.thread.replica, "saved while offline, then relaunched");
  assert.ok(posted.ok);
  const id = posted.value.id;
  assert.equal(a.session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === id)?.delivery, "saved");
  await a.close();
  assert.deepEqual(await relayIds(group.admin, threadRoute), fixtureThreadIds, "nothing was sent while offline");

  // Relaunch: a new process opens the same file. The person turned sync back on.
  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  assert.equal(b.session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === id)?.delivery, "saved");
  assert.equal(b.session.read().linkStatus.pill, "offline", "sync stays off across the relaunch, as the person left it");
  assert.equal((await b.session.goOnline()).ok, true);
  await until(async () => (await relayIds(group.admin, threadRoute)).includes(id), "the post on the relay");
  await until(() => b.session.read().timelines[group.thread.replica]!.messages.find((m) => m.id === id)?.delivery === "on_relay", "on_relay");
  assert.deepEqual(await relayIds(group.admin, threadRoute), [...fixtureThreadIds, id].sort());
});

test("history_invalid offers the held Space frames as a D-31 export, and re-sync fills a fresh store from the relay", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const identity = mobile(member);
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();

  const { deps: first } = await deps(root, null, localDisk);
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  await until(
    () => (a.session.read().timelines[group.thread.replica]?.health.ops ?? 0) === group.thread.frames.length,
    "the thread pulled",
  );
  await a.close();

  // Tamper one held Thread frame's signature on disk (a damaged file, not an app path).
  const file = join(root, app.replicaStoreName(identity.publicKeyBase64, 0));
  const raw = nodeSqliteDb(file);
  const victim = group.thread.frames[1]!;
  const sig = victim.sig.startsWith("A") ? `B${victim.sig.slice(1)}` : `A${victim.sig.slice(1)}`;
  await raw.runAsync("UPDATE frame SET json = ? WHERE id = ?", JSON.stringify({ ...victim, sig }), victim.id);
  raw.close();
  const damaged = await dumpReplicaFile(file);

  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  const status = b.session.read().status;
  assert.equal(status.phase, "history_invalid");
  assert.equal(status.replica, group.thread.replica);
  assert.ok(b.session.read().link.routes.every((r) => r.connection === "idle"), "history_invalid never goes online");

  // Export: the D-31 shape, the fixture's Space ids, rooted at the admin who created the Space.
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, JSON.stringify(exported));
  const doc = JSON.parse(exported.value.text) as { format: string; space: string; root: string; frames: { id: string }[] };
  assert.equal(doc.format, SPACE_EXPORT_FORMAT);
  assert.equal(doc.space, group.space.replica);
  assert.equal(doc.root, group.admin.pubkey);
  assert.deepEqual(doc.frames.map((f) => f.id), group.space.frames.map((f) => f.id).sort());
  assert.match(exported.value.fileName, /^treehouse-space-[A-Za-z0-9]+\.frames\.json$/);

  // Re-sync after confirmation: a fresh store, filled from the relay; the failed store is untouched.
  const c = await b.resync();
  t.after(() => c.close());
  assert.equal(c.epoch, 1);
  await until(() => c.session.read().status.phase === "member", "the fresh store verified");
  const threadRoute = relay.routes.find((r) => r.replica === group.thread.replica)!;
  await until(
    () => (c.session.read().timelines[group.thread.replica]?.health.ops ?? 0) === group.thread.frames.length,
    "the fresh thread pulled",
  );
  const held = c.session.read().timelines[group.thread.replica]!;
  assert.equal(held.health.ops, (await relayIds(group.admin, threadRoute)).length);
  assert.equal(await dumpReplicaFile(file), damaged, "the failed store is not deleted or rewritten");

  // The pointer is per identity: a relaunch opens the fresh store again.
  await c.close();
  const { deps: third } = await deps(root, null, localDisk);
  const d = await app.openAppSession(third, { identity, routes: routesOf(group, relay) });
  t.after(() => d.close());
  assert.equal(d.epoch, 1);
  assert.equal(d.session.read().status.phase, "member");
  assert.equal(app.epochFor(third.local, group.admin.pubkey), 0, "another identity keeps its own store");
});

test("re-sync is refused while the held history is fine", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const relay = await startLocalRelay(group, [group.admin]);
  t.after(() => relay.kill());
  const { deps: d } = await deps(dir(t), null);
  const a = await app.openAppSession(d, { identity: mobile(group.admin), routes: routesOf(group, relay) });
  t.after(() => a.close());
  await assert.rejects(a.resync(), /history_ok/);
  assert.equal(a.epoch, 0);
});

test("an M0 snapshot that fails verification is history_invalid, never online; a confirmed re-sync skips it", async (t) => {
  // Review (M1a.7 close): a failed carry-over was only a notice, so the app looked healthy and went online
  // while the unsent M0 posts it could not carry stayed behind. 03: a verify failure on launch is history_invalid.
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const post = await member.post(group.thread.frames, "written before the store switch");
  const identity = mobile(member);
  const victim = group.thread.frames[1]!;
  const sig = victim.sig.startsWith("A") ? `B${victim.sig.slice(1)}` : `A${victim.sig.slice(1)}`;
  const tampered = group.thread.frames.map((f) => (f.id === victim.id ? { ...f, sig } : f));
  const legacy = writeLegacy(join(root, "treehouse_mobile_v1.db"), app.legacyNamespace(identity), {
    [group.space.replica]: { frames: group.space.frames, outbox: [], acked: [] },
    [group.thread.replica]: { frames: [...tampered, post], outbox: [post.id], acked: [] },
  });
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();
  const { deps: first } = await deps(root, legacy, localDisk);
  // Every socket the app session dials is constructed here (review, CodeRabbit): an idle state after open would
  // also pass for a session that dialled and stopped again before returning.
  let dials = 0;
  const Counting = class extends WebSocket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      dials++;
    }
  };
  first.link = { ...first.link, webSocket: Counting as unknown as typeof globalThis.WebSocket };
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  t.after(() => a.close());
  assert.equal(a.carryOver?.ok, false);
  assert.equal(a.session.read().status.phase, "history_invalid");
  assert.ok(a.session.read().link.routes.every((r) => r.connection === "idle"), "a failed carry-over never goes online");
  assert.equal(dials, 0, "no relay was contacted before the person confirmed re-sync");
  assert.deepEqual((await a.session.postMessage(group.thread.replica, "x")).ok, false);

  // The person confirms re-sync: the fresh store does not re-import the M0 snapshot, so it can be left.
  const b = await a.resync();
  t.after(() => b.close());
  assert.equal(b.epoch, 1);
  assert.equal(b.carryOver, null);
  await until(() => b.session.read().status.phase === "member", "the fresh store verified");
  assert.ok(dials > 0, "the confirmed re-sync is what dialled the relay");
});

test("a re-sync that cannot persist its pointer leaves the failed session open and usable", async (t) => {
  // Review (M1a.7 close): resync closed the session before persisting the epoch, so a storage failure left
  // the UI bound to a closed session (export refused not_open).
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const identity = mobile(member);
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();
  const { deps: first } = await deps(root, null, localDisk);
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  await until(() => (a.session.read().timelines[group.thread.replica]?.health.ops ?? 0) === group.thread.frames.length, "pulled");
  await a.close();
  const file = join(root, app.replicaStoreName(identity.publicKeyBase64, 0));
  const raw = nodeSqliteDb(file);
  const victim = group.thread.frames[1]!;
  const sig = victim.sig.startsWith("A") ? `B${victim.sig.slice(1)}` : `A${victim.sig.slice(1)}`;
  await raw.runAsync("UPDATE frame SET json = ? WHERE id = ?", JSON.stringify({ ...victim, sig }), victim.id);
  raw.close();

  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  assert.equal(b.session.read().status.phase, "history_invalid");
  second.local.setSetting = async () => {
    throw new Error("storage_failed");
  };
  await assert.rejects(b.resync(), /storage_failed/);
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, `the failed session stays open: ${JSON.stringify(exported)}`);
  assert.equal(app.epochFor(second.local, identity.publicKeyBase64), 0);
});

test("a route whose product contradicts its replica name is refused before the store is opened (row 661)", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const relay = await startLocalRelay(group, [group.admin]);
  t.after(() => relay.kill());
  const root = dir(t);
  const identity = mobile(group.admin);
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();
  const { deps: first } = await deps(root, null, localDisk);
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  assert.deepEqual(a.adoptFailed, []);
  await a.close();
  const file = join(root, app.replicaStoreName(identity.publicKeyBase64, 0));
  const before = await dumpReplicaFile(file);
  const swapped = routesOf(group, relay).map((r) =>
    r.replica === group.thread.replica ? { ...r, product: "Treehouse.Space" as const } : r,
  );
  const second = await deps(root, null, localDisk);
  await assert.rejects(app.openAppSession(second.deps, { identity, routes: swapped }), /replica_product_mismatch/);
  assert.equal(second.opened.length, 0, "no database was opened");
  assert.equal(await dumpReplicaFile(file), before, "the held rows are unchanged");
});

test("export of a Space genesis frame without deps is a typed export_failed, not a throw", async () => {
  const { exportSpaceFrames } = await import("../../src/session/commands/export_space");
  const group = await buildGroup({ members: 1 });
  const frames = group.space.frames.map((f) => (f.deps.length === 0 ? ({ ...f, deps: undefined } as unknown as typeof f) : f));
  const store = {
    replicas: () => [{ replica: group.space.replica, product: "Treehouse.Space" as const }],
    profile: () => ({ frames, outbox: [], acked: [] }),
  } as unknown as Parameters<typeof exportSpaceFrames>[0];
  assert.deepEqual(await exportSpaceFrames(store), { ok: false, reason: "export_failed" });
});

test("the app source has no merge path around the session and no M0 host or snapshot storage", async () => {
  const { existsSync, readFileSync, readdirSync, statSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
  assert.equal(existsSync(join(src, "lib", "treehouse_mobile_host.ts")), false);
  assert.equal(existsSync(join(src, "lib", "host_session_ports.ts")), false);
  assert.equal(existsSync(join(src, "native", "storage.ts")), false);
  const files = (function walk(d: string): string[] {
    return readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : /\.(ts|tsx)$/.test(n) ? [join(d, n)] : []));
  })(src);
  // Pulled frames reach a store only through the session host's gated mergeSync, or the verified carry-over.
  const allowed = new Set(["session/session.ts", "session/carry_over.ts", "session/ports.ts", "session/memory/replica_store.ts", "native/sqlite_replica_store.ts", "native/replica_store_device_check.ts"]);
  const callers = files
    .filter((f) => /\.mergeSync\(/.test(readFileSync(f, "utf8")))
    .map((f) => f.slice(src.length + 1))
    .filter((f) => !allowed.has(f));
  assert.deepEqual(callers, []);
});

void heads;

/** Pull the thread, close, then damage one held Thread frame on disk with `damage` (a damaged file, not an app path). */
const group_frame_other = (rows: { id: string; json: string }[], not: string) => rows.find((r) => r.id !== not)!;

async function damagedStore(t: { after(fn: () => void): void }, damage: (raw: NodeSqliteDb, victim: { id: string; sig: string }) => Promise<void>) {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const identity = mobile(member);
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const localDisk = new MemoryLocalDisk();
  const { deps: first } = await deps(root, null, localDisk);
  const a = await app.openAppSession(first, { identity, routes: routesOf(group, relay) });
  await until(() => (a.session.read().timelines[group.thread.replica]?.health.ops ?? 0) === group.thread.frames.length, "pulled");
  await a.close();
  const file = join(root, app.replicaStoreName(identity.publicKeyBase64, 0));
  const raw = nodeSqliteDb(file);
  await damage(raw, group.thread.frames[1]!);
  raw.close();
  return { app, group, relay, root, identity, localDisk, file };
}

test("a re-sync whose fresh store cannot open keeps the pointer and the failed session (Codex 2)", async (t) => {
  // Closing review: the pointer was saved before the fresh database opened; openAppSession reports an open
  // failure as history_invalid rather than throwing, so the rollback never ran and later launches opened the
  // failed replacement.
  const { app, group, relay, root, identity, localDisk } = await damagedStore(t, async (raw, victim) => {
    const sig = victim.sig.startsWith("A") ? `B${victim.sig.slice(1)}` : `A${victim.sig.slice(1)}`;
    const row = (await raw.getAllAsync<{ json: string }>("SELECT json FROM frame WHERE id = ?", victim.id))[0]!;
    await raw.runAsync("UPDATE frame SET json = ? WHERE id = ?", JSON.stringify({ ...JSON.parse(row.json), sig }), victim.id);
  });
  const { deps: second } = await deps(root, null, localDisk);
  const failing = { ...second, openReplicaDb: async (name: string) => (/_r1\.db$/.test(name) ? Promise.reject(new Error("disk_full")) : second.openReplicaDb(name)) };
  const b = await app.openAppSession(failing, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  assert.equal(b.session.read().status.phase, "history_invalid");
  await assert.rejects(b.resync(), /disk_full/);
  assert.equal(app.epochFor(second.local, identity.publicKeyBase64), 0, "the pointer still names the old store");
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, `the failed session stays open: ${JSON.stringify(exported)}`);
});

test("one malformed row in a Thread still lets Export offer the intact Group (Codex 3)", async (t) => {
  // Closing review: JSON.parse threw inside the load loop before any profile was published, so Export from
  // the problem card answered no_space although every Space frame was intact. Nothing is rewritten.
  const { app, group, relay, root, identity, localDisk, file } = await damagedStore(t, async (raw, victim) => {
    await raw.runAsync("UPDATE frame SET json = ? WHERE id = ?", "{not json", victim.id);
  });
  const damaged = await dumpReplicaFile(file);
  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  const status = b.session.read().status;
  assert.equal(status.phase, "history_invalid");
  assert.match(status.reason ?? "", /malformed_frame/);
  assert.ok(b.session.read().link.routes.every((r) => r.connection === "idle"), "never online");
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, JSON.stringify(exported));
  const doc = JSON.parse(exported.value.text) as { frames: { id: string }[] };
  assert.deepEqual(doc.frames.map((f) => f.id), group.space.frames.map((f) => f.id).sort());
  assert.deepEqual((await b.session.postMessage(group.thread.replica, "x")).ok, false);
  assert.equal(await dumpReplicaFile(file), damaged, "the damaged store is not rewritten");
});

test("a frame row whose replica row is missing still lets Export offer the intact Group (Codex, round 5)", async (t) => {
  // Review: open() threw frame_without_replica before publishing any replica, so Export from the problem
  // card answered no_space although the Space rows were intact. Nothing is rewritten.
  const { app, group, relay, root, identity, localDisk, file } = await damagedStore(t, async (raw, victim) => {
    await raw.runAsync("DELETE FROM replica WHERE replica = (SELECT replica FROM frame WHERE id = ?)", victim.id);
  });
  const damaged = await dumpReplicaFile(file);
  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  const status = b.session.read().status;
  assert.equal(status.phase, "history_invalid");
  assert.match(status.reason ?? "", /frame_without_replica/);
  assert.ok(b.session.read().link.routes.every((r) => r.connection === "idle"), "never online");
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, JSON.stringify(exported));
  const doc = JSON.parse(exported.value.text) as { frames: { id: string }[] };
  assert.deepEqual(doc.frames.map((f) => f.id), group.space.frames.map((f) => f.id).sort());
  assert.deepEqual((await b.session.postMessage(group.thread.replica, "x")).ok, false);
  assert.equal(await dumpReplicaFile(file), damaged, "the damaged store is not rewritten");
});

test("a row whose stored id is not its frame's id makes its replica unreadable (CodeRabbit, round 3)", async (t) => {
  // Review: a damaged row keyed A that held valid signed frame B was loaded as B with A's outbox, ack and
  // first-seen facts, and the session's check never saw A.
  const { app, group, relay, root, identity, localDisk, file } = await damagedStore(t, async (raw, victim) => {
    const other = group_frame_other(await raw.getAllAsync<{ id: string; json: string }>("SELECT id, json FROM frame WHERE replica = (SELECT replica FROM frame WHERE id = ?)", victim.id), victim.id);
    await raw.runAsync("UPDATE frame SET json = ? WHERE id = ?", other.json, victim.id);
  });
  const damaged = await dumpReplicaFile(file);
  const { deps: second } = await deps(root, null, localDisk);
  const b = await app.openAppSession(second, { identity, routes: routesOf(group, relay) });
  t.after(() => b.close());
  const status = b.session.read().status;
  assert.equal(status.phase, "history_invalid");
  assert.match(status.reason ?? "", /malformed_frame/);
  const exported = await b.session.exportSpaceFrames();
  assert.ok(exported.ok, "the intact Group is still offered for export");
  assert.equal(await dumpReplicaFile(file), damaged, "the damaged store is not rewritten");
});

test("audit relay comparison against the local relay: Yes after a sync, not current after a local post (Codex 7, Neon 10)", async (t) => {
  // Closing review: Verify kept "Matches relay: Yes" after a local post advanced the frontier, and a failed
  // sync left the old match in place (shell-kit's forget() clears refusals only). The reference is the local
  // BEAM relay's own advertised ids, read by a separate client.
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const identity = mobile(member);
  const { deps: d } = await deps(dir(t), null);
  const a = await app.openAppSession(d, { identity, routes: routesOf(group, relay) });
  t.after(() => a.close());
  const threadRoute = relay.routes.find((r) => r.replica === group.thread.replica)!;
  const audited = () => a.session.read().audit.replicas.find((r) => r.replica === group.thread.replica)!;
  await until(() => audited().opCount === group.thread.frames.length && audited().matchesRelay === true && audited().comparisonCurrent, "a completed sync");
  assert.deepEqual(await relayIds(group.admin, threadRoute), group.thread.frames.map((f) => f.id).sort(), "the relay holds exactly what this phone holds");
  assert.deepEqual(audited().frontier, heads(group.thread.frames));
  assert.equal(audited().generation !== null, true);

  assert.equal((await a.session.goOffline()).ok, true);
  const posted = await a.session.postMessage(group.thread.replica, "after the comparison");
  assert.ok(posted.ok);
  assert.ok(!(await relayIds(group.admin, threadRoute)).includes(posted.value.id), "the relay does not hold the post");
  assert.equal(audited().comparisonCurrent, false, "the last comparison no longer describes what this phone holds");
  const { auditSections } = await import("../../src/ui/group_view");
  const { audit: auditCopy } = await import("../../src/ui/strings");
  const section = auditSections(a.session.read().audit, { spaceReplica: group.space.replica, threads: null, name: (k) => k }).find((s) => s.replica === group.thread.replica)!;
  const matches = section.facts.find((f) => f.key === "matchesRelay")!;
  // Offline, shell-kit's stopped link reports no result at all; either way the old "Yes" is gone.
  assert.ok(([auditCopy.notCurrent, auditCopy.notCompared] as string[]).includes(matches.value), matches.value);
  // A live route with this phone's post still waiting, or a reconnecting route, keeps shell-kit's old true:
  // the projection says it is not current (shell-kit's RouteFeedState shape, as the link reports it).
  const { projectAuditView } = await import("../../src/session/projections/audit_view");
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const view = viewReplica(group.thread.replica, "Treehouse.Thread", group.thread.frames);
  const route = { replica: group.thread.replica, connection: "live" as const, pending: 0, acked: 0, generation: 3, matchesRelay: true, refused: [], submitStopped: null, message: "", comparison: { seq: 1, heldFrames: view.frames.length } };
  const shown = (r: Omit<typeof route, "connection" | "comparison"> & { connection: "live" | "reconnecting"; comparison?: typeof route.comparison }) =>
    auditSections(projectAuditView({ views: [view], feed: { configured: true, routes: [r] } }), { spaceReplica: null, threads: null, name: (k) => k })[0]!.facts.find((f) => f.key === "matchesRelay")!.value;
  assert.equal(shown(route), auditCopy.yes);
  assert.equal(shown({ ...route, pending: 1 }), auditCopy.notCurrent);
  assert.equal(shown({ ...route, connection: "reconnecting" }), auditCopy.notCurrent);
  assert.equal(shown({ ...route, comparison: undefined }), auditCopy.notCurrent);
  // A "No" is never softened: a relay-refused op stays pending after a completed sync, and syncing would not
  // clear a "changed since" line.
  assert.equal(shown({ ...route, matchesRelay: false, pending: 1 }), auditCopy.no);

  assert.equal((await a.session.goOnline()).ok, true);
  await until(async () => (await relayIds(group.admin, threadRoute)).includes(posted.value.id), "the post on the relay");
  await until(() => audited().comparisonCurrent && audited().matchesRelay === true, "compared again");
});

test("routeConfig is the realm and routes the link was configured with", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const relay = await startLocalRelay(group, [group.admin, member]);
  t.after(() => relay.kill());
  const root = dir(t);
  const { deps: d } = await deps(root, null);
  const routes = routesOf(group, relay);
  const opened = await app.openAppSession(d, { identity: mobile(member), routes });
  t.after(() => opened.close());
  assert.deepEqual(opened.routeConfig, {
    localRealm: member.realm,
    routes: routes.map(({ replica, url, expectedPeerRealm, expectedPeerPubkey }) => ({ replica, url, expectedPeerRealm, expectedPeerPubkey })),
  });
  // The link dials exactly these: every configured route reaches live with this realm.
  await until(() => opened.session.read().link.routes.length === routes.length && opened.session.read().link.routes.every((r) => r.connection === "live"), "every route live");
  assert.deepEqual(opened.session.read().link.routes.map((r) => r.replica).sort(), opened.routeConfig.routes.map((r) => r.replica).sort());
});

// ---- PR 239 review: relay-free checks of the app session's lifetime (no BEAM relay; sync is off or unreachable).

/** Routes in the shape the link validates, at an address nothing listens on. Nothing here dials them. */
function offlineRoutes(group: Group, opts: { space?: boolean } = {}) {
  const route = (replica: string, product: "Treehouse.Space" | "Treehouse.Thread", label: string) => ({
    replica,
    product,
    url: `ws://127.0.0.1:9/${label}`,
    expectedPeerRealm: `relay-${label}`,
    expectedPeerPubkey: group.admin.pubkey,
  });
  return [
    ...(opts.space === false ? [] : [route(group.space.replica, "Treehouse.Space", "space")]),
    route(group.thread.replica, "Treehouse.Thread", "thread"),
  ];
}

/** deps() whose replica handles record closeAsync, per file name. */
async function closingDeps(root: string, legacy: NodeSqliteDb | null, localDisk?: unknown) {
  const base = await deps(root, legacy, localDisk);
  const closes: string[] = [];
  const opens: string[] = [];
  base.deps.openReplicaDb = async (name: string) => {
    opens.push(name);
    const db = nodeSqliteDb(join(root, name));
    return { ...db, closeAsync: async () => (closes.push(name), db.close()) };
  };
  // Sync off: nothing dials, so no relay is needed.
  await base.deps.local.setSetting("syncEnabled", false);
  return { ...base, closes, opens };
}

/** A history_invalid app session with no relay: the M0 snapshot fails its check (as the test above). */
async function invalidOffline(t: { after(fn: () => void): void }) {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const root = dir(t);
  const identity = mobile(member);
  const victim = group.thread.frames[1]!;
  const sig = victim.sig.startsWith("A") ? `B${victim.sig.slice(1)}` : `A${victim.sig.slice(1)}`;
  const legacy = writeLegacy(join(root, "treehouse_mobile_v1.db"), app.legacyNamespace(identity), {
    [group.space.replica]: { frames: group.space.frames, outbox: [], acked: [] },
    [group.thread.replica]: { frames: group.thread.frames.map((f) => (f.id === victim.id ? { ...f, sig } : f)), outbox: [], acked: [] },
  });
  const { MemoryLocalDisk } = await import("../../src/local/local_store");
  const harness = await closingDeps(root, legacy, new MemoryLocalDisk());
  const a = await app.openAppSession(harness.deps, { identity, routes: offlineRoutes(group) });
  t.after(() => a.close());
  assert.equal(a.session.read().status.phase, "history_invalid");
  return { app, group, identity, a, ...harness };
}

test("a route set that fails the set check is refused before the store is opened (row 661)", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const [space, thread] = offlineRoutes(group) as [ReturnType<typeof offlineRoutes>[number], ReturnType<typeof offlineRoutes>[number]];
  const other = (await buildGroup({ members: 0 })).space.replica;
  const many = Array.from({ length: 16 }, (_, i) => ({ ...thread, replica: `replica:treehouse:thread:extra-${i}` }));
  const sets: [string, typeof many, RegExp][] = [
    ["two Spaces", [space, thread, { ...space, replica: other }], /route_set_needs_one_space/],
    ["no Space", [thread], /route_set_needs_one_space/],
    ["a duplicate", [space, thread, thread], /duplicate_route/],
    ["over MAX_ROUTES", [space, ...many], /too_many_routes/],
  ];
  for (const [what, routes, reason] of sets) {
    const { deps: d, opens } = await closingDeps(dir(t), null);
    await assert.rejects(app.openAppSession(d, { identity: mobile(group.admin), routes }), reason, what);
    assert.deepEqual(opens, [], `${what}: no database was opened`);
  }
});

test("a configure that fails closes the opened session and its database handle (CodeRabbit)", async (t) => {
  // Review: configure() threw after session.open(), so the session and its SQLite handle leaked, and a retry
  // opened a second handle on the same file.
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const { deps: d, closes, opens } = await closingDeps(dir(t), null);
  await assert.rejects(app.openAppSession(d, { identity: mobile(group.admin), routes: offlineRoutes(group), transportRealm: "" }), /realm/);
  assert.equal(opens.length, 1);
  assert.deepEqual(closes, opens, "the one handle it opened was closed");
});

/** Fails the replica row insert of one replica, on every handle `d` opens. */
function failAdopt(d: { openReplicaDb(name: string): Promise<unknown> }, replica: string): void {
  const open = d.openReplicaDb as (name: string) => Promise<NodeSqliteDb>;
  d.openReplicaDb = async (name: string) => {
    const db = await open(name);
    return {
      ...db,
      runAsync: async (sql: string, ...params: (string | number | null)[]) => {
        if (sql.startsWith("INSERT INTO replica") && params[0] === replica) throw new Error("disk_full");
        return db.runAsync(sql, ...params);
      },
    };
  };
}

test("a route whose adopt failed has no row and is not configured (row 661)", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const root = dir(t);
  const identity = mobile(group.admin);
  const { deps: d } = await closingDeps(root, null);
  failAdopt(d, group.thread.replica);
  const a = await app.openAppSession(d, { identity, routes: offlineRoutes(group) });
  t.after(() => a.close());
  assert.deepEqual(a.adoptFailed, [{ replica: group.thread.replica, reason: "disk_full" }]);
  assert.deepEqual(a.routeConfig.routes.map((r) => r.replica), [group.space.replica]);
  assert.deepEqual(a.relayAddresses, ["ws://127.0.0.1:9"]);
  assert.deepEqual(a.session.read().link.routes.map((r) => r.replica), [group.space.replica]);
  const rows = JSON.parse(await dumpReplicaFile(join(root, a.storeName))) as { replicas: { replica: string }[] };
  assert.deepEqual(rows.replicas.map((r) => r.replica), [group.space.replica]);
});

test("a Space that cannot be adopted rejects the open and closes the session (row 661)", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const { deps: d, closes, opens } = await closingDeps(dir(t), null);
  failAdopt(d, group.space.replica);
  await assert.rejects(app.openAppSession(d, { identity: mobile(group.admin), routes: offlineRoutes(group) }), /route_adopt_failed: disk_full/);
  assert.equal(opens.length, 1);
  assert.deepEqual(closes, opens);
});

test("closing an app session closes its replica database handle once (Codex)", async (t) => {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const { deps: d, closes } = await closingDeps(dir(t), null);
  const a = await app.openAppSession(d, { identity: mobile(group.admin), routes: offlineRoutes(group) });
  assert.deepEqual(closes, []);
  await a.close();
  await a.close();
  assert.deepEqual(closes, [a.storeName]);
});

/** A few event-loop turns, enough for anything not held by a test gate to finish. */
async function turns(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

function track(p: Promise<unknown>): { settled: boolean } {
  const state = { settled: false };
  const done = () => void (state.settled = true);
  p.then(done, done);
  return state;
}

/**
 * An offline app session whose first session close runs and then waits on `release`, or fails with the error
 * passed to it. Later session closes run straight through. `later` collects what t.after must close.
 */
async function gatedClose(t: { after(fn: () => unknown): void }, prepare?: (d: Awaited<ReturnType<typeof closingDeps>>["deps"]) => void) {
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const harness = await closingDeps(dir(t), null);
  const config = { identity: mobile(group.admin), routes: offlineRoutes(group) };
  prepare?.(harness.deps);
  const a = await app.openAppSession(harness.deps, config);
  let release!: (error?: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = (error) => (error ? reject(error) : resolve());
  });
  gate.catch(() => undefined);
  const close = a.session.close;
  let calls = 0;
  a.session.close = async () => {
    const first = calls++ === 0;
    await close();
    if (first) await gate;
  };
  const later: Promise<{ close(): Promise<void> }>[] = [];
  // Released before anything is closed, so a failed assertion cannot hang the file.
  t.after(async () => {
    release();
    for (const opening of later) await (await opening).close();
    await a.close();
  });
  return { app, a, config, release, later, ...harness };
}

test("a second close waits for the first drain and releases nothing early", async (t) => {
  const { a, release, closes } = await gatedClose(t);
  const first = a.close();
  const second = a.close();
  const state = track(second);
  await turns();
  assert.equal(second, first);
  assert.equal(state.settled, false);
  assert.deepEqual(closes, []);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(closes, [a.storeName]);
  assert.equal(a.close(), first, "a later call shares the close that succeeded");
});

test("an open of a file that is closing waits for the close", async (t) => {
  const { app, a, config, release, later, deps: d, opens } = await gatedClose(t);
  const closing = a.close();
  const opening = app.openAppSession(d, config);
  later.push(opening);
  await turns();
  assert.equal(opens.length, 1);
  release();
  await closing;
  await opening;
  assert.equal(opens.length, 2);
});

test("a close that fails reaches its waiting callers and does not block the next open", async (t) => {
  const { app, a, config, release, later, deps: d, opens, closes } = await gatedClose(t);
  const first = a.close();
  first.catch(() => undefined);
  const second = a.close();
  const rejections = Promise.all([assert.rejects(first, /drain_failed/), assert.rejects(second, /drain_failed/)]);
  rejections.catch(() => undefined);
  const opening = app.openAppSession(d, config);
  later.push(opening);
  await turns();
  assert.equal(opens.length, 1, "the open waits");
  release(new Error("drain_failed"));
  await rejections;
  assert.deepEqual(closes, [a.storeName], "the replica handle was closed");
  await opening;
  assert.equal(opens.length, 2);
  await a.close();
});

test("a close asked for while the close is starting is the same close, and its file is already held", async (t) => {
  let onUnsubscribe: (() => void) | null = null;
  const { app, a, config, release, later, deps: d, opens } = await gatedClose(t, (deps) => {
    const onChange = deps.local.onChange;
    deps.local.onChange = (listener) => {
      const off = onChange(listener);
      return () => {
        const hook = onUnsubscribe;
        onUnsubscribe = null;
        hook?.();
        off();
      };
    };
  });
  let nested: Promise<void> | null = null;
  onUnsubscribe = () => {
    nested = a.close();
    later.push(app.openAppSession(d, config));
  };
  const closing = a.close();
  await turns();
  assert.equal(nested, closing);
  assert.equal(opens.length, 1);
  release();
  await closing;
  await later[0];
  assert.equal(opens.length, 2);
});

test("a closed app session is not left running by opening its session again", async (t) => {
  const { a, release } = await gatedClose(t);
  // Held before the close, as a caller that kept the method would have it.
  const reopen = a.session.open;
  release();
  await a.close();
  await assert.rejects(reopen(), /session_closed/);
  await assert.rejects(a.session.open(), /session_closed/);
  assert.equal((await a.session.markRead("replica:x", [])).ok, false);
});

test("a close and a waiting open last as long as the replica handle's close", async (t) => {
  let releaseHandle!: () => void;
  const handle = new Promise<void>((resolve) => (releaseHandle = resolve));
  // Registered first, so it runs before gatedClose's cleanup waits on a close.
  t.after(() => releaseHandle());
  const { app, a, config, release, later, deps: d, opens } = await gatedClose(t, (deps) => {
    const open = deps.openReplicaDb;
    deps.openReplicaDb = async (name) => {
      const db = (await open(name)) as NodeSqliteDb & { closeAsync(): Promise<void> };
      return { ...db, closeAsync: async () => (await handle, db.closeAsync()) };
    };
  });
  release();
  const closing = a.close();
  const state = track(closing);
  later.push(app.openAppSession(d, config));
  await turns();
  assert.equal(state.settled, false);
  assert.equal(a.close(), closing);
  assert.equal(opens.length, 1);
  releaseHandle();
  await closing;
  await later[0];
  assert.equal(opens.length, 2);
});

test("a close is recorded against the LocalStore its session was opened with", async (t) => {
  const { app, a, config, release, later, deps: d, opens } = await gatedClose(t);
  const local = d.local;
  d.local = { ...local };
  const closing = a.close();
  d.local = local;
  later.push(app.openAppSession(d, config));
  await turns();
  assert.equal(opens.length, 1);
  release();
  await closing;
  await later[0];
});

test("an open whose database opener threw does not call it again while the file is closing", async (t) => {
  const { app, a, config, release, later, deps: d } = await gatedClose(t);
  const open = d.openReplicaDb;
  let calls = 0;
  // Not async, so it throws before there is a promise to keep.
  d.openReplicaDb = (name) => {
    if (calls++ === 0) throw new Error("open_failed");
    return open(name);
  };
  const opening = app.openAppSession(d, config);
  // A rejected open must reach the assertions below, not end the test as an unhandled rejection.
  track(opening);
  later.push(opening);
  const closing = a.close();
  await turns();
  assert.equal(calls, 1);
  release();
  await closing;
  await later[0];
});

test("an open reads one LocalStore, the one it started with", async (t) => {
  const { app, a, config, release, later, deps: d } = await gatedClose(t);
  release();
  await a.close();
  const local = d.local;
  const used: string[] = [];
  const other = new Proxy(local, { get: (target, key) => (used.push(String(key)), Reflect.get(target, key)) });
  const opening = app.openAppSession(d, config);
  later.push(opening);
  d.local = other;
  await opening;
  d.local = local;
  assert.deepEqual(used, []);
});

test("a re-sync superseded before its pointer is saved saves nothing and closes the fresh store (CodeRabbit)", async (t) => {
  // Review: a reconnect or role switch during re-sync discarded the result only after the pointer was durable,
  // so the live session and the next launch could name different stores for one key.
  const { app, identity, a, closes, opens, deps: d } = await invalidOffline(t);
  await assert.rejects(a.resync(() => false), /resync_superseded/);
  assert.equal(app.epochFor(d.local, identity.publicKeyBase64), 0, "the pointer still names the old store");
  const fresh = app.replicaStoreName(identity.publicKeyBase64, 1);
  assert.ok(opens.includes(fresh) && closes.includes(fresh), "the fresh store was opened and closed again");
  assert.ok(!closes.includes(a.storeName), "this session stays open");
  assert.equal((await a.session.markRead("replica:x", [])).ok, true, "and usable");
});

test("concurrent re-syncs share one fresh store; the replaced session refuses another (CodeRabbit)", async (t) => {
  // Review: two confirmations each opened the fresh store, and the first closed the session the provider kept.
  const { app, identity, a, opens, deps: d } = await invalidOffline(t);
  const first = a.resync();
  const second = a.resync();
  assert.equal(first, second, "one re-sync in flight");
  const b = await first;
  t.after(() => b.close());
  assert.equal(opens.filter((n) => n === app.replicaStoreName(identity.publicKeyBase64, 1)).length, 1);
  assert.equal(app.epochFor(d.local, identity.publicKeyBase64), 1);
  await assert.rejects(a.resync(), /session_closed/);
});

test("a session closed while its re-sync opens the fresh store saves nothing (CodeRabbit, round 3)", async (t) => {
  // Review: resync() checked `closed` only on entry, so a close during the open still saved the pointer and
  // returned a fresh session nothing owned.
  const { app, identity, a, closes, deps: d } = await invalidOffline(t);
  const fresh = app.replicaStoreName(identity.publicKeyBase64, 1);
  const open = d.openReplicaDb;
  let closing: Promise<void> | null = null;
  d.openReplicaDb = async (name: string) => {
    if (name === fresh) closing ??= a.close();
    return open(name);
  };
  await assert.rejects(a.resync(), /session_closed/);
  await closing;
  assert.equal(app.epochFor(d.local, identity.publicKeyBase64), 0, "the pointer still names the old store");
  assert.ok(closes.includes(fresh), "the fresh store was closed again");
});

test("a re-sync returns the fresh session even when closing the replaced one fails (CodeRabbit, round 3)", async (t) => {
  // Review: after the pointer was saved, a rejected close of the old session rejected the re-sync, leaving the
  // caller on a closed session and the fresh one open and unowned. The old handle is still released.
  const { app, identity, a, closes, deps: d } = await invalidOffline(t);
  const close = a.session.close;
  a.session.close = async () => Promise.reject(new Error("close_failed"));
  const errors = t.mock.method(console, "error", () => undefined);
  const b = await a.resync();
  a.session.close = close;
  t.after(() => b.close());
  assert.equal(b.epoch, 1);
  assert.equal(app.epochFor(d.local, identity.publicKeyBase64), 1);
  assert.ok(b.session.read().history.ok, "the fresh session is usable");
  assert.ok(closes.includes(a.storeName), "the replaced store's handle was closed although its session close failed");
  assert.equal(errors.mock.callCount(), 1, "the failed close is reported");
});

test("a store whose first open failed is refused, and the next connect carries over and goes online (CodeRabbit, round 3)", async (t) => {
  // Review: a failure after the handle opened skipped the M0 carry-over and route adoption; the session's own
  // open then succeeded on the same handle, and goOnline, Sync now or foreground took it online without them.
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const member = group.members[0]!;
  const identity = mobile(member);
  // The M0 host saved a post offline, never sent: the retried connect has it to carry.
  const post = await member.post(group.thread.frames, "written before the failed first open");
  const root = dir(t);
  const legacy = writeLegacy(join(root, "treehouse_mobile_v1.db"), app.legacyNamespace(identity), {
    [group.space.replica]: { frames: group.space.frames, outbox: [], acked: [] },
    [group.thread.replica]: { frames: [...group.thread.frames, post], outbox: [post.id], acked: [] },
  });
  const snapshot = async () => JSON.stringify(await legacy.getAllAsync("SELECT namespace, payload, updated_at FROM snapshots"));
  const legacyBefore = await snapshot();
  const { deps: d, closes, opens } = await closingDeps(root, legacy);
  await d.local.setSetting("syncEnabled", true);
  const open = d.openReplicaDb;
  let failed = false;
  d.openReplicaDb = async (name: string) => {
    const db = await open(name);
    return {
      ...db,
      execAsync: async (source: string) => {
        if (!failed) {
          failed = true;
          throw new Error("transient_io");
        }
        return db.execAsync(source);
      },
    };
  };
  await assert.rejects(app.openAppSession(d, { identity, routes: offlineRoutes(group) }), /replica_store_open_interrupted/);
  assert.equal(opens.length, 1);
  assert.deepEqual(closes, opens, "the refused session's handle was closed");
  // The retry (Reconnect) opens first time, so adoption runs and the session goes online.
  const a = await app.openAppSession(d, { identity, routes: offlineRoutes(group) });
  t.after(() => a.close());
  assert.ok(a.session.read().history.ok);
  assert.deepEqual(a.adoptFailed, []);
  assert.deepEqual(a.carryOver && a.carryOver.ok, true);
  assert.ok(a.session.read().timelines[group.thread.replica]!.messages.some((m) => m.id === post.id), "the M0 post is in the Thread");
  // The routes point at a closed port, so it waits to be sent.
  assert.equal(a.session.read().linkStatus.waiting, 1);
  assert.equal(await snapshot(), legacyBefore, "the M0 snapshot is only read");
  assert.ok(a.session.read().link.routes.some((r) => r.connection !== "idle"), "online");
});

test("drafts and read markers belong to the identity that wrote them (Codex)", async (t) => {
  // Review: the demo's role switcher hands every role the same LocalStore, keyed by Thread only, so the founder's
  // draft appeared (and could be posted) under the neighbor's key, and the neighbor found messages already read.
  const app = await load();
  const group = await buildGroup({ members: 1 });
  const root = dir(t);
  const { deps: d } = await closingDeps(root, null);
  const thread = group.thread.replica;
  const founder = await app.openAppSession(d, { identity: mobile(group.admin), routes: offlineRoutes(group) });
  assert.equal((await founder.session.saveDraft(thread, { text: "founder's words" })).ok, true);
  assert.equal((await founder.session.markRead(thread, ["seen-by-founder"])).ok, true);
  assert.equal(founder.session.read().drafts[thread]?.text, "founder's words");
  await founder.close();

  const neighbor = await app.openAppSession(d, { identity: mobile(group.members[0]!), routes: offlineRoutes(group) });
  t.after(() => neighbor.close());
  assert.equal(neighbor.session.read().drafts[thread], undefined, "the neighbor sees no founder draft");
  assert.equal(d.local.readIds(thread).size, 0, "nothing was marked under the bare Thread key");
  const again = await app.openAppSession(d, { identity: mobile(group.admin), routes: offlineRoutes(group) });
  t.after(() => again.close());
  assert.equal(again.session.read().drafts[thread]?.text, "founder's words", "the founder's draft is still theirs");
  // Device-wide settings stay shared: the sync switch is one per phone.
  assert.equal(d.local.setting("syncEnabled"), false);
});

test("a failed open is forgotten, so the next attempt opens again (CodeRabbit)", async () => {
  const { forgetOnReject } = await load();
  let cached: Promise<string> | null = null;
  let attempts = 0;
  const open = () => (attempts++ === 0 ? Promise.reject(new Error("locked")) : Promise.resolve("db"));
  const get = () => (cached ??= forgetOnReject(open(), (failed) => {
    if (cached === failed) cached = null;
  }));
  await assert.rejects(get(), /locked/);
  assert.equal(await get(), "db", "the second attempt opened again");
  assert.equal(await get(), "db");
  assert.equal(attempts, 2, "a successful open is kept");
});

test("an M0 snapshot whose profiles are an array is unreadable, not an empty carry-over (CodeRabbit)", async (t) => {
  const { readLegacyProfiles } = await import("../../src/native/legacy_snapshot");
  const root = dir(t);
  const db = nodeSqliteDb(join(root, "legacy.db"));
  t.after(() => db.close());
  await db.execAsync("CREATE TABLE snapshots (namespace TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);");
  await db.runAsync("INSERT INTO snapshots VALUES ('arr', ?, 1)", JSON.stringify({ version: 1, profiles: [] }));
  await db.runAsync("INSERT INTO snapshots VALUES ('empty', ?, 1)", JSON.stringify({ version: 1, profiles: {} }));
  await assert.rejects(readLegacyProfiles(db, "arr"), /legacy_snapshot_unreadable/);
  assert.deepEqual(await readLegacyProfiles(db, "empty"), {}, "an empty object stays valid");
});

test("the provider runs one re-sync at a time and a connect reads the pointer only after it settles (CodeRabbit)", async () => {
  // SessionProvider has no Core render harness; the AppSession half is covered above. This pins the provider's
  // wiring: a second confirmation is dropped before it can supersede the first, the re-sync is told when it was
  // superseded (so it saves nothing), and a reconnect or role switch waits for a pending re-sync before connecting.
  const { readFileSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const provider = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../src/ui/SessionProvider.tsx"), "utf8");
  const confirm = provider.slice(provider.indexOf("const confirmResync"));
  const pending = confirm.indexOf("if (resyncRef.current) return;");
  assert.ok(pending > 0 && pending < confirm.indexOf("++connectGenRef.current"), "a pending re-sync is checked before the generation moves");
  assert.match(confirm, /current\.resync\(stillCurrent\)/);
  const connect = provider.slice(provider.indexOf("const connect = useCallback"));
  const waits = connect.indexOf("await resyncRef.current;");
  assert.ok(waits > 0 && waits < connect.indexOf("boot.connect("), "connect waits for the re-sync before reading the pointer");
});
