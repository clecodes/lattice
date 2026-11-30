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
