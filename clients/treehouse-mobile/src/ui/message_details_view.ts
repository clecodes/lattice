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
    { key: "edited", label: copy.edited, value: m.edited ? copy.yes : copy.no, mono: false },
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

/** The message for the route, from its own replica's timeline only; null when the thread or message is gone. */
export function messageIn(timelines: Readonly<Record<string, ThreadTimeline | undefined>>, replica: string, id: string): MessageView | null {
  return timelines[replica]?.messages.find((x) => x.id === id) ?? null;
}
