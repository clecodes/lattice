import type { SavedGroup } from "../local/local_store";
import { openSavedGroup } from "../native/app_session";
import type { AppSession, AppSessionDeps } from "../native/app_session";
import type { MobileIdentity } from "../native/custody";
import { REPLACEABLE_INVITATION } from "../session/ceremony/joiner_saga";
import type { JoinerCeremony } from "../session/ceremony/joiner_saga";
import type { FeedState, KeyCustody } from "../session/ports";
import { relayAccess } from "../session/projections/link_status";
import type { TreehouseSession } from "../session/session";
import { createDemoAdmission, demoTransportRealm, TERMINAL_ADMIT_FAILURES } from "./admission";
import type { CreateDemoAdmissionOptions, DemoAdmission, DemoAdmissionState, DemoAdmitResult } from "./admission";
import { ownKeyStopped } from "./copy";
import type { DemoOwnKeyStatus } from "./copy";

// Demo only (row 632, G-1 option (b), phone side): this phone's own key on the demo relay. The key asks the
// demo relay to let it connect, then the saved Group's routes are dialed under the realm the relay derives from
// the key. Everything else keeps the phone's own realm: the identity, the saved Group (the offer's realm), the
// carry-over namespace and the ceremony records. Being let onto the relay is not being in a Group.
//
// Which realm, when (decided in the row 632 brief):
// - routes on another host than the demo origin: no admission call, the offer's realm;
// - admission answered no demo access (404, 405, a non-JSON reply): the offer's realm, so a relay whose operator
//   listed the key in its manifest still works;
// - admission answered 409 `key_in_use`: the relay already lists this key in its manifest, under the realm the
//   operator gave it, which for a joiner is the offer's realm; so the offer's realm (review round 1);
// - anything else (admitted, full, rate limited, unreachable, refused, another realm): the derived realm, so a
//   later re-admit makes the running link valid without a reconfigure. A terminal refusal (refused, another
//   realm) is never asked again by this admission; Reconnect makes a new one.
// - a later answer that would have picked the offer's realm (no demo access or `key_in_use`, after the link dialed
//   the derived realm): the same app session redials the saved routes under the offer's realm (row 645). Only if
//   that redial fails does the status say the link is stopped until Reconnect, which opens the Group again.

export type { DemoOwnKeyStatus };

/**
 * True when every route's host equals the origin's host. Parsed by hand: React Native's URL lacks hostname. The
 * loopback names `localhost` and `127.0.0.1` count as one host (the dev pointer allows either), nothing else.
 */
export function routesOnOrigin(origin: string, routes: readonly { url: string }[]): boolean {
  const host = hostOf(origin);
  return host !== null && routes.length > 0 && routes.every((route) => hostOf(route.url) === host);
}

/**
 * The host, or null when there is none or when the authority (from `://` to the first `/`, `?` or `#`) holds `@` or
 * `\`: a parser that reads either as userinfo, or `\` as a path start, would see another host.
 */
function hostOf(url: string): string | null {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim())?.[1];
  if (authority === undefined || /[@\\]/.test(authority)) return null;
  const match = /^(\[[^\]]*\]|[^:]+)/.exec(authority);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  return host === "localhost" ? "127.0.0.1" : host;
}

/** The realm to dial after an admit answer: undefined (the offer's realm) or the realm derived from the key. */
export function dialRealm(result: DemoAdmitResult, publicKeyBase64: string): string | undefined {
  if (!result.ok && (result.reason === "no_demo_access" || result.reason === "key_in_use")) return undefined;
  return demoTransportRealm(publicKeyBase64);
}

/** A route the relay refused because it does not know this key (shell-kit's refusal text). */
export function refusedUnauthenticated(link: FeedState): boolean {
  return link.routes.some((route) => route.connection === "refused" && /unauthenticated/.test(route.message));
}

/** A route whose last submit the relay stopped with `read_only` (budget spent, cutoff or ceiling). */
export function submitReadOnly(link: FeedState): boolean {
  return link.routes.some((route) => route.submitStopped === "read_only");
}

/**
 * The demo bar's status for this phone's key: the admission's own state, and once admitted, what the link says.
 * `read_only` is a plain state (budget spent, cutoff or ceiling), never an error loop.
 */
export interface OwnKeyContext {
  /** The saved Group's routes are on another host than the demo origin, so nothing is asked. */
  otherRelay?: boolean;
  /** The running link dials the realm derived from the key. */
  dialedDerived?: boolean;
}

export function ownKeyStatus(state: DemoAdmissionState, link: FeedState | null, context: OwnKeyContext = {}): DemoOwnKeyStatus {
  if (context.otherRelay) return "other_relay";
  if (context.dialedDerived && (state.status === "key_in_use" || state.status === "no_demo_access")) return "reconnect_needed";
  switch (state.status) {
    case "idle":
      return state.noKey ? "no_key" : "not_asked";
    case "admitting":
      return "admitting";
    case "readmitting":
      return "reconnecting";
    case "admitted":
      if (link && refusedUnauthenticated(link)) return "reconnecting";
      if (link && submitReadOnly(link)) return "read_only";
      return "admitted";
    default:
      return state.status;
  }
}

/** setTimeout keeps delays in a signed 32-bit int; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

export interface WatchReadmissionOptions {
  /** Called after each attempt, so a status line can follow. */
  onChange?(): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

/**
 * Re-admits after the relay forgot this key (a restart, or a lapsed row): when a route is refused as
 * `unauthenticated`, first one sync (a route that was refused just before the last admit only needs a redial),
 * then one POST, then one sync. One check runs at a time; a throttled POST sets one timer for the end of its
 * window. `read_only` never triggers anything: it is a plain state, retried only by shell-kit's own poll or
 * Sync now.
 */
export function watchReadmission(session: TreehouseSession, admission: DemoAdmission, opts: WatchReadmissionOptions = {}): () => void {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let closed = false;
  let running = false;
  let again = false;
  let timer: unknown = null;
  // One redial before a POST, granted again after each successful admit.
  let freeRedial = true;

  let timerDue = 0;
  // One timer; a later deadline replaces an earlier one, so a longer retry-after is never cut short.
  const schedule = (requested: number) => {
    if (closed) return;
    const ms = Math.min(Math.max(requested, 0), MAX_TIMER_MS);
    const due = Date.now() + ms;
    if (timer !== null) {
      if (due <= timerDue) return;
      clearTimer(timer);
    }
    timerDue = due;
    timer = setTimer(() => {
      timer = null;
      void check();
    }, ms);
  };

  const refused = () => refusedUnauthenticated(session.read().link);

  const sync = async () => {
    try {
      await session.syncNow();
    } catch {
      // A closed or offline session: the next link change checks again.
    }
  };

  async function check(): Promise<void> {
    if (closed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        if (closed || !refused()) continue;
        if (freeRedial && admission.state().status === "admitted") {
          freeRedial = false;
          await sync();
          if (closed || !refused()) continue;
        }
        const result = await admission.readmit();
        opts.onChange?.();
        if (closed) return;
        if (result.ok) {
          // A route that went refused just after this sync respawned the workers needs only a redial: the
          // fresh admission grants one before any further POST.
          await sync();
          freeRedial = true;
        } else if (result.reason === "throttled") {
          schedule(result.retryInMs);
        } else if (result.reason === "no_key" || TERMINAL_ADMIT_FAILURES.includes(result.reason)) {
          // Fail closed: the relay gave an answer that asking again does not change (or there is no key), so nothing
          // is retried; the admission itself returns that answer to any later check without a POST. The status says
          // so; Reconnect opens the saved Group again with a new admission.
          return;
        } else {
          // A failed POST is not retried at once: the timer's check meets the throttle window, and waits it out.
          schedule(Math.max(1_000, (result.retryAfterS ?? 0) * 1_000));
        }
      } while (again && !closed);
    } finally {
      running = false;
    }
  }

  const off = session.subscribe(
    (models) => models.link,
    () => {
      opts.onChange?.();
      void check();
    },
  );
  // A route already refused when the watch starts is handled too: subscribe reports changes only.
  void check();
  return () => {
    closed = true;
    off();
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
}

export interface DemoOwnKey {
  admission: DemoAdmission;
  /** Wraps custody so a newly created key asks the demo relay right away, without blocking create. */
  custody<C extends KeyCustody>(custody: C): C;
  /**
   * Asks the demo relay for an existing key at connect: before any Group is saved, or for a saved Group whose
   * routes are on the demo origin. A Group on another host never sends this key to the demo origin.
   */
  admitFor(group: SavedGroup | null): Promise<void>;
  /** Admission first, then the saved Group's session under the realm this key may dial. */
  openGroup(identity: MobileIdentity, group: SavedGroup): Promise<AppSession>;
  /**
   * The join ceremony whose Group this key opens. After a redial that succeeds, a check still stopped at
   * routes_saved runs again each time the Space route comes live, so it does not wait for a tap on a refusal the
   * redial has cured, nor for a redial that happened in the background. The check reads only the Space, so a Thread
   * route the relay refuses does not hold it back.
   */
  follow(ceremony: Pick<JoinerCeremony, "state" | "subscribe" | "verify">): void;
  /** The realm the last openGroup dialed under. */
  dialedRealm(): string | null;
  status(): DemoOwnKeyStatus;
  /** Row 675: the join does not move by itself: the status says so and the saved Group's Space is not live either. */
  joinStopped(): boolean;
  subscribe(listener: () => void): () => void;
  close(): void;
}

export interface CreateDemoOwnKeyOptions {
  origin: string;
  deps: AppSessionDeps;
  fetch?: CreateDemoAdmissionOptions["fetch"];
  now?(): number;
  /** Minimum time between re-admission POSTs; 60 s by default. */
  readmitIntervalMs?: number;
}

export function createDemoOwnKey(opts: CreateDemoOwnKeyOptions): DemoOwnKey {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  let custodyRef: KeyCustody | null = null;
  let knownKey: string | null = null;
  let session: TreehouseSession | null = null;
  let tracked: AppSession | null = null;
  let detach: (() => void) | null = null;
  /** Ends the re-admission watch, which a redial under the offer's realm no longer needs. */
  let stopWatch: (() => void) | null = null;
  let dialed: string | null = null;
  let dialedDerived = false;
  /** The app session a redial is under way on. */
  let redialing: AppSession | null = null;
  // The realm the saved Group names: a link already dialing it needs no redial.
  let offerRealm: string | null = null;
  /** The saved Group's Space, whose route decides joining. */
  let space: string | null = null;
  // Set by a redial until the followed ceremony has left routes_saved.
  let checkDue = false;
  let offCheck: (() => void) | null = null;
  let followed: Parameters<DemoOwnKey["follow"]>[0] | null = null;
  // The last Group asked about (admitFor or openGroup) is on another host than the demo origin.
  let otherRelay = false;
  let closed = false;
  // close() settles an open still waiting on the relay's admission or the key store, so a reconnect never waits on them.
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => (stop = () => reject(new Error("own_key_closed"))));
  stopped.catch(() => undefined);

  const admission = createDemoAdmission({
    origin: opts.origin,
    async publicKey() {
      if (custodyRef) {
        const key = await custodyRef.publicKey();
        if (key !== null) knownKey = key;
      }
      return knownKey;
    },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.readmitIntervalMs === undefined ? {} : { minIntervalMs: opts.readmitIntervalMs }),
  });
  const offAdmission = admission.subscribe(() => {
    redialIfStopped();
    notify();
  });

  /**
   * Row 645: the link dialed the derived realm and the answer now picks another, the offer's, so redial under it.
   * `dialedDerived` is cleared before the await, so one answer redials once. A redial that fails restores it (the
   * status then reads reconnect_needed), unless another app session replaced this one.
   */
  function redialIfStopped(): void {
    const app = tracked;
    const { status } = admission.state();
    if (closed || !app || !dialedDerived || knownKey === null || dialed === offerRealm) return;
    if (status !== "key_in_use" && status !== "no_demo_access") return;
    if (dialRealm({ ok: false, reason: status }, knownKey) !== undefined) return;
    dialedDerived = false;
    stopWatch?.();
    stopWatch = null;
    redialing = app;
    const over = () => {
      if (redialing === app) redialing = null;
      // Its lease ended, or another app session replaced this one.
      return closed || tracked !== app;
    };
    void app.redial().then(
      () => {
        if (over()) return;
        dialed = app.routeConfig.localRealm;
        notify();
        checkDue = true;
        watchCheck();
      },
      () => {
        if (over()) return;
        dialedDerived = true;
        notify();
      },
    );
  }

  /**
   * While a check is due: run it once no step of the followed ceremony runs and the Space route is live, and again
   * each time it comes back live, until the ceremony leaves routes_saved. A redial on a stopped link dials nothing, so
   * a check right after it would be refused and never asked again.
   */
  function watchCheck(): void {
    offCheck?.();
    offCheck = null;
    const ceremony = followed;
    const on = session;
    if (!checkDue || !ceremony || !on || space === null) return;
    let ran = false;
    let done = false;
    const offs: (() => void)[] = [];
    const off = () => {
      done = true;
      offs.splice(0).forEach((stop) => stop());
    };
    const finished = () => {
      checkDue = false;
      off();
      offCheck = null;
    };
    const check = () => {
      if (done || closed || session !== on) return;
      if (relayAccess(on.read().link, space) !== "admitted") {
        ran = false;
        return;
      }
      const view = ceremony.state();
      if (view.busy) return;
      // A replacement offer under review covers the step: Cancel brings routes_saved back.
      if (view.step === "offer_reviewed") return;
      if (view.step !== "routes_saved") {
        return finished();
      }
      if (ran) return;
      ran = true;
      // Not in the same turn: Confirm on a replacement offer checks it itself, and that one is enough.
      setTimeout(() => {
        if (done || closed || session !== on) return;
        const now = ceremony.state();
        // Confirm's own check, or a tapped one: it began with the Space live, so it stands for this one, also refused.
        if (now.busy && now.step === "routes_saved") return;
        if (now.busy || now.step !== "routes_saved") {
          ran = false;
          return check();
        }
        void ceremony.verify().then((verified) => {
          // Asking again does not bring a dead invitation back.
          if (!verified.ok && REPLACEABLE_INVITATION.has(verified.reason) && !done) finished();
        });
      }, 0);
    };
    offs.push(on.subscribe((models) => models.link, check), ceremony.subscribe(check));
    offCheck = off;
    check();
  }

  async function transportRealm(identity: MobileIdentity, group: SavedGroup): Promise<string | undefined> {
    otherRelay = !routesOnOrigin(opts.origin, group.routes);
    notify();
    if (otherRelay) return undefined;
    return dialRealm(await Promise.race([admission.ensure(), stopped]), identity.publicKeyBase64);
  }

  /** The app session before is closed or closing: a late answer is for the next one. */
  function untrack(): void {
    detach?.();
    detach = null;
    stopWatch?.();
    stopWatch = null;
    tracked = null;
    dialedDerived = false;
  }

  /** Watch this app session (and the one a re-sync replaces it with) for a relay that forgot the key. */
  function track(opened: AppSession, publicKeyBase64: string, group: SavedGroup): AppSession {
    untrack();
    tracked = opened;
    session = opened.session;
    offerRealm = group.localRealm;
    space = group.space;
    dialed = opened.routeConfig.localRealm;
    // Judged by what it dials, so a re-sync opened before a redial is not taken for one after it. A Group on
    // another host is never watched, whatever realm its offer names: the watch sends this key to the demo origin.
    dialedDerived = routesOnOrigin(opts.origin, group.routes) && dialed === demoTransportRealm(publicKeyBase64);
    if (!closed) detach = opened.session.subscribe((models) => models.link, notify);
    if (dialedDerived && !closed) stopWatch = watchReadmission(opened.session, admission, { onChange: notify });
    const resync = opened.resync.bind(opened);
    // The re-synced session keeps the same config, so the same realm; the watch moves to it.
    // The supersede check travels through: a role switch or Reconnect mid-re-sync must still save nothing.
    opened.resync = async (current) => track(await resync(current), publicKeyBase64, group);
    // The answer may have arrived while the session opened.
    redialIfStopped();
    watchCheck();
    notify();
    return opened;
  }

  return {
    admission,
    custody<C extends KeyCustody>(inner: C): C {
      custodyRef = inner;
      return new Proxy(inner, {
        get(target, prop, receiver) {
          if (prop === "create")
            return async () => {
              const created = await target.create();
              knownKey = created;
              if (!closed) void admission.ensure().catch(() => undefined);
              return created;
            };
          return Reflect.get(target, prop, receiver);
        },
      });
    },
    async admitFor(group) {
      if (closed) return;
      otherRelay = group !== null && !routesOnOrigin(opts.origin, group.routes);
      notify();
      if (otherRelay) return;
      await admission.ensure().catch(() => undefined);
    },
    async openGroup(identity, group) {
      knownKey = identity.publicKeyBase64;
      if (closed) throw new Error("own_key_closed");
      untrack();
      const realm = await transportRealm(identity, group);
      const opened = await openSavedGroup(opts.deps, identity, group, realm === undefined ? {} : { transportRealm: realm });
      return track(opened, identity.publicKeyBase64, group);
    },
    follow(ceremony) {
      followed = ceremony;
    },
    dialedRealm: () => dialed,
    status(): DemoOwnKeyStatus {
      let link: FeedState | null = null;
      try {
        link = session?.read().link ?? null;
      } catch {
        link = null;
      }
      return ownKeyStatus(admission.state(), link, { otherRelay, dialedDerived: dialedDerived && dialed !== offerRealm });
    },
    joinStopped() {
      return ownKeyStopped(this.status()) && (session === null || relayAccess(session.read().link, space) !== "admitted");
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      stop();
      // The lease closes the session only after its parts: until then a redial still draining would dial again.
      void redialing?.session.background().catch(() => undefined);
      untrack();
      offCheck?.();
      offCheck = null;
      offAdmission();
      admission.close();
      listeners.clear();
    },
  };
}
