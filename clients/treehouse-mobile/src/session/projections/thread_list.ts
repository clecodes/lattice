import type { FeedState, HeldProfile, RouteConnection } from "@treetopdevs/lattice-shell-kit/sync";
import type { ReplicaView } from "./replica_view";
import type { Removed, ThreadTimeline } from "./thread_timeline";

// ThreadList (03): one row per thread the Space lists, in the judge's Space order, from the timelines
// (title, archived, last message, unread), the held profiles (waiting) and the feed (link state). A listed
// thread this phone does not hold yet still has a row, with `held: false`.
//
// M1b.1: the last author's petname (LocalStore) rides on the row so the Threads tab only formats it, and
// `routeNotConnected` is 04's "Thread route not connected" quiet mark: the link is up (some route is live)
// but this thread's route is not live, or no route is configured for it. With every route idle or the link
// off, the pill already says Offline and no row is singled out.

export interface ThreadListItem {
  replica: string;
  title: string;
  held: boolean;
  archived: boolean;
  /** The last counted message, or a removed placeholder; null when there is none. */
  last: { text: string; author: string; authorPetname: string | null; removed: Removed | null } | null;
  unreadCount: number;
  /** Authored ids not yet acknowledged by the relay, or refused by it in the last sync. */
  waitingCount: number;
  connection: RouteConnection | null;
  /** The link is up but this thread's route is not live (04: a quiet mark; the thread still opens). */
  routeNotConnected: boolean;
}

export interface ThreadList {
  threads: ThreadListItem[];
}

export interface ThreadListInputs {
  space: ReplicaView | null;
  timelines: Readonly<Record<string, ThreadTimeline>>;
  profiles: Readonly<Record<string, HeldProfile | undefined>>;
  feed: FeedState;
  /** Device-local name for a key, or null. Omitted: no petnames. */
  petname?: (pubkey: string) => string | null;
}

export function projectThreadList(inputs: ThreadListInputs): ThreadList {
  const listed = Array.isArray(inputs.space?.state.threads)
    ? (inputs.space!.state.threads as { replica?: unknown; title?: unknown }[]).map((t) => ({ replica: String(t.replica ?? ""), title: String(t.title ?? "") }))
    : [];
  const replicas = [...listed];
  for (const replica of Object.keys(inputs.timelines))
    if (!replicas.some((t) => t.replica === replica)) replicas.push({ replica, title: inputs.timelines[replica]!.title });

  const petname = inputs.petname ?? (() => null);
  const linkUp = inputs.feed.configured && inputs.feed.routes.some((r) => r.connection === "live");
  const threads = replicas.map(({ replica, title }): ThreadListItem => {
    const timeline = inputs.timelines[replica];
    const profile = inputs.profiles[replica];
    const route = inputs.feed.routes.find((r) => r.replica === replica);
    // As shell-kit counts pending: an id the relay refused in the last sync is not acknowledged, whatever the
    // saved set says (carry-over keeps old acks).
    const refused = new Set((route?.refused ?? []).map(([id]) => id));
    const acked = new Set((profile?.acked ?? []).filter((id) => !refused.has(id)));
    const counted = timeline?.messages.filter((m) => m.standing === "honored") ?? [];
    const last = counted[counted.length - 1];
    const connection = route?.connection ?? null;
    return {
      replica,
      title: timeline?.title || title,
      held: timeline !== undefined,
      archived: timeline?.archived ?? false,
      last: last ? { text: last.text, author: last.author, authorPetname: petname(last.author), removed: last.removed } : null,
      unreadCount: timeline?.unreadCount ?? 0,
      waitingCount: (profile?.outbox ?? []).filter((id) => !acked.has(id)).length,
      connection,
      routeNotConnected: linkUp && connection !== "live",
    };
  });
  return { threads };
}
