import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CarrierPeerError,
  carrierDelegationsFromFrames,
  carrierOpsToSemanticOps,
  liveTreehouseDelegations,
  observeTreehouse,
  treehouseCommandDecoders,
} from "@treetopdevs/lattice-client";
import type { CarrierOpFrame, ConnectCarrierWebSocketOptions } from "@treetopdevs/lattice-client";
import { demoTransportRealm } from "../../src/demo/admission";
import type { FetchLike, FetchReply } from "../../src/demo/admission";
import { START_GROUP_COPY } from "../../src/demo/copy";
import { CLAIM_PATH, requestDemoSlotClaim } from "../../src/demo/slots";
import { createDemoStartGroup, holdInReplicaStore, startBinds } from "../../src/demo/start_group";
import type { HoldStarted, SlotClient } from "../../src/demo/start_group";
import { authorDemoGroupFrames } from "../../src/demo/start_group_frames";
import { openMemoryLocalStore } from "../../src/local/local_store";
import type { LocalStore, ProvisionRecord } from "../../src/local/local_store";
import { openSqliteLocalStore } from "../../src/local/sqlite_local_store";
import { openSavedGroup } from "../../src/native/app_session";
import { createIdentityFromSeedHex } from "../../src/native/custody";
import { createJoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { systemClock } from "../../src/session/memory/clock";
import { MemoryKeyCustody } from "../../src/session/memory/key_custody";
import { chooseView, launchStage } from "../../src/ui/onboarding_view";
import { startRoute, startScreen } from "../../src/ui/start_group_view";
import type { StartGroupView } from "../../src/ui/start_group_view";
import { identityFromSeed } from "../support/group_fixture";
import type { TestIdentity } from "../support/group_fixture";
import { nodeSqliteDb } from "../support/node_sqlite";
import type { NodeSqliteDb } from "../support/node_sqlite";

// Row 641 (demo scaffolding; Core): the start saga with a fake demo relay (fetch) and a fake slot connector. The
// references are the claim reply the relay's own code writes (apps/lattice_carrier_server DemoSlots, mirrored in
// `reply`), lattice-client's judge for the frames, and the store's durable bytes for the record.

const ORIGIN = "http://127.0.0.1:4210";
const fresh = (): TestIdentity => identityFromSeed("founder", randomBytes(32));

function reply(status: number, body: unknown, headers: Record<string, string> = {}): FetchReply {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const all: Record<string, string> = { "content-length": String(Buffer.byteLength(text)), ...headers };
  return { status, headers: { get: (name) => all[name.toLowerCase()] ?? null }, text: async () => text, body: null };
}

interface FakeRelay {
  fetch: FetchLike;
  claims: { replica: string; root: string; slot: number }[];
  claimPosts: number;
  admitPosts: string[];
  /** Overrides the next claim answers, in order. */
  nextClaims: FetchReply[];
  admitted: Set<string>;
}

function slotReply(slot: number, genesis: CarrierOpFrame, overrides: Record<string, unknown> = {}) {
  const label = String(slot).padStart(2, "0");
  return {
    scaffolding: "demo",
    slot,
    product: genesis.replica.startsWith("replica:treehouse:space:") ? "space" : "thread",
    replica: genesis.replica,
    url: `ws://127.0.0.1:${9000 + slot}/carrier`,
    peer_realm: `relay-demo-slot-${label}`,
    peer_pubkey: Buffer.alloc(32, slot).toString("base64"),
    root_realm: "demo-slot-root",
    ...overrides,
  };
}

function fakeRelay(): FakeRelay {
  const relay: FakeRelay = {
    claims: [],
    claimPosts: 0,
    admitPosts: [],
    nextClaims: [],
    admitted: new Set(),
    fetch: async (url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { pubkey?: string; genesis?: CarrierOpFrame };
      if (url.endsWith("/demo/admit")) {
        relay.admitPosts.push(body.pubkey!);
        relay.admitted.add(body.pubkey!);
        return reply(200, { scaffolding: "demo", realm: demoTransportRealm(body.pubkey!), budget_left_bytes: 32768, expires_in_s: 86400 });
      }
      if (url.endsWith(CLAIM_PATH)) {
        relay.claimPosts++;
        const override = relay.nextClaims.shift();
        if (override) return override;
        const genesis = body.genesis!;
        if (!relay.admitted.has(genesis.author)) return reply(403, { error: "not_admitted" });
        const existing = relay.claims.find((c) => c.replica === genesis.replica && c.root === genesis.author);
        if (existing) return reply(200, slotReply(existing.slot, genesis));
        if (relay.claims.some((c) => c.root === genesis.author)) return reply(409, { error: "key_claimed" });
        const slot = relay.claims.length + 1;
        relay.claims.push({ replica: genesis.replica, root: genesis.author, slot });
        return reply(200, slotReply(slot, genesis));
      }
      return reply(404, "");
    },
  };
  return relay;
}

interface FakeSlots {
  connect(opts: ConnectCarrierWebSocketOptions): Promise<SlotClient>;
  logs: Map<string, CarrierOpFrame[]>;
  dials: { realm: string; replica: string }[];
  /** Throw this peer error on the next relay call. */
  failNext: string | null;
}

function fakeSlots(): FakeSlots {
  const slots: FakeSlots = {
    logs: new Map(),
    dials: [],
    failNext: null,
    async connect(opts) {
      slots.dials.push({ realm: opts.localRealm, replica: opts.replica });
      const log = slots.logs.get(opts.replica) ?? [];
      slots.logs.set(opts.replica, log);
      return {
        async relay(frame) {
          if (slots.failNext) {
            const reason = slots.failNext;
            slots.failNext = null;
            throw new CarrierPeerError(reason);
          }
          if (log.some((f) => f.id === frame.id)) return { accepted: [], pending: [], rejected: [], quarantined: [] };
          log.push(frame);
          return { accepted: [frame.id], pending: [], rejected: [], quarantined: [] };
        },
        async pull() {
          return [...log];
        },
        close() {},
      };
    },
  };
  return slots;
}

/** The default hold: records what the saga asked the replica store to keep (the real one is tested below). */
const recordHold = (): HoldStarted & { calls: Parameters<HoldStarted>[] } => {
  const calls: Parameters<HoldStarted>[] = [];
  return Object.assign(async (...args: Parameters<HoldStarted>) => void calls.push(args), { calls });
};

async function phone(
  opts: { relay?: FakeRelay; slots?: FakeSlots; local?: LocalStore; who?: TestIdentity; random?: (n: number) => Uint8Array; hold?: HoldStarted } = {},
) {
  const relay = opts.relay ?? fakeRelay();
  const slots = opts.slots ?? fakeSlots();
  const local = opts.local ?? (await openMemoryLocalStore());
  const who = opts.who ?? fresh();
  const custody = MemoryKeyCustody.holding(who.signer);
  const ownKey = {
    admission: {
      ensure: async () => {
        relay.admitted.add(who.pubkey);
        return { ok: true as const, realm: demoTransportRealm(who.pubkey), budgetLeftBytes: 32768, expiresInS: 86400 };
      },
    },
  };
  const hold = opts.hold ?? recordHold();
  const port = createDemoStartGroup({
    origin: ORIGIN,
    local,
    custody,
    ownKey,
    hold,
    fetch: relay.fetch,
    connect: (o) => slots.connect(o),
    ...(opts.random ? { random: opts.random } : {}),
  });
  return { relay, slots, local, who, port };
}

const genesisOf = (frame: Partial<CarrierOpFrame>): CarrierOpFrame => ({ replica: "replica:treehouse:space:x", id: "g", author: "a", ...frame }) as CarrierOpFrame;

test("claim reply is validated: wrong replica, product, url host or peer realm is refused", async () => {
  const genesis = genesisOf({});
  const answer = (overrides: Record<string, unknown>): FetchLike => async () => reply(200, slotReply(3, genesis, overrides));
  const good = await requestDemoSlotClaim(ORIGIN, genesis, answer({}));
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.route.product, "Treehouse.Space");
  assert.equal(good.ok && good.route.expectedPeerRealm, "relay-demo-slot-03");
  for (const bad of [
    { replica: "replica:treehouse:space:other" },
    { product: "thread" },
    { url: "ws://10.0.0.1:9003/carrier" },
    { url: "wss://elsewhere.example/ws/slot/03" },
    { url: "ws://lattice.example/carrier" },
    { peer_realm: "relay-space" },
    { peer_realm: "relay-demo-slot-3" },
    { peer_pubkey: "short" },
    { slot: 0 },
  ]) {
    const result = await requestDemoSlotClaim(ORIGIN, genesis, answer(bad));
    // A 200 the phone refuses may still be a claim the relay committed (review round 3).
    assert.deepEqual(result, { ok: false, reason: "refused", maybeClaimed: true }, JSON.stringify(bad));
  }
  // Behind an https origin the relay answers wss on the same host, any path.
  const hosted = await requestDemoSlotClaim("https://demo.example", genesis, answer({ url: "wss://demo.example/ws/slot/03" }));
  assert.equal(hosted.ok, true);
});

test("404, 405 and a non-JSON reply mean this relay offers no slots", async () => {
  const genesis = genesisOf({});
  for (const answer of [reply(404, ""), reply(405, ""), reply(400, "not json")])
    assert.deepEqual(await requestDemoSlotClaim(ORIGIN, genesis, async () => answer), { ok: false, reason: "no_slots" });
  // A 200 that is not the scaffolding's answer (non-JSON, another JSON, an over-bound body) offers no slot, and may
  // still be a committed claim (review round 3).
  for (const answer of [reply(200, "<html>"), reply(200, { hello: "world" }), reply(200, "x".repeat(20_000))])
    assert.deepEqual(await requestDemoSlotClaim(ORIGIN, genesis, async () => answer), { ok: false, reason: "no_slots", maybeClaimed: true });
  assert.deepEqual(await requestDemoSlotClaim(ORIGIN, genesis, async () => Promise.reject(new Error("down"))), { ok: false, reason: "unreachable" });
});

test("503 full, 503 unavailable, 429 retry-after, 403 not_admitted (re-admit once), 409 key_claimed map to their states", async () => {
  const genesis = genesisOf({});
  const map = async (answer: FetchReply) => requestDemoSlotClaim(ORIGIN, genesis, async () => answer);
  assert.deepEqual(await map(reply(503, { error: "full" })), { ok: false, reason: "full" });
  assert.deepEqual(await map(reply(503, { error: "unavailable" })), { ok: false, reason: "unavailable" });
  assert.deepEqual(await map(reply(429, { error: "rate_limited" }, { "retry-after": "1200" })), { ok: false, reason: "rate_limited", retryAfterS: 1200 });
  assert.deepEqual(await map(reply(409, { error: "key_claimed" })), { ok: false, reason: "key_claimed" });
  assert.deepEqual(await map(reply(409, { error: "replica_claimed" })), { ok: false, reason: "refused" });
  assert.deepEqual(await map(reply(413, { error: "too_large" })), { ok: false, reason: "refused" });
  assert.deepEqual(await map(reply(400, { error: "bad_genesis" })), { ok: false, reason: "refused" });

  // Through the saga: full stops before the Space is reserved, full on the Thread is full_after_space.
  const a = await phone();
  a.relay.nextClaims.push(reply(503, { error: "full" }));
  let view = await a.port.start("Garden");
  assert.equal(view.step, "frames_saved");
  assert.equal(view.refusal, "full");
  assert.equal(view.canCancel, true);
  // Space claimed, then the Thread finds no room.
  const relayB = fakeRelay();
  const inner = relayB.fetch;
  let claims = 0;
  relayB.fetch = async (url, init) => (url.endsWith(CLAIM_PATH) && ++claims === 2 ? reply(503, { error: "full" }) : inner(url, init));
  const b = await phone({ relay: relayB });
  view = await b.port.start("Garden");
  assert.equal(view.step, "space_claimed");
  assert.equal(view.refusal, "full_after_space");
  assert.equal(view.canCancel, false, "the Space slot is spent: Continue only");
  assert.equal(b.slots.dials.length, 0, "nothing relayed");

  // 429 keeps the retry-after; the screen says minutes.
  const c = await phone();
  c.relay.nextClaims.push(reply(429, { error: "rate_limited" }, { "retry-after": "125" }));
  view = await c.port.start("Garden");
  assert.equal(view.refusal, "rate_limited");
  assert.equal(view.retryInS, 125);
  assert.equal(startScreen(view, START_GROUP_COPY).refusal, "The demo relay is busy. Try again in 3 minutes.");

  // 403 re-admits once and claims again.
  const d = await phone();
  d.relay.nextClaims.push(reply(403, { error: "not_admitted" }));
  view = await d.port.start("Garden");
  assert.equal(view.refusal, null);
  assert.equal(view.step, "group_saved");
  assert.ok(d.relay.admitPosts.includes(d.who.pubkey), "this key was admitted again");

  // 409 key_claimed: this key already started a group here.
  const e = await phone();
  e.relay.nextClaims.push(reply(409, { error: "key_claimed" }));
  view = await e.port.start("Garden");
  assert.equal(view.refusal, "key_claimed");
  assert.equal(view.step, "frames_saved");
});

test("frames: Space root is this key, Thread root is a fresh distinct key, founder holds an all-ops moderator grant, no secret in the saved record", async () => {
  const seed = randomBytes(32);
  let calls = 0;
  // The first two draws are the nonces; the third is T's seed.
  const random = (n: number) => (++calls === 3 ? Uint8Array.from(seed) : Uint8Array.from(randomBytes(n)));
  const a = await phone({ random });
  const view = await a.port.start("  Garden club  ");
  assert.equal(view.step, "group_saved");
  const record = a.local.provision()!;
  assert.equal(record.name, "Garden club");
  assert.equal(record.founder, a.who.pubkey);
  const space = record.spaceFrames as CarrierOpFrame[];
  const thread = record.threadFrames as CarrierOpFrame[];
  assert.equal(space[0]!.author, a.who.pubkey, "the Space genesis is this key's");
  assert.equal(thread[0]!.author, record.threadRoot, "the Thread genesis is T's");
  assert.notEqual(record.threadRoot, a.who.pubkey);
  assert.equal(record.threadRoot, identityFromSeed("t", seed).pubkey);
  const grants = liveTreehouseDelegations("Treehouse.Thread", thread, record.threadReplica!).filter((d) => d.audience === a.who.pubkey);
  assert.equal(grants.length, 1);
  assert.deepEqual([...grants[0]!.ops].sort(), [...treehouseCommandDecoders("Treehouse.Thread").keys()].sort());
  assert.deepEqual(grants[0]!.roles, ["moderator"]);
  assert.equal(grants[0]!.parent_id, carrierDelegationsFromFrames([thread[0]!])[0]!.id);
  // Both logs judged whole: nothing quarantined; the Space lists the Thread.
  const s = observeTreehouse("Treehouse.Space", carrierOpsToSemanticOps(space, {}, treehouseCommandDecoders("Treehouse.Space")));
  const t = observeTreehouse("Treehouse.Thread", carrierOpsToSemanticOps(thread, {}, treehouseCommandDecoders("Treehouse.Thread")));
  assert.equal(s.quarantineReasons.size, 0);
  assert.equal(t.quarantineReasons.size, 0);
  assert.ok(JSON.stringify(s.state).includes(record.threadReplica!));
  // No form of T's seed in the record, and T's seed buffer handed in was copied, then the copy zeroed.
  const text = JSON.stringify(record);
  for (const form of [seed.toString("hex"), seed.toString("base64"), seed.toString("base64url"), createHash("sha256").update(seed).digest("hex")])
    assert.ok(!text.includes(form), "no secret form in the record");
  // Every relayed frame came from the record, dialed under this key's demo realm.
  assert.ok(a.slots.dials.every((d) => d.realm === demoTransportRealm(a.who.pubkey)));
  const g = a.local.group()!;
  assert.equal(g.space, record.spaceReplica);
  assert.deepEqual(g.routes.map((r) => r.product), ["Treehouse.Space", "Treehouse.Thread"]);
  // The pure author helper refuses nothing for a fresh key, and T differs each run.
  const twice = await authorDemoGroupFrames({ founder: a.who.signer, name: "x", spaceNonce: record.spaceNonce, threadNonce: record.threadNonce });
  assert.equal(twice.spaceReplica, record.spaceReplica, "the Space replica is fixed by the nonce and this key");
  assert.notEqual(twice.threadRoot, record.threadRoot);
});

test("read_only while relaying stops at thread_claimed and Continue finishes without a new claim", async () => {
  const a = await phone();
  a.slots.failNext = "read_only";
  let view = await a.port.start("Garden");
  assert.equal(view.step, "thread_claimed");
  assert.equal(view.refusal, "read_only");
  assert.equal(view.canCancel, false);
  const claims = a.relay.claimPosts;
  view = await a.port.resume();
  assert.equal(view.refusal, null);
  assert.equal(view.step, "group_saved");
  assert.equal(view.done, true);
  assert.equal(a.relay.claimPosts, claims, "no new claim");
  assert.equal(a.relay.claims.length, 2);
  for (const [replica, log] of a.slots.logs) {
    const want = replica === a.local.provision()!.spaceReplica ? a.local.provision()!.spaceFrames! : a.local.provision()!.threadFrames!;
    assert.deepEqual(new Set(log.map((f) => f.id)), new Set((want as CarrierOpFrame[]).map((f) => f.id)));
  }
});

test("log_full while relaying stops with its own line, not the read_only one", async () => {
  const a = await phone();
  a.slots.failNext = "log_full";
  const view = await a.port.start("Garden");
  assert.equal(view.step, "thread_claimed");
  assert.equal(view.refusal, "log_full");
  const line = startScreen(view, START_GROUP_COPY).refusal;
  assert.ok(line);
  assert.notEqual(line, startScreen({ ...view, refusal: "read_only" }, START_GROUP_COPY).refusal);
});

test("cancel is offered only before the Space claim", async () => {
  const a = await phone();
  a.relay.nextClaims.push(reply(503, { error: "full" }));
  let view = await a.port.start("Garden");
  assert.equal(view.step, "frames_saved");
  assert.equal(view.refusal, "full");
  assert.equal(view.canCancel, true, "the relay said plainly it claimed nothing");
  assert.ok(startScreen(view, START_GROUP_COPY).cancel);
  view = await a.port.cancel();
  assert.equal(view.step, null);
  assert.equal(a.local.provision(), null);
  // A Space claim with no plain answer (lost reply, or 503 unavailable, which the relay also gives for a committed
  // claim it could not sync) may be held by the relay: no Cancel, and the record binds this key (review round 1).
  for (const lost of [async () => Promise.reject(new Error("reply lost")), async () => reply(503, { error: "unavailable" })]) {
    const relay = fakeRelay();
    const inner = relay.fetch;
    let first = true;
    relay.fetch = async (url, init) => {
      if (url.endsWith(CLAIM_PATH) && first) {
        first = false;
        await inner(url, init); // the relay commits the claim
        return lost();
      }
      return inner(url, init);
    };
    const u = await phone({ relay });
    view = await u.port.start("Garden");
    assert.equal(view.step, "frames_saved");
    assert.ok(view.refusal === "unreachable" || view.refusal === "unavailable");
    assert.equal(view.canCancel, false);
    assert.equal(startBinds(u.local.provision()), true);
    assert.equal((await u.port.cancel()).step, "frames_saved", "cancel deletes nothing");
    // Continue re-claims the same genesis: the relay answers with the slot it already holds.
    view = await u.port.resume();
    assert.equal(view.step, "group_saved");
    assert.equal(relay.claims.length, 2);
  }
  // Past the Space claim: no Cancel, and a cancel call changes nothing.
  const b = await phone();
  b.slots.failNext = "unavailable";
  view = await b.port.start("Garden");
  assert.equal(view.step, "thread_claimed");
  assert.equal(view.canCancel, false);
  assert.equal(startScreen(view, START_GROUP_COPY).cancel, null);
  view = await b.port.cancel();
  assert.equal(view.step, "thread_claimed");
  assert.ok(b.local.provision());
  // Bad names and an existing Group refuse before anything is saved.
  const c = await phone();
  assert.equal((await c.port.start("   ")).refusal, "invalid_name");
  assert.equal((await c.port.start("x".repeat(61))).refusal, "invalid_name");
  await c.local.saveGroup({ localRealm: "mobile-device", space: "replica:treehouse:space:y", routes: [] });
  assert.equal((await c.port.start("Garden")).refusal, "group_exists");
  assert.equal(c.local.provision(), null);
  assert.equal(c.relay.claimPosts, 0);
});

/** node:sqlite in the adapter's shape. */
function sqliteDb(file: string) {
  const db = new DatabaseSync(file);
  type Bind = string | number | null;
  const conn = {
    async execAsync(source: string) {
      db.exec(source);
    },
    async runAsync(source: string, ...params: Bind[]) {
      return db.prepare(source).run(...params);
    },
    async getAllAsync<T>(source: string, ...params: Bind[]) {
      return db.prepare(source).all(...params) as T[];
    },
  };
  return {
    db,
    conn: {
      ...conn,
      async withExclusiveTransactionAsync(task: (txn: typeof conn) => Promise<void>) {
        db.exec("BEGIN");
        try {
          await task(conn);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
}

test("the start record round-trips through SQLite and loads with no ceremony entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "treehouse-start-"));
  try {
    const file = join(dir, "local.db");
    const first = sqliteDb(file);
    const local = await openSqliteLocalStore(first.conn);
    const a = await phone({ local });
    a.slots.failNext = "read_only";
    await a.port.start("Garden");
    const saved = local.provision()!;
    assert.equal(saved.step, "thread_claimed");
    first.db.close();

    const second = sqliteDb(file);
    const reopened = await openSqliteLocalStore(second.conn);
    assert.deepEqual(reopened.provision(), saved);
    assert.deepEqual(reopened.ceremonies(), [], "never listed as a ceremony");
    assert.equal(reopened.group(), null, "not the saved Group");
    // An older loader reads only group_config key 'group': the record sits under its own key.
    const keys = second.db.prepare("SELECT key FROM group_config ORDER BY key").all() as { key: string }[];
    assert.deepEqual(keys.map((k) => k.key), ["provision"]);
    // Resumed over the reopened store, by the same key, it finishes.
    const b = await phone({ local: reopened, who: a.who, relay: a.relay, slots: a.slots });
    assert.equal((await b.port.resume()).step, "group_saved");
    second.db.close();
    // A row that is not a start record fails the open, never loads as one.
    const third = sqliteDb(file);
    third.db.prepare("UPDATE group_config SET json = ? WHERE key = 'provision'").run(JSON.stringify({ step: 3 }));
    await assert.rejects(openSqliteLocalStore(third.conn), /unreadable start record/);
    third.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chooseView offers Start only with a start port; launchStage maps a record without a key to key_mismatch", async () => {
  // Release: no port, the explanation as before.
  const release = chooseView();
  assert.deepEqual(release.actions.map((a) => a.id), ["join"]);
  assert.ok(release.start.explanation.length > 0);
  const view = (step: StartGroupView["step"]): StartGroupView => ({ step, name: "", busy: false, refusal: null, retryInS: null, acceptedBeforeStop: null, canCancel: false, done: false });
  const offered = chooseView(view(null));
  assert.deepEqual(offered.actions.map((a) => a.id), ["start", "join"]);
  const resuming = chooseView(view("space_claimed"));
  assert.deepEqual(resuming.actions.map((a) => a.id), ["start"], "Join is hidden while a start record exists");

  const record = (step: string): ProvisionRecord => ({ step, founder: "k", origin: ORIGIN, name: "n", spaceNonce: "s", threadNonce: "t" });
  assert.equal(startBinds(null), false);
  assert.equal(startBinds(record("frames_saved")), false, "nothing claimed yet");
  assert.equal(startBinds(record("space_claimed")), true);
  assert.equal(launchStage({ custody: "none", ceremonyStep: null, groupSaved: false, startBound: true }), "key_mismatch", "never Create key");
  assert.equal(launchStage({ custody: "none", ceremonyStep: null, groupSaved: false, startBound: false }), "onboarding");
  assert.equal(launchStage({ custody: "available", ceremonyStep: "key_ready", groupSaved: false, startBound: true }), "onboarding", "the key is here: Continue");
  assert.equal(launchStage({ custody: "available", ceremonyStep: null, groupSaved: false, startBound: true, startOwnKey: false }), "key_mismatch");
  assert.equal(launchStage({ custody: "none", ceremonyStep: null, groupSaved: false }), "onboarding", "unset in release");
});

test("review round 1: another origin, a pull of ids only, a stale start under a saved Group, and a stable view", async () => {
  // A record started on one relay never continues against another.
  const a = await phone();
  a.relay.nextClaims.push(reply(503, { error: "full" }));
  await a.port.start("Garden");
  const elsewhere = createDemoStartGroup({
    origin: "http://localhost:4999",
    local: a.local,
    custody: MemoryKeyCustody.holding(a.who.signer),
    ownKey: { admission: { ensure: async () => ({ ok: true as const, realm: "r", budgetLeftBytes: 1, expiresInS: 1 }) } },
    hold: recordHold(),
    fetch: a.relay.fetch,
    connect: (o) => a.slots.connect(o),
  });
  const claims = a.relay.claimPosts;
  assert.equal((await elsewhere.resume()).refusal, "other_relay");
  assert.equal(a.relay.claimPosts, claims, "nothing claimed on the other relay");

  // A relay whose pull returns ids without the signed frames does not count as holding them.
  const b = await phone();
  const real = b.slots.connect.bind(b.slots);
  b.slots.connect = async (o) => {
    const client = await real(o);
    return { ...client, pull: async () => (await client.pull([])).map((f) => ({ id: (f as CarrierOpFrame).id })) };
  };
  const stopped = await b.port.start("Garden");
  assert.equal(stopped.step, "thread_claimed");
  assert.equal(stopped.refusal, "unavailable");

  // A pre-claim start left behind under a saved Group never claims or relays again.
  const c = await phone();
  c.relay.nextClaims.push(reply(503, { error: "full" }));
  await c.port.start("Garden");
  await c.local.saveGroup({ localRealm: "j-00", space: "replica:treehouse:space:z", routes: [] });
  const posts = c.relay.claimPosts;
  assert.equal((await c.port.resume()).refusal, "group_exists");
  assert.equal(c.relay.claimPosts, posts);

  // The view is one object until something changes (useSyncExternalStore's snapshot).
  const d = await phone();
  assert.equal(d.port.view(), d.port.view());
  const before = d.port.view();
  await d.port.start("Garden");
  assert.notEqual(d.port.view(), before);
  assert.equal(d.port.view(), d.port.view());

  // T's drawn seed buffer is wiped once it is copied.
  const drawn: Uint8Array[] = [];
  await authorDemoGroupFrames({
    founder: d.who.signer,
    name: "x",
    spaceNonce: randomBytes(32).toString("base64url"),
    threadNonce: randomBytes(32).toString("base64url"),
    random: (n) => {
      const out = Uint8Array.from(randomBytes(n));
      drawn.push(out);
      return out;
    },
  });
  assert.ok(drawn.length === 1 && drawn[0]!.every((byte) => byte === 0));
});

test("review round 2: a claim flag set by a lost reply survives a later plain refusal; read_only after accepted frames; the Start route", async () => {
  // Lost reply (the relay committed the claim), then on Continue the relay forgot the key and the re-admit is rate
  // limited: Cancel must stay away, because the first claim may still be held.
  const relay = fakeRelay();
  const inner = relay.fetch;
  let claimCalls = 0;
  relay.fetch = async (url, init) => {
    if (url.endsWith(CLAIM_PATH)) {
      claimCalls++;
      if (claimCalls === 1) {
        await inner(url, init);
        return Promise.reject(new Error("reply lost"));
      }
      if (claimCalls === 2) return reply(403, { error: "not_admitted" });
    }
    if (url.endsWith("/demo/admit") && claimCalls === 2) return reply(429, { error: "rate_limited" }, { "retry-after": "30" });
    return inner(url, init);
  };
  const a = await phone({ relay });
  let view = await a.port.start("Garden");
  assert.equal(view.refusal, "unreachable");
  view = await a.port.resume();
  assert.equal(view.refusal, "rate_limited");
  assert.equal(view.canCancel, false, "the earlier attempt's claim may be held");
  assert.equal(a.local.provision()!.spaceClaimSent, true);
  view = await a.port.resume();
  assert.equal(view.step, "group_saved");

  // read_only after the Space log was taken: the line counts what the relay took, never "took nothing".
  const b = await phone();
  const real = b.slots.connect.bind(b.slots);
  let dials = 0;
  b.slots.connect = async (o) => {
    const client = await real(o);
    if (++dials === 2) b.slots.failNext = "read_only";
    return client;
  };
  view = await b.port.start("Garden");
  assert.equal(view.refusal, "read_only");
  assert.equal(view.acceptedBeforeStop, (b.local.provision()!.spaceFrames as unknown[]).length);
  const line = startScreen(view, START_GROUP_COPY).refusal!;
  assert.match(line, /stopped taking more after 3 items/);
  assert.doesNotMatch(line, /took nothing/);

  // The Start route: the Group once the launch says so, a wait while the reconnect runs, home without a port.
  assert.equal(startRoute({ stage: "group", hasPort: false, finished: true }), "group");
  assert.equal(startRoute({ stage: "onboarding", hasPort: false, finished: true, settled: false }), "wait");
  assert.equal(startRoute({ stage: "onboarding", hasPort: false, finished: false }), "home");
  assert.equal(startRoute({ stage: "onboarding", hasPort: true, finished: false }), "screen");
});

test("review round 3: a 200 whose route fails its checks keeps the Space claim bound; the Start route after a reconnect that did not open the Group; Back", async () => {
  // The relay commits the claim, but its 200 names a route on another host: the phone refuses the route, and the
  // claim may be held, so Cancel stays away and a Continue re-claims the same Space.
  const relay = fakeRelay();
  const inner = relay.fetch;
  let first = true;
  relay.fetch = async (url, init) => {
    if (url.endsWith(CLAIM_PATH) && first) {
      first = false;
      const committed = await inner(url, init);
      const body = JSON.parse(await committed.text()) as Record<string, unknown>;
      return reply(200, { ...body, url: "wss://elsewhere.example/ws/slot/01" });
    }
    return inner(url, init);
  };
  const a = await phone({ relay });
  let view = await a.port.start("Garden");
  assert.equal(view.step, "frames_saved");
  assert.equal(view.refusal, "refused");
  assert.equal(view.canCancel, false, "the relay said yes: the claim may be held");
  assert.equal(startScreen(view, START_GROUP_COPY).cancel, null);
  assert.equal(startBinds(a.local.provision()), true);
  const space = a.local.provision()!.spaceReplica;
  assert.equal((await a.port.cancel()).step, "frames_saved", "cancel deletes nothing");
  view = await a.port.resume();
  assert.equal(view.step, "group_saved");
  assert.equal(a.local.provision()!.spaceReplica, space, "the same Space");
  assert.equal(relay.claims.length, 2);

  // A plain refusal (409 replica_claimed) still brings Cancel back.
  const b = await phone();
  b.relay.nextClaims.push(reply(409, { error: "replica_claimed" }));
  view = await b.port.start("Garden");
  assert.equal(view.refusal, "refused");
  assert.equal(view.canCancel, true);

  // After a finished run: wait while the reconnect runs; once it ended without the Group, a key problem stage goes
  // home (its card) and anything else stays on a failure page with Retry, error or not (the render right after a
  // Retry tap has no error and no loading yet, and must not drop the person on Choose).
  assert.equal(startRoute({ stage: "onboarding", hasPort: false, finished: true, settled: false }), "wait");
  assert.equal(startRoute({ stage: "key_unavailable", hasPort: false, finished: true, settled: true }), "home");
  assert.equal(startRoute({ stage: "key_mismatch", hasPort: false, finished: true, settled: true }), "home");
  assert.equal(startRoute({ stage: "onboarding", hasPort: false, finished: true, settled: true }), "failed");
  assert.equal(startRoute({ stage: "onboarding", hasPort: true, finished: true, settled: true }), "failed");
  assert.equal(startRoute({ stage: null, hasPort: false, finished: true, settled: true }), "failed");
  assert.equal(startRoute({ stage: "group", hasPort: false, finished: true, settled: true }), "group");

  // Back to Choose is always on the screen, before and after a saved step; disabled only while a call runs.
  const fresh0 = await phone();
  assert.deepEqual(startScreen(fresh0.port.view(), START_GROUP_COPY).back, { label: START_GROUP_COPY.back, disabled: false });
  assert.deepEqual(startScreen(view, START_GROUP_COPY).back, { label: START_GROUP_COPY.back, disabled: false });
  assert.equal(startScreen({ ...view, busy: true }, START_GROUP_COPY).back.disabled, true);
});

test("keeping a started group closes the replica file it opened, also when the frames are refused", async (t) => {
  const reported = t.mock.method(console, "error", () => undefined);
  const handles: NodeSqliteDb[] = [];
  const dir = mkdtempSync(join(tmpdir(), "treehouse-start-close-"));
  try {
    const local = await openMemoryLocalStore();
    const log: string[] = [];
    let busy = 0;
    let failRead = false;
    const schemaFailed = new Error("schema_failed");
    const deps = {
      local,
      clock: systemClock,
      openReplicaDb: async (name: string) => {
        const db = nodeSqliteDb(join(dir, name));
        handles.push(db);
        log.push("open");
        return {
          ...db,
          execAsync: async (sql: string) => (failRead ? Promise.reject(schemaFailed) : db.execAsync(sql)),
          closeAsync: async () => {
            await new Promise((r) => setTimeout(r, 5));
            if (busy-- > 0) {
              log.push("busy");
              throw new Error("database is locked");
            }
            db.close();
            log.push("close");
          },
        };
      },
    };
    const key = Buffer.alloc(32, 7).toString("base64");
    await holdInReplicaStore(deps)(key, []);
    assert.deepEqual(log, ["open", "close"]);
    log.length = 0;
    const foreign = { replica: "replica:other:x", product: "Treehouse.Space", frames: [] } as never;
    await assert.rejects(holdInReplicaStore(deps)(key, [foreign]), /not_treehouse_history/);
    assert.deepEqual(log, ["open", "close"]);
    log.length = 0;
    busy = 1;
    await holdInReplicaStore(deps)(key, []);
    assert.deepEqual(log, ["open", "busy", "close"], "a busy file is closed on the second try");
    log.length = 0;
    busy = 2;
    await holdInReplicaStore(deps)(key, []);
    assert.deepEqual(log, ["open", "busy", "busy"], "one that stays busy does not undo a kept Group");
    assert.equal(reported.mock.callCount(), 1, "and is reported once");
    log.length = 0;
    failRead = true;
    await assert.rejects(holdInReplicaStore(deps)(key, []), (error) => error === schemaFailed);
    assert.deepEqual(log, ["open", "close"], "also when the store never opened");
    log.length = 0;
    busy = 2;
    await assert.rejects(holdInReplicaStore(deps)(key, []), (error) => error === schemaFailed, "a failed close never replaces the first error");
    assert.deepEqual(log, ["open", "busy", "busy"]);
    assert.equal(reported.mock.callCount(), 2);
  } finally {
    for (const db of handles) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review round 4: a start with sync paused opens a whole Group with no pull; revisiting Trust never demotes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "treehouse-start-hold-"));
  const handles: NodeSqliteDb[] = [];
  try {
    const me = createIdentityFromSeedHex("mobile-device", randomBytes(32).toString("hex"), "keychain");
    const who = { realm: me.realm, pubkey: me.publicKeyBase64, signer: me.signer } as unknown as TestIdentity;
    const local = await openMemoryLocalStore();
    await local.setSetting("syncEnabled", false);
    const deps = {
      local,
      clock: systemClock,
      openReplicaDb: async (name: string) => {
        const db = nodeSqliteDb(join(dir, name));
        handles.push(db);
        return db;
      },
      readLegacyProfiles: async () => null,
    };
    const a = await phone({ local, who, hold: holdInReplicaStore(deps) });
    // A joiner record as the Trust card leaves it, dropped by the start.
    await local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "key_ready", recipient: me.publicKeyBase64 });
    const view = await a.port.start("Garden");
    assert.equal(view.done, true, JSON.stringify(view));
    const record = local.provision()!;
    const dials = a.slots.dials.length;

    // The Group opens whole from this phone's replica store: no sync, no pull.
    const app = await openSavedGroup(deps, me, local.group()!);
    try {
      const m = app.session.read();
      assert.equal(m.history.ok, true);
      assert.equal(m.group?.name, "Garden");
      assert.ok(m.threads.threads.some((t) => t.replica === record.threadReplica && t.held), "the first Thread is held");
      assert.equal(m.abilities.replicas[record.threadReplica!]?.post?.allowed, true, "can post");
      assert.equal(m.abilities.replicas[record.spaceReplica!]?.issue_invitation?.allowed, true, "can invite");
      assert.equal(a.slots.dials.length, dials, "nothing dialed");
    } finally {
      await app.close();
    }

    // Trust revisited: Create key on a phone whose start is done never writes a joiner record over the Group.
    const ceremony = createJoinerCeremony({
      custody: { status: async () => "available", publicKey: async () => me.publicKeyBase64, create: async () => assert.fail("no new key"), sign: async (b) => me.signer.sign(b) },
      local,
      now: () => 0,
      openGroup: async () => assert.fail("no ceremony opens this Group"),
      groupSession: () => null,
      closeGroup: async () => assert.fail("no discard"),
      freshStoreEpoch: async () => assert.fail("no discard"),
      unsentCount: () => 0,
      heldPhase: () => null,
    });
    await ceremony.resume();
    assert.deepEqual(await ceremony.createKey(), { ok: false, reason: "key_exists" });
    assert.equal(local.ceremony(JOINER_CEREMONY_ID), null, "no unfinished ceremony over the started Group");
    assert.deepEqual(await ceremony.joinRequest(), { ok: false, reason: "not_open" });
    assert.equal(local.ceremony(JOINER_CEREMONY_ID), null);
    assert.equal(
      launchStage({
        custody: "available",
        ceremonyStep: local.ceremony(JOINER_CEREMONY_ID)?.step ?? null,
        groupSaved: local.group() !== null,
        startBound: startBinds(local.provision()),
        startOwnKey: true,
      }),
      "group",
    );
  } finally {
    for (const db of handles) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review round 4: a replica store that cannot keep the frames stops the start before the Group is saved, and Continue finishes it", async () => {
  let fail = true;
  const kept = recordHold();
  const hold: HoldStarted = async (...args) => {
    if (fail) throw new Error("disk full");
    await kept(...args);
  };
  const a = await phone({ hold });
  let view = await a.port.start("Garden");
  assert.equal(view.step, "on_relay");
  assert.equal(view.refusal, "storage_failed");
  assert.equal(view.done, false);
  assert.equal(a.local.group(), null, "no Group without its frames");
  assert.doesNotMatch(startScreen(view, START_GROUP_COPY).refusal!, /relay/, "a phone storage failure never blames the relay");
  fail = false;
  view = await a.port.resume();
  assert.equal(view.done, true);
  const record = a.local.provision()!;
  assert.deepEqual(
    kept.calls[0]![1].map((l) => [l.replica, l.product, l.frames.length]),
    [
      [record.spaceReplica, "Treehouse.Space", (record.spaceFrames as unknown[]).length],
      [record.threadReplica, "Treehouse.Thread", (record.threadFrames as unknown[]).length],
    ],
  );
});
