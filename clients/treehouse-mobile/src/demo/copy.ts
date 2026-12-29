import type { StartGroupCopy } from "../ui/start_group_view";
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

/** Row 675: the statuses under which the own join does not move by itself, so the join screen offers Reconnect. */
export function ownKeyStopped(status: DemoOwnKeyStatus): boolean {
  return status === "reconnect_needed" || status === "refused" || status === "failed" || status === "no_demo_access" || status === "key_in_use";
}

/** Row 675: the join screen's demo actions. */
export const JOIN_STATUS_COPY = { reconnect: "Reconnect", publicIdentity: "Use a public demo identity" } as const;

/** One line for the demo bar and the join screen. */
export function ownKeyStatusLine(
  status: DemoOwnKeyStatus,
  state: Pick<DemoAdmissionState, "expiresAtMs"> & Partial<Pick<DemoAdmissionState, "budgetLeftBytes">>,
  now: number = Date.now(),
): string {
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
      return `This phone's key can connect to the demo relay for ${span}. That is not the same as being in a group: you still need an invitation to post.${shareLeft(state.budgetLeftBytes)}`;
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

/**
 * Row 645: the share left in the relay's last admit answer, a snapshot. No total: a relay may be configured with a
 * smaller one and the answer does not carry it.
 */
function shareLeft(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  const amount = bytes < 1024 ? "Less than 1 KiB" : `About ${Math.floor(bytes / 1024)} KiB`;
  return ` ${amount} of this key's share was left when this phone last asked; Reconnect asks again.`;
}

// ---- Row 625: the relay lost its copy (demo builds only) ------------------------------------------------------
// The Relay card's demo section. The words never say "restore": this phone cannot know whether it holds the whole
// history, so it only ever says what it sent and what the relay now holds of what this phone holds.

/** The facts the copy needs, structurally (the session's RelayCopyCheck and SendCopyResult). */
export interface RelayCopyRouteFacts {
  replica: string;
  product: string;
  held: number;
  relayHolds: number;
  relayOnly: readonly string[];
  missingOnRelay: number;
}
export interface RelayCopyStopFacts {
  reason: "read_only" | "log_full" | "unavailable" | "rate_limited" | "pending" | "rejected" | "relay_differs";
  acceptedBeforeStop: number;
}

export const RELAY_COPY = {
  title: "Demo: the relay lost its copy",
  intro: "If the relay lost what it held, this phone can send back what it holds and has checked. Nothing new is signed.",
  check: "Check the relay's copy",
  checking: "Checking the relay's copy…",
  send: "Send this phone's copy to the relay",
  sending: "Sending this phone's copy…",
  confirm: "Send copy",
  same: "The relay already holds everything this phone holds. Nothing to send.",
  differs: "The relay holds items this phone does not have, so this phone does not send its copy. Sync now first. If they still differ, compare in Verify & audit.",
} as const;

/** One line per route: "Group: the relay has 0 of this phone's 9", plus what the relay has that this phone lacks. */
export function relayCopyRouteLine(name: string, route: RelayCopyRouteFacts): string {
  const base = `${name}: the relay has ${route.held - route.missingOnRelay} of this phone's ${route.held}`;
  return route.relayOnly.length > 0 ? `${base}, and ${route.relayOnly.length} this phone does not have` : base;
}

/** The confirmation (Plan 177 D1: its last sentence names who can read and who can withhold). */
export function relayCopyConfirmSentence(items: number, address: string): string {
  return `This sends what this phone holds and has checked for this group (${items} ${items === 1 ? "item" : "items"}) back to the relay at ${address}, so others can get it again. Nothing new is signed. It can only send what this phone has: anything that reached the relay but never reached this phone is not in it. The relay's operator can read everything this phone sends and can withhold it.`;
}

/**
 * Appended whenever this phone holds threads or groups with no route to the relay: they were neither checked nor
 * sent, so no line claims the relay holds everything this phone holds (row 625 review).
 */
export function relayCopyUnroutedLine(unrouted: number): string {
  return `This phone also holds ${unrouted} ${unrouted === 1 ? "thread or group" : "threads or groups"} with no route to this relay, not checked or sent.`;
}

/** "Nothing to send", limited to the routes checked when some held thread or group has none. */
export function relayCopySameLine(unrouted = 0): string {
  return unrouted === 0 ? RELAY_COPY.same : `The relay already holds everything this phone holds on its routes. Nothing to send. ${relayCopyUnroutedLine(unrouted)}`;
}

/** Row 803: the relay's entry or byte cap. It says nothing about this phone's key. */
const LOG_FULL = "The relay's log is full. What it already took stays.";

/** The result line: everything held is on the relay, or why the send stopped. */
export function relayCopyResultLine(sent: number, complete: boolean, stopped: RelayCopyStopFacts | null, unrouted = 0): string {
  const line = relayCopySendLine(sent, complete, stopped, unrouted > 0);
  return unrouted === 0 ? line : `${line} ${relayCopyUnroutedLine(unrouted)}`;
}

function relayCopySendLine(sent: number, complete: boolean, stopped: RelayCopyStopFacts | null, limited: boolean): string {
  if (stopped) {
    switch (stopped.reason) {
      case "read_only":
        // The relay gives one reason for no submit access, a used-up demo share and a full relay; with nothing
        // accepted the phone cannot tell them apart, so the line names all three (row 625 review).
        return stopped.acceptedBeforeStop === 0
          ? "The relay took nothing from this phone. This phone's key may not be listed for sending, its share may be used up, or the relay may be full. Its operator can say which."
          : `The relay stopped taking more after ${stopped.acceptedBeforeStop} ${stopped.acceptedBeforeStop === 1 ? "item" : "items"}. It may be full, or this key's share may be used up. What it took stays.`;
      case "log_full":
        return LOG_FULL;
      case "unavailable":
        return "The relay could not save what was sent. Try again later.";
      case "rate_limited":
        return "The relay is busy. Try again in a minute.";
      case "pending":
      case "rejected":
        return `The relay would not take one item, so sending stopped after ${stopped.acceptedBeforeStop}. What it took stays. Check the relay's copy again.`;
      case "relay_differs":
        // Row 680: an earlier route was sent before a later one turned out to hold items this phone lacks.
        return `The relay now has items this phone does not have, so sending stopped after ${stopped.acceptedBeforeStop} ${stopped.acceptedBeforeStop === 1 ? "item" : "items"}. What it took stays. Sync now first. If they still differ, compare in Verify & audit.`;
    }
  }
  // Row 681: the result covers what this phone held when the copy started (frames saved during it are not
  // counted), and the relay only lists ids: its operator may still withhold them, so it never says "holds".
  return complete
    ? `Sent ${sent}. The relay now lists everything this phone held${limited ? " on its routes" : ""} when the copy started. Its operator can still withhold any of it.`
    : `Sent ${sent}. The relay still does not list some of what this phone held when the copy started. Check the relay's copy again.`;
}

/** Why a check or send did not run. Never points to Re-sync: against an empty relay that gives an empty group. */
export function relayCopyRefusalLine(reason: string, unrouted = 0): string {
  switch (reason) {
    case "relay_differs":
      return RELAY_COPY.differs;
    case "nothing_to_send":
      return relayCopySameLine(unrouted);
    case "sync_paused":
      return "Sync is paused on this phone. Turn it back on to check or send.";
    case "backgrounded":
      return "The app left the screen, so the check or send stopped. Some items may have been sent already. Check the relay's copy again.";
    case "no_relay_access":
      return "The relay does not let this phone's key connect.";
    case "no_space":
      return "This phone holds no group yet, so there is nothing to send.";
    case "history_invalid":
      return "This phone's history did not pass its check, so it sends nothing.";
    case "identity_mismatch":
      return "This phone's key does not match the history it holds, so it sends nothing.";
    case "busy":
      return "A check or send is already running.";
    case "link_failed":
      return "The connection to the relay failed. Some items may have been sent already. Check the relay's copy again.";
    default:
      return "Not ready yet. Try again in a moment.";
  }
}

// ---- Row 641: Start a group on the demo relay (demo builds only) ----------------------------------------------
// Plan 177 D1: the disclosure names who can read (anyone who lets a key onto the relay, and its operator) and who
// can withhold (the operator), and says that demo slots are never given back. New thread is offered nowhere (05).

/** Shown before Start, on Choose and on the Start screen. */
export const START_GROUP_DISCLOSURE =
  "This group lives on a public demo relay. Anyone can read it by letting a key onto the relay, and the relay's operator can read everything and can hold messages back. Demo slots are never given back: this group keeps two of the relay's few slots. It has one thread.";

/** The relay-loss card's read_only line (row 625), reused for a start that the relay stopped taking. */
const START_READ_ONLY = relayCopyResultLine(0, false, { reason: "read_only", acceptedBeforeStop: 0 });

export const START_GROUP_COPY: StartGroupCopy = {
  title: "Start a group",
  disclosure: START_GROUP_DISCLOSURE,
  nameLabel: "Group name",
  start: "Start",
  continue: "Continue",
  cancel: "Cancel",
  back: "Back",
  openFailed: "Your group is saved on this phone, but it did not open. Try again.",
  chooseButton: "Start a group",
  chooseLine: START_GROUP_DISCLOSURE,
  progress: {
    intent_saved: "Getting ready on this phone.",
    frames_saved: "Signed on this phone. Reserving a place on the demo relay.",
    space_claimed: "Your group is reserved. Reserving its first thread.",
    thread_claimed: "Reserved. Sending the group to the demo relay.",
    on_relay: "On the demo relay. Saving the group on this phone.",
    group_saved: "Your group is ready.",
  },
  refusal: {
    no_slots: "This relay does not offer new groups.",
    full: "The demo relay has no room for another group right now.",
    full_after_space: "Your group is reserved, but the relay has no room for its first thread yet. Try again later.",
    unavailable: "The demo relay could not save this right now. Your progress is saved. Try again later.",
    key_claimed: "This key already started a group on this relay. Demo slots are never given back.",
    read_only: START_READ_ONLY,
    log_full: LOG_FULL,
    unreachable: "Could not reach the demo relay. Your progress is saved.",
    refused: "The demo relay turned this request away.",
    group_exists: "This phone already has a group or is joining one.",
    no_key: "This phone has no key yet. Create one first.",
    key_mismatch: "This start belongs to a key this phone does not hold now.",
    other_relay: "This group was started on another demo relay. Reconnect to that relay to continue.",
    invalid_name: "Give the group a name of 1 to 60 characters.",
    storage_failed: "This phone could not save the group's history. Your progress is saved. Try again.",
  },
  readOnlyAfter: (n) => relayCopyResultLine(0, false, { reason: "read_only", acceptedBeforeStop: n }),
  rateLimited: (minutes) => `The demo relay is busy. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
};
