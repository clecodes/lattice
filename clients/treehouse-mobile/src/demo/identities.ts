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

/**
 * Row 645: the choice a launch restores. Only one kept on this same demo origin, and this phone's own key only
 * with a join record or a Group (onboarding has no demo bar, so there would be no way back); else the first role.
 */
export function restoredChoice(kept: Readonly<{ choice?: string; origin?: string }>, origin: string, joinRecord: boolean): DemoChoice {
  // As the requests read an address: a trailing slash is the same relay.
  const same = kept.origin?.replace(/\/$/, "") === origin.replace(/\/$/, "");
  const choice = same ? demoChoice(kept.choice ?? "") : DEMO_ROLES[0];
  return choice === DEMO_OWN_KEY && !joinRecord ? DEMO_ROLES[0] : choice;
}

/** Demo bar and Group > Safety notice (04). */
export const DEMO_KEYS_PUBLIC =
  "Demo identities. Their keys are public, so anyone can post as these identities. Do not use them for anything real.";

export async function fetchDemoSeed(
  origin: string,
  role: DemoRole | "observer",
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
  const seed = await fetchDemoSeed(origin, role);
  return createIdentityFromSeedHex(seed.realm, seed.seedHex, "demo-seed");
}
