import { pubkeyFingerprint } from "../session/key_check";
import type { MessageView, ThreadTimeline } from "../session/projections/thread_timeline";
import { messageDetails as copy, refusalCopy } from "./strings";

// Message details (04, row 702), as pure functions: the rows and the one "why it is here" sentence for a post,
// read from what the ThreadTimeline already carries, plus the small held-late store the thread screen publishes
// its captions into (`heldLate`). Nothing here re-judges or re-sorts, and there are no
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
  return { title: copy.screenTitle, rows, whyTitle: copy.whyTitle, why: whyHere(m, arrivedLate) };
}

/**
 * The one sentence. A not-counted post is one of mine the timeline lists after the counted posts (03), whatever
 * its place in the group's order, so it says that rather than the shared rule alone; it is never captioned.
 */
function whyHere(m: MessageView, arrivedLate: boolean): string {
  if (m.standing === "not_counted") return copy.whyNotCounted;
  return arrivedLate ? copy.whyArrivedLate : copy.whyDefault;
}

/**
 * The route's parameters: the replica, the message id and the merged late-arrival flag. Timelines are keyed by
 * replica and a sibling route does not inherit the thread screen's parameter, so the details screen reads
 * `timelines[replica]` from its own parameter and never scans other threads. The late flag records what the
 * bubble showed when Details opened; the sentence is decided from the live thread (`lateConfirmed`), not from it.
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

/** Where the thread screen sends Details: the details route with the replica, the message id and the merged flag. */
export function detailsRoute(replica: string, id: string, arrivedLate: boolean): { pathname: "/thread/details"; params: DetailsParams } {
  return { pathname: "/thread/details", params: detailsParams(replica, id, arrivedLate) };
}

/**
 * The arrived-later ids each open thread screen captions, by session and replica. The caption is history the
 * screen holds, which the current timeline cannot re-derive (a post below may since have stopped counting, and a
 * fresh timeline may have two counted posts and no read marker), so Details asks the screen. A hold belongs to the
 * session it was taken under (the app session object: a re-sync or a role switch replaces it), so it never speaks
 * for another identity or a fresh store. Each screen holds its own entry and releases only that one, so a second
 * screen on the same replica cannot drop the first one's. Readers subscribe, since a hold changes after the
 * thread screen commits. The only mutable state in this module.
 */
export interface HeldLate {
  /** Publishes one screen's held ids for a session and replica; returns the release for exactly that entry. */
  hold(session: object, replica: string, ids: ReadonlySet<string>): () => void;
  has(session: object, replica: string, id: string): boolean;
  subscribe(listener: () => void): () => void;
  /** Changes on every hold and release, and only then. */
  version(): number;
}

export function createHeldLate(): HeldLate {
  const bySession = new WeakMap<object, Map<string, Set<{ ids: ReadonlySet<string> }>>>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const l of [...listeners]) l();
  };
  return {
    hold(session, replica, ids) {
      const entry = { ids };
      let byReplica = bySession.get(session);
      if (!byReplica) bySession.set(session, (byReplica = new Map()));
      let entries = byReplica.get(replica);
      if (!entries) byReplica.set(replica, (entries = new Set()));
      entries.add(entry);
      changed();
      return () => {
        if (!entries.delete(entry)) return;
        if (entries.size === 0 && byReplica.get(replica) === entries) byReplica.delete(replica);
        changed();
      };
    },
    has(session, replica, id) {
      for (const entry of bySession.get(session)?.get(replica) ?? []) if (entry.ids.has(id)) return true;
      return false;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    version: () => version,
  };
}

/** The app's one held-late store: the thread screen publishes into it, the details screen reads it. */
export const heldLate: HeldLate = createHeldLate();

const NOTHING: ReadonlySet<string> = new Set();

/**
 * What one thread screen publishes: the arrived-later ids it has seen under the current session, for its route
 * replica only. It accumulates as the screen's OpenMarks do (an id stays once seen), but starts over when the
 * session or the replica changes, and publishes nothing until the timeline it has is the route replica's (so a
 * replica change cannot attach the previous thread's ids to the new one). The bubble's own marks are left as they
 * are. Returns the same set while nothing changed, so the screen's effect does not re-run.
 */
export function createLatePublisher(): {
  take(session: object | null, replica: string, timeline: ThreadTimeline | null): ReadonlySet<string>;
} {
  let owner: object | null = null;
  let current: ReadonlySet<string> = NOTHING;
  let of: string | null = null;
  return {
    take(session, replica, timeline) {
      if (!session || !timeline || timeline.replica !== replica) return NOTHING;
      if (session !== owner || replica !== of) {
        owner = session;
        of = replica;
        current = NOTHING;
      }
      const added = timeline.messages.filter((m) => m.arrivedLate && !current.has(m.id)).map((m) => m.id);
      if (added.length > 0) current = new Set([...current, ...added]);
      return current;
    },
  };
}

/**
 * Whether Details says the post arrived later, from the live thread only: the projection flags it now, or an open
 * thread screen under this session holds it as captioned. The route's flag decides nothing: it is a snapshot from
 * when Details opened (a marker write may land after), and alone it is not evidence (a hand-made link, or a screen
 * that is gone). My own post is never captioned (unread excludes mine).
 */
export function lateConfirmed(timeline: ThreadTimeline | null, m: MessageView, session: object | null, held: HeldLate): boolean {
  if (m.mine || timeline === null) return false;
  return m.arrivedLate || (session !== null && held.has(session, timeline.replica, m.id));
}

/** The screen's one entry point: the view model for the route's message in its own thread, or null when gone. */
export function messageDetailsFor(
  timeline: ThreadTimeline | null,
  id: string,
  session: object | null,
  held: HeldLate,
  roster: readonly RosterEntry[],
  displayName: (pubkey: string, petname: string | null) => string,
): MessageDetails | null {
  const m = timeline?.messages.find((x) => x.id === id);
  return m ? messageDetailsView(m, roster, lateConfirmed(timeline, m, session, held), displayName) : null;
}
