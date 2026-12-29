import type { AdminCeremony } from "../session/ceremony/admin_saga";
import type { JoinerCeremony } from "../session/ceremony/joiner_saga";
import type { RejoinCeremony } from "../session/ceremony/rejoin";
import type { KeyCustody } from "../session/ports";
import type { LaunchStage } from "../ui/onboarding_view";
import type { StartGroupPort } from "../ui/start_group_view";
import type { AppSession } from "./app_session";
import type { MobileIdentity } from "./custody";
import type { LifecycleTarget } from "./lifecycle";

// SessionOwner (03, One owner, one lease): the only thing that opens, installs, replaces and closes sessions.
// Each connect gets a lease. Whatever a connect creates is registered with its lease and is closed only by it, so
// a connect that was superseded can never close or publish over the newer one's. The rule for an operation: take
// the lease when it starts, ask `lease.live` after every await, and never read "the current one" again.
// Plain TypeScript with no React, so Core tests drive the races.

/** What a connect produced: the identity and, when this phone holds a group's routes, its app session. */
export interface Connected {
  /** Null before this phone has a key, or when its key cannot be read. */
  identity: MobileIdentity | null;
  /** Null when there is no group to open yet (onboarding, or a join ceremony still in progress). */
  app: AppSession | null;
  /** One dev line about the routes, or null. */
  detail: string | null;
  /** Where the launch goes (04 Navigation map, M2.1). The demo's public roles are always "group"; its own-key choice (row 632) is not. */
  stage: LaunchStage;
  /**
   * The join ceremony: without the demo, and in the demo's own-key choice (row 632); null for the demo's public
   * roles. `app()` is the session it opened for the saved Group, if any.
   */
  joiner: { ceremony: JoinerCeremony; custody: KeyCustody & { identity(realm: string): MobileIdentity | null }; app(): AppSession | null } | null;
  /**
   * Builds the admin's Invite ceremony over an app session (M2.4): its LocalStore and its route book. Called again
   * whenever the app session changes (a role switch, a re-sync, the joiner's Open). Null: no Invite on this build.
   */
  /** `after` is the previous ceremony's close(): the new one's steps wait for it to drain (row 670 review). */
  openAdmin: ((app: AppSession, after?: Promise<void>) => AdminCeremony) | null;
  /**
   * Row 641: Start a group, offered only by the demo's own-key composition on a demo relay with slots. Null in a
   * release build and in every other connect path.
   */
  startGroup?: StartGroupPort | null;
  /** Joining the saved Group again after a removal (row 636), over the lease's session. Null where there is no join. */
  rejoin?: RejoinCeremony | null;
  /** Called once this connect's result is what the screens show; never for one that failed or was superseded. Must not throw. */
  shown?(): void;
}

/** Thrown to a builder whose connect was superseded; the owner drops it. */
export class LeaseEnded extends Error {
  constructor() {
    super("connect_superseded");
  }
}

/** One connect's hold on everything it creates. Its builder registers each part as it makes it. */
export interface Lease {
  readonly number: number;
  /** False from the moment a later connect (or unmount) replaced this one. Ask after every await. */
  readonly live: boolean;
  /** Registers a ceremony, port or watch to be closed with this lease. On an ended lease it is closed at once and this throws. */
  hold<T extends { close(): unknown }>(part: T): T;
  /**
   * Opens an app session for this lease. The next lease waits for an open in flight, so two never hold one replica
   * file. On an ended lease nothing is opened, and one that opens too late is closed; both throw.
   */
  open(run: () => Promise<AppSession>): Promise<AppSession>;
  /** The lease's one session, a re-synced one included. What borrows it asks here at each use and never closes it. */
  readonly session: AppSession | null;
  /** Closes the lease's session, then opens another as `open` does. While the old one cannot close, nothing opens. */
  replace(run: () => Promise<AppSession>): Promise<AppSession>;
  /** Closes the lease's session with nothing in its place (a left Group). Rejects, and keeps it, when it cannot close. */
  closeSession(): Promise<void>;
}

export interface OwnerSnapshot {
  /** The current lease's number: screens drop what they kept for another one. 0 before the first connect. */
  lease: number;
  loading: boolean;
  /** The latest connect failed and nothing replaced it: the next foreground connects again. */
  failed: boolean;
  identity: MobileIdentity | null;
  detail: string | null;
  stage: LaunchStage | null;
  app: AppSession | null;
  joiner: JoinerCeremony | null;
  admin: AdminCeremony | null;
  startGroup: StartGroupPort | null;
  rejoin: RejoinCeremony | null;
  resyncing: boolean;
  error: string | null;
  notice: string | null;
}

export interface SessionOwner {
  snapshot(): OwnerSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Ends the current lease and builds a new one, after everything the earlier leases hold has closed. Never rejects.
   * `stage` is shown from now on, also when the connect fails; without one, the stage before stays until it finishes.
   */
  connect(build: (lease: Lease) => Promise<Connected>, stage?: LaunchStage | null): Promise<void>;
  /** The joiner's Open: finishes the ceremony and installs the session it opened. False when it did not. */
  finishJoin(): Promise<boolean>;
  /** Re-syncs `from` into a fresh store and installs that. Ignored when `from` is not installed or one is running. */
  resync(from: AppSession): Promise<void>;
  /** After Create key: read the new key's identity. */
  keyCreated(): void;
  setError(text: string | null): void;
  /** The lifecycle target: the session the current lease opened last (the join ceremony's before Open too). */
  target: LifecycleTarget;
  /** Ends the current lease (unmount). Resolves once everything it holds has closed; a later connect may follow. */
  end(): Promise<void>;
}

export interface SessionOwnerOptions {
  stage: LaunchStage | null;
  error: string | null;
  /** The lines an installed session shows: a history that failed its check, a carry-over left behind. */
  describe(app: AppSession): { error: string | null; notice: string | null };
  /** A session opened: one that opened while the app was in the background is stopped (LifecycleBinding.reconcile). */
  opened(): void;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Waits for all of them, then rejects with the first failure, so one that fails never skips another. */
async function allClosed(closes: readonly Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(closes)).find((r) => r.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

class OwnedLease implements Lease {
  live = true;
  /** The session opened last. */
  newest: AppSession | null = null;
  connected: Connected | null = null;

  /**
   * What the lifecycle reaches: nothing until the connect has finished, since the join ceremony's resume still uses its
   * session, nor when it ended on a problem screen with neither a Group nor a join ceremony.
   */
  get target(): AppSession | null {
    return this.connected?.app || this.connected?.joiner ? this.newest : null;
  }
  /** The earlier leases' drain, until this lease has waited for it. */
  before: Promise<void> | null;
  private readonly parts: { close(): unknown }[] = [];
  private readonly sessions = new Set<Promise<AppSession>>();
  private readonly kept = new Map<AppSession, Promise<AppSession>>();

  constructor(
    readonly number: number,
    before: Promise<void>,
    private readonly opened: () => void,
  ) {
    this.before = before;
  }

  hold<T extends { close(): unknown }>(part: T): T {
    if (!this.live) {
      void (async () => part.close())().catch(() => undefined);
      throw new LeaseEnded();
    }
    this.parts.push(part);
    return part;
  }

  /** Opens, replacements and closes run one after another, so no two of them hold one replica file. */
  private turn: Promise<unknown> = Promise.resolve();
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = this.turn.then(() => {
      // One still waiting when the lease ends does nothing: the drain closes what is open.
      if (!this.live) throw new LeaseEnded();
      return run();
    });
    this.turn = result.catch(() => undefined);
    return result;
  }

  open(run: () => Promise<AppSession>): Promise<AppSession> {
    return this.inTurn(() => this.opens(run));
  }

  private async opens(run: () => Promise<AppSession>): Promise<AppSession> {
    if (!this.live) throw new LeaseEnded();
    const opening = (async () => run())();
    this.sessions.add(opening);
    let app: AppSession;
    try {
      app = await opening;
    } catch (error) {
      this.sessions.delete(opening);
      throw error;
    }
    // Ended meanwhile: the drain closes it too (one shared close), so its failure is the drain's to report.
    if (!this.live) {
      await app.close().catch(() => undefined);
      throw new LeaseEnded();
    }
    // A lease has one session at a time: a replacement offer or a re-sync closed the one before, which is let go here.
    this.release(this.newest);
    this.newest = app;
    this.kept.set(app, opening);
    // One opened during the connect is reported when that has finished: the join ceremony's resume may still use it.
    if (this.connected) this.opened();
    return app;
  }

  get session(): AppSession | null {
    return this.live ? this.newest : null;
  }

  replace(run: () => Promise<AppSession>): Promise<AppSession> {
    return this.inTurn(async () => {
      await this.closeNewest();
      return this.opens(run);
    });
  }

  closeSession(): Promise<void> {
    return this.inTurn(() => this.closeNewest());
  }

  private async closeNewest(): Promise<void> {
    const app = this.newest;
    if (!app) return;
    await app.close();
    this.forget(app);
    this.newest = null;
  }

  private forget(app: AppSession): void {
    this.sessions.delete(this.kept.get(app)!);
    this.kept.delete(app);
  }

  /** Lets a replaced session go once it has closed. One that cannot close stays, for the drain to close and report. */
  release(app: AppSession | null): void {
    if (!app) return;
    app.close().then(
      () => this.forget(app),
      () => undefined,
    );
  }

  /** Dead at once; resolves when all it holds has closed, and the earlier leases' drain if it never waited for that. */
  end(): Promise<void> {
    this.live = false;
    const before = this.before;
    const own = (async () => {
      try {
        // The ceremonies first, so none of them starts a step on a session that is closing.
        await allClosed(this.parts.map(async (part) => part.close()));
      } finally {
        await allClosed(
          [...this.sessions].map(async (opening) => {
            const app = await opening.catch(() => null);
            await app?.close();
          }),
        );
      }
    })();
    return allClosed(before ? [before, own] : [own]);
  }
}

export function createSessionOwner(opts: SessionOwnerOptions): SessionOwner {
  const listeners = new Set<() => void>();
  let current: OwnedLease | null = null;
  let count = 0;
  /** Every ended lease's drain, handed to the next one. */
  let drained: Promise<void> = Promise.resolve();
  /** The last Invite ceremony's drain. Not part of the lease's: a step of it waiting on custody must not block a reconnect. */
  let adminDrained: Promise<void> | undefined;
  let state: OwnerSnapshot = {
    lease: 0,
    loading: true,
    failed: false,
    identity: null,
    detail: null,
    stage: opts.stage,
    app: null,
    joiner: null,
    admin: null,
    startGroup: null,
    rejoin: null,
    resyncing: false,
    error: opts.error,
    notice: null,
  };

  const publish = (next: Partial<OwnerSnapshot>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener();
  };

  /** Ends the current lease; nothing of it stays published. */
  const endCurrent = (next: Partial<OwnerSnapshot>) => {
    const ending = current;
    current = null;
    if (state.admin) adminDrained = state.admin.close();
    if (ending) {
      drained = ending.end();
      // Reported by the connect that waits for it.
      drained.catch(() => undefined);
    }
    publish({ app: null, joiner: null, admin: null, startGroup: null, rejoin: null, identity: null, detail: null, notice: null, resyncing: false, failed: false, ...next });
  };

  /** Installs `app` as the lease's app session, with the Invite ceremony rebuilt over it. Synchronous: one snapshot. */
  const installed = (lease: OwnedLease, app: AppSession): Partial<OwnerSnapshot> => {
    if (state.app === app) return {};
    // Not awaited: the old ceremony's running step may wait on the session it holds. The new one queues behind it.
    if (state.admin) adminDrained = state.admin.close();
    const admin = lease.connected?.openAdmin?.(app, adminDrained) ?? null;
    if (admin) void admin.resume();
    // The replaced session is not kept here either.
    if (lease.connected) lease.connected = { ...lease.connected, app };
    // It borrows the lease's session, which is another one now.
    lease.connected?.rejoin?.refresh();
    return { app, admin, ...opts.describe(app) };
  };

  const owner: SessionOwner = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async connect(build, stage) {
      endCurrent({ loading: true, ...(stage ? { stage } : {}) });
      const lease = new OwnedLease(++count, drained, opts.opened);
      current = lease;
      publish({ lease: lease.number });
      try {
        try {
          await lease.before;
        } finally {
          // Waited for: a failure is this connect's to report, not the next one's again.
          if (lease.live) lease.before = null;
        }
        if (!lease.live) return;
        const connected = await build(lease);
        // Everything it made was registered as it was made, so ending the lease closed it.
        if (!lease.live) return;
        lease.connected = connected;
        publish({
          identity: connected.identity,
          detail: connected.detail,
          stage: connected.stage,
          joiner: connected.joiner?.ceremony ?? null,
          startGroup: connected.startGroup ?? null,
          rejoin: connected.rejoin ?? null,
          ...(connected.app ? installed(lease, connected.app) : {}),
          ...(connected.stage === "key_unavailable" && connected.detail ? { error: connected.detail } : {}),
          loading: false,
        });
        if (lease.target) opts.opened();
        // A problem screen (the key could not be read once the session was open): nothing shows that session, so its
        // feed and its file are not kept behind it.
        else lease.release(lease.newest);
        if (lease.live) connected.shown?.();
      } catch (error) {
        // The failed connect keeps nothing: what its builder had made is closed, and the next connect waits for that.
        if (lease.live) endCurrent({ loading: false, failed: true, error: errorText(error) });
      }
    },
    async finishJoin() {
      const lease = current;
      const joiner = lease?.connected?.joiner;
      if (!lease || !joiner) return false;
      const finished = await joiner.ceremony.finish();
      if (!lease.live) return false;
      const app = joiner.app();
      if (!finished.ok || !app) return false;
      publish({ ...installed(lease, app), stage: "group" });
      return true;
    },
    async resync(from) {
      const lease = current;
      if (!lease || state.app !== from || state.resyncing) return;
      publish({ resyncing: true });
      try {
        // Superseded before its pointer is saved, the re-sync saves nothing (resync_superseded).
        const fresh = await lease.open(() => from.resync(() => lease.live));
        // A reconnect can land between open's own check and this line: every await is asked after.
        if (!lease.live) return;
        publish({ ...installed(lease, fresh), resyncing: false });
      } catch (error) {
        if (lease.live) publish({ resyncing: false, error: errorText(error) });
      }
    },
    keyCreated() {
      const identity = current?.connected?.joiner?.custody.identity("mobile-device") ?? null;
      if (identity) publish({ identity });
    },
    setError: (text) => publish({ error: text }),
    target: {
      foreground: async () => current?.target?.session.foreground(),
      background: async () => current?.target?.session.background(),
    },
    end() {
      endCurrent({ loading: false });
      return drained;
    },
  };
  return owner;
}
