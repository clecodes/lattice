import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { DEVICE_SEED_KEY, MemoryKeyStore } from "../../src/native/custody";
import { JOINER_CEREMONY_ID } from "../../src/session/ceremony/types";
import { launchJoiner, PhoneDisks } from "../support/ceremony_harness";
import { identityFromSeed } from "../support/group_fixture";

// Row 624 review round 1, the joiner saga's key guards, with memory disks and no relay. A joiner record bound
// to another key (a Group saved from that key's offer) is never overwritten and no key is created over it; a
// key whose read-back failed is loaded by Retry. References: the saga's own durable records and the key store;
// no doc prose is read.

const seed = () => new Uint8Array(randomBytes(32));
/** No guard here leaves a Group. */
const noDiscard = { groupSession: () => null, closeGroup: async () => assert.fail("no discard"), freshStoreEpoch: async () => assert.fail("no discard"), unsentCount: () => 0, heldPhase: () => null };
const SPACE = "replica:treehouse:space:AAAAAAAAAAAAAAAA";

/** Disks holding another key's ceremony at acceptance_shown and the Group it saved. */
async function disksWithOtherKeysGroup(): Promise<{ disks: PhoneDisks; record: unknown }> {
  const disks = new PhoneDisks();
  const other = identityFromSeed("j-other", seed());
  const writer = await launchJoiner(disks, seed());
  await writer.local.saveCeremony(JOINER_CEREMONY_ID, {
    side: "joiner",
    step: "acceptance_shown",
    recipient: other.pubkey,
    offer: "offer-text",
    invitationId: "inv",
    threads: [],
    acceptance: "acceptance-text",
  });
  await writer.local.saveGroup({ localRealm: "j-other", space: SPACE, routes: [] });
  await writer.close();
  return { disks, record: JSON.parse(JSON.stringify(writer.local.ceremony(JOINER_CEREMONY_ID))) };
}

test("with no key, another key's saved ceremony and Group refuse key creation before any key is written", async () => {
  const { disks, record } = await disksWithOtherKeysGroup();
  const phone = await launchJoiner(disks, seed());
  try {
    assert.equal(phone.ceremony.state().step, "no_key");
    assert.equal(phone.ceremony.state().refusal, "identity_mismatch");
    assert.deepEqual(await phone.ceremony.createKey(), { ok: false, reason: "identity_mismatch" });
    assert.equal(await disks.seedCount(), 0, "no key was created");
    assert.deepEqual(phone.local.ceremony(JOINER_CEREMONY_ID), record, "the saved ceremony is unchanged");
  } finally {
    await phone.close();
  }
});

test("with a different key in custody, another key's saved ceremony is refused and never overwritten", async () => {
  const { disks, record } = await disksWithOtherKeysGroup();
  await disks.keys.setItem(DEVICE_SEED_KEY, Buffer.from(seed()).toString("hex"));
  const phone = await launchJoiner(disks, seed());
  try {
    assert.equal(phone.ceremony.state().refusal, "identity_mismatch");
    assert.deepEqual(await phone.ceremony.joinRequest(), { ok: false, reason: "identity_mismatch" });
    assert.deepEqual(phone.local.ceremony(JOINER_CEREMONY_ID), record, "the other key's record is unchanged");
  } finally {
    await phone.close();
  }
});

/** A key store whose first read after the seed write fails: the write landed, the read-back did not. */
class ReadbackFailsOnce extends MemoryKeyStore {
  private failNext = false;
  override async setItem(key: string, value: string): Promise<void> {
    await super.setItem(key, value);
    if (key === DEVICE_SEED_KEY) this.failNext = true;
  }
  override async getItem(key: string): Promise<string | null> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("keychain read failed");
    }
    return super.getItem(key);
  }
}

test("Retry after a failed key read-back loads the written key and the ceremony continues with it", async () => {
  const disks = new PhoneDisks();
  Object.defineProperty(disks, "keys", { value: new ReadbackFailsOnce() });
  const phone = await launchJoiner(disks, seed());
  try {
    assert.deepEqual(await phone.ceremony.createKey(), { ok: false, reason: "identity_unavailable" });
    assert.equal(await disks.seedCount(), 1, "the seed write landed");
    const retried = await phone.ceremony.createKey();
    assert.deepEqual(retried, { ok: false, reason: "key_exists" }, "the Trust card treats key_exists as created");
    const view = phone.ceremony.state();
    assert.equal(view.step, "key_ready");
    assert.ok(view.publicKey);
    assert.equal(phone.local.ceremony(JOINER_CEREMONY_ID)?.recipient, view.publicKey);
    assert.ok((await phone.ceremony.joinRequest()).ok, "Join continues with the loaded key");
    assert.equal(await disks.seedCount(), 1, "never a second key");
  } finally {
    await phone.close();
  }
});

test("overlapping Create key taps leave one key, and the join request already shown stays its key's (row 624 review round 2)", async () => {
  const { keychainCustody } = await import("../../src/native/keychain_custody");
  const { createIdentityFromSeedHex } = await import("../../src/native/custody");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { createJoinerCeremony } = await import("../../src/session/ceremony/joiner_saga");
  // The second tap's status read answers at once; its create's read of "none" is held (a stale read).
  const inner = new MemoryKeyStore();
  let holdAt = -1;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reads = 0;
  let engaged = false;
  const keys = {
    async getItem(key: string) {
      const value = await inner.getItem(key);
      if (reads++ === holdAt) {
        engaged = true;
        await gate;
      }
      return value;
    },
    setItem: (k: string, v: string) => inner.setItem(k, v),
    deleteItem: (k: string) => inner.deleteItem(k),
  };
  let n = 0;
  const custody = keychainCustody(keys, { random: (k) => new Uint8Array(k).fill(++n) });
  const local = await openMemoryLocalStore();
  const ceremony = createJoinerCeremony({ ...noDiscard, custody, local, now: () => 0, openGroup: async () => assert.fail("no group in this test") });
  await ceremony.resume();
  holdAt = reads + 1; // the status read, then create's read
  const second = ceremony.createKey();
  while (!engaged) await new Promise((r) => setTimeout(r, 1));
  const first = ceremony.createKey();
  const firstDone = await Promise.race([first.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 30))]);
  // Without exclusion the first tap finishes here and its request is shown before the held read is released.
  if (firstDone) assert.ok((await ceremony.joinRequest()).ok);
  release();
  const outcomes = await Promise.all([second, first]);
  assert.equal(outcomes.filter((o) => o.ok).length, 1, "one key is created");
  if (!firstDone) assert.ok((await ceremony.joinRequest()).ok);
  const stored = createIdentityFromSeedHex("m", (await inner.getItem(DEVICE_SEED_KEY))!, "keychain").publicKeyBase64;
  assert.equal(ceremony.state().publicKey, stored, "the saga uses the key in custody");
  const saved = local.ceremony(JOINER_CEREMONY_ID);
  assert.equal(saved?.recipient, stored);
  assert.equal(saved?.step, "request_shown", "the shown request's record is not replaced");
});

test("a ceremony closed while Confirm waits on its save opens no session (#267 review)", async () => {
  const { createJoinerCeremony } = await import("../../src/session/ceremony/joiner_saga");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { keychainCustody } = await import("../../src/native/keychain_custody");
  const { encodeTreehouseOffer } = await import("@treetopdevs/lattice-client");
  const inner = await openMemoryLocalStore();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let holdSaves = false;
  const local = Object.create(inner, {
    saveCeremony: {
      value: async (id: string, record: Parameters<typeof inner.saveCeremony>[1]) => {
        if (holdSaves) await held;
        return inner.saveCeremony(id, record);
      },
    },
  }) as typeof inner;
  let opens = 0;
  const custody = keychainCustody(new MemoryKeyStore(), { random: () => new Uint8Array(randomBytes(32)) });
  const ceremony = createJoinerCeremony({ ...noDiscard,
    custody,
    local,
    now: () => 0,
    openGroup: async () => {
      opens++;
      throw new Error("opened_after_close");
    },
  });
  await ceremony.resume();
  assert.ok((await ceremony.createKey()).ok);
  assert.ok((await ceremony.joinRequest()).ok);
  const space = "replica:treehouse:space:GuardNonce0001";
  const thread = "replica:treehouse:thread:GuardNonce0002";
  const route = (replica: string) => ({ replica, url: "ws://127.0.0.1:1/carrier", expectedPeerRealm: "relay", expectedPeerPubkey: Buffer.alloc(32, 7).toString("base64") });
  const offer = encodeTreehouseOffer({ space, invitationId: "a".repeat(64), localRealm: "m-0123456789ab", routes: [route(space), route(thread)], threads: [{ replica: thread, archived: false }] });
  const reviewed = await ceremony.reviewOffer(offer);
  assert.ok(reviewed.ok, JSON.stringify(reviewed));
  holdSaves = true;
  const confirming = ceremony.confirmOffer();
  await ceremony.close();
  release();
  assert.deepEqual(await confirming, { ok: false, reason: "not_open" });
  assert.deepEqual(await ceremony.verify(), { ok: false, reason: "not_open" }, "nor does the verify after it");
  assert.equal(opens, 0);
  assert.equal(ceremony.session(), null);
});

test("two joiner steps in flight open one session, the ceremony follows a re-synced one, and closing it closes neither", async () => {
  const { createJoinerCeremony } = await import("../../src/session/ceremony/joiner_saga");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { keychainCustody } = await import("../../src/native/keychain_custody");
  const { encodeTreehouseOffer } = await import("@treetopdevs/lattice-client");
  const local = await openMemoryLocalStore();
  const custody = keychainCustody(new MemoryKeyStore(), { random: () => new Uint8Array(randomBytes(32)) });
  // First launch: save the offer at routes_saved, with an openGroup that fails so no session is held.
  const first = createJoinerCeremony({ ...noDiscard, custody, local, now: () => 0, openGroup: async () => { throw new Error("not_yet"); } });
  await first.resume();
  assert.ok((await first.createKey()).ok);
  assert.ok((await first.joinRequest()).ok);
  const space = "replica:treehouse:space:GuardChain0001";
  const thread = "replica:treehouse:thread:GuardChain0002";
  const route = (replica: string) => ({ replica, url: "ws://127.0.0.1:1/carrier", expectedPeerRealm: "relay", expectedPeerPubkey: Buffer.alloc(32, 7).toString("base64") });
  const offer = encodeTreehouseOffer({ space, invitationId: "b".repeat(64), localRealm: "m-0123456789ab", routes: [route(space), route(thread)], threads: [{ replica: thread, archived: false }] });
  assert.ok((await first.reviewOffer(offer)).ok);
  await first.confirmOffer();
  assert.equal(local.ceremony(JOINER_CEREMONY_ID)?.step, "routes_saved");
  await first.close();

  // Relaunch: resume() opens the saved Group and a Retry tap (verify) arrives while that open is pending.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let opens = 0;
  let closes = 0;
  const used: string[] = [];
  const fakeSession = (name: string) => ({
    subscribe: () => () => undefined,
    read: () => ({ linkStatus: { syncEnabled: true } }),
    syncNow: async () => (used.push(name), { ok: false, reason: "link_failed" }),
    close: async () => void closes++,
  }) as unknown as import("../../src/session/session").TreehouseSession;
  let current: ReturnType<typeof fakeSession> | null = null;
  const ceremony = createJoinerCeremony({ ...noDiscard,
    custody,
    local,
    now: () => 0,
    openGroup: async () => {
      opens++;
      await gate;
      return (current = fakeSession("first"));
    },
    groupSession: () => current,
  });
  const resuming = ceremony.resume();
  while (opens === 0) await new Promise((r) => setTimeout(r, 1));
  const verifying = ceremony.verify();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opens, 1, "the second step waits for the first open");
  assert.equal(ceremony.state().busy, true);
  release();
  await Promise.all([resuming, verifying]);
  assert.equal(opens, 1, "one session was opened");
  assert.equal(ceremony.state().busy, false);

  // A re-sync put a fresh session in its place: the next step uses that one and opens nothing.
  used.length = 0;
  current = fakeSession("re-synced");
  assert.equal(ceremony.session(), current);
  await ceremony.verify();
  assert.deepEqual([used, opens], [["re-synced"], 1]);

  await ceremony.close();
  assert.equal(ceremony.session(), null);
  assert.equal(closes, 0, "the session is its owner's to close");
});

/** A fresh ceremony at request_shown over memory disks, and a valid offer for it (no relay is dialled). */
async function ceremonyWithOffer(nonce: string) {
  const { createJoinerCeremony } = await import("../../src/session/ceremony/joiner_saga");
  const { openMemoryLocalStore } = await import("../../src/local/local_store");
  const { keychainCustody } = await import("../../src/native/keychain_custody");
  const { encodeTreehouseOffer } = await import("@treetopdevs/lattice-client");
  const local = await openMemoryLocalStore();
  const custody = keychainCustody(new MemoryKeyStore(), { random: () => new Uint8Array(randomBytes(32)) });
  const ceremony = createJoinerCeremony({ ...noDiscard, custody, local, now: () => 0, openGroup: async () => { throw new Error("no_relay_here"); } });
  await ceremony.resume();
  assert.ok((await ceremony.createKey()).ok);
  assert.ok((await ceremony.joinRequest()).ok);
  const space = `replica:treehouse:space:${nonce}0001`;
  const thread = `replica:treehouse:thread:${nonce}0002`;
  const route = (replica: string) => ({ replica, url: "ws://127.0.0.1:1/carrier", expectedPeerRealm: "relay", expectedPeerPubkey: Buffer.alloc(32, 7).toString("base64") });
  const offer = encodeTreehouseOffer({ space, invitationId: "c".repeat(64), localRealm: "m-0123456789ab", routes: [route(space), route(thread)], threads: [{ replica: thread, archived: false }] });
  return { ceremony, local, offer };
}

test("Cancel pressed after Confirm, in the same turn, takes its turn after Confirm: the offer is still saved", async () => {
  const { ceremony, local, offer } = await ceremonyWithOffer("GuardCancel");
  assert.ok((await ceremony.reviewOffer(offer)).ok);
  const confirming = ceremony.confirmOffer();
  ceremony.cancel();
  const confirmed = await confirming;
  assert.notDeepEqual(confirmed, { ok: false, reason: "not_open" }, "Confirm ran with the offer it was pressed for");
  assert.equal(local.ceremony(JOINER_CEREMONY_ID)?.step, "routes_saved");
  // Confirm failed here (no relay to open), and the Cancel taking its turn after it does not hide that refusal.
  assert.equal(confirmed.ok, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(ceremony.state().refusal, (confirmed as { reason: string }).reason);
  // With nothing queued, Cancel still applies at once.
  assert.ok((await ceremony.reviewOffer(offer)).ok);
  ceremony.cancel();
  assert.equal(ceremony.state().review, null);
  assert.deepEqual(await ceremony.confirmOffer(), { ok: false, reason: "not_open" });
});

test("a subscriber that throws on a step's busy notice rejects that step, as before serialisation, and later steps clear busy", async () => {
  const { ceremony, local } = await ceremonyWithOffer("GuardThrow1");
  const before = JSON.parse(JSON.stringify(local.ceremony(JOINER_CEREMONY_ID)));
  const unsubscribe = ceremony.subscribe(() => {
    throw new Error("listener_bug");
  });
  await assert.rejects(ceremony.joinRequest(), /listener_bug/);
  unsubscribe();
  assert.ok((await ceremony.joinRequest()).ok);
  assert.equal(ceremony.state().busy, false, "no step is left counted as waiting");
  assert.deepEqual(local.ceremony(JOINER_CEREMONY_ID), before);
});
