import { pubkeyFingerprint } from "../session/key_check";
import type { MessageView, ThreadTimeline } from "../session/projections/thread_timeline";
import { messageDetails as copy, refusalCopy } from "./strings";

// Message details (04, row 702), as pure functions: the rows and the one "why it is here" sentence for a post,
// read from what the ThreadTimeline already carries. Nothing here re-judges or re-sorts, and there are no
// timestamps of any kind: `firstSeenMs` is device-local and deliberately unused. Partial by design (row 715):
// no Verify action, no delivery, an edited flag rather than an edit-history count.

export interface DetailsRow {
  key: string;
  label: string;
  value: string;
  /** Ids and key checks are selectable so they can be compared. */
  mono: boolean;
}

export interface MessageDetails {
  title: string;
  rows: DetailsRow[];
  whyTitle: string;
  why: string;
}

export interface RosterEntry {
  pubkey: string;
  petname: string | null;
}

/**
 * `arrivedLate` is the thread screen's merged flag (the projection's own, or the one held from when the screen
 * opened): the projection's flag is false once the thread has been marked read, while the thread keeps the caption.
 */
export function messageDetailsView(
  m: MessageView,
  roster: readonly RosterEntry[],
  arrivedLate: boolean,
  displayName: (pubkey: string, petname: string | null) => string,
): MessageDetails {
  const petname = roster.find((r) => r.pubkey === m.author)?.petname ?? null;
  const rows: DetailsRow[] = [
    { key: "author", label: copy.author, value: displayName(m.author, petname), mono: false },
    { key: "keyCheck", label: copy.keyCheck, value: pubkeyFingerprint(m.author), mono: true },
    { key: "id", label: copy.messageId, value: m.id, mono: true },
    {
      key: "standing",
      label: copy.standing,
      value: m.standing === "honored" ? copy.counted : copy.notCountedWhy(refusalCopy[m.notCountedReason ?? "quarantined"]),
      mono: false,
    },
    // The bubble drops its edited badge once a post is removed, but the lineage still names the honored edit.
    { key: "edited", label: copy.edited, value: m.edited || m.ref.latest !== m.ref.root ? copy.yes : copy.no, mono: false },
  ];
  if (m.removed !== null) {
    rows.push({
      key: "removed",
      label: copy.removed,
      value: m.removed === "by_author" ? copy.removedByAuthor : copy.removedByModerator,
      mono: false,
    });
  }
  return { title: copy.screenTitle, rows, whyTitle: copy.whyTitle, why: arrivedLate ? copy.whyArrivedLate : copy.whyDefault };
}

/**
 * The route's parameters: the replica, the message id and the merged late-arrival flag. Timelines are keyed by
 * replica and a sibling route does not inherit the thread screen's parameter, so the details screen reads
 * `timelines[replica]` from its own parameter and never scans other threads.
 */
export type DetailsParams = {
  replica: string;
  id: string;
  late: "1" | "0";
};

export const detailsParams = (replica: string, id: string, arrivedLate: boolean): DetailsParams => ({
  replica,
  id,
  late: arrivedLate ? "1" : "0",
});

type Raw = string | string[] | undefined;
const one = (v: Raw): string => (typeof v === "string" ? v : "");

export function readDetailsParams(raw: { replica?: Raw; id?: Raw; late?: Raw }): { replica: string; id: string; arrivedLate: boolean } {
  return { replica: one(raw.replica), id: one(raw.id), arrivedLate: one(raw.late) === "1" };
}

/** The route's thread: its own replica's timeline only (own keys, so "constructor" is not a thread), or null. */
export function threadIn(timelines: Readonly<Record<string, ThreadTimeline | undefined>>, replica: string): ThreadTimeline | null {
  return Object.prototype.hasOwnProperty.call(timelines, replica) ? (timelines[replica] ?? null) : null;
}

/** The message for the route, from its own replica's timeline only; null when the thread or message is gone. */
export function messageIn(timelines: Readonly<Record<string, ThreadTimeline | undefined>>, replica: string, id: string): MessageView | null {
  return threadIn(timelines, replica)?.messages.find((x) => x.id === id) ?? null;
}

/**
 * The route's late-arrival flag, kept only when it can hold: the post is someone else's and counted (the only
 * posts the thread captions) and a counted post (or a placeholder, which keeps its place) sorts below it in the
 * same thread. A structural check that refuses an impossible claim from the route; it does not prove which post
 * the read marker held.
 */
export function lateClaimHolds(timeline: ThreadTimeline | null | undefined, id: string, arrivedLate: boolean): boolean {
  if (!arrivedLate || !timeline) return false;
  const messages = timeline.messages;
  const at = messages.findIndex((x) => x.id === id);
  if (at < 0 || messages[at]!.mine || messages[at]!.standing !== "honored") return false;
  return messages.slice(at + 1).some((x) => x.standing === "honored");
}

/** The screen's one entry point: the view model for the route's message in its own thread, or null when gone. */
export function messageDetailsFor(
  timeline: ThreadTimeline | null,
  id: string,
  routeLate: boolean,
  roster: readonly RosterEntry[],
  displayName: (pubkey: string, petname: string | null) => string,
): MessageDetails | null {
  const m = timeline?.messages.find((x) => x.id === id);
  return m ? messageDetailsView(m, roster, lateClaimHolds(timeline, id, routeLate), displayName) : null;
}
