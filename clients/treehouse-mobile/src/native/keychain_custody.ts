import type { KeyCustody } from "../session/ports";
import { bytesToBase64, bytesToHex, createIdentityFromSeedHex, DEVICE_SEED_KEY, SEED_HEX } from "./custody";
import type { KeyStore, MobileIdentity } from "./custody";

// KeyCustody over the device key store (M2.1): the explicit key creation 04 asks for (Welcome, Trust card,
// then Create key), replacing the silent create at launch. The seed rules are custody.ts's: a key is created
// only when the store positively answers that none exists; the seed is written, then read back, before it is
// used; a stored value is never overwritten; any failure is "unavailable", never a key that lives only in
// memory. The seed stays inside this closure and the signer; nothing returns, logs or serializes it.

export type DeviceIdentityLoad = { ok: true; identity: MobileIdentity } | { ok: false; reason: "none" | "key_unavailable" };

/** Load this phone's key without creating one. A read failure or an unreadable value is `key_unavailable`. */
export async function loadDeviceIdentity(keyStore: KeyStore, realm: string): Promise<DeviceIdentityLoad> {
  let stored: string | null;
  try {
    stored = await keyStore.getItem(DEVICE_SEED_KEY);
  } catch {
    return { ok: false, reason: "key_unavailable" };
  }
  if (stored === null) return { ok: false, reason: "none" };
  if (!SEED_HEX.test(stored)) return { ok: false, reason: "key_unavailable" };
  return { ok: true, identity: createIdentityFromSeedHex(realm, stored, "keychain") };
}

export interface KeychainCustody extends KeyCustody {
  /** The device identity under `realm`, once the key has been read or created; null otherwise. */
  identity(realm: string): MobileIdentity | null;
}

function defaultRandom(n: number): Uint8Array {
  if (typeof globalThis.crypto === "undefined" || typeof globalThis.crypto.getRandomValues !== "function")
    throw new Error("crypto_getRandomValues_unavailable");
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function keychainCustody(keyStore: KeyStore, opts: { random?(n: number): Uint8Array } = {}): KeychainCustody {
  const random = opts.random ?? defaultRandom;
  let seedHex: string | null = null;

  /** One read of the store: the seed, "none", or "unavailable". Caches a readable seed. */
  async function read(): Promise<"none" | "unavailable" | "available"> {
    let stored: string | null;
    try {
      stored = await keyStore.getItem(DEVICE_SEED_KEY);
    } catch {
      return "unavailable";
    }
    if (stored === null) {
      seedHex = null;
      return "none";
    }
    if (!SEED_HEX.test(stored)) return "unavailable";
    seedHex = stored.toLowerCase();
    return "available";
  }

  const current = (realm = "mobile-device") => (seedHex ? createIdentityFromSeedHex(realm, seedHex, "keychain") : null);

  return {
    status: read,
    async publicKey() {
      return (await read()) === "available" ? current()!.publicKeyBase64 : null;
    },
    async create() {
      const status = await read();
      if (status === "available") throw new Error("key_exists");
      if (status !== "none") throw new Error("identity_unavailable");
      const fresh = bytesToHex(random(32));
      if (!SEED_HEX.test(fresh)) throw new Error("identity_unavailable");
      try {
        await keyStore.setItem(DEVICE_SEED_KEY, fresh);
        // Use the key only once it reads back from the store.
        if ((await keyStore.getItem(DEVICE_SEED_KEY)) !== fresh) throw new Error("readback");
      } catch {
        seedHex = null;
        throw new Error("identity_unavailable");
      }
      seedHex = fresh;
      return bytesToBase64(current()!.publicKey);
    },
    async sign(bytes) {
      if (seedHex === null && (await read()) !== "available") throw new Error("identity_unavailable");
      return current()!.signer.sign(bytes);
    },
    identity: (realm) => current(realm),
  };
}
