import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { authorTreehouseCommand } from "@treetopdevs/lattice-client";
import { freshStoreEpoch, openSavedGroup, replicaStoreName } from "../../src/native/app_session";
import type { AppSession, AppSessionDeps } from "../../src/native/app_session";
import { keychainCustody } from "../../src/native/keychain_custody";
import { SqliteReplicaStore } from "../../src/native/sqlite_replica_store";
import { createJoinerCeremony } from "../../src/session/ceremony/joiner_saga";
import type { SavedGroup } from "../../src/local/local_store";
import type { JoinerView } from "../../src/session/ceremony/joiner_saga";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { JOIN_CONFIRM_DISCARD_GROUP_ACTION, JOIN_DISCARD_GROUP_ACTION, joinScreen, runDiscardAction } from "../../src/ui/join_view";
import type { DiscardActionPorts, DiscardPhase } from "../../src/ui/join_view";
import { ceremonyRefusalCopy, joinFlow } from "../../src/ui/strings";
import {
  drive,
  faultyKeys,
  faultyLocal,
  FaultPlan,
  launchAdmin,
  pause,
  PhoneDisks,
  poolIdentity,
  poolRealm,
  slotSeed,
  startCeremonyEnv,
} from "../support/ceremony_harness";
import type { AdminPhone, CeremonyEnv, FaultMode, JoinerPhone } from "../support/ceremony_harness";
import { heads } from "../support/group_fixture";
import { nodeSqliteDb } from "../support/node_sqlite";

// Rows 666, 635 and 661: a joiner who was never admitted can leave the saved Group and join another in an empty
// replica store, with the same device key. The saga runs over the app's own openSavedGroup on node:sqlite files,
// so the store epoch is real, against two local BEAM relays (one per Group). References: the saved records, the
// database files and the key store; a crash is a FaultPlan at a named durable write.

let a: CeremonyEnv;
let b: CeremonyEnv;
let adminA: AdminPhone;
let adminB: AdminPhone;
const roots: string[] = [];

before(async () => {
  a = await startCeremonyEnv();
  b = await startCeremonyEnv();
  adminA = await launchAdmin(a, new PhoneDisks());
  adminB = await launchAdmin(b, new PhoneDisks());
});
after(async () => {
  await adminA?.close();
  await adminB?.close();
  await a?.stop();
  await b?.stop();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** One phone: its key store and LocalStore disks, and a directory holding its replica database files. */
class Phone {
  readonly disks = new PhoneDisks();
  readonly dir: string;
  constructor(readonly seed: Uint8Array) {
    this.dir = mkdtempSync(join(tmpdir(), "treehouse-join-discard-"));
    roots.push(this.dir);
  }
}

interface Launched extends JoinerPhone {
  deps: AppSessionDeps;
  /** Replica files open now. */
  files: Set<string>;
}

/** A relay nothing listens on: every socket the session dials goes there. */
const Down = class extends WebSocket {
  constructor(_url: string | URL) {
    super("ws://127.0.0.1:9/down");
  }
} as unknown as typeof globalThis.WebSocket;

async function launch(phone: Phone, fault = new FaultPlan(), opts: { relayDown?: boolean; failOpen?: boolean; failClose?: string; beforeFresh?: () => Promise<void> } = {}): Promise<Launched> {
  const custody = keychainCustody(faultyKeys(phone.disks.keys, fault), { random: () => Uint8Array.from(phone.seed) });
  const local = faultyLocal(phone.disks.local, fault);
  const files = new Set<string>();
  const deps: AppSessionDeps = {
    local,
    clock: { now: () => Date.now() },
    async openReplicaDb(name) {
      const db = nodeSqliteDb(join(phone.dir, name));
      files.add(name);
      return {
        ...db,
        runAsync: async (sql, ...params) => {
          fault.check();
          return db.runAsync(sql, ...params);
        },
        closeAsync: async () => {
          if (opts.failClose === name) {
            opts.failClose = "";
            throw new Error("database is locked");
          }
          db.close();
          files.delete(name);
        },
      };
    },
    readLegacyProfiles: async () => null,
    link: { pollMs: 0, ...(opts.relayDown ? { webSocket: Down } : {}) },
  };
  let app: AppSession | null = null;
  let opening: Promise<unknown> = Promise.resolve();
  const opens = async (group: SavedGroup) => {
    // One open that fails, as a store interrupted while opening does.
    if (opts.failOpen) {
      opts.failOpen = false;
      throw new Error("replica_store_open_interrupted");
    }
    const identity = custody.identity(group.localRealm);
    if (!identity) throw new Error("identity_unavailable");
    if (app) await app.close();
    app = await openSavedGroup(deps, identity, group);
    return app.session;
  };
  const ceremony = createJoinerCeremony({
    custody,
    local,
    now: () => Date.now(),
    openGroup(group) {
      const open = opens(group);
      opening = open.catch(() => undefined);
      return open;
    },
    groupSession: () => app?.session ?? null,
    async closeGroup() {
      await app?.close();
      app = null;
    },
    async freshStoreEpoch(publicKey) {
      await opts.beforeFresh?.();
      return freshStoreEpoch(deps, publicKey);
    },
    unsentCount: () => app?.unsentCount() ?? 0,
    heldPhase: () => app?.heldPhase() ?? null,
  });
  await ceremony.resume();
  return {
    ceremony,
    local,
    fault,
    deps,
    files,
    async close() {
      await ceremony.close().catch(() => undefined);
      await opening;
      await (app as AppSession | null)?.close().catch(() => undefined);
    },
  };
}

/** The admin scans the request, puts the invitation on its relay and hands out the offer. */
async function offerFrom(admin: AdminPhone, request: string, realm: string): Promise<string> {
  const scanned = await admin.ceremony.scanRequest(request, { joinerRealm: realm });
  assert.ok(scanned.ok, "scanned");
  const recipient = scanned.value.recipient;
  assert.ok((await admin.ceremony.createInvitation(recipient)).ok);
  for (let i = 0; i < 100; i++) {
    const waited = await admin.ceremony.waitOnRelay(recipient);
    if (waited.ok && waited.value) break;
    await pause(100);
  }
  const offer = await admin.ceremony.offer(recipient);
  assert.ok(offer.ok, "offer handed out");
  return offer.value;
}

async function requestOf(joiner: JoinerPhone): Promise<string> {
  await joiner.ceremony.createKey();
  const request = await joiner.ceremony.joinRequest();
  assert.ok(request.ok);
  return request.value;
}

async function toAcceptanceShown(joiner: JoinerPhone, offer: string): Promise<string> {
  assert.ok((await joiner.ceremony.reviewOffer(offer)).ok, "offer reviewed");
  assert.ok((await joiner.ceremony.confirmOffer()).ok, "confirmed");
  const verified = await joiner.ceremony.verify();
  assert.ok(verified.ok, `verify: ${verified.ok ? "" : verified.reason}`);
  const acceptance = await joiner.ceremony.acceptance();
  assert.ok(acceptance.ok, "acceptance");
  return acceptance.value;
}

/** A pooled joiner of both relays, at acceptance_shown for Group A, holding Group B's offer too. */
async function wrongGroup() {
  const slot = a.takeSlot();
  const phone = new Phone(slotSeed(slot));
  const joiner = await launch(phone);
  const request = await requestOf(joiner);
  const offerA = await offerFrom(adminA, request, poolRealm(slot));
  const offerB = await offerFrom(adminB, request, poolRealm(slot));
  await toAcceptanceShown(joiner, offerA);
  return { slot, phone, joiner, offerA, offerB, key: poolIdentity(slot).pubkey };
}

/** Every row one store file holds. */
async function dump(phone: Phone, key: string, epoch: number): Promise<string> {
  const db = nodeSqliteDb(join(phone.dir, replicaStoreName(key, epoch)));
  try {
    const replicas = await db.getAllAsync("SELECT replica, product FROM replica ORDER BY rowid");
    const frames = await db.getAllAsync("SELECT replica, id, seq, json, authored, acked, first_seen_ms FROM frame ORDER BY replica, seq");
    const meta = await db.getAllAsync("SELECT key, value FROM meta ORDER BY key");
    return JSON.stringify({ replicas, frames, meta });
  } finally {
    db.close();
  }
}

/** The replica names one store file holds. */
async function held(phone: Phone, key: string, epoch: number): Promise<string[]> {
  const db = nodeSqliteDb(join(phone.dir, replicaStoreName(key, epoch)));
  try {
    return (await db.getAllAsync<{ replica: string }>("SELECT replica FROM replica ORDER BY rowid")).map((r) => r.replica);
  } finally {
    db.close();
  }
}

const epochOf = (joiner: JoinerPhone, key: string) => joiner.local.setting("replicaStoreEpochs")[key] ?? 0;

/** Group, record and epoch: what a refused discard leaves unchanged. */
const saved = (joiner: JoinerPhone, key: string) =>
  JSON.stringify([joiner.local.group(), joiner.local.ceremony(JOINER_CEREMONY_ID), epochOf(joiner, key)]);

async function refusesDiscard(joiner: JoinerPhone, key: string) {
  const before = saved(joiner, key);
  assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "not_open" });
  assert.equal(saved(joiner, key), before, "group, record and epoch unchanged");
}

test("a joiner of the wrong Group leaves it and joins another with the same key; the old store is kept", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  let joiner: Launched = w.joiner;
  try {
    assert.equal(joiner.ceremony.state().canDiscard, true);
    const oldRows = await held(w.phone, w.key, 0);
    assert.ok(oldRows.includes(a.group.space.replica));
    assert.deepEqual(await joiner.ceremony.reviewOffer(w.offerB), { ok: false, reason: "not_open" }, "the live invitation holds the phone");
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
    assert.deepEqual(joiner.local.ceremony(JOINER_CEREMONY_ID), { side: "joiner", step: "request_shown", recipient: w.key });
    assert.equal(joiner.local.group(), null);
    assert.equal(joiner.ceremony.session(), null);
    assert.deepEqual([...joiner.files], [], "leaving closed the old store itself");
    await joiner.close();
    // Taken after the discard, whose own sync may have added frames.
    const left = await dump(w.phone, w.key, 0);

    joiner = await launch(w.phone);
    assert.equal(joiner.ceremony.state().step, "request_shown");
    assert.equal(joiner.ceremony.state().publicKey, w.key, "the same key");
    assert.equal(await w.phone.disks.seedCount(), 1);
    await toAcceptanceShown(joiner, w.offerB);
    assert.equal(joiner.ceremony.session()!.read().history.ok, true);
    assert.equal(joiner.local.group()?.space, b.group.space.replica);
    assert.deepEqual(await held(w.phone, w.key, 0), oldRows, "the old store still holds the first Space");
    assert.equal(await dump(w.phone, w.key, 0), left, "no row of the old store changed");
    assert.ok(!(await held(w.phone, w.key, 1)).includes(a.group.space.replica));
  } finally {
    await joiner.close();
  }
});

test("leaving a Group whose file cannot close stays unfinished, and the next press closes it", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  await w.joiner.close();
  const opts = { failClose: "" };
  const joiner = await launch(w.phone, undefined, opts);
  try {
    opts.failClose = replicaStoreName(w.key, 0);
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "storage_failed" });
    assert.notEqual(joiner.local.group(), null, "nothing of the Group is dropped yet");
    assert.equal(epochOf(joiner, w.key), 0, "nor is the store pointer moved");
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.discardTo, 1, "the discard is pending");
    assert.equal(joiner.ceremony.state().canDiscard, true);
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
    assert.deepEqual([...joiner.files], []);
    assert.equal(epochOf(joiner, w.key), 1);
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.discardTo, undefined);
    assert.equal(joiner.local.group(), null);
  } finally {
    await joiner.close();
  }
});

test("a reconnect while leaving waits for the fresh store saves nothing", { timeout: 120_000 }, async () => {
  let reached!: () => void;
  const probing = new Promise<void>((r) => (reached = r));
  let go!: () => void;
  const probe = new Promise<void>((r) => (go = r));
  const phone = new Phone(new Uint8Array(randomBytes(32)));
  const joiner = await launch(phone, undefined, { beforeFresh: () => (reached(), probe) });
  try {
    const request = await requestOf(joiner);
    const scanned = await adminA.ceremony.scanRequest(request);
    assert.ok(scanned.ok);
    assert.ok((await joiner.ceremony.reviewOffer(await offerFrom(adminA, request, scanned.value.joinerRealm))).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    const key = joiner.ceremony.state().publicKey!;
    const before = saved(joiner, key);
    const leaving = joiner.ceremony.discardGroup();
    await probing;
    // The lease ended: the session, and what it held about this key, is no longer there to ask.
    void joiner.ceremony.close();
    go();
    assert.deepEqual(await leaving, { ok: false, reason: "not_open" });
    assert.equal(saved(joiner, key), before);
  } finally {
    await joiner.close();
  }
});

test("a key the relay refuses can still leave the saved Group", { timeout: 120_000 }, async () => {
  const phone = new Phone(new Uint8Array(randomBytes(32)));
  const joiner = await launch(phone);
  try {
    const request = await requestOf(joiner);
    const scanned = await adminA.ceremony.scanRequest(request);
    assert.ok(scanned.ok);
    const offer = await offerFrom(adminA, request, scanned.value.joinerRealm);
    assert.ok((await joiner.ceremony.reviewOffer(offer)).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    assert.deepEqual(await joiner.ceremony.verify(), { ok: false, reason: "relay_refused" });
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.step, "routes_saved");
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
    assert.equal(joiner.local.group(), null);
    assert.equal(joiner.ceremony.state().refusal, null);
  } finally {
    await joiner.close();
  }
});

// The four writes of a discard, by harness tag, and whether a crash there leaves the old Group.
const CRASHES: [tag: string, mode: FaultMode, old: boolean][] = [
  ["discarding", "before", true],
  ["discarding", "after", false],
  ["epoch", "before", false],
  ["epoch", "after", false],
  ["group", "before", false],
  ["group", "after", false],
  ["request_shown", "before", false],
  ["request_shown", "after", false],
];

for (const [tag, mode, old] of CRASHES)
  test(`a crash ${mode} the ${tag} write relaunches to ${old ? "the old Group" : "the finished discard"}`, { timeout: 120_000 }, async () => {
    const w = await wrongGroup();
    await w.joiner.close();
    const fault = new FaultPlan({ tag, mode });
    let joiner = await launch(w.phone, fault);
    try {
      assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "storage_failed" });
      assert.ok(fault.tripped, "the crash happened at that write");
      await joiner.close();

      joiner = await launch(w.phone);
      const record = joiner.local.ceremony(JOINER_CEREMONY_ID)!;
      if (old) {
        assert.equal(record.step, "acceptance_shown");
        assert.equal(record.discardTo, undefined);
        assert.equal(joiner.local.group()?.space, a.group.space.replica);
        assert.equal(epochOf(joiner, w.key), 0);
        assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
        await joiner.close();
        joiner = await launch(w.phone);
      } else {
        assert.deepEqual(record, { side: "joiner", step: "request_shown", recipient: w.key });
        assert.equal(joiner.local.group(), null);
        assert.equal(epochOf(joiner, w.key), 1);
        assert.equal(joiner.ceremony.session(), null);
      }
      const reviewed = await joiner.ceremony.reviewOffer(w.offerB);
      assert.ok(reviewed.ok, `the second offer reviews: ${reviewed.ok ? "" : reviewed.reason}`);
      assert.ok((await joiner.ceremony.confirmOffer()).ok);
      const spaces = (await held(w.phone, w.key, 1)).filter((r) => r.startsWith("replica:treehouse:space:"));
      assert.deepEqual(spaces, [b.group.space.replica], "never a second Space");
    } finally {
      await joiner.close();
    }
  });

test("a press whose write fails leaves the discard pending, and the next press finishes it", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  const { joiner } = w;
  try {
    const setSetting = joiner.local.setSetting;
    joiner.local.setSetting = async () => {
      throw new Error("disk");
    };
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "storage_failed" });
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.discardTo, 1);
    assert.equal(joiner.ceremony.state().canDiscard, true);
    joiner.local.setSetting = setSetting;
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
    assert.equal(epochOf(joiner, w.key), 1, "the saved epoch is reused");
    assert.equal(joiner.local.group(), null);
  } finally {
    await joiner.close();
  }
});

test("a relaunch whose write fails opens nothing and stays pending", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  await w.joiner.close();
  let joiner = await launch(w.phone, new FaultPlan({ tag: "epoch", mode: "before" }));
  try {
    assert.equal((await joiner.ceremony.discardGroup()).ok, false);
    await joiner.close();
    // A relaunch whose epoch write fails once.
    joiner = await launch(w.phone, new FaultPlan({ tag: "epoch", mode: "before" }));
    assert.equal(joiner.ceremony.state().refusal, "storage_failed");
    assert.equal(joiner.ceremony.session(), null);
    assert.equal(joiner.ceremony.state().canDiscard, true);
    assert.deepEqual(await joiner.ceremony.reviewOffer(w.offerB), { ok: false, reason: "not_open" });
    assert.deepEqual(await joiner.ceremony.confirmOffer(), { ok: false, reason: "not_open" });
    assert.deepEqual(await joiner.ceremony.verify(), { ok: false, reason: "not_open" });
    assert.deepEqual(await joiner.ceremony.checkAdmitted(), { ok: false, reason: "not_open" });
    await joiner.close();
    joiner = await launch(w.phone);
    assert.equal(joiner.ceremony.state().step, "request_shown");
    assert.equal(epochOf(joiner, w.key), 1, "the saved epoch is reused");
  } finally {
    await joiner.close();
  }
});

test("a store already holding a replica at the next epoch is skipped", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  try {
    const dirty = new SqliteReplicaStore(async () => nodeSqliteDb(join(w.phone.dir, replicaStoreName(w.key, 1))));
    await dirty.open();
    await dirty.adopt(a.group.space.replica, "Treehouse.Space");
    assert.ok((await w.joiner.ceremony.discardGroup()).ok);
    assert.equal(epochOf(w.joiner, w.key), 2);
    assert.deepEqual(await held(w.phone, w.key, 2), []);
  } finally {
    await w.joiner.close();
  }
});

test("an admitted phone that never saw it can leave, and the same first offer brings it back", { timeout: 180_000 }, async () => {
  const slot = a.takeSlot();
  const phone = new Phone(slotSeed(slot));
  const key = poolIdentity(slot).pubkey;
  let joiner = await launch(phone);
  try {
    const offer = await offerFrom(adminA, await requestOf(joiner), poolRealm(slot));
    const acceptance = await toAcceptanceShown(joiner, offer);
    await joiner.close();
    assert.ok((await adminA.ceremony.scanAcceptance(acceptance)).ok);
    assert.ok((await adminA.ceremony.admit(key)).ok);
    for (let i = 0; i < 100; i++) {
      const waited = await adminA.ceremony.waitAdmissionOnRelay(key);
      if (waited.ok && waited.value) break;
      await pause(100);
    }
    joiner = await launch(phone, new FaultPlan(), { relayDown: true });
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: true, value: null });
    await joiner.close();

    joiner = await launch(phone);
    await toAcceptanceShown(joiner, offer);
    let admitted = false;
    for (let i = 0; i < 100 && !admitted; i++) {
      const checked = await joiner.ceremony.checkAdmitted();
      admitted = checked.ok && checked.value;
      if (!admitted) await pause(100);
    }
    assert.ok(admitted, "admitted with the first offer");
    assert.ok((await joiner.ceremony.finish()).ok);
    assert.equal(joiner.local.group()?.space, a.group.space.replica);
  } finally {
    await joiner.close();
  }
});

test("held frames that show this key a member refuse the discard", { timeout: 180_000 }, async () => {
  const w = await wrongGroup();
  try {
    const acceptance = w.joiner.ceremony.state().acceptance!;
    assert.ok((await adminA.ceremony.scanAcceptance(acceptance)).ok);
    assert.ok((await adminA.ceremony.admit(w.key)).ok);
    for (let i = 0; i < 100; i++) {
      const waited = await adminA.ceremony.waitAdmissionOnRelay(w.key);
      if (waited.ok && waited.value) break;
      await pause(100);
    }
    assert.equal(w.joiner.ceremony.state().step, "acceptance_shown");
    await refusesDiscard(w.joiner, w.key);
  } finally {
    await w.joiner.close();
  }
});

/** The admin admits the shown acceptance; the admission is on its relay when this returns. */
async function admitOnRelay(joiner: JoinerPhone, key: string) {
  assert.ok((await adminA.ceremony.scanAcceptance(joiner.ceremony.state().acceptance!)).ok);
  assert.ok((await adminA.ceremony.admit(key)).ok);
  for (let i = 0; i < 100; i++) {
    const waited = await adminA.ceremony.waitAdmissionOnRelay(key);
    if (waited.ok && waited.value) return;
    await pause(100);
  }
  assert.fail("the admission never reached the relay");
}

test("an admission that arrives while the fresh store is opened refuses the discard", { timeout: 180_000 }, async () => {
  const w = await wrongGroup();
  await w.joiner.close();
  let arrived = false;
  const opts = {
    async beforeFresh() {
      await admitOnRelay(joiner, w.key);
      assert.ok((await joiner.ceremony.session()!.syncNow()).ok);
      arrived = true;
    },
  };
  const joiner: Launched = await launch(w.phone, new FaultPlan(), opts);
  try {
    await refusesDiscard(joiner, w.key);
    assert.ok(arrived, "after the check that follows the pull");
    assert.equal(joiner.ceremony.state().canDiscard, false);
  } finally {
    await joiner.close();
  }
});

test("the leave button goes away when the feed delivers the admission, with no step run", { timeout: 180_000 }, async () => {
  const w = await wrongGroup();
  try {
    assert.equal(w.joiner.ceremony.state().canDiscard, true);
    await admitOnRelay(w.joiner, w.key);
    assert.ok((await w.joiner.ceremony.session()!.syncNow()).ok);
    assert.equal(w.joiner.ceremony.state().step, "acceptance_shown");
    assert.equal(w.joiner.ceremony.state().canDiscard, false);
  } finally {
    await w.joiner.close();
  }
});

for (const seen of [false, true])
  test(`a discard with sync paused never turns it on: ${seen ? "a held admission refuses it" : "one this phone never saw does not"}`, { timeout: 180_000 }, async () => {
    const w = await wrongGroup();
    try {
      const session = w.joiner.ceremony.session()!;
      // Paused first when it must stay unseen: a live feed delivers it by itself.
      if (!seen) assert.ok((await session.goOffline()).ok);
      await admitOnRelay(w.joiner, w.key);
      if (seen) {
        assert.ok((await session.syncNow()).ok);
        assert.ok((await session.goOffline()).ok);
      }
      let dials = 0;
      const goOnline = session.goOnline;
      session.goOnline = () => (dials++, goOnline());
      if (seen) await refusesDiscard(w.joiner, w.key);
      else assert.deepEqual(await w.joiner.ceremony.discardGroup(), { ok: true, value: null });
      assert.equal(dials, 0);
      assert.equal(w.joiner.local.setting("syncEnabled"), false);
    } finally {
      await w.joiner.close();
    }
  });

for (const invitedAgain of [false, true])
  test(`a key admitted and removed before this phone saw either refuses the discard${invitedAgain ? ", also once invited again" : ""}`, { timeout: 240_000 }, async () => {
    const w = await wrongGroup();
    try {
      assert.ok((await adminA.ceremony.scanAcceptance(w.joiner.ceremony.state().acceptance!)).ok);
      assert.ok((await adminA.ceremony.admit(w.key)).ok);
      assert.ok((await adminA.session.removeMember(w.key)).ok);
      assert.ok((await adminA.session.syncNow()).ok);
      if (invitedAgain) await offerFrom(adminA, await requestOf(w.joiner), poolRealm(w.slot));
      assert.equal(w.joiner.ceremony.state().step, "acceptance_shown", "this phone saved neither");
      assert.equal(w.joiner.local.ceremony(JOINER_CEREMONY_ID)?.wasMember, undefined);
      await refusesDiscard(w.joiner, w.key);
      assert.equal(w.joiner.ceremony.state().canDiscard, false, "nor offered again");
    } finally {
      await w.joiner.close();
    }
  });

test("held frames that show this key a member refuse the discard when a Thread row is unreadable", { timeout: 180_000 }, async () => {
  const w = await wrongGroup();
  let joiner: Launched = w.joiner;
  try {
    assert.ok((await adminA.ceremony.scanAcceptance(joiner.ceremony.state().acceptance!)).ok);
    assert.ok((await adminA.ceremony.admit(w.key)).ok);
    for (let i = 0; i < 100; i++) {
      const waited = await adminA.ceremony.waitAdmissionOnRelay(w.key);
      if (waited.ok && waited.value) break;
      await pause(100);
    }
    assert.ok((await joiner.ceremony.session()!.syncNow()).ok);
    assert.equal(joiner.ceremony.session()!.read().status.phase, "member");
    assert.equal(joiner.ceremony.state().step, "acceptance_shown");
    await joiner.close();
    const raw = nodeSqliteDb(join(w.phone.dir, replicaStoreName(w.key, 0)));
    await raw.runAsync("UPDATE frame SET json = '{' WHERE replica = ?", a.group.thread.replica);
    raw.close();
    joiner = await launch(w.phone, new FaultPlan(), { relayDown: true });
    assert.equal(joiner.ceremony.session()!.read().status.phase, "history_invalid");
    assert.equal(joiner.ceremony.state().canDiscard, false);
    await refusesDiscard(joiner, w.key);
  } finally {
    await joiner.close();
  }
});

test("a saved Group that fails to open refuses the discard, and the next press reads it", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  await w.joiner.close();
  await queueUnsent(w.phone, w.slot);
  // The relaunch's open fails, and then the first press's.
  const opts = { relayDown: true, failOpen: true };
  const joiner = await launch(w.phone, new FaultPlan(), opts);
  try {
    assert.equal(joiner.ceremony.session(), null);
    opts.failOpen = true;
    const before = saved(joiner, w.key);
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "storage_failed" });
    assert.equal(saved(joiner, w.key), before, "group, record and epoch unchanged");
    await refusesDiscard(joiner, w.key);
    assert.equal(joiner.ceremony.state().discardBlocked, true);
  } finally {
    await joiner.close();
  }
});

test("while a discard is unfinished, an offer under review is neither confirmed nor replaced", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  const { joiner } = w;
  try {
    // Back before the acceptance, where only the discard's own guard refuses the same Group's offer.
    const { acceptance: _dropped, ...record } = joiner.local.ceremony(JOINER_CEREMONY_ID)!;
    await joiner.local.saveCeremony(JOINER_CEREMONY_ID, { ...record, step: "invitation_verified" });
    assert.ok((await joiner.ceremony.reviewOffer(w.offerA)).ok, "under review");
    joiner.local.setSetting = async () => {
      throw new Error("disk");
    };
    assert.deepEqual(await joiner.ceremony.discardGroup(), { ok: false, reason: "storage_failed" });
    const pending = saved(joiner, w.key);
    assert.deepEqual(await joiner.ceremony.confirmOffer(), { ok: false, reason: "not_open" });
    assert.equal(saved(joiner, w.key), pending, "the record is not rewritten");
    assert.deepEqual(await joiner.ceremony.reviewOffer(w.offerA), { ok: false, reason: "not_open" });
  } finally {
    await joiner.close();
  }
});

test("a key that does not match the held history is not offered the discard", { timeout: 120_000 }, async () => {
  const w = await wrongGroup();
  await w.joiner.close();
  // An unsent entry authored by another key: identity_mismatch, judged before the unsent count.
  await queueUnsent(w.phone, w.slot, poolIdentity(a.takeSlot()).signer);
  const joiner = await launch(w.phone, new FaultPlan(), { relayDown: true });
  try {
    await refusesDiscard(joiner, w.key);
    assert.equal(joiner.ceremony.state().discardBlocked, false);
    assert.deepEqual(await joiner.ceremony.checkAdmitted(), { ok: false, reason: "identity_mismatch" });
    assert.equal(joiner.ceremony.state().canDiscard, false);
  } finally {
    await joiner.close();
  }
});

test("an admitted or ready record, and a removed member with a replacement offer, are never discarded", { timeout: 240_000 }, async () => {
  const slot = a.takeSlot();
  const phone = new Phone(slotSeed(slot));
  const key = poolIdentity(slot).pubkey;
  let joiner = await launch(phone, new FaultPlan({ tag: "ready", mode: "before" }));
  try {
    assert.equal(await drive({ joiner, admin: adminA, slot, artifacts: {} }), "crashed");
    await joiner.close();
    joiner = await launch(phone);
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.step, "admitted");
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.wasMember, true);
    assert.equal(joiner.ceremony.state().canDiscard, false);
    await refusesDiscard(joiner, key);
    assert.ok((await joiner.ceremony.finish()).ok);
    assert.equal(joiner.ceremony.state().canDiscard, false);
    await refusesDiscard(joiner, key);

    // Back to admitted (a finished joiner pastes no offer), then removed, then a new invitation for this Group.
    await joiner.local.saveCeremony(JOINER_CEREMONY_ID, { ...joiner.local.ceremony(JOINER_CEREMONY_ID)!, step: "admitted", wasMember: undefined });
    assert.ok((await adminA.session.syncNow()).ok);
    assert.ok((await adminA.session.removeMember(key)).ok);
    assert.ok((await adminA.session.syncNow()).ok);
    assert.deepEqual(await joiner.ceremony.checkAdmitted(), { ok: false, reason: "member_removed" });
    const replacement = await offerFrom(adminA, await requestOf(joiner), poolRealm(slot));
    assert.ok((await joiner.ceremony.reviewOffer(replacement)).ok);
    assert.ok((await joiner.ceremony.confirmOffer()).ok);
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.step, "routes_saved");
    assert.equal(joiner.local.ceremony(JOINER_CEREMONY_ID)?.wasMember, true, "a record written before the field gets it");
    assert.equal(joiner.ceremony.state().canDiscard, false);
    await refusesDiscard(joiner, key);
  } finally {
    await joiner.close();
  }
});

/** A post signed by this phone's key that it never sent, saved straight into its Thread's outbox. */
async function queueUnsent(phone: Phone, slot: number, signer = poolIdentity(slot).signer) {
  const store = new SqliteReplicaStore(async () => nodeSqliteDb(join(phone.dir, replicaStoreName(poolIdentity(slot).pubkey, 0))));
  await store.open();
  const frames = store.profile(a.group.thread.replica)!.frames;
  await store.appendAuthored(
    a.group.thread.replica,
    await authorTreehouseCommand({
      product: "Treehouse.Thread",
      replica: a.group.thread.replica,
      deps: heads(frames),
      signer,
      capId: "never-granted",
      command: { command: "post", text: "not sent" },
    }),
  );
  await store.close();
}

for (const damaged of [false, true])
  test(`an unsent post refuses the discard${damaged ? ", also when another replica of the store is unreadable" : ""}`, { timeout: 120_000 }, async () => {
    const w = await wrongGroup();
    await w.joiner.close();
    await queueUnsent(w.phone, w.slot);
    if (damaged) {
      const raw = nodeSqliteDb(join(w.phone.dir, replicaStoreName(w.key, 0)));
      await raw.runAsync("UPDATE frame SET json = '{' WHERE replica = ?", a.group.space.replica);
      raw.close();
    }
    const joiner = await launch(w.phone, new FaultPlan(), { relayDown: true });
    try {
      await refusesDiscard(joiner, w.key);
      assert.equal(joiner.ceremony.state().discardBlocked, true);
      assert.equal(joinScreen(joiner.ceremony.state()).refusal, joinFlow.discardBlocked);
      // The Join screen checks for admission every few seconds; the line stays until the next press.
      await joiner.ceremony.checkAdmitted();
      assert.equal(joinScreen(joiner.ceremony.state()).refusal, joinFlow.discardBlocked, "still said after a background check");
      assert.equal((await joiner.ceremony.reviewOffer("not an offer")).ok, false);
      assert.equal(joiner.ceremony.state().discardBlocked, false, "a pasted offer gets its own answer");
    } finally {
      await joiner.close();
    }
  });

const view = (step: JoinerView["step"], extra: Partial<JoinerView> = {}): JoinerView => ({
  step,
  publicKey: "k",
  review: null,
  acceptance: null,
  refusal: null,
  busy: false,
  canDiscard: false,
  discardBlocked: false,
  refusedThreads: [],
  ...extra,
});

test("the join screen offers to leave only an unjoined invitation, and only the confirm calls the saga", async () => {
  const last = (v: JoinerView) => joinScreen(v).actions.at(-1)?.id;
  for (const step of ["routes_saved", "invitation_verified", "acceptance_shown"] as const) {
    assert.equal(last(view(step, { canDiscard: true })), JOIN_DISCARD_GROUP_ACTION, step);
    assert.ok(!joinScreen(view(step)).actions.some((x) => x.id === JOIN_DISCARD_GROUP_ACTION), step);
  }
  const canDiscard = true;
  for (const v of [view("admitted", { canDiscard }), view("ready", { canDiscard }), view("admitted", { canDiscard, refusal: "member_removed" })])
    assert.ok(!joinScreen(v).actions.some((x) => x.id === JOIN_DISCARD_GROUP_ACTION));

  // The unsent-posts line gives way to a dead invitation, and is gone once the key is admitted.
  const blocked = { canDiscard, discardBlocked: true };
  assert.equal(joinScreen(view("acceptance_shown", { ...blocked, refusal: "relay_refused" })).refusal, joinFlow.discardBlocked);
  assert.equal(joinScreen(view("acceptance_shown", { ...blocked, refusal: "revoked" })).refusal, ceremonyRefusalCopy.revoked);
  assert.equal(joinScreen(view("admitted", { discardBlocked: true })).refusal, null);

  let calls = 0;
  let phase: DiscardPhase = "idle";
  let retries = 0;
  const ports: DiscardActionPorts = {
    phase: () => phase,
    advance: (event) => {
      phase = event === "press" ? "deleting" : event === "deleted" ? "reconnecting" : "idle";
    },
    joiner: {
      discardUnrecognized: async () => assert.fail("not the unknown-step discard"),
      discardGroup: async () => {
        calls++;
        return { ok: true };
      },
    },
    retry: () => retries++,
    left: () => false,
  };
  assert.equal(await runDiscardAction(JOIN_DISCARD_GROUP_ACTION, ports), false);
  assert.deepEqual([calls, phase, retries], [0, "idle", 0]);
  assert.equal(await runDiscardAction(JOIN_CONFIRM_DISCARD_GROUP_ACTION, ports), true);
  assert.deepEqual([calls, phase, retries], [1, "reconnecting", 1]);
});
