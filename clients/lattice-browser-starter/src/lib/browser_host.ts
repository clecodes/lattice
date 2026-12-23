import {
  createRouteValidators,
  type CarrierRoute,
  type RouteAlphabet,
  type RouteConfig,
  type RouteValidators,
} from "@treetopdevs/lattice-shell-kit";
import {
  createFeedController,
  createRelayConnector,
  syncRoutes,
  type FeedController,
  type FeedState,
  type HeldProfile,
  type ShellHost,
} from "@treetopdevs/lattice-shell-kit/sync";
import {
  decodeCarrierOpFrame,
  verifyCarrierOp,
  type CarrierOpFrame,
  type CarrierSigner,
  type CommandDecoderMap,
  type ConnectCarrierWebSocketOptions,
  type Verifier,
} from "@treetopdevs/lattice-client";
import alphabet from "../../route_alphabet.json";
import {
  emptySnapshot,
  IndexedDbDemoStorage,
  strictCarrierVerifier,
  strictOpVerifier,
  type DemoIdentity,
  type DemoStorage,
  type PersistedDemoSnapshot,
} from "./custody";
import { decodersForProduct, logEnded, type DemoProduct } from "./products";

export interface DemoEndpoint {
  name: string;
  product: DemoProduct;
  replica: string;
  ws_url: string;
  peer_realm: string;
  peer_pubkey: string;
  relay_realms: string[];
  initial_ops: number;
}

export interface DemoParticipantInfo {
  realm: string;
  pubkey: string;
}

export interface DemoEndpointsManifest {
  mode: string;
  notice: string;
  health: {
    livez: string;
    readyz: string;
  };
  participants: Record<string, DemoParticipantInfo>;
  endpoints: DemoEndpoint[];
  treehouse_routes: CarrierRoute[];
}

export type DemoRole = "steward" | "neighbor" | "observer";

/** The identity `?role=` names, the steward when absent. Any other name, the retired `founder` included, is refused. */
export function demoRoleFromQuery(search: string): DemoRole {
  const param = new URLSearchParams(search).get("role");
  if (param === null) return "steward";
  if (param === "steward" || param === "neighbor" || param === "observer") return param;
  throw new Error(`No demo identity is named "${param}". Choose the steward, the neighbor or the observer.`);
}

export interface BrowserEcosystemHostOptions {
  storage?: DemoStorage;
  webSocket?: ConnectCarrierWebSocketOptions["webSocket"];
  pollMs?: number;
  onStateChange?: () => void;
  onFeedState?: (state: FeedState) => void;
}

/**
 * Multi-product `ShellHost` implementation for browser demo apps.
 * Consumes `@treetopdevs/lattice-shell-kit` directly for route validation,
 * authenticated WebSocket carrier dialing, dependency-closed pull/relay sync,
 * and `ops_available`-driven reactive feeds.
 */
export class BrowserEcosystemHost implements ShellHost {
  readonly maxRoutes = 16;
  readonly verifier: Verifier = strictOpVerifier;
  readonly validators: RouteValidators;

  private readonly storage: DemoStorage;
  private readonly webSocket?: ConnectCarrierWebSocketOptions["webSocket"];
  private readonly pollMs: number;
  private readonly onStateChange?: () => void;
  private readonly onFeedState?: (state: FeedState) => void;

  private namespace = "default";
  private identity: DemoIdentity | null = null;
  private endpoints: DemoEndpoint[] = [];
  private routeConfig: RouteConfig | null = null;
  private snapshot: PersistedDemoSnapshot = { version: 1, namespace: "default", profiles: {} };
  private feed: FeedController | null = null;
  private feedState: FeedState = { configured: false, routes: [] };
  private online = false;
  private writeQueue: Promise<void> = Promise.resolve();
  /** Bumped by every profile switch; a write that was asked for under an older one is refused. */
  private generation = 0;
  private releaseNamespace: () => void = () => {};
  /** Set by `dispose`: a `configure` still under way releases what it staged instead of adopting it. */
  private disposed = false;

  constructor(options: BrowserEcosystemHostOptions = {}) {
    this.storage = options.storage ?? new IndexedDbDemoStorage();
    this.webSocket = options.webSocket;
    this.pollMs = options.pollMs ?? 30_000;
    this.onStateChange = options.onStateChange;
    this.onFeedState = options.onFeedState;

    this.validators = createRouteValidators(alphabet as RouteAlphabet, {
      maxRoutes: this.maxRoutes,
      isReplica: (replica) => replica.startsWith("replica:"),
      isSpace: (replica) => replica.startsWith("replica:treehouse:space:"),
    });
  }

  /**
   * Switch to `identity` and its stored profile. Everything that can fail is staged first and the
   * host state is replaced in one step, so a failed switch keeps the previous identity, namespace,
   * routes and snapshot together. It leaves the host offline either way: the old feed is stopped
   * before the switch and the caller brings the new one online.
   */
  async configure(
    endpoints: DemoEndpoint[],
    identity: DemoIdentity,
    namespace?: string,
  ): Promise<void> {
    if (this.disposed) throw new Error("host_disposed");
    const nextNamespace = namespace ?? `${identity.realm}:${identity.fingerprint}`;
    const routes: CarrierRoute[] = endpoints.map((ep) =>
      this.validators.validateRoute({
        replica: ep.replica,
        url: ep.ws_url,
        expectedPeerRealm: ep.peer_realm,
        expectedPeerPubkey: ep.peer_pubkey,
      }),
    );
    const routeConfig: RouteConfig = {
      localRealm: this.validators.validateLocalRealm(identity.realm),
      routes,
    };

    // The feed is stopped outside the write queue: a sync it has in flight commits through
    // `mergeSync`, which waits on that queue, so stopping from inside it would never finish.
    this.online = false;
    await this.stopFeed();
    this.feed = null;
    // Disposed while the feed stopped: publish nothing and claim nothing for a host that is gone.
    if (this.disposed) throw new Error("host_disposed");
    // The stopped feed's routes are no longer live, whether or not the switch then succeeds.
    this.publishFeedState({ configured: false, routes: [] });

    const sameNamespace = this.identity !== null && nextNamespace === this.namespace;
    let release = this.releaseNamespace;

    try {
      if (!sameNamespace) {
        release = () => {};
        release = (await this.storage.claim?.(nextNamespace)) ?? release;
      }
      // Behind the queued writes, so an append still waiting on a save lands in the profile it was
      // made for, and the stored record is read only after the last write to it.
      await this.serializeWrite(async () => {
        if (this.disposed) throw new Error("host_disposed");
        const snapshot = await this.loadVerified(nextNamespace, endpoints);
        if (this.disposed) throw new Error("host_disposed");
        if (!sameNamespace) this.releaseNamespace();
        this.releaseNamespace = release;
        this.generation++;
        this.endpoints = [...endpoints];
        this.identity = identity;
        this.namespace = nextNamespace;
        this.routeConfig = routeConfig;
        this.snapshot = snapshot;
        this.feedState = { configured: false, routes: [] };
      });
    } catch (error) {
      if (!sameNamespace) release();
      this.onStateChange?.();
      throw error;
    }

    // Disposed after the switch was adopted: `dispose` already released its claim.
    if (this.disposed) throw new Error("host_disposed");
    this.feed = this.buildFeedController();
    this.onStateChange?.();
  }

  /**
   * Load the stored snapshot and keep, per profile, only the frames that decode as carrier frames,
   * pass the strict verifier (id is the hash of the signed bytes, signature by the author), name
   * their own replica and have their dependencies kept. A cached frame is otherwise trusted by every
   * projection, and the relay never re-sends an id the client already advertises, so one altered
   * record would stay on screen and still report `matchesRelay`. The rest of the profile, including
   * unsubmitted frames on other branches, is kept; what was dropped is pulled again.
   */
  private async loadVerified(
    namespace: string,
    endpoints: DemoEndpoint[],
  ): Promise<PersistedDemoSnapshot> {
    const stored = await this.storage.load(namespace);
    const snapshot = emptySnapshot(namespace);
    let rejected = false;
    for (const ep of endpoints) {
      const { profile, dropped } = await this.verifiedProfile(ep.replica, stored.profiles?.[ep.replica]);
      if (dropped) {
        rejected = true;
        console.warn(`Dropped stored frames for ${ep.replica}: they failed verification.`);
      }
      snapshot.profiles[ep.replica] = profile;
    }
    // Overwrite the record now, so the rejected frames cannot be read back by a later load.
    if (rejected) await this.storage.save(snapshot);
    return snapshot;
  }

  /**
   * The verified, dependency-closed part of a stored profile, in stored order, with the outbox and
   * acked ids that still name a kept frame. `dropped` is true when anything stored was left out.
   */
  private async verifiedProfile(
    replica: string,
    stored: unknown,
  ): Promise<{ profile: HeldProfile; dropped: boolean }> {
    const empty = { frames: [], outbox: [], acked: [] };
    if (stored === undefined) return { profile: empty, dropped: false };
    const { frames, outbox, acked } = (stored ?? {}) as Partial<HeldProfile>;
    const strings = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === "string");
    if (!Array.isArray(frames) || !strings(outbox) || !strings(acked)) {
      return { profile: empty, dropped: true };
    }
    let kept: CarrierOpFrame[] = [];
    const seen = new Set<string>();
    for (const raw of frames) {
      try {
        // Decoded first: the signed bytes do not cover every field a projection reads (`v`).
        const frame = decodeCarrierOpFrame(raw);
        if (frame.replica !== replica || seen.has(frame.id)) continue;
        if (!(await verifyCarrierOp(frame, this.verifier)).valid) continue;
        seen.add(frame.id);
        kept.push(frame);
      } catch {
        // Not a carrier frame: left out like any other frame that fails verification.
      }
    }
    // A frame is kept only while every dependency is kept, so drop until nothing else falls out.
    for (;;) {
      const ids = new Set(kept.map((frame) => frame.id));
      const closed = kept.filter((frame) => frame.deps.every((dep) => ids.has(dep)));
      if (closed.length === kept.length) break;
      kept = closed;
    }
    const ids = new Set(kept.map((frame) => frame.id));
    const profile = {
      frames: kept,
      outbox: outbox.filter((id) => ids.has(id)),
      acked: acked.filter((id) => ids.has(id)),
    };
    const dropped =
      kept.length !== frames.length ||
      profile.outbox.length !== outbox.length ||
      profile.acked.length !== acked.length;
    return { profile, dropped };
  }

  /**
   * The feed for the current profile. It reads and commits through a view bound to this generation:
   * `feed.stop()` closes the sockets but does not wait for a sync already verifying pulled frames, so
   * that sync must fail at its commit instead of landing in the profile adopted meanwhile.
   */
  private buildFeedController(): FeedController {
    const host = this.fencedHost();
    const generation = this.generation;
    const connector = createRelayConnector({
      host,
      verifier: strictCarrierVerifier,
      ...(this.webSocket ? { webSocket: this.webSocket } : {}),
    });

    return createFeedController({
      host,
      sync: {
        connect: (route, localRealm, signal) => connector.connect(route, localRealm, signal),
        verifier: this.verifier,
      },
      connect: (route, localRealm, signal) => connector.connectFeed(route, localRealm, signal),
      pollMs: this.pollMs,
      autosyncOnMount: true,
      onState: (state) => {
        if (generation !== this.generation) return;
        this.feedState = state;
        this.onFeedState?.(state);
        this.onStateChange?.();
      },
    });
  }

  async goOnline(): Promise<FeedState> {
    if (this.disposed) throw new Error("host_disposed");
    if (!this.routeConfig) throw new Error("host_not_configured");
    if (!this.feed) {
      this.feed = this.buildFeedController();
    }
    const feed = this.feed;
    this.online = true;
    await feed.start();
    const state = await feed.syncNow();
    // Switched or disposed while that round ran: its state describes a profile no longer shown.
    if (feed !== this.feed || this.disposed) throw new Error("host_reconfigured");
    this.feedState = state;
    this.onFeedState?.(state);
    this.onStateChange?.();
    return state;
  }

  async goOffline(): Promise<void> {
    this.online = false;
    await this.stopFeed();
    this.feed = null;
    this.publishFeedState({ configured: false, routes: [] });
  }

  async syncNow(): Promise<void> {
    if (this.disposed) throw new Error("host_disposed");
    if (!this.routeConfig) throw new Error("host_not_configured");
    // Online, the feed already holds a connection per route: one round through it, not a second one
    // over fresh sockets whose result would replace the first.
    if (this.online && this.feed) {
      await this.feed.syncNow();
      this.onStateChange?.();
      return;
    }
    // This round reads and writes only the profile that was active when it started: a switch while
    // it waits on the relay fails its remaining reads and commits instead of landing in the next one.
    const host = this.fencedHost();
    const connector = createRelayConnector({
      host,
      verifier: strictCarrierVerifier,
      ...(this.webSocket ? { webSocket: this.webSocket } : {}),
    });
    await syncRoutes(host, {
      connect: (route, localRealm, signal) => connector.connect(route, localRealm, signal),
      verifier: this.verifier,
    });
    this.onStateChange?.();
  }

  /** A `ShellHost` view bound to the current profile generation; it refuses once that changes. */
  private fencedHost(): ShellHost {
    const asked = this.generation;
    const current = (): void => {
      if (this.disposed) throw new Error("host_disposed");
      if (asked !== this.generation) throw new Error("host_reconfigured");
    };
    return {
      maxRoutes: this.maxRoutes,
      verifier: this.verifier,
      validators: this.validators,
      relay: () => (current(), this.relay()),
      isAnchor: (replica) => this.isAnchor(replica),
      holdsAnchorProfile: () => (current(), this.holdsAnchorProfile()),
      profile: (replica) => (current(), this.profile(replica)),
      decoders: (replica) => (current(), this.decoders(replica)),
      signer: () => (current(), this.signer()),
      mergeSync: (replica, pulled, ackedIds) => (
        current(), this.mergeAt(asked, replica, pulled, ackedIds)
      ),
    };
  }

  async appendLocalFrame(replica: string, frame: CarrierOpFrame): Promise<void> {
    await this.appendLocalFrames(replica, [frame]);
  }

  /**
   * Hold and queue `frames` for `replica` in one stored write: either all of them are durable or
   * none is, so frames that only make sense together (a custody transfer and its lease) cannot be
   * split by a failed save.
   */
  async appendLocalFrames(replica: string, frames: CarrierOpFrame[]): Promise<void> {
    const asked = this.generation;
    await this.serializeWrite(async () => {
      if (this.disposed) throw new Error("host_disposed");
      // The frames were signed for the profile that was active when they were authored: one signed
      // by another identity (authored before a switch, handed over after it) is refused with the rest.
      if (asked !== this.generation) throw new Error("host_reconfigured");
      const author = this.identity?.publicKeyBase64;
      if (frames.some((frame) => frame.author !== author)) throw new Error("host_reconfigured");
      const current = this.snapshot.profiles[replica] ?? { frames: [], outbox: [], acked: [] };
      // A Treehouse log its root has ended takes nothing new; judged on the frames held now.
      const product = this.endpoints.find((endpoint) => endpoint.replica === replica)?.product;
      if (product?.startsWith("Treehouse.") && logEnded(product, replica, current.frames)) throw new Error("log_ended");
      const held = new Set(current.frames.map((existing) => existing.id));
      const queued = new Set(current.outbox);
      const nextFrames = [...current.frames];
      const nextOutbox = [...current.outbox];
      for (const frame of frames) {
        if (!held.has(frame.id)) {
          held.add(frame.id);
          nextFrames.push(frame);
        }
        if (!queued.has(frame.id)) {
          queued.add(frame.id);
          nextOutbox.push(frame.id);
        }
      }
      await this.commit(replica, { frames: nextFrames, outbox: nextOutbox, acked: current.acked });
    });

    if (this.online && this.feed) {
      await this.feed.syncNow();
    }
  }

  async clearLocalStorage(): Promise<void> {
    await this.serializeWrite(async () => {
      if (this.disposed) throw new Error("host_disposed");
      await this.storage.clear(this.namespace);
      this.snapshot = { version: 1, namespace: this.namespace, profiles: {} };
      for (const ep of this.endpoints) {
        this.snapshot.profiles[ep.replica] = { frames: [], outbox: [], acked: [] };
      }
      this.onStateChange?.();
    });
  }

  isOnline(): boolean {
    return this.online;
  }

  getIdentity(): DemoIdentity | null {
    return this.identity;
  }

  getEndpoints(): DemoEndpoint[] {
    return this.endpoints;
  }

  getFeedState(): FeedState {
    return this.feedState;
  }

  getFrames(replica: string): CarrierOpFrame[] {
    return this.snapshot.profiles[replica]?.frames ?? [];
  }

  getPendingCount(replica: string): number {
    const p = this.snapshot.profiles[replica];
    if (!p) return 0;
    const acked = new Set(p.acked);
    return p.outbox.filter((id) => !acked.has(id)).length;
  }

  /**
   * Stop for good. The generation moves on so every sync view and feed taken earlier refuses, and the
   * namespace is released only after the writes already queued have settled (each one queued after
   * this point refuses), so nothing saves into a record another tab may claim next.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation++;
    this.online = false;
    const release = this.releaseNamespace;
    this.releaseNamespace = () => {};
    await this.stopFeed();
    this.feed = null;
    await this.writeQueue;
    release();
  }

  // ── ShellHost implementation ───────────────────────────────────────────────

  relay(): RouteConfig | null {
    return this.routeConfig;
  }

  isAnchor(replica: string): boolean {
    return replica.startsWith("replica:treehouse:space:");
  }

  holdsAnchorProfile(): boolean {
    return Object.entries(this.snapshot.profiles).some(
      ([replica, profile]) => this.isAnchor(replica) && profile.frames.length > 0,
    );
  }

  profile(replica: string): HeldProfile | undefined {
    return this.snapshot.profiles[replica];
  }

  decoders(replica: string): CommandDecoderMap {
    const ep = this.endpoints.find((item) => item.replica === replica);
    if (!ep) throw new Error(`unknown_replica_product:${replica}`);
    return decodersForProduct(ep.product);
  }

  signer(): CarrierSigner {
    if (!this.identity) throw new Error("identity_unavailable");
    return this.identity.signer;
  }

  async mergeSync(
    replica: string,
    pulled: CarrierOpFrame[],
    ackedIds: string[],
  ): Promise<void> {
    await this.mergeAt(this.generation, replica, pulled, ackedIds);
  }

  /** `mergeSync` for a sync that started under generation `asked`. */
  private async mergeAt(
    asked: number,
    replica: string,
    pulled: CarrierOpFrame[],
    ackedIds: string[],
  ): Promise<void> {
    await this.serializeWrite(async () => {
      if (this.disposed) throw new Error("host_disposed");
      // A sync the previous profile started can still commit after its feed stopped.
      if (asked !== this.generation) return;
      const current = this.snapshot.profiles[replica] ?? { frames: [], outbox: [], acked: [] };
      const existingIds = new Set(current.frames.map((f) => f.id));
      let changed = false;

      const nextFrames = [...current.frames];
      for (const frame of pulled) {
        if (!existingIds.has(frame.id)) {
          existingIds.add(frame.id);
          nextFrames.push(frame);
          changed = true;
        }
      }

      const nextAcked = new Set(current.acked);
      for (const id of ackedIds) {
        if (!nextAcked.has(id)) {
          nextAcked.add(id);
          changed = true;
        }
      }

      if (!changed) return;
      await this.commit(replica, {
        frames: nextFrames,
        outbox: current.outbox,
        acked: [...nextAcked],
      });
    });
  }

  /**
   * Store the snapshot with `profile` in place, then adopt it. Memory changes only after the save
   * resolves, so a failed save leaves the write undone and a retry runs it again in full.
   */
  private async commit(replica: string, profile: HeldProfile): Promise<void> {
    const next: PersistedDemoSnapshot = {
      ...this.snapshot,
      profiles: { ...this.snapshot.profiles, [replica]: profile },
    };
    await this.storage.save(next);
    this.snapshot = next;
    this.onStateChange?.();
  }

  private publishFeedState(state: FeedState): void {
    this.feedState = state;
    this.onFeedState?.(state);
    this.onStateChange?.();
  }

  private async stopFeed(): Promise<void> {
    if (this.feed) {
      await this.feed.stop();
    }
  }

  private serializeWrite(fn: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
