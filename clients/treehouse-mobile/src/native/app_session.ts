import type { CarrierRoute } from "@treetopdevs/lattice-shell-kit";
import { identityLocalStore } from "../local/local_store";
import type { LocalStore, SavedGroup } from "../local/local_store";
import { carryOverLegacyProfiles } from "../session/carry_over";
import type { CarryOverResult } from "../session/carry_over";
import type { Clock, HeldProfile, KeyCustody, RelayLink, RouteConfig, TreehouseProduct } from "../session/ports";
import { honoredCommands, viewReplica } from "../session/projections/replica_view";
import { projectSessionStatus } from "../session/projections/session_status";
import type { SessionPhase } from "../session/projections/session_status";
import { createFeedRelayLink, createTreehouseSession, waitingIds } from "../session/session";
import type { FeedRelayLinkOptions, TreehouseSession } from "../session/session";
import { sessionRouteValidators, SPACE_PREFIX, THREAD_PREFIX } from "../session/route_validators";
import type { MobileIdentity } from "./custody";
import { legacyNamespaceOf } from "./legacy_snapshot";
import { replicaDbName, SqliteReplicaStore } from "./sqlite_replica_store";
import type { ReplicaDb } from "./sqlite_replica_store";

// M1a.7 stage 1: the app's composition root for one identity, over the real adapters. It replaces the M0
// host bridge: the session owns the only merge path (its gated mergeSync), the ReplicaStore is SQLite, the
// LocalStore is the caller's durable one, and the M0 snapshot is carried over before the session opens so no
// unsynced post is stranded. It takes plain routes and an identity; it knows nothing of the demo.

/** One route plus the product it carries; the store adopts each replica before the first pull. */
export type AppRoute = CarrierRoute & { product: TreehouseProduct };

export interface AppSessionDeps {
  /** The device-local store, opened once by the caller (expo-sqlite on the phone). Never in memory in the app. */
  local: LocalStore;
  clock: Clock;
  /** Opens one replica database by file name. */
  openReplicaDb(name: string): Promise<ReplicaDb>;
  /** The M0 snapshot's profiles for one namespace, read only, or null when there is none. */
  readLegacyProfiles(namespace: string): Promise<Record<string, HeldProfile> | null>;
  link?: FeedRelayLinkOptions;
}

export interface AppSessionConfig {
  identity: MobileIdentity;
  routes: readonly AppRoute[];
  /**
   * The realm the link dials under, when the relay assigned this key another transport realm than the identity's
   * (row 632). Only the link uses it: the identity, the carry-over namespace and the saved Group keep their own.
   */
  transportRealm?: string;
}

/**
 * Opens the app session for the Group this phone joined (M2.2): the routes and the transport realm the admin
 * assigned come from the saved Group, the key from the device key store.
 */
export function openSavedGroup(
  deps: AppSessionDeps,
  identity: MobileIdentity,
  group: SavedGroup,
  opts: { transportRealm?: string } = {},
): Promise<AppSession> {
  return openAppSession(deps, {
    identity: { ...identity, realm: group.localRealm },
    routes: group.routes,
    ...(opts.transportRealm === undefined ? {} : { transportRealm: opts.transportRealm }),
  });
}

/** The carry-over result, or why the M0 snapshot could not be read at all. Null when there was nothing to carry. */
export type CarryOverReport = CarryOverResult | { ok: false; replica: null; reason: string } | null;

export interface AppSession {
  session: TreehouseSession;
  carryOver: CarryOverReport;
  /** Thread routes whose replica could not be adopted; they are not configured. A Space that cannot rejects the open. */
  adoptFailed: { replica: string; reason: string }[];
  /** Which store this key opened: 0 first, one more after each re-sync. */
  epoch: number;
  storeName: string;
  /**
   * The relay addresses this session dials (M1b.7, Group tab Relay card): each configured route's origin,
   * once. Configuration, not a protocol fact, so it is owned here, where the routes are known.
   */
  relayAddresses: string[];
  /**
   * The realm and routes the session's link was configured with (row 624): the admin ceremony takes an offer's
   * routes from it, so the offer names exactly what this phone dials.
   */
  routeConfig: RouteConfig;
  /**
   * Re-sync from the relay into a fresh store (04, history_invalid; the caller has asked for confirmation).
   * The failed store is left as it is: nothing is deleted or rewritten. Rejects with `history_ok` otherwise.
   * The fresh session opens (with verified history) before the pointer is saved and before this one closes;
   * on any failure the pointer is unchanged and this one stays open, so the caller keeps a usable
   * (history_invalid) session; once the pointer is saved the fresh session is returned even if closing this one
 * fails. A close() before the pointer write is queued rejects it with `session_closed` and saves nothing. A
 * second call while one runs shares it, so one fresh store is opened. `current`,
   * when given, is asked just before the pointer is saved: false (a reconnect or role switch superseded this
   * re-sync) closes the fresh session, saves nothing and rejects with `resync_superseded`. Both checks run
   * before the write is queued; a close or a supersession while that one write is in flight still saves the
   * pointer, which then names a store that opened with verified history.
   */
  resync(current?: () => boolean): Promise<AppSession>;
  /**
   * Dial the saved routes under another transport realm (row 645): the identity's own when `transportRealm` is
   * absent. Same session and store; `routeConfig` and a later re-sync follow. A running link redials every route,
   * a stopped one keeps the config for its next start. Rejects `session_closed` after close().
   */
  redial(transportRealm?: string): Promise<void>;
  /**
   * The commands this store holds that the relay has not acknowledged, counted from the store, not the read models
   * (which are empty when history fails). What an unreadable replica holds cannot be counted.
   */
  unsentCount(): number;
  /**
   * The session phase of this key as the held frames show it, also when history fails (the read models then report
   * history_invalid before they look at the Space). Judged from the store and only used to refuse a discard, so it
   * takes the frames unverified. A key ever admitted there and not a member now reads as removed, also once invited
   * again. Null when the held Space cannot be judged.
   */
  heldPhase(): SessionPhase | null;
  /**
   * Closes the session, then the replica database handle once its queued writes have settled. Calls share one close
   * until it fails, an openAppSession of the same replica file waits for a close that has started, and the session
   * cannot be opened again.
   */
  close(): Promise<void>;
}

/**
 * For a shared resource the caller caches as a promise (the LocalStore, the M0 file): when `opening` rejects,
 * `forget` runs with it, so the caller drops the failed promise and the next connect opens again instead of
 * rethrowing the same error until the app restarts. Returns `opening` unchanged.
 */
export function forgetOnReject<T>(opening: Promise<T>, forget: (failed: Promise<T>) => void): Promise<T> {
  opening.catch(() => forget(opening));
  return opening;
}

/** The distinct `scheme://host[:port]` of each route URL, in route order. Path and query are dropped. */
export function relayOrigins(routes: readonly { url: string }[]): string[] {
  const origins = routes.map((r) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(r.url)?.[0] ?? r.url);
  return [...new Set(origins)];
}

/** KeyCustody over an already-loaded identity (a demo seed or the Keychain device key). */
export function identityCustody(identity: MobileIdentity): KeyCustody {
  return {
    status: async () => "available",
    publicKey: async () => identity.publicKeyBase64,
    create: async () => {
      throw new Error("key_exists");
    },
    sign: async (bytes) => identity.signer.sign(bytes),
  };
}

export function legacyNamespace(identity: MobileIdentity): string {
  return legacyNamespaceOf(identity.realm, identity.fingerprint);
}

/** The replica database file for one key and epoch. Epoch 0 is M1a.2's file name. */
export function replicaStoreName(publicKeyBase64: string, epoch: number): string {
  const base = replicaDbName(publicKeyBase64);
  return epoch === 0 ? base : base.replace(/\.db$/, `_r${epoch}.db`);
}

export function epochFor(local: LocalStore, publicKeyBase64: string): number {
  const epoch = local.setting("replicaStoreEpochs")[publicKeyBase64];
  return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 0;
}

/**
 * Refuses, before any store is opened, a route set the link would refuse, and a route whose product disagrees with
 * its replica name (row 661): the link counts Spaces by name and the store by product, so both are checked. A
 * refused set leaves no row behind.
 */
function checkRoutes(routes: readonly AppRoute[]): void {
  sessionRouteValidators().validateRoutes(
    routes.map(({ replica, url, expectedPeerRealm, expectedPeerPubkey }) => ({ replica, url, expectedPeerRealm, expectedPeerPubkey })),
  );
  for (const { replica, product } of routes)
    if (!replica.startsWith(product === "Treehouse.Space" ? SPACE_PREFIX : THREAD_PREFIX)) throw new Error("replica_product_mismatch");
}

/** How many epochs above the current one are tried for a store holding no replica. */
const FRESH_STORE_TRIES = 32;

/**
 * The first store epoch above this key's current one whose store opens and holds no replica (rows 666, 635): a
 * discard moves there, so the Group left behind is neither rewritten nor read again. A failed re-sync can leave
 * rows one above the current epoch, which is why each is looked into.
 */
export async function freshStoreEpoch(deps: AppSessionDeps, publicKeyBase64: string): Promise<number> {
  const current = epochFor(deps.local, publicKeyBase64);
  for (let epoch = current + 1; epoch <= current + FRESH_STORE_TRIES; epoch++) {
    const store = new SqliteReplicaStore(() => deps.openReplicaDb(replicaStoreName(publicKeyBase64, epoch)), deps.clock);
    try {
      await store.open();
      if (store.replicas().length === 0) return epoch;
    } catch {
      // A store that cannot open is not an empty one.
    } finally {
      await store.close().catch(() => undefined);
    }
  }
  throw new Error("no_fresh_store");
}

/** Replica files being closed, per LocalStore and store name. An entry never rejects. */
const closesInProgress = new WeakMap<LocalStore, Map<string, Promise<unknown>>>();

/** Records `run` as a close of `storeName` until it and every earlier close of that file have settled. */
function trackClose(local: LocalStore, storeName: string, run: Promise<void>): Promise<void> {
  const names = closesInProgress.get(local) ?? new Map<string, Promise<unknown>>();
  closesInProgress.set(local, names);
  const entry = Promise.allSettled([names.get(storeName), run]);
  names.set(storeName, entry);
  // Registered before any waiter, so the entry is gone when one resumes.
  void entry.then(() => {
    if (names.get(storeName) === entry) names.delete(storeName);
  });
  return run;
}

export async function openAppSession(deps: AppSessionDeps, config: AppSessionConfig, atEpoch?: number): Promise<AppSession> {
  const { identity } = config;
  checkRoutes(config.routes);
  // Closes are looked up and recorded against this one, whatever `deps.local` names later.
  const local = deps.local;
  // A re-sync opens its fresh store by epoch before the pointer names it (closing review, Codex).
  let epoch: number;
  let storeName: string;
  for (;;) {
    epoch = atEpoch ?? epochFor(local, identity.publicKeyBase64);
    storeName = replicaStoreName(identity.publicKeyBase64, epoch);
    const pending = closesInProgress.get(local)?.get(storeName);
    if (!pending) break;
    // The pointer may move while this waits, so it is read again.
    await pending;
  }
  // One handle per store: the session's open() opens the store again and must reuse it.
  // A throw is kept as a rejection, so the opener is not called again after the check above.
  let db: Promise<ReplicaDb> | null = null;
  const store = new SqliteReplicaStore(() => (db ??= (async () => deps.openReplicaDb(storeName))()), deps.clock);

  let carryOver: CarryOverReport = null;
  const adoptFailed: { replica: string; reason: string }[] = [];
  let storeOpened = false;
  try {
    await store.open();
    storeOpened = true;
  } catch {
    // session.open() opens it again and reports history_invalid with the reason; nothing is carried.
  }
  if (storeOpened) {
    // Only the first store carries the M0 snapshot. A re-sync store is the person's confirmed choice to start
    // from the relay, so the snapshot (left untouched on disk) is not imported again.
    if (epoch === 0) {
      try {
        const legacy = await deps.readLegacyProfiles(legacyNamespace(identity));
        // Verified first, writes nothing on failure, idempotent: a relaunch carries nothing new.
        if (legacy && Object.keys(legacy).length > 0) carryOver = await carryOverLegacyProfiles(store, legacy);
      } catch (error) {
        carryOver = { ok: false, replica: null, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    // Adopt only writes the replica row; the first pull fills it through the session's gated mergeSync.
    for (const route of config.routes) {
      try {
        await store.adopt(route.replica, route.product);
      } catch (error) {
        adoptFailed.push({ replica: route.replica, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  // A carry-over that failed its check is a verify failure on launch (03): history_invalid, never online, so
  // the M0 posts it could not carry are not silently left behind by a session that looks healthy.
  const blocked = carryOver && !carryOver.ok ? { ok: false as const, replica: carryOver.replica, reason: `carry_over: ${carryOver.reason}` } : undefined;

  let link: RelayLink | null = null;
  const session = createTreehouseSession({
    custody: identityCustody(identity),
    store,
    clock: deps.clock,
    // Drafts and read markers are this key's own; settings (the store pointer, sync) stay on the device.
    local: identityLocalStore(local, identity.publicKeyBase64),
    link: (host) => (link = createFeedRelayLink(host, deps.link)),
    blockedHistory: blocked,
  });
  // A route whose replica could not be adopted has no row to sync into, so it is not dialled.
  const routes = config.routes.filter((route) => !adoptFailed.some((failed) => failed.replica === route.replica));
  const routeConfig: RouteConfig = {
    localRealm: config.transportRealm ?? identity.realm,
    routes: routes.map(({ replica, url, expectedPeerRealm, expectedPeerPubkey }) => ({
      replica,
      url,
      expectedPeerRealm,
      expectedPeerPubkey,
    })),
  };
  // The handle is released even when the session's own close rejects; that rejection is still the caller's.
  const closeAll = async () => {
    try {
      await session.close();
    } finally {
      await store.close();
    }
  };
  // One close at a time, shared by every caller. A failed one is forgotten, so a later call runs again.
  let closing: Promise<void> | null = null;
  const closeOnce = (): Promise<void> => {
    if (closing) return closing;
    // Recorded before the drain starts: what the drain calls on the way may ask for a close or an open.
    let start!: (drain: Promise<void>) => void;
    const run = (closing = trackClose(local, storeName, new Promise<void>((resolve) => (start = resolve))));
    run.catch(() => {
      closing = null;
    });
    start(closeAll());
    return run;
  };
  try {
    await session.open();
    // The first open failed and the session's own open then succeeded: the M0 carry-over and the route adoption
    // above did not run for this store, and goOnline, Sync now or the next foreground would take it online
    // without them. Refuse the session instead (closed below); the caller's next connect opens the store again
    // and runs both. A store that still cannot open is history_invalid as before, not this.
    if (!storeOpened && session.read().history.ok) throw new Error("replica_store_open_interrupted");
    // Without its Space the Group cannot be read or checked: no session, so the next connect adopts again.
    const space = adoptFailed.find((failed) => failed.replica.startsWith(SPACE_PREFIX));
    if (space) throw new Error(`route_adopt_failed: ${space.reason}`);
    await link!.configure(routeConfig);
    // History that failed its check never goes online (04); nor does a key that does not match it, nor a phone
    // whose person turned sync off (the saved setting, read before goOnline would set it).
    if (session.read().history.ok && session.read().status.phase !== "identity_mismatch" && local.setting("syncEnabled"))
      await session.goOnline();
  } catch (error) {
    // The caller never receives this session, so it is closed here (a rejected route set, for one): a retry
    // must not leave a second handle open on the same file.
    await closeOnce().catch(() => undefined);
    throw error;
  }

  let redialed: Promise<unknown> = Promise.resolve();
  let resyncing: Promise<AppSession> | null = null;
  let closed = false;
  // Wrapped before any caller can hold it: once close() is called the session cannot be opened again.
  const reopen = session.open;
  session.open = () => (closed ? Promise.reject(new Error("session_closed")) : reopen());

  // The held Space as heldPhase() last judged it. Frames are only ever added, so the count says whether it changed.
  let judged: { replica: string; count: number; view: ReturnType<typeof viewReplica> } | null = null;

  const opened: AppSession = {
    session,
    carryOver,
    adoptFailed,
    epoch,
    storeName,
    relayAddresses: relayOrigins(routes),
    routeConfig,
    redial(transportRealm) {
      // One at a time: the link reads its realm when it dials, so a second one would change what the first dials.
      const run = redialed.then(async () => {
        if (closed) throw new Error("session_closed");
        const { transportRealm: _previous, ...rest } = config;
        const localRealm = transportRealm ?? identity.realm;
        // Kept only once the link took it: a refused realm is advertised nowhere and no re-sync uses it.
        await link!.configure({ ...routeConfig, localRealm });
        config = transportRealm === undefined ? rest : { ...rest, transportRealm };
        routeConfig.localRealm = localRealm;
      });
      redialed = run.catch(() => undefined);
      return run;
    },
    resync(current) {
      if (closed) return Promise.reject(new Error("session_closed"));
      if (session.read().history.ok) return Promise.reject(new Error("history_ok"));
      if (resyncing) return resyncing;
      const run = (async () => {
        // Open the fresh store first and save the pointer only once it opened with verified history. A fresh
        // store that cannot open is history_invalid, not a throw, so it is checked here: on any failure the
        // fresh session is closed, the pointer still names this store and this session stays open.
        const fresh = await openAppSession(deps, config, epoch + 1);
        const checked = fresh.session.read().history;
        if (!checked.ok) {
          await fresh.close();
          throw new Error(checked.reason);
        }
        // close() may have run while the fresh store opened: nothing would own the fresh session.
        if (closed) {
          await fresh.close();
          throw new Error("session_closed");
        }
        if (current && !current()) {
          await fresh.close();
          throw new Error("resync_superseded");
        }
        try {
          const epochs = deps.local.setting("replicaStoreEpochs");
          await deps.local.setSetting("replicaStoreEpochs", { ...epochs, [identity.publicKeyBase64]: epoch + 1 });
        } catch (error) {
          await fresh.close();
          throw error;
        }
        // This session was history_invalid, so it never went online; closing it after the fresh one opened is safe.
        // The pointer now names the fresh store, so the fresh session is returned whatever this close does: a
        // rejected close is reported and must not leave the caller on a closed session with the fresh one unowned.
        await opened.close().catch((error: unknown) => console.error("closing the replaced session failed", error));
        return fresh;
      })();
      resyncing = run;
      const settle = () => {
        if (resyncing === run) resyncing = null;
      };
      run.then(settle, settle);
      return run;
    },
    unsentCount: () => store.replicas().reduce((n, r) => n + waitingIds(store.profile(r.replica), null).length, 0),
    heldPhase() {
      const held = store.replicas().map((r) => ({ ...r, profile: store.profile(r.replica) }));
      const space = held.find((r) => r.product === "Treehouse.Space");
      try {
        const me = identity.publicKeyBase64;
        const frames = space?.profile?.frames ?? [];
        if (space && (judged?.replica !== space.replica || judged.count !== frames.length))
          judged = { replica: space.replica, count: frames.length, view: viewReplica(space.replica, space.product, frames) };
        const view = space ? judged!.view : null;
        const { phase } = projectSessionStatus({ custody: "available", myKey: me, history: { ok: true }, space: view, held });
        if (view === null || phase === "member") return phase;
        // A key removed and then invited again reads as joining; it was still a member of this Group.
        const wasIn =
          honoredCommands(view, "admit_member").some((op) => op.commandArgs?.[1] === me) ||
          honoredCommands(view, "remove_member").some((op) => op.commandArgs?.[0] === me);
        return wasIn ? "removed" : phase;
      } catch {
        return null;
      }
    },
    close() {
      closed = true;
      return closeOnce();
    },
  };
  return opened;
}
