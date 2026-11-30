import { createIdentityFromSeedHex, type MobileIdentity } from "../native/custody";
import { OWN_KEY_LABEL } from "./copy";

// Demo only (M1a.6): the public demo identities. Their seeds are published by the demo relay, so these
// keys prove nothing about who posted; the demo bar says so. The Keychain device key is not a demo mode:
// it is the app's own identity, used when the demo is off.

export const DEMO_ROLES = ["founder", "neighbor"] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];

// 01: the genesis key is "Started this group", never "Founder" (and "Admin" would go stale after a transfer).
export const DEMO_ROLE_LABEL: Record<DemoRole, string> = { founder: "Started this group", neighbor: "Neighbor" };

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
  role: DemoRole | "observer",
): Promise<{ realm: string; seedHex: string }> {
  const base = origin.replace(/\/$/, "");
  const res = await fetch(`${base}/demo-seed/${role}`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`demo_seed_fetch_failed:${role}:${res.status}`);
  }
  return (await res.json()) as { realm: string; seedHex: string };
}

/** Load one public demo identity. The seed goes straight into the signer and is never kept or logged. */
export async function loadDemoIdentity(origin: string, role: DemoRole): Promise<MobileIdentity> {
  const seed = await fetchDemoSeed(origin, role);
  return createIdentityFromSeedHex(seed.realm, seed.seedHex, "demo-seed");
}
