import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64ToBytes, treehouseCommandDecoders, verifyEd25519 } from "@treetopdevs/lattice-client";
import type { CarrierSigner, CarrierVerifier, ConnectCarrierWebSocketOptions, Verifier } from "@treetopdevs/lattice-client";
import type { RouteValidators } from "@treetopdevs/lattice-shell-kit";
import { createFeedController, createRelayConnector } from "@treetopdevs/lattice-shell-kit/sync";
import type { FeedController, ShellHost } from "@treetopdevs/lattice-shell-kit/sync";
import { MAX_ROUTES, sessionRouteValidators } from "./route_validators";
import { archiveThread as archiveThreadCommand } from "./commands/archive_thread";
import { deleteMessage as deleteMessageCommand } from "./commands/delete_message";
import { editMessage as editMessageCommand } from "./commands/edit_message";
import * as enrollment from "./commands/enrollment";
import type { AdmissionFacts, InvitationReview, IssuedInvitation } from "./commands/enrollment";
import { exportSpaceFrames as exportSpaceFramesCommand } from "./commands/export_space";
import type { SpaceExport } from "./commands/export_space";
import * as linkCommands from "./commands/link_commands";
import type { LinkContext } from "./commands/link_commands";
import * as localCommands from "./commands/local_commands";
import { postMessage as postMessageCommand } from "./commands/post_message";
import { removeMessage as removeMessageCommand } from "./commands/remove_message";
import { removeMember as removeMemberCommand } from "./commands/remove_member";
import { revokeInvitation as revokeInvitationCommand } from "./commands/revoke_invitation";
import { changeModerator as changeModeratorCommand, transferAdmin as transferAdminCommand } from "./commands/role_transfer";
import * as sendCopy from "./commands/send_held_copy";
import type { RelayCopyCheck, SendCopyContext, SendCopyOutcome, SendCopyResult } from "./commands/send_held_copy";
import type { CommandContext } from "./commands/pipeline";
import { refuse } from "./outcomes";
import type {
  ArchiveRefusal,
  CeremonyRefusal,
  DeleteRefusal,
  EditRefusal,
  ExportRefusal,
  LinkRefusal,
  LocalRefusal,
  Outcome,
  PostRefusal,
  RemoveMemberRefusal,
  RemoveRefusal,
  RevokeRefusal,
  RoleTransferRefusal,
  SendCopyRefusal,
} from "./outcomes";
import type { Clock, FeedState, KeyCustody, RelayLink, ReplicaStore, RouteConfig, TreehouseProduct } from "./ports";
import { createCachedLocalStore } from "../local/local_store";
import type { Draft, LocalStore } from "../local/local_store";
import { projectAbilities, withoutCommands } from "./projections/abilities";
import type { Abilities } from "./projections/abilities";
import { projectAuditView } from "./projections/audit_view";
import type { AuditView } from "./projections/audit_view";
import { projectGroupSummary } from "./projections/group_summary";
import { projectInvitationDesk } from "./projections/invitation_desk";
import type { InvitationDesk } from "./projections/invitation_desk";
import type { GroupSummary } from "./projections/group_summary";
import { projectLinkStatus } from "./projections/link_status";
import type { LinkStatus } from "./projections/link_status";
import { viewReplica } from "./projections/replica_view";
import type { ReplicaView } from "./projections/replica_view";
import { projectRoster } from "./projections/roster";
import type { Roster } from "./projections/roster";
import { projectSessionStatus } from "./projections/session_status";
import type { HistoryCheck, SessionStatus } from "./projections/session_status";
import { projectThreadList } from "./projections/thread_list";
import type { ThreadList } from "./projections/thread_list";
import { projectThreadTimeline } from "./projections/thread_timeline";
import type { MessageLineage, ThreadTimeline } from "./projections/thread_timeline";
import { adminCeremonyId } from "./ceremony/types";
import { strictOpVerifier, verifyHeld } from "./verify_held";
import type { HeldEntry, VerifyHeldResult } from "./verify_held";

export { strictOpVerifier };

// TreehouseSession: one device identity in one Group (03). The UI subscribes to read models and calls
// commands; everything else is reached through the ports. Internally the session is shell-kit's
// ShellHost (profile and mergeSync from the ReplicaStore, signer from KeyCustody, the route book from
// the RelayLink's config), so createFeedController and syncRoutes run unchanged.

export interface ReadModels {
  status: SessionStatus;
  /** Null until a Space is held. */
  group: GroupSummary | null;
  linkStatus: LinkStatus;
  threads: ThreadList;
  abilities: Abilities;
  roster: Roster;
  audit: AuditView;
  /** Ceremonies in progress (LocalStore) and the Space's outstanding invitations (M2.2). */
  invitations: InvitationDesk;
  /** One timeline per held Thread replica. An unchanged thread keeps the identical object. */
  timelines: Readonly<Record<string, ThreadTimeline>>;
  /**
   * The saved composer draft per held Thread (LocalStore, M1b.2), only where one exists. Separate from the
   * timelines, so saving a draft never rebuilds a timeline.
   */
  drafts: Readonly<Record<string, Draft>>;
  /**
   * Row 638: the name this phone gave each key (LocalStore petnames), for every roster key and every message author
   * in a held timeline, only where one exists. A removed member keeps the name given to them.
   */
  petnames: Readonly<Record<string, string>>;
  /** shell-kit's raw feed state, for the adapters that still read it directly. */
  link: FeedState;
  /**
   * Verify-on-open result (M1a.2). Not ok means `history_invalid` (03): nothing is posted, nothing is
   * deleted. `replica` is null when the store itself could not open. `status` carries the same result as
   * its phase; this field stays for the M0 screen until M1a.7 reads `status`.
   */
  history: HistoryCheck;
}

export type { HistoryCheck };

export interface TreehouseSession {
  open(): Promise<void>;
  close(): Promise<void>;
  subscribe<T>(select: (m: ReadModels) => T, listener: (value: T) => void): () => void;
  read(): ReadModels;
  postMessage(thread: string, text: string): Promise<Outcome<{ id: string }, PostRefusal>>;
  /** Edit my message. Only `ref.root` is trusted; the target is the held lineage's latest edit. */
  editMessage(thread: string, ref: MessageLineage, text: string): Promise<Outcome<{ id: string }, EditRefusal>>;
  /** Delete my message for the group (author_tombstone). Irreversible. */
  deleteMessage(thread: string, ref: MessageLineage): Promise<Outcome<{ id: string }, DeleteRefusal>>;
  /** Remove anyone's message as the moderator holder (moderator_tombstone). */
  removeMessage(thread: string, ref: MessageLineage): Promise<Outcome<{ id: string }, RemoveRefusal>>;
  archiveThread(thread: string): Promise<Outcome<{ id: string }, ArchiveRefusal>>;
  /**
   * Revoke an invitation in the held Space (M2.4, admin holder). `no_space` when no Space frame is held;
   * `already_revoked`, with nothing signed, when the held Space already counts a revoke of it; `already_admitted`,
   * with nothing signed, when it counts an honored admit of it (row 672).
   */
  revokeInvitation(invitationId: string): Promise<Outcome<{ id: string }, RevokeRefusal>>;
  /**
   * Remove a member (M2.5, admin holder): revoke every live grant of theirs, held Threads first and the Space last,
   * then sign remove_member. Retry-safe by order: grants already revoked and a removal already counted are skipped.
   */
  removeMember(pubkey: string): Promise<Outcome<{ revocations: string[]; removal: string | null }, RemoveMemberRefusal>>;
  /** Make `pubkey` the moderator of the Space and every held Thread (M2.5, moderator holder), Threads first. */
  changeModerator(pubkey: string): Promise<Outcome<{ transfers: string[] }, RoleTransferRefusal>>;
  /** Make `pubkey` the admin (M2.5, admin holder). One Space transfer; this key stops being admin. */
  transferAdmin(pubkey: string): Promise<Outcome<{ id: string }, RoleTransferRefusal>>;
  setPetname(pubkey: string, name: string | null): Promise<Outcome<null, LocalRefusal>>;
  saveDraft(thread: string, draft: Draft | null): Promise<Outcome<null, LocalRefusal>>;
  markRead(thread: string, ids: readonly string[]): Promise<Outcome<null, LocalRefusal>>;
  goOnline(): Promise<Outcome<FeedState, LinkRefusal>>;
  goOffline(): Promise<Outcome<FeedState, LinkRefusal>>;
  syncNow(): Promise<Outcome<FeedState, LinkRefusal>>;
  /**
   * Lifecycle (03): the app is in the foreground. Starts the feed and syncs once when sync is on and the
   * history and key allow it; otherwise reports the idle state. Never changes the person's sync setting.
   */
  foreground(): Promise<Outcome<FeedState, LinkRefusal>>;
  /** Lifecycle (03): the app is in the background. Stops the feed and closes sockets. No background work. */
  background(): Promise<Outcome<FeedState, LinkRefusal>>;
  /**
   * The held Space frames in the D-31 export shape (04). Offered in every phase, including history_invalid
   * and identity_mismatch; nothing is signed or written.
   */
  exportSpaceFrames(): Promise<Outcome<SpaceExport, ExportRefusal>>;
  /**
   * Enrollment (M2.2, admin): an invitation for `recipient`, reusing an honored one with a current scope.
   * `routed` lists the replicas this phone has routes for.
   */
  issueInvitation(recipient: string, routed: readonly string[]): Promise<Outcome<IssuedInvitation, CeremonyRefusal>>;
  /** Enrollment (admin): admit and grant from an acceptance text. Retry-safe; parts already held are skipped. */
  admitAndGrant(acceptanceText: string): Promise<Outcome<{ admit: string | null; grants: string[] }, CeremonyRefusal>>;
  /** Enrollment (joiner): review in the held Space, then sign the acceptance. Returns its text. */
  signAcceptance(invitationId: string, offerThreads: readonly string[]): Promise<Outcome<string, CeremonyRefusal>>;
  /** Enrollment (joiner): review the invitation in the held Space; nothing is signed. */
  reviewInvitation(invitationId: string, offerThreads?: readonly string[]): Promise<Outcome<InvitationReview, CeremonyRefusal>>;
  /**
   * Enrollment (admin): what the held frames say about `recipient`'s invitation and admission. A saved
   * ceremony passes its `invitationId`, so a later invitation for the same key never replaces it.
   */
  admissionFacts(recipient: string, invitationId?: string): AdmissionFacts | null;
  /**
   * Row 625 (demo relay-loss beat, Core tier): compare, per route, what this phone holds and has checked with what
   * the relay advertises. Reads only: nothing is signed (except the hello) or written.
   */
  checkRelayCopy(): Promise<Outcome<RelayCopyCheck, SendCopyRefusal>>;
  /**
   * Row 625: check again, then send the held frames the relay lacks back to it, unchanged, when the relay holds
   * nothing this phone lacks. Nothing new is signed, nothing is written to the store or the outbox.
   */
  sendHeldCopyToRelay(approved?: readonly string[]): Promise<SendCopyOutcome>;
  /** Admin: why the saved invitation can no longer admit `recipient` (revoked, stale_scope), or null. */
  invitationProblem(recipient: string, invitationId: string): CeremonyRefusal | null;
}

export type { AdmissionFacts, InvitationReview, IssuedInvitation, RelayCopyCheck, SendCopyOutcome, SendCopyResult, SpaceExport };

/**
 * Everything of ShellHost except the route book's saved routes, which the RelayLink owns. Its validators
 * are the full set, so the link can check a route set as a set (validateRoutes).
 */
export type SessionHost = Omit<ShellHost, "relay" | "validators"> & { validators: RouteValidators };

export interface SessionPorts {
  custody: KeyCustody;
  store: ReplicaStore;
  clock: Clock;
  /** Builds the session's RelayLink over its host. Called once, at construction. */
  link(host: SessionHost): RelayLink;
  /**
   * Device-local facts (read markers, petnames, settings). Required: a caller that has no persistent store
   * passes an explicitly in-memory one, so no command reports success over persistence that is not there.
   */
  local: LocalStore;
  /**
   * A check the caller already failed before open (the M0 carry-over): open reports it as history_invalid
   * even when the store itself verifies, so the session never goes online or signs over it.
   */
  blockedHistory?: HistoryCheck & { ok: false };
  /** Verify on open and before each merge. Defaults to verifyHeld (lattice-client's checks). */
  verify?: (held: readonly HeldEntry[], verifier: Verifier) => Promise<VerifyHeldResult>;
  /** Row 625: the wait between rate-limited retries of a held-copy send. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The strict op verifier, remembering passes. The key binds author, signature and the digest of the signed
 * bytes, so a remembered pass can only ever answer the identical check again.
 */
function rememberingVerifier(inner: Verifier): Verifier {
  const passed = new Set<string>();
  return {
    async verify(author, bytes, sig) {
      const key = `${author}|${bytesToHex(sig)}|${bytesToHex(sha256(bytes))}`;
      if (passed.has(key)) return true;
      const ok = await inner.verify(author, bytes, sig);
      if (ok) passed.add(key);
      return ok;
    },
  };
}

export const strictCarrierVerifier: CarrierVerifier = {
  verify: (pubkey, bytes, signature) => verifyEd25519(signature, bytes, pubkey),
};

/** Keep `previous` when `next` is structurally equal, so a selector sees the identical object. */
function keep<T>(previous: T | undefined, next: T): T {
  if (previous === next) return next;
  return previous !== undefined && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

/**
 * The outbox ids of one replica still waiting on the relay. An id the relay refused in the last sync waits
 * whatever the saved acknowledged set says (carry-over keeps old acks), as in the timeline, the Thread row and
 * shell-kit's own pending count. A replica with no route counts every unacknowledged id.
 */
export function waitingIds(
  profile: { outbox: readonly string[]; acked: readonly string[] } | null | undefined,
  route: { refused: readonly (readonly [string, string])[] } | null,
): string[] {
  const refused = new Set((route?.refused ?? []).map(([id]) => id));
  const acked = new Set(profile?.acked ?? []);
  return (profile?.outbox ?? []).filter((id) => refused.has(id) || !acked.has(id));
}

export function createTreehouseSession(ports: SessionPorts): TreehouseSession {
  const { custody, store } = ports;
  const { local } = ports;
  const verify = ports.verify ?? ((held, verifier) => verifyHeld(held, { verifier }));
  const verifier = rememberingVerifier(strictOpVerifier);
  let history: HistoryCheck = { ok: true };
  let custodyStatus: "none" | "available" | "unavailable" = "none";
  let myKey: string | null = null;
  let lastSyncMs: number | null = null;
  let lastSyncMark = "";
  /**
   * Routes whose last sync failed (row 662). Held here because a restarted or reconfigured link has no outcome
   * to report until its first sync ends.
   */
  const failedRoutes = new Set<string>();
  const views = new Map<string, { count: number; view: ReplicaView }>();
  /** Per Thread: the inputs its timeline was last projected from, so an untouched thread is not re-projected. */
  const timelineInputs = new Map<string, { view: ReplicaView; outbox: number; acked: number; route: string; read: ReadonlySet<string>; key: string | null; timeline: ThreadTimeline }>();
  let opened = false;
  /** Bumped by close(): an open() that started before it never activates (no subscriptions, no commands). */
  let generation = 0;
  /** The open() in flight, shared so concurrent callers install one set of subscriptions. */
  let opening: Promise<void> | null = null;
  let unsubscribe: (() => void)[] = [];
  const subscribers = new Set<{ select: (m: ReadModels) => unknown; listener: (v: unknown) => void; last: unknown }>();

  const productOf = (replica: string) => store.replicas().find((r) => r.replica === replica)?.product;

  let merging: Promise<unknown> = Promise.resolve();

  /** Checks the held set with `pulled` in it, then writes. `at` is the generation the merge was asked in. */
  const mergeChecked = async (at: number, replica: string, pulled: Parameters<SessionHost["mergeSync"]>[1], acked: string[]): Promise<boolean> => {
    if (at !== generation) throw new Error("session_closed");
    if (!history.ok) throw new Error("history_invalid");
    // The check yields, so a command or close() can run before it ends.
    const heldFrames = () => store.replicas().reduce((n, r) => n + (store.profile(r.replica)?.frames.length ?? 0), 0);
    for (;;) {
      const current = store.profile(replica);
      const product = productOf(replica);
      if (!current || !product) throw new Error("unknown_replica");
      // Deduplicated within the pulled batch too (closing review, Neon), as the store's own mergeSync does: a
      // repeated id must not make the candidate fail verifyHeld's unique-id check and stall the route.
      const ids = new Set(current.frames.map((f) => f.id));
      const added = pulled.filter((f) => !ids.has(f.id) && (ids.add(f.id), true));
      const candidate = {
        frames: [...current.frames, ...added],
        outbox: current.outbox,
        acked: [...new Set([...current.acked, ...acked])],
      };
      const checked = heldFrames();
      const verdict = await verify(
        store.replicas().map((r) => ({ ...r, profile: r.replica === replica ? candidate : store.profile(r.replica) })),
        verifier,
      );
      if (at !== generation) throw new Error("session_closed");
      // Frames are only ever added: a higher count means more were saved during the check, so check them too.
      if (heldFrames() !== checked) continue;
      if (!verdict.ok) throw new Error(verdict.reason);
      return store.mergeSync(replica, pulled, acked);
    }
  };

  const host: SessionHost = {
    maxRoutes: MAX_ROUTES,
    validators: sessionRouteValidators(),
    verifier: strictOpVerifier,
    isAnchor: (replica) => productOf(replica) === "Treehouse.Space",
    holdsAnchorProfile: () =>
      store.replicas().some((r) => r.product === "Treehouse.Space" && (store.profile(r.replica)?.frames.length ?? 0) > 0),
    profile: (replica) => store.profile(replica),
    decoders(replica) {
      const product = productOf(replica);
      if (!product) throw new Error("unknown_replica");
      return treehouseCommandDecoders(product);
    },
    // A pull is retained only if the held set would still verify with it (as the Tauri shell's mergeSync
    // runs verifyProfile first): held frames are never deleted, so a bad pull must not reach the store.
    // One merge at a time, until its write settles: a frame count cannot see a write still queued in the store, so
    // two merges could each pass alone and leave a set nobody checked together.
    mergeSync(replica, pulled, acked) {
      const at = generation;
      const run = merging.then(() => mergeChecked(at, replica, pulled, acked));
      merging = run.catch(() => undefined);
      return run;
    },
    signer(): CarrierSigner {
      if (myKey === null) throw new Error("identity_unavailable");
      return { publicKey: base64ToBytes(myKey), sign: (bytes) => custody.sign(bytes) };
    },
  };
  const link = ports.link(host);

  /** The judged view of one held replica, rebuilt only when its frames grew (frames are append-only). */
  const viewOf = (replica: string, product: TreehouseProduct): ReplicaView => {
    const frames = store.profile(replica)?.frames ?? [];
    const cached = views.get(replica);
    if (cached && cached.count === frames.length && cached.view.product === product) return cached.view;
    const view = viewReplica(replica, product, frames);
    views.set(replica, { count: frames.length, view });
    return view;
  };

  /**
   * Stamp a completed sync: every route is live with a comparison on its current subscription, and some route
   * recorded a new one. A failed sync and a reconnect drop the comparison, so neither stamps; nor does an
   * offline post, which records none.
   */
  const stampSync = (state: FeedState): void => {
    if (!state.configured || state.routes.length === 0) return;
    if (state.routes.some((r) => !r.comparison || r.connection !== "live")) return;
    const mark = JSON.stringify(state.routes.map((r) => [r.replica, r.comparison!.seq]));
    if (mark === lastSyncMark) return;
    lastSyncMark = mark;
    lastSyncMs = ports.clock.now();
  };

  const rememberFailures = (state: FeedState): void => {
    for (const r of state.routes) {
      if (r.syncFailed === true) failedRoutes.add(r.replica);
      else if (r.syncFailed === false) failedRoutes.delete(r.replica);
    }
  };

  const build = (state: FeedState, previous: ReadModels | null): ReadModels => {
    // Unverified history is never shown: with history_invalid (or before open) every replica-derived model
    // is empty.
    const held = history.ok && opened ? store.replicas() : [];
    const heldViews = held.map((r) => viewOf(r.replica, r.product));
    const space = heldViews.find((v) => v.product === "Treehouse.Space") ?? null;
    const threadViews = heldViews.filter((v) => v.product === "Treehouse.Thread");
    const profiles = Object.fromEntries(held.map((r) => [r.replica, store.profile(r.replica)]));
    const routeOf = (replica: string) => state.routes.find((r) => r.replica === replica) ?? null;

    const timelines: Record<string, ThreadTimeline> = {};
    for (const view of threadViews) {
      const profile = profiles[view.replica];
      const route = routeOf(view.replica);
      const read = local.readIds(view.replica);
      // First-seen times are written with the frame, so a grown view covers them. A timeline does not read the
      // comparison, which is new after every completed poll.
      const inputs = { view, outbox: profile?.outbox.length ?? 0, acked: profile?.acked.length ?? 0, route: JSON.stringify(route && { ...route, comparison: undefined }), read, key: myKey };
      const cached = timelineInputs.get(view.replica);
      if (
        cached &&
        cached.view === inputs.view &&
        cached.outbox === inputs.outbox &&
        cached.acked === inputs.acked &&
        cached.route === inputs.route &&
        cached.read === inputs.read &&
        cached.key === inputs.key
      ) {
        timelines[view.replica] = cached.timeline;
        continue;
      }
      const next = projectThreadTimeline({
        replica: view.replica,
        profile,
        myKey,
        route,
        readIds: read,
        firstSeen: (id) => store.firstSeenMs(view.replica, id),
        view,
      });
      const timeline = keep(previous?.timelines[view.replica], next);
      timelineInputs.set(view.replica, { ...inputs, timeline });
      timelines[view.replica] = timeline;
    }
    const sameTimelines =
      previous !== null &&
      Object.keys(previous.timelines).length === threadViews.length &&
      threadViews.every((v) => previous.timelines[v.replica] === timelines[v.replica]);

    const drafts: Record<string, Draft> = {};
    for (const view of threadViews) {
      const draft = local.draft(view.replica);
      if (draft) drafts[view.replica] = draft;
    }

    let waiting = 0;
    const spaceWaiting = new Set<string>();
    for (const r of held) {
      const ids = waitingIds(profiles[r.replica], routeOf(r.replica));
      waiting += ids.length;
      if (r.product === "Treehouse.Space") for (const id of ids) spaceWaiting.add(id);
    }

    const roster = projectRoster({
      space,
      threads: threadViews,
      myKey,
      petname: (key) => local.petname(key),
      spaceRoute: space ? routeOf(space.replica) : null,
      waitingIds: spaceWaiting,
    });
    // Row 638: names for the roster and for every author in a held timeline, so a removed member keeps theirs.
    const petnames: Record<string, string> = {};
    const named = new Set([...roster.members.map((m) => m.pubkey), ...Object.values(timelines).flatMap((t) => t.messages.map((m) => m.author))]);
    for (const key of [...named].sort()) {
      const name = local.petname(key);
      if (name !== null) petnames[key] = name;
    }

    const status = projectSessionStatus({
      custody: custodyStatus,
      myKey,
      history,
      space,
      held: held.map((r) => ({ replica: r.replica, profile: profiles[r.replica] })),
    });
    const abilities = projectAbilities({ views: heldViews, myKey });
    const next: ReadModels = {
      status,
      group: projectGroupSummary({ space, myKey }),
      linkStatus: projectLinkStatus({
        feed: { ...state, routes: state.routes.map((r) => ({ ...r, syncFailed: failedRoutes.has(r.replica) })) },
        space: space?.replica ?? null,
        syncEnabled: local.setting("syncEnabled"),
        waiting,
        lastSyncMs,
      }),
      threads: projectThreadList({ space, timelines, profiles, feed: state, petname: (key) => local.petname(key) }),
      // A key the group removed signs nothing (closing review, Codex), so no control offers a command, even
      // where a Thread grant whose revocation has not arrived yet would still be honored.
      abilities: status.phase === "removed" ? withoutCommands(abilities, "removed") : abilities,
      roster,
      audit: projectAuditView({ views: heldViews, feed: state }),
      invitations: projectInvitationDesk({
        // An admin ceremony shows only to the key and Space that started it (row 624 review).
        ceremonies: local
          .ceremonies()
          .filter((c) => c.side === "joiner" || (space !== null && myKey !== null && c.space === space.replica && c.admin === myKey))
          .map((c) => ({ id: c.side === "admin" ? adminCeremonyId({ space: c.space!, admin: c.admin! }, c.recipient) : "joiner", ...c })),
        space,
      }),
      timelines: sameTimelines ? previous!.timelines : timelines,
      drafts,
      petnames,
      link: state,
      history,
    };
    if (previous === null) return next;
    const merged = { ...next } as Record<keyof ReadModels, unknown>;
    for (const key of Object.keys(next) as (keyof ReadModels)[])
      if (key !== "timelines") merged[key] = keep(previous[key], next[key]);
    const result = merged as unknown as ReadModels;
    return (Object.keys(result) as (keyof ReadModels)[]).every((key) => result[key] === previous[key]) ? previous : result;
  };

  let models: ReadModels = build(link.state(), null);

  /** Recompute every read model from its inputs, keeping each unchanged one identical, then publish. */
  const recompute = (linkState?: FeedState): void => {
    if (linkState) {
      stampSync(linkState);
      rememberFailures(linkState);
    }
    const next = build(linkState ?? models.link, models);
    if (next === models) return;
    models = next;
    publish();
  };

  // A subscriber that throws is reported and skipped: the others are still told, and the error never reaches the
  // store or link write whose change event triggered this publish (that write has already committed).
  function publish(): void {
    for (const sub of [...subscribers]) {
      try {
        const value = sub.select(models);
        if (Object.is(value, sub.last)) continue;
        sub.last = value;
        sub.listener(value);
      } catch (error) {
        console.error("session subscriber failed", error);
      }
    }
  }

  const linkActive = () =>
    link.state().routes.some((r) => r.connection === "live" || r.connection === "connecting" || r.connection === "reconnecting");

  const ctx: CommandContext = {
    custody,
    store,
    myKey: () => myKey,
    nudge() {
      if (linkActive()) link.syncNow().catch(() => undefined);
    },
    ability: (replica, command) => models.abilities.replicas[replica]?.[command] ?? null,
  };

  /**
   * 02 Invariant 8: when the key and the held history disagree (this phone's outbox holds another key's
   * ops), nothing is signed and nothing goes online. A key that is missing or locked is the custody's own
   * refusal (identity_unavailable) for signing; transport stops for every identity_mismatch reason.
   */
  const mismatched = () => models.status.phase === "identity_mismatch";
  /** Set by background(), cleared by foreground(): a goOnline still saving its setting then does not start the link. */
  let backgrounded = false;
  // Bumped by every background(): a held-copy run started before a background and foreground pair still sees it
  // (the flag alone is cleared again by foreground), so it never sends without a fresh confirmation (row 625 review).
  let backgroundEpoch = 0;
  let copyEpoch = 0;
  // The close() generation a held-copy run started in: a close and reopen during it leaves `opened` true and the
  // background epoch unchanged, so this is what stops it (row 683).
  let copyGeneration = 0;
  const linkCtx: LinkContext = { link, local, historyOk: () => history.ok, identityOk: () => !mismatched(), stopped: () => !opened || backgrounded };

  /** Every signed command: refused before open, with history_invalid, and with identity_mismatch. */
  const signed = <T, R extends string>(run: () => Promise<Outcome<T, R>>) => {
    if (!opened) return Promise.resolve(refuse("identity_unavailable" as const));
    if (!history.ok) return Promise.resolve(refuse("history_invalid" as const));
    if (mismatched())
      return Promise.resolve(refuse(models.status.reason === "outbox_other_key" ? ("identity_mismatch" as const) : ("identity_unavailable" as const)));
    // Removed from the group (SessionStatus): nothing is signed, whatever grant is still live here.
    if (models.status.phase === "removed") return Promise.resolve(refuse("removed" as const));
    return run();
  };
  /** The held Space replica with frames, or null (`no_space`). */
  const heldSpace = (): string | null => {
    const space = store.replicas().find((r) => r.product === "Treehouse.Space");
    return space && (store.profile(space.replica)?.frames.length ?? 0) > 0 ? space.replica : null;
  };
  /** The issueInvitation in flight (settled, never rejected): the next one starts after it. */
  let issuing: Promise<void> = Promise.resolve();
  const whenOpen = <T, R extends string>(run: () => Promise<Outcome<T, R>>) =>
    opened ? run() : Promise.resolve(refuse("not_open" as const));

  // Row 625: the held-copy check and send. Every guard runs before any connection; one runs at a time.
  const copyCtx: SendCopyContext = {
    store,
    link,
    sleep: ports.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    // Closing the session or pausing sync stops a running check or send at the next frame or connection.
    // Backgrounding stops it too (03 Lifecycle: no background work); link.stop() also closes its socket.
    interrupted: () =>
      !opened || generation !== copyGeneration ? "not_open" : backgrounded || backgroundEpoch !== copyEpoch ? "backgrounded" : !local.setting("syncEnabled") ? "sync_paused" : null,
  };
  let copyBusy = false;
  const heldCopy = async <O extends Outcome<unknown, SendCopyRefusal>>(run: () => Promise<O>): Promise<O | { ok: false; reason: SendCopyRefusal }> => {
    if (!opened) return refuse("not_open");
    if (backgrounded) return refuse("backgrounded");
    if (!history.ok) return refuse("history_invalid");
    // Taken before the first await, so a second call while the check below runs is busy too.
    if (copyBusy) return refuse("busy");
    copyBusy = true;
    copyEpoch = backgroundEpoch;
    copyGeneration = generation;
    try {
      // The opened verdict, then the current store checked again: only frames this phone has checked are sent.
      const now = await verify(
        store.replicas().map((r) => ({ ...r, profile: store.profile(r.replica) })),
        verifier,
      );
      if (!opened || generation !== copyGeneration) return refuse("not_open");
      if (backgrounded || backgroundEpoch !== copyEpoch) return refuse("backgrounded");
      if (!now.ok) return refuse("history_invalid");
      if (mismatched()) return refuse("identity_mismatch");
      const space = store.replicas().find((r) => r.product === "Treehouse.Space");
      if (!space || (store.profile(space.replica)?.frames.length ?? 0) === 0) return refuse("no_space");
      if (!local.setting("syncEnabled")) return refuse("sync_paused");
      return await run();
    } finally {
      copyBusy = false;
    }
  };

  /**
   * One activation. Its results are kept only if no close() ran meanwhile (`at` is still the generation): a
   * superseded open installs nothing and accepts no command. The store is not the session's to close; its owner
   * (the app session) closes it.
   */
  /** The store phase of each activation still running; close() waits for these. Each resolves, never rejects. */
  const storeWork = new Set<Promise<void>>();
  const activate = async (at: number): Promise<void> => {
    const status = await custody.status();
    const key = status === "available" ? await custody.publicKey() : null;
    // No silent fallback (M1a.2): a store that cannot open, or held history that fails verification, is
    // history_invalid with its reason. Nothing is deleted or rewritten to recover.
    let check: HistoryCheck;
    // Closed while custody answered: the store's owner may already have closed it, so it is not opened again.
    if (at !== generation) return;
    let finished!: () => void;
    const work = new Promise<void>((resolve) => (finished = resolve));
    storeWork.add(work);
    try {
      await store.open();
      const verdict = await verify(
        store.replicas().map((r) => ({ ...r, profile: store.profile(r.replica) })),
        verifier,
      );
      check = !verdict.ok ? verdict : ports.blockedHistory ?? { ok: true };
    } catch (error) {
      check = { ok: false, replica: null, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      storeWork.delete(work);
      finished();
    }
    if (at !== generation || opened) return;
    custodyStatus = status;
    myKey = key;
    history = check;
    opened = true;
    if (!history.ok) {
      recompute();
      return;
    }
    unsubscribe = [
      store.onChange(() => recompute()),
      link.onState((state) => recompute(state)),
      local.onChange(() => recompute()),
    ];
    recompute(link.state());
  };

  return {
    open() {
      if (opened) return Promise.resolve();
      if (!opening) {
        const run = activate(generation);
        const settle = () => {
          if (opening === run) opening = null;
        };
        opening = run;
        run.then(settle, settle);
      }
      return opening;
    },
    async close() {
      generation++;
      opening = null;
      // An activation already inside store.open() or the history check is waited for, so the store's owner never
      // closes the store under it and finds it opened again afterwards. One still waiting on custody is not: it
      // sees the new generation and never touches the store.
      if (storeWork.size > 0) await Promise.all([...storeWork]);
      if (!opened) return;
      opened = false;
      for (const off of unsubscribe) off();
      unsubscribe = [];
      await link.stop();
    },
    subscribe<T>(select: (m: ReadModels) => T, listener: (value: T) => void) {
      const sub = { select, listener: listener as (v: unknown) => void, last: select(models) as unknown };
      subscribers.add(sub);
      return () => {
        subscribers.delete(sub);
      };
    },
    read: () => models,
    postMessage: (thread, text) => signed(() => postMessageCommand(ctx, thread, text)),
    editMessage: (thread, ref, text) => signed(() => editMessageCommand(ctx, thread, ref, text)),
    deleteMessage: (thread, ref) => signed(() => deleteMessageCommand(ctx, thread, ref)),
    removeMessage: (thread, ref) => signed(() => removeMessageCommand(ctx, thread, ref)),
    archiveThread: (thread) => signed(() => archiveThreadCommand(ctx, thread)),
    revokeInvitation: (invitationId) =>
      signed(async () => {
        const space = heldSpace();
        return space === null ? refuse("no_space" as const) : revokeInvitationCommand(ctx, space, invitationId);
      }),
    removeMember: (pubkey) =>
      signed(async () => {
        const space = heldSpace();
        return space === null ? refuse("no_space" as const) : removeMemberCommand(ctx, space, pubkey);
      }),
    changeModerator: (pubkey) =>
      signed(async () => {
        const space = heldSpace();
        return space === null ? refuse("no_space" as const) : changeModeratorCommand(ctx, space, pubkey);
      }),
    transferAdmin: (pubkey) =>
      signed(async () => {
        const space = heldSpace();
        return space === null ? refuse("no_space" as const) : transferAdminCommand(ctx, space, pubkey);
      }),
    setPetname: (pubkey, name) => whenOpen(() => localCommands.setPetname(local, pubkey, name)),
    saveDraft: (thread, draft) => whenOpen(() => localCommands.saveDraft(local, thread, draft)),
    markRead: (thread, ids) => whenOpen(() => localCommands.markRead(local, thread, ids)),
    goOnline: () => whenOpen(() => linkCommands.goOnline(linkCtx)),
    goOffline: () => whenOpen(() => linkCommands.goOffline(linkCtx)),
    syncNow: () =>
      whenOpen(async () => {
        const outcome = await linkCommands.syncNow(linkCtx);
        if (outcome.ok) recompute(link.state());
        return outcome;
      }),
    // `backgrounded` is set before the first await (whenOpen runs the callback at once while open), so a running
    // held-copy check or send sees it at once; a refused not_open call changes nothing.
    foreground: () =>
      whenOpen(async () => {
        backgrounded = false;
        const outcome = await linkCommands.foreground(linkCtx);
        if (outcome.ok) recompute(link.state());
        return outcome;
      }),
    background: () =>
      whenOpen(async () => {
        backgrounded = true;
        backgroundEpoch++;
        const outcome = await linkCommands.background(linkCtx);
        if (outcome.ok) recompute(link.state());
        return outcome;
      }),
    exportSpaceFrames: () => whenOpen(() => exportSpaceFramesCommand(store)),
    // One at a time: issuing checks for a held invitation, signs, then saves, so two overlapping calls for one
    // recipient would both find none and author two. The second now runs after the first saved, and reuses it.
    issueInvitation: (recipient, routed) => {
      const next = issuing.then(() => signed(() => enrollment.issueInvitation(ctx, recipient, routed)));
      issuing = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    admitAndGrant: (text) => signed(() => enrollment.admitAndGrant(ctx, text)),
    signAcceptance: (invitationId, offerThreads) => signed(() => enrollment.signAcceptance(ctx, invitationId, offerThreads)),
    reviewInvitation: (invitationId, offerThreads) =>
      whenOpen(async () => (history.ok ? enrollment.reviewInvitation(ctx, invitationId, offerThreads) : refuse("history_invalid" as const))),
    admissionFacts: (recipient, invitationId) => (opened && history.ok ? enrollment.admissionFacts(ctx, recipient, invitationId) : null),
    checkRelayCopy: () => heldCopy(() => sendCopy.checkRelayCopy(copyCtx)),
    sendHeldCopyToRelay: (approved) => heldCopy(() => sendCopy.sendHeldCopy(copyCtx, approved)),
    invitationProblem: (recipient, invitationId) => (opened && history.ok ? enrollment.invitationProblem(ctx, recipient, invitationId) : null),
  };
}

export interface FeedRelayLinkOptions {
  /** Poll fallback in milliseconds; 0 disables it. Defaults to shell-kit's. */
  pollMs?: number;
  webSocket?: ConnectCarrierWebSocketOptions["webSocket"];
}

/**
 * The RelayLink over shell-kit: one availability feed per route while started; nothing dials while
 * stopped. A stopped feed controller cannot restart, so each start builds a fresh one.
 */
export function createFeedRelayLink(host: SessionHost, options: FeedRelayLinkOptions = {}): RelayLink {
  let config: RouteConfig | null = null;
  let feed: FeedController | null = null;
  /** Tells the running controller that a stop took it: see build(). */
  let retire: () => void = () => undefined;
  // Reconfigures run one at a time, and every stop() waits for them and for the stops before it: the controller
  // does not look again for a stop or a second reconfigure after its own waits, and would start workers and a poll
  // nothing could end.
  let reconfiguring: Promise<void> = Promise.resolve();
  let stopping: Promise<void> = Promise.resolve();
  const listeners = new Set<(state: FeedState) => void>();
  // Row 625: the open withRoute connections (and dials still in flight); stop() closes every one of them.
  const routeClosers = new Set<() => void>();
  // The session host's members are closures over live state, so a shallow copy reads it each call.
  const shellHost: ShellHost = { ...host, relay: () => config };
  const connector = createRelayConnector({
    host: shellHost,
    verifier: strictCarrierVerifier,
    ...(options.webSocket ? { webSocket: options.webSocket } : {}),
  });
  const sync = {
    connect: connector.connect,
    verifier: host.verifier,
  };
  const emit = (state: FeedState) => {
    for (const listener of [...listeners]) listener(state);
  };
  // A retired controller reads no routes, so a reconfigure still in it launches nothing, and reports no state.
  const build = (onState: (state: FeedState) => void) => {
    let retired = false;
    const controller = createFeedController({
      host: { ...shellHost, relay: () => (retired ? null : config) },
      sync,
      connect: connector.connectFeed,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      autosyncOnMount: true,
      onState: (next) => {
        if (!retired) onState(next);
      },
    });
    return { controller, retire: () => void (retired = true) };
  };
  // Never started: it only answers state() with idle routes and the held counts.
  const idle = build(() => undefined).controller;
  const state = (): FeedState => (feed ?? idle).state();

  return {
    async configure(next) {
      // Checked at once, taken in turn: each reconfigure dials the config it was called with.
      const checked =
        next === null
          ? null
          : {
              localRealm: host.validators.validateLocalRealm(next.localRealm),
              // The set-level check: non-empty, no duplicate replica, exactly one Space, within maxRoutes.
              routes: host.validators.validateRoutes([...next.routes]),
            };
      const run = reconfiguring.then(() => {
        config = checked;
        return feed?.reconfigure();
      });
      reconfiguring = run.catch(() => undefined);
      await run;
      emit(state());
    },
    async start() {
      if (feed) return;
      const built = build((s) => emit(s));
      const started = built.controller;
      feed = started;
      retire = built.retire;
      try {
        await started.start();
      } catch (error) {
        // A start that failed must not leave its controller behind: the next start() would return at once and
        // report success while no route feed runs.
        if (feed === started) feed = null;
        await started.stop().catch(() => undefined);
        throw error;
      }
    },
    async stop() {
      for (const close of [...routeClosers]) close();
      const running = feed;
      feed = null;
      if (running) {
        retire();
        const before = stopping;
        const run = (async () => {
          await before;
          await reconfiguring;
          await running.stop();
        })();
        stopping = run.catch(() => undefined);
        await run;
      } else await stopping;
      emit(state());
    },
    // Stopped means the person turned sync off: syncNow then dials nothing and reports the idle state.
    async syncNow() {
      return feed ? feed.syncNow() : state();
    },
    state,
    onState(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async withRoute(replica, run) {
      if (config === null) throw new Error("routes_not_configured");
      const route = config.routes.find((r) => r.replica === replica);
      if (!route) throw new Error("unknown_route_replica");
      // stop() aborts a dial still in flight and closes an open connection.
      const abort = new AbortController();
      let stopped = false;
      let open: { close(): void } | null = null;
      const closer = () => {
        stopped = true;
        abort.abort();
        open?.close();
      };
      routeClosers.add(closer);
      const dialing = connector.connect(route, config.localRealm, abort.signal);
      let late = false;
      let connection: Awaited<typeof dialing>;
      try {
        connection = await withDeadline(dialing, ROUTE_REQUEST_MS, () => {
          late = true;
          dialing.then((c) => c.close(), () => undefined);
        });
      } catch (error) {
        routeClosers.delete(closer);
        throw error;
      }
      open = connection;
      if (late) connection.close();
      if (stopped) {
        // stop() ran while the dial was in flight: the connection never serves a request.
        routeClosers.delete(closer);
        connection.close();
        throw new Error("relay_link_stopped");
      }
      try {
        return await run({
          advertise: () => withDeadline(connection.advertise(), ROUTE_REQUEST_MS, () => connection.close()),
          relay: (op) => withDeadline(connection.relay(op), ROUTE_REQUEST_MS, () => connection.close()),
        });
      } finally {
        routeClosers.delete(closer);
        connection.close();
      }
    },
  };
}

/** Row 625: the bound on the dial and on each request of a withRoute connection, as sync's default. */
const ROUTE_REQUEST_MS = 30_000;

/** Race `work` against a deadline; on expiry run `expire` (which closes the connection) and reject. */
function withDeadline<T>(work: Promise<T>, ms: number, expire: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expire();
      reject(new Error("relay_request_timeout"));
    }, ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
