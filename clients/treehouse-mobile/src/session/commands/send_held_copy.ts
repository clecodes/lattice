import { carrierPeerErrorReason } from "@treetopdevs/lattice-client";
import type { CarrierOpFrame } from "@treetopdevs/lattice-client";
import { ok, refuse } from "../outcomes";
import type { Outcome, SendCopyRefusal } from "../outcomes";
import type { FeedState, RelayLink, ReplicaStore, RouteCopyConnection, TreehouseProduct } from "../ports";

// Row 625 (AF-1 relay loss, Core tier): compare what this phone holds and has checked with what the relay
// advertises, route by route, and, when the relay holds nothing this phone lacks, send the held frames the relay
// is missing back to it, one `relay` message per frame, in causal order, Space first. Ordinary sync cannot do
// this: it re-offers only this device's own outbox, so on an emptied relay its posts come back `pending`.
//
// Nothing is signed except each connection's hello, nothing is written to the store and nothing reaches the
// outbox. The frames sent are the held bytes as they are, so their ids stay the same. A phone that missed ops
// reseeds a smaller set and cannot tell, so no result claims the history is whole. Every frame sent is
// plaintext to whoever runs the relay, who may also drop it (Plan 177 D1); the demo copy says so.

export type RelayCopyVerdict = "same" | "relay_empty" | "relay_behind" | "relay_differs";

export interface RelayCopyRoute {
  replica: string;
  product: TreehouseProduct;
  /** Frames this phone holds for the route. */
  held: number;
  /** Ids the relay advertises for the route. */
  relayHolds: number;
  /** Ids the relay advertises that this phone does not hold, sorted. */
  relayOnly: string[];
  /** Held frames the relay does not advertise. */
  missingOnRelay: number;
  /** Their ids, sorted: what a confirmation of this check approves sending (row 625 review). */
  missingIds: string[];
  verdict: RelayCopyVerdict;
}

export interface RelayCopyCheck {
  routes: RelayCopyRoute[];
  /**
   * Held replicas with no configured route (a later manifest dropped one), sorted. They are neither checked nor
   * sent, so no line may claim the relay holds everything this phone holds while this is non-empty (row 625 review).
   */
  unrouted: string[];
  overall: "nothing_to_send" | "can_send" | "relay_differs";
}

/**
 * `relay_differs`: a later route's own advertise listed an id this phone lacks after an earlier route was sent
 * (row 680); nothing is sent on that route or after it, and what earlier routes took stays.
 */
export type SendCopyStop = "read_only" | "log_full" | "unavailable" | "rate_limited" | "pending" | "rejected" | "relay_differs";

export interface SendCopyRouteResult {
  replica: string;
  /** Frames sent (each counted once, however many rate-limited retries it took). */
  offered: number;
  accepted: number;
  /** An empty report: the relay already held the frame (another phone sent it in the same window). */
  alreadyThere: number;
  /** Ids the relay advertises after the send, or null when the send stopped and that last ask failed too. */
  relayNowHolds: number | null;
  /** The relay's advertised ids include every id this phone held for the route when the send dialled it. */
  complete: boolean;
}

export interface SendCopyResult {
  routes: SendCopyRouteResult[];
  /** As in RelayCopyCheck: held replicas with no route, never checked or sent in this run. */
  unrouted: string[];
  /** Where the send stopped, or null. `acceptedBeforeStop` counts every frame accepted in this run, on any route. */
  stopped: null | { replica: string; reason: SendCopyStop; acceptedBeforeStop: number };
}

/**
 * sendHeldCopy's outcome. A `nothing_to_send` refusal carries the send's own check's unrouted count, so its line
 * never uses an earlier check's (row 681).
 */
export type SendCopyOutcome = Outcome<SendCopyResult, SendCopyRefusal> | { ok: false; reason: "nothing_to_send"; unrouted: number };

export interface SendCopyContext {
  store: ReplicaStore;
  link: RelayLink;
  /** Waits between rate-limited retries; tests pass a fake clock's. */
  sleep(ms: number): Promise<void>;
  /**
   * Asked before each connection and each frame: null to go on, or why to stop now (the session closed, or the
   * person paused sync). The open connection is closed and nothing more is sent.
   */
  interrupted(): SendCopyRefusal | null;
}

/** Thrown inside a route's connection to leave it (closing it) when the run must stop. */
class Interrupted extends Error {
  constructor(readonly reason: SendCopyRefusal) {
    super(reason);
  }
}

/** As shell-kit's sync: one relay token refills in about 83 ms, and 40 stalls in a row give up. */
const STALL_SLEEP_MS = 250;
const MAX_STALLS = 40;

/**
 * Kahn's sort over `deps` within `frames` (a dep outside the set is taken as already held by the relay); among the
 * frames that are ready, the smallest id goes first, so the order is the same on every phone.
 */
export function causalOrder(frames: readonly CarrierOpFrame[]): CarrierOpFrame[] {
  const byId = new Map(frames.map((f) => [f.id, f]));
  const waiting = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const frame of byId.values()) {
    const inside = [...new Set(frame.deps)].filter((dep) => byId.has(dep));
    waiting.set(frame.id, inside.length);
    for (const dep of inside) {
      const list = dependents.get(dep);
      if (list) list.push(frame.id);
      else dependents.set(dep, [frame.id]);
    }
  }
  const ready = new IdHeap();
  for (const id of byId.keys()) if (waiting.get(id) === 0) ready.push(id);
  const out: CarrierOpFrame[] = [];
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    out.push(byId.get(id)!);
    for (const next of dependents.get(id) ?? []) {
      const left = waiting.get(next)! - 1;
      waiting.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  // A cycle cannot occur between content-addressed frames; if it did, the rest goes last, by id.
  if (out.length < byId.size) {
    const placed = new Set(out.map((f) => f.id));
    out.push(...[...byId.values()].filter((f) => !placed.has(f.id)).sort((a, b) => (a.id < b.id ? -1 : 1)));
  }
  return out;
}

/** A binary min-heap of ids under `<`, so wide fan-out stays O(n log n) (row 625 review). */
class IdHeap {
  private readonly items: string[] = [];
  push(id: string): void {
    const a = this.items;
    a.push(id);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!(a[i]! < a[parent]!)) break;
      [a[i], a[parent]] = [a[parent]!, a[i]!];
      i = parent;
    }
  }
  pop(): string | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let min = i;
        if (l < a.length && a[l]! < a[min]!) min = l;
        if (r < a.length && a[r]! < a[min]!) min = r;
        if (min === i) break;
        [a[i], a[min]] = [a[min]!, a[i]!];
        i = min;
      }
    }
    return top;
  }
}

/**
 * The held replicas that have a configured route, Space first, then the rest in store order; and the held replicas
 * that have none, sorted (reported, never skipped silently).
 */
function routedReplicas(
  store: ReplicaStore,
  feed: FeedState,
): { targets: { replica: string; product: TreehouseProduct }[]; unrouted: string[] } {
  const routed = new Set(feed.routes.map((r) => r.replica));
  const all = store.replicas();
  const held = all.filter((r) => routed.has(r.replica));
  const unrouted = all.filter((r) => !routed.has(r.replica)).map((r) => r.replica).sort();
  return { targets: [...held.filter((r) => r.product === "Treehouse.Space"), ...held.filter((r) => r.product !== "Treehouse.Space")], unrouted };
}

/** A hello the relay refused (shell-kit's feed treats the same errors as `refused`, never retried). */
function refusedHello(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return (
    text.startsWith("carrier hello ") ||
    text === "malformed carrier hello" ||
    text === "carrier peer error: unauthenticated" ||
    carrierPeerErrorReason(error) === "unauthenticated"
  );
}

function compare(replica: string, product: TreehouseProduct, heldIds: Set<string>, relayIds: readonly string[]): RelayCopyRoute {
  const relay = new Set(relayIds);
  const relayOnly = [...relay].filter((id) => !heldIds.has(id)).sort();
  const missingIds = [...heldIds].filter((id) => !relay.has(id)).sort();
  const missingOnRelay = missingIds.length;
  const verdict: RelayCopyVerdict =
    relayOnly.length > 0 ? "relay_differs" : missingOnRelay === 0 ? "same" : relay.size === 0 ? "relay_empty" : "relay_behind";
  return { replica, product, held: heldIds.size, relayHolds: relay.size, relayOnly, missingOnRelay, missingIds, verdict };
}

const heldFrames = (store: ReplicaStore, replica: string) => store.profile(replica)?.frames ?? [];

/** Run `run` over one route's connection, turning a refused hello into no_relay_access and anything else into link_failed. */
async function onRoute<T>(ctx: SendCopyContext, replica: string, run: (c: RouteCopyConnection) => Promise<T>): Promise<Outcome<T, SendCopyRefusal>> {
  const stop = ctx.interrupted();
  if (stop !== null) return refuse(stop);
  try {
    return ok(await ctx.link.withRoute(replica, run));
  } catch (error) {
    if (error instanceof Interrupted) return refuse(error.reason);
    // Backgrounding or closing the session closes the socket under the run: report why, not a failed link.
    const halt = ctx.interrupted();
    if (halt !== null) return refuse(halt);
    return refuse(refusedHello(error) ? "no_relay_access" : "link_failed");
  }
}

/** Advertise on every routed replica and compare. Reads only. The caller has run the guards. */
export async function checkRelayCopy(ctx: SendCopyContext): Promise<Outcome<RelayCopyCheck, SendCopyRefusal>> {
  const feed = ctx.link.state();
  const { targets, unrouted } = routedReplicas(ctx.store, feed);
  if (targets.length === 0) return refuse("link_failed");
  if (feed.routes.some((r) => r.connection === "refused" && targets.some((t) => t.replica === r.replica))) return refuse("no_relay_access");
  const routes: RelayCopyRoute[] = [];
  for (const { replica, product } of targets) {
    const advertised = await onRoute(ctx, replica, (c) => c.advertise());
    if (!advertised.ok) return advertised;
    routes.push(compare(replica, product, new Set(heldFrames(ctx.store, replica).map((f) => f.id)), advertised.value));
  }
  const overall = routes.some((r) => r.verdict === "relay_differs")
    ? "relay_differs"
    : routes.every((r) => r.verdict === "same")
      ? "nothing_to_send"
      : "can_send";
  return ok({ routes, unrouted, overall });
}

/**
 * Check again, then send. `relay_differs` and `nothing_to_send` refuse with nothing sent on any route. A relay
 * stop (read_only, log_full, unavailable, rate_limited past the retry bound, a pending or refused frame, or a later route
 * that now differs after earlier routes sent frames) ends the run and is reported in `stopped`; what the relay
 * took stays.
 */
export async function sendHeldCopy(
  ctx: SendCopyContext,
  /**
   * The frame ids the user approved (a confirmed check's `missingIds`). Only these are sent: a frame authored or
   * received after the confirmation was shown is never handed to the relay operator unapproved. Omitted: every
   * held frame the relay lacks.
   */
  approved?: readonly string[],
): Promise<SendCopyOutcome> {
  const allowed = approved === undefined ? null : new Set(approved);
  const check = await checkRelayCopy(ctx);
  if (!check.ok) return check;
  if (check.value.overall === "relay_differs") return refuse("relay_differs");
  if (check.value.overall === "nothing_to_send") return { ok: false, reason: "nothing_to_send", unrouted: check.value.unrouted.length };

  const routes: SendCopyRouteResult[] = [];
  let stopped: SendCopyResult["stopped"] = null;
  let acceptedInRun = 0;
  // Every route is dialled again, including one the check found the same: the relay may have lost it since, so a
  // result never repeats the check's observation (row 625 review).
  for (const target of check.value.routes) {
    const sent = await onRoute(ctx, target.replica, async (c) => {
      const frames = heldFrames(ctx.store, target.replica);
      const heldIds = new Set(frames.map((f) => f.id));
      // Advertised again on this connection: another phone may have sent some of them since the check. A relay
      // that now holds an id this phone lacks is a difference: nothing (more) is sent.
      const before = new Set(await c.advertise());
      if ([...before].some((id) => !heldIds.has(id))) throw new Interrupted("relay_differs");
      const result: SendCopyRouteResult = { replica: target.replica, offered: 0, accepted: 0, alreadyThere: 0, relayNowHolds: 0, complete: false };
      let stop: SendCopyStop | null = null;
      for (const frame of causalOrder(frames.filter((f) => !before.has(f.id) && (allowed === null || allowed.has(f.id))))) {
        let stalls = 0;
        let counted = false;
        for (;;) {
          const halt = ctx.interrupted();
          if (halt !== null) throw new Interrupted(halt);
          try {
            if (!counted) {
              result.offered++;
              counted = true;
            }
            const report = await c.relay(frame);
            if (report.accepted.includes(frame.id)) {
              result.accepted++;
              acceptedInRun++;
            } else if (report.pending.includes(frame.id)) stop = "pending";
            else if (report.rejected.some(([id]) => id === frame.id) || report.quarantined.some(([id]) => id === frame.id)) stop = "rejected";
            else result.alreadyThere++;
            break;
          } catch (error) {
            const reason = carrierPeerErrorReason(error);
            if (reason === "rate_limited") {
              if (++stalls >= MAX_STALLS) {
                stop = "rate_limited";
                break;
              }
              await ctx.sleep(STALL_SLEEP_MS);
              continue;
            }
            if (reason === "read_only" || reason === "log_full" || reason === "unavailable") stop = reason;
            else if (reason === "malformed") stop = "rejected";
            else throw error;
            break;
          }
        }
        if (stop !== null) break;
      }
      let after: Set<string>;
      try {
        after = new Set(await c.advertise());
      } catch (error) {
        const halt = ctx.interrupted();
        if (halt !== null) throw new Interrupted(halt);
        // The send already stopped: keep that typed stop and what earlier routes took, with no count to report.
        if (stop === null) throw error;
        result.relayNowHolds = null;
        return { result, stop };
      }
      result.relayNowHolds = after.size;
      result.complete = [...heldIds].every((id) => after.has(id));
      return { result, stop };
    });
    if (!sent.ok) {
      // Row 680: a later route that differs keeps what earlier routes sent; with nothing sent yet it is the refusal.
      if (sent.reason !== "relay_differs" || routes.every((r) => r.offered === 0)) return sent;
      stopped = { replica: target.replica, reason: "relay_differs", acceptedBeforeStop: acceptedInRun };
      break;
    }
    routes.push(sent.value.result);
    if (sent.value.stop !== null) {
      stopped = { replica: target.replica, reason: sent.value.stop, acceptedBeforeStop: acceptedInRun };
      break;
    }
  }
  // The feed compares and refreshes its acks on its own sync (ordinary sync, which may ack this phone's own
  // frames); a failure there changes nothing sent here. Not after the session closed or sync was paused.
  if (ctx.interrupted() === null) await ctx.link.syncNow().catch(() => undefined);
  return ok({ routes, unrouted: check.value.unrouted, stopped });
}
