import assert from "node:assert/strict";
import { test } from "node:test";

// M2.1: explicit key creation over the device key store. Reference: custody.ts's seed rules (07 STOP 5): a key
// is created only on a positive "none", written then read back, never overwritten; any failure is unavailable.
// Assertions compare counts and booleans only, so no seed or stored value can reach a failure diff.

async function modules() {
  const custody = await import("../../src/native/custody");
  const kc = await import("../../src/native/keychain_custody");
  return { ...custody, ...kc };
}

const fixedRandom = (byte: number) => (n: number) => new Uint8Array(n).fill(byte);

test("creates only on a positive none", async () => {
  const { MemoryKeyStore, keychainCustody, loadDeviceIdentity, DEVICE_SEED_KEY } = await modules();
  const store = new MemoryKeyStore();
  const custody = keychainCustody(store, { random: fixedRandom(3) });
  assert.equal(await custody.status(), "none");
  assert.equal((await loadDeviceIdentity(store, "m-x")).ok, false);
  const pub = await custody.create();
  assert.equal(await custody.status(), "available");
  assert.equal(await custody.publicKey(), pub);
  await assert.rejects(custody.create(), /key_exists/);
  // A second custody over the same store (a relaunch) reads the same key and never creates.
  const again = keychainCustody(store, { random: fixedRandom(9) });
  assert.equal(await again.publicKey(), pub);
  await assert.rejects(again.create(), /key_exists/);
  const loaded = await loadDeviceIdentity(store, "m-x");
  assert.ok(loaded.ok && loaded.identity.publicKeyBase64 === pub && loaded.identity.realm === "m-x");
  assert.equal(custody.identity("j-00")?.publicKeyBase64, pub);
  assert.equal((await store.getItem(DEVICE_SEED_KEY))?.length, 64, "one seed, as 64 hex characters");
});

test("a read failure is unavailable and never creates", async () => {
  const { keychainCustody, loadDeviceIdentity } = await modules();
  let writes = 0;
  const failing = {
    getItem: async () => Promise.reject(new Error("errSecInteractionNotAllowed")),
    setItem: async () => {
      writes++;
    },
    deleteItem: async () => undefined,
  };
  const custody = keychainCustody(failing, { random: fixedRandom(4) });
  assert.equal(await custody.status(), "unavailable");
  assert.equal(await custody.publicKey(), null);
  await assert.rejects(custody.create(), /identity_unavailable/);
  await assert.rejects(custody.sign(new Uint8Array([1])), /identity_unavailable/);
  assert.equal(writes, 0, "nothing was written");
  const load = await loadDeviceIdentity(failing, "m-x");
  assert.equal(load.ok ? "ok" : load.reason, "key_unavailable");
  // A stored value that is not a seed is unavailable and left as it is.
  const { MemoryKeyStore, DEVICE_SEED_KEY } = await modules();
  const odd = new MemoryKeyStore();
  await odd.setItem(DEVICE_SEED_KEY, "not-a-seed");
  const oddCustody = keychainCustody(odd);
  assert.equal(await oddCustody.status(), "unavailable");
  await assert.rejects(oddCustody.create(), /identity_unavailable/);
  assert.equal(await odd.getItem(DEVICE_SEED_KEY), "not-a-seed");
});

test("write that does not read back is unavailable", async () => {
  const { keychainCustody } = await modules();
  const held = new Map<string, string>();
  let reads = 0;
  const lossy = {
    getItem: async (key: string) => (reads++ === 0 ? null : held.has(key) ? "f".repeat(64) : null),
    setItem: async (key: string, value: string) => void held.set(key, value),
    deleteItem: async () => undefined,
  };
  const custody = keychainCustody(lossy, { random: fixedRandom(5) });
  await assert.rejects(custody.create(), /identity_unavailable/);
  assert.equal(custody.identity("m-x"), null, "no key that lives only in memory");
});
