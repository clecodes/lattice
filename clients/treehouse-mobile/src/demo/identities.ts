import { createIdentityFromSeedHex, type MobileIdentity } from "../native/custody";
import type { FetchLike } from "./admission";
import { OWN_KEY_LABEL } from "./copy";
import { fetchBoundedJson, MAX_SEED_BYTES } from "./manifest";

// Demo only (M1a.6): the public demo identities. Their seeds are published by the demo relay, so these
// keys prove nothing about who posted; the demo bar says so. The Keychain device key is not a demo mode:
// it is the app's own identity, used when the demo is off.

export const DEMO_ROLES = ["steward", "neighbor"] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];

// 01: the genesis key is "Started this group", never "Founder" (and "Admin" would go stale after a transfer).
// Row 763: the published steward is not the genesis key; it holds the admin and moderator roles by transfer.
export const DEMO_ROLE_LABEL: Record<DemoRole, string> = { steward: "Demo admin", neighbor: "Neighbor" };

/**
 * Row 632: the demo bar's choices are the public demo roles plus this phone's own key, which joins a Group
 * through the ceremony and connects through the demo relay's open admission. DEMO_ROLES stays the two public
 * identities; "own" is a separate choice, never coerced to a role.
 */
export const DEMO_OWN_KEY = "own" as const;
export const DEMO_CHOICES = [...DEMO_ROLES, DEMO_OWN_KEY] as const;
export type DemoChoice = (typeof DEMO_CHOICES)[number];
export const DEMO_CHOICE_LABEL: Record<DemoChoice, string> = { ...DEMO_ROLE_LABEL, own: OWN_KEY_LABEL };

/** The demo choice a stored role names, else the first public role. */
export function demoChoice(role: string): DemoChoice {
  return (DEMO_CHOICES as readonly string[]).includes(role) ? (role as DemoChoice) : DEMO_ROLES[0];
}

/** Demo bar and Group > Safety notice (04). */
export const DEMO_KEYS_PUBLIC =
  "Demo identities. Their keys are public, so anyone can post as these identities. Do not use them for anything real.";

export async function fetchDemoSeed(
  origin: string,
  role: DemoRole | "founder" | "observer",
  fetchImpl?: FetchLike,
): Promise<{ realm: string; seedHex: string }> {
  const base = origin.replace(/\/$/, "");
  let reply: Awaited<ReturnType<typeof fetchBoundedJson>>;
  try {
    reply = await fetchBoundedJson(`${base}/demo-seed/${role}`, MAX_SEED_BYTES, fetchImpl);
  } catch (error) {
    throw new Error(`demo_seed_fetch_failed:${role}:${error instanceof Error ? error.message : "network"}`);
  }
  if ("status" in reply) throw new Error(`demo_seed_fetch_failed:${role}:${reply.status}`);
  const value = reply.value as { realm?: unknown; seedHex?: unknown } | null;
  // Surrounding whitespace is allowed, as the identity loader trims it (hexToBytes).
  const seedHex = typeof value === "object" && value !== null && typeof value.seedHex === "string" ? value.seedHex.trim() : null;
  if (seedHex === null || typeof value!.realm !== "string" || !/^[0-9a-fA-F]{64}$/.test(seedHex))
    throw new Error(`demo_seed_fetch_failed:${role}:invalid_shape`);
  return { realm: value!.realm, seedHex };
}

/** Load one public demo identity. The seed goes straight into the signer and is never kept or logged. */
export async function loadDemoIdentity(origin: string, role: DemoRole): Promise<MobileIdentity> {
  let seed: { realm: string; seedHex: string };
  try {
    seed = await fetchDemoSeed(origin, role);
  } catch (error) {
    // Until Part D (after the host is redeployed), a host that does not serve the steward seed still serves the
    // retired founder seed. Only "not served" falls back: a 404 or a non-JSON reply. A timeout,
    // a network failure, an oversized reply or any other status is not retried against another seed.
    const reason = error instanceof Error ? error.message : "";
    const notServed = role === "steward" && /^demo_seed_fetch_failed:steward:(404|invalid_json)$/.test(reason);
    if (!notServed) throw error;
    seed = await fetchDemoSeed(origin, "founder");
  }
  return createIdentityFromSeedHex(seed.realm, seed.seedHex, "demo-seed");
}
