import type { DemoAdmissionState } from "./admission";

// Demo only (row 632): the copy for the demo relay's open admission and this phone's own key on it. It lives
// here, not in src/ui/strings.ts, so a release bundle without the demo never holds it. An admitted key is never
// called a member of anything: getting onto the relay is not getting into a Group.

/** Shown under the public-keys notice in every demo choice (Plan 177 D1: who can read, who can withhold). */
export const DEMO_RELAY_OPEN =
  "Demo relay: anyone can join this demo relay with any key and get a copy of this demo group. Its operator can read everything on it and can withhold or drop any of it. Getting onto the relay is not getting into a group: only messages from the group's members are counted. Do not use it for anything real.";

export const OWN_KEY_LABEL = "This phone's key";

export type DemoOwnKeyStatus =
  | "not_asked"
  | "other_relay"
  | "reconnect_needed"
  | "admitting"
  | "admitted"
  | "reconnecting"
  | "read_only"
  | "no_demo_access"
  | "key_in_use"
  | "refused"
  | "full"
  | "rate_limited"
  | "failed"
  | "no_key";

/** One line for the demo bar. */
export function ownKeyStatusLine(status: DemoOwnKeyStatus, state: Pick<DemoAdmissionState, "expiresAtMs">, now: number = Date.now()): string {
  switch (status) {
    case "not_asked":
      return "This phone's key has not asked the demo relay yet.";
    case "other_relay":
      return "This group's relay is not the demo relay, so this phone's key does not ask it for demo access. The key connects there only if that relay's operator listed it.";
    case "reconnect_needed":
      return "The demo relay's latest answer means this phone's key must connect another way. Reading and sending are stopped until you tap Reconnect.";
    case "admitting":
      return "Asking the demo relay to let this phone's key connect.";
    case "admitted": {
      if (state.expiresAtMs !== null && state.expiresAtMs <= now)
        return "This phone's key's time on the demo relay is up. It asks again when the relay turns it away.";
      const hours = state.expiresAtMs === null ? 0 : Math.round((state.expiresAtMs - now) / 3_600_000);
      const span = hours >= 2 ? `about ${hours} more hours` : hours === 1 ? "about 1 more hour" : "less than an hour more";
      return `This phone's key can connect to the demo relay for ${span}. That is not the same as being in a group: you still need an invitation to post.`;
    }
    case "reconnecting":
      return "The demo relay restarted and no longer knows this phone. Reconnecting.";
    case "read_only":
      return "The demo relay is not taking more from this phone's key: its share is used up or the relay is full. Reading still works; new posts stay on this phone.";
    case "no_demo_access":
      return "This relay does not offer demo access. This phone's key connects only if the relay's operator listed it.";
    case "key_in_use":
      return "The demo relay already lists this phone's key, so it does not use demo access. The key connects only under the realm its operator gave it.";
    case "refused":
      return "The demo relay turned this phone's key away. Nothing more is sent; Reconnect to ask again.";
    case "full":
      return "The demo relay is full right now. Try again later.";
    case "rate_limited":
      return "Too many phones are connecting to the demo relay right now. Try again in a minute.";
    case "failed":
      return "Could not reach the demo relay. Reconnect to try again.";
    case "no_key":
      return "This phone has no key yet. Create one to connect to the demo relay.";
  }
}
