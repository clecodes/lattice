import { decodeTreehouseOffer, encodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";
import type { TreehouseOfferThread } from "@treetopdevs/lattice-client";
import type { CeremonyRecord, LocalStore, SavedGroup } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import type { KeyCustody } from "../ports";
import { relayAccess } from "../projections/link_status";
import type { SessionPhase } from "../projections/session_status";
import type { TreehouseSession } from "../session";
import { routesForOffer, validateJoinerRealm } from "./offer_routes";
import { atOrAfter, JOINER_CEREMONY_ID, JOINER_STEPS } from "./types";
import type { CeremonyRefusal, JoinerStep } from "./types";

// The joiner's half of the enrollment ceremony (03, M2.2), as a saved state machine over the LocalStore.
// Each step's record is durable before the artifact it guards is returned; resume uses only durable facts:
//   no record, key held       key_ready (the key in custody is the durable fact)
//   request_shown             the join request again (it is the public key, so it is the same text)
//   routes_saved              the saved Group is (re)written, the group opened, then verify runs again
//   acceptance_shown          the saved acceptance text (Ed25519 is deterministic, so re-signing agrees)
//   admitted                  the group opens and current membership is checked again (a removal wins, and
//                             a replacement offer for the same Group may then be pasted)
//   ready                     the group opens
// offer_reviewed is memory only: a relaunch there returns to request_shown with no Group saved.
// Signing goes through the session (signAcceptance), which reaches custody; nothing here holds a key.
// A record bound to another key (a Group saved from that key's offer) is never overwritten: every write
// refuses identity_mismatch, and no key is created over it (03 Lifecycle: never auto-create a key).

export interface JoinerPorts {
  custody: KeyCustody;
  local: LocalStore;
  /**
   * Opens the one session for the saved Group (the app's app session; a memory session in tests), closing the one it
   * replaces first. The ceremony only borrows it: whoever provides the port owns it and closes it.
   */
  openGroup(group: SavedGroup): Promise<TreehouseSession>;
  /** The session open now, asked at every use: a re-sync puts a fresh one in place of the one openGroup returned. */
  groupSession(): TreehouseSession | null;
  /** Closes that session: the Group was left. */
  closeGroup(): Promise<void>;
  now(): number;
  /** A replica store epoch above this key's current one whose store holds no replica. */
  freshStoreEpoch(publicKey: string): Promise<number>;
  /** Posts and other commands the open store holds that the relay has not acknowledged. */
  unsentCount(): number;
  /** This key's phase as the open store's frames show it, also when history fails; null when they cannot say. */
  heldPhase(): SessionPhase | null;
}

export interface OfferReview {
  space: string;
  invitationId: string;
  localRealm: string;
  threads: TreehouseOfferThread[];
  /** Distinct relay origins (scheme, host and port) the offer's routes dial. */
  relayAddresses: string[];
}

/** The view's step for a saved joiner record whose step this build does not know; it can only be discarded. */
export const UNRECOGNIZED_STEP = "unrecognized_saved_step" as const;
/** The view's step while a Group is saved and the joiner record is another key's, at a step this build does not know. */
export const OTHER_KEY_UNRECOGNIZED = "other_key_unrecognized_step" as const;

export interface JoinerView {
  /**
   * "no_key" before a key exists; "key_unavailable" when custody did not answer; UNRECOGNIZED_STEP for a saved step
   * this build does not know; OTHER_KEY_UNRECOGNIZED when that record is another key's, over a saved Group.
   */
  step: JoinerStep | "no_key" | "key_unavailable" | typeof UNRECOGNIZED_STEP | typeof OTHER_KEY_UNRECOGNIZED;
  publicKey: string | null;
  /** Set while an offer is reviewed in memory (offer_reviewed). */
  review: OfferReview | null;
  /** The saved acceptance text, once shown. */
  acceptance: string | null;
  /** Why the last step stopped, or null. */
  refusal: CeremonyRefusal | null;
  /** True while a step is running. */
  busy: boolean;
  /** This key was never admitted, so the saved Group may be left (rows 666, 635); also while a discard is unfinished. */
  canDiscard: boolean;
  /** The last discard was refused because this phone holds commands that were not sent. */
  discardBlocked: boolean;
  /**
   * The offered Threads whose route the relay refused, while this key waits to be admitted. Joining needs a post grant
   * in each Thread that has not ended, and a grant behind a refused route never arrives, so the wait would not end. The
   * phone is not let in while one is named, also when it holds that Thread's grant already.
   */
  refusedThreads: readonly string[];
}

export interface JoinerCeremony {
  state(): JoinerView;
  subscribe(listener: (view: JoinerView) => void): () => void;
  resume(): Promise<void>;
  createKey(): Promise<Outcome<{ publicKey: string }, "key_exists" | "identity_unavailable" | "identity_mismatch" | "storage_failed">>;
  joinRequest(): Promise<Outcome<string, CeremonyRefusal>>;
  reviewOffer(text: string): Promise<Outcome<OfferReview, CeremonyRefusal>>;
  confirmOffer(): Promise<Outcome<null, CeremonyRefusal>>;
  verify(): Promise<Outcome<null, CeremonyRefusal>>;
  acceptance(): Promise<Outcome<string, CeremonyRefusal>>;
  checkAdmitted(): Promise<Outcome<boolean, CeremonyRefusal>>;
  finish(): Promise<Outcome<TreehouseSession, CeremonyRefusal>>;
  /** Drop an offer under review (memory only). Saved steps and the saved Group are never deleted here. */
  cancel(): void;
  /**
   * Delete this key's saved joiner record when, and only when, its step is not one this build knows (written by a
   * newer build). Any known step refuses with "not_open" and nothing is deleted.
   */
  discardUnrecognized(): Promise<Outcome<null, CeremonyRefusal>>;
  /**
   * Leave the saved Group of a key that was never admitted, for a fresh replica store (rows 666, 635, 661): no
   * replica row, frame or key is deleted or rewritten. Refuses "not_open" for a key that is or was a member, or
   * while commands are unsent. Once it succeeds this ceremony saves nothing again.
   */
  discardGroup(): Promise<Outcome<null, CeremonyRefusal>>;
  /** The session opened for the saved Group, once one is open. */
  session(): TreehouseSession | null;
  /** Drops the ceremony for good: it opens no session again (a relaunch makes a new one). Its session is not its to close. */
  close(): Promise<void>;
}

/**
 * Refusals, seen after the acceptance was shown, that say the saved invitation can no longer admit this key:
 * then a replacement offer (a new invitation from the admin) may be pasted, as the refusal copy asks. A
 * removal after admission is one (lattice-client: re-enrolling a removed member needs a fresh invitation).
 */
export const REPLACEABLE_INVITATION: ReadonlySet<CeremonyRefusal> = new Set<CeremonyRefusal>(["revoked", "stale_scope", "member_removed"]);

/** Refusals that say an admitted key is no longer a member (or its key or history failed): no "You're in". */
export const ADMISSION_LOST: ReadonlySet<CeremonyRefusal> = new Set<CeremonyRefusal>(["member_removed", "identity_mismatch", "history_invalid"]);

/** The distinct `scheme://host[:port]` of each URL, in order. */
const origins = (urls: readonly string[]) => [...new Set(urls.map((u) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(u)?.[0] ?? u))];

/** Decode, validate the realm and the routes: the Group this offer would save, or a refusal. */
export function readOffer(text: string): { review: OfferReview; group: SavedGroup } {
  const offer = decodeTreehouseOffer(text);
  const localRealm = validateJoinerRealm(offer.localRealm);
  const threads = offer.threads.map((t) => t.replica);
  const routes = routesForOffer(offer.routes, { space: offer.space, threads });
  return {
    review: { space: offer.space, invitationId: offer.invitationId, localRealm, threads: offer.threads, relayAddresses: origins(routes.map((r) => r.url)) },
    group: {
      localRealm,
      space: offer.space,
      routes: routes.map((r) => ({ ...r, product: r.replica === offer.space ? "Treehouse.Space" : "Treehouse.Thread" })),
    },
  };
}

/** One sync a join step asked for: null once the relay answered for the Space. */
export async function syncToJoin(s: TreehouseSession, space: string | null): Promise<CeremonyRefusal | null> {
  // Sync is a device setting, and one left off (by an earlier Group on this phone) makes syncNow report the idle
  // state without dialing. Joining needs the relay and this screen has no sync switch, so a check here turns
  // sync back on: Retry and Sync now are the person asking for it.
  if (!s.read().linkStatus.syncEnabled) {
    const on = await s.goOnline();
    if (!on.ok) return on.reason === "link_failed" ? "relay_refused" : ceremonyRefusal(on.reason);
  }
  const synced = await s.syncNow();
  if (!synced.ok) return synced.reason === "link_failed" ? "relay_refused" : ceremonyRefusal(synced.reason);
  return relayAccess(s.read().link, space) === "no_relay_access" ? "relay_refused" : null;
}

/** The saved steps a Group may be left at: confirmed, and not yet admitted. */
const DISCARDABLE: ReadonlySet<string> = new Set<JoinerStep>(["routes_saved", "invitation_verified", "acceptance_shown"]);

export function createJoinerCeremony(ports: JoinerPorts): JoinerCeremony {
  const { custody, local } = ports;
  const listeners = new Set<(view: JoinerView) => void>();
  let publicKey: string | null = null;
  let custodyState: "none" | "available" | "unavailable" = "none";
  let pending: { text: string; review: OfferReview; group: SavedGroup } | null = null;
  let refusal: CeremonyRefusal | null = null;
  let busy = false;
  let discardBlocked = false;
  /** The saved Group this ceremony had a session opened for; the session itself is asked for at each use. */
  let openedFor: string | null = null;
  let watched: TreehouseSession | null = null;
  let unwatch: (() => void) | null = null;
  /** Set by close(), for good: the provider drops a closed ceremony and connects a new one. */
  let closed = false;
  /**
   * Set once discardUnrecognized() or discardGroup() dropped the saved record, for good: this ceremony saves nothing again (a step
   * queued or started after the discard, such as the request the Join screen asks for at key_ready, must not write
   * a new record). The provider reconnects and the next ceremony starts from what the store holds.
   */
  let discarded = false;
  /** Each named until its route is live again: every check redials it, and the line must not come and go with that. */
  let refusedThreads: readonly string[] = [];
  let view: JoinerView = { step: "no_key", publicKey: null, review: null, acceptance: null, refusal: null, busy: false, canDiscard: false, discardBlocked: false, refusedThreads };

  const borrowed = (): TreehouseSession | null => (closed || openedFor === null ? null : ports.groupSession());
  const refusedNow = (): readonly string[] => {
    const session = savedStep() === "acceptance_shown" ? borrowed() : null;
    if (!session) return [];
    const { link, timelines } = session.read();
    const next = (record()?.threads ?? []).filter((thread) => {
      if (timelines[thread]?.postRefusal === "thread ended") return false;
      const connection = link.routes.find((route) => route.replica === thread)?.connection;
      return connection === "refused" || (connection !== "live" && refusedThreads.includes(thread));
    });
    return next.join() === refusedThreads.join() ? refusedThreads : next;
  };
  /** Frames that arrive between steps may show this key admitted: the leave button goes away then too. */
  const watch = (session: TreehouseSession | null): void => {
    if (session === watched) return;
    // Said of the routes of the session before.
    refusedThreads = [];
    unwatch?.();
    watched = session;
    unwatch =
      session?.subscribe(
        (models) => models,
        () => {
          if (!closed && ((discarding() || discardable()) !== view.canDiscard || refusedNow() !== refusedThreads)) publish();
        },
      ) ?? null;
  };

  const record = (): CeremonyRecord | null => {
    const saved = local.ceremony(JOINER_CEREMONY_ID);
    return saved && saved.side === "joiner" && saved.recipient === publicKey ? saved : null;
  };
  const savedStep = (): JoinerStep | null => (record()?.step as JoinerStep | undefined) ?? null;
  const discarding = (): boolean => record()?.discardTo !== undefined;
  /** Never for a key that was ever admitted, by the record or the held frames, nor one that does not match the held history. */
  const discardable = (): boolean => {
    const saved = record();
    if (saved === null || !DISCARDABLE.has(saved.step) || saved.wasMember || refusal === "identity_mismatch") return false;
    const phase = borrowed() ? ports.heldPhase() : null;
    return phase !== "member" && phase !== "removed" && phase !== "identity_mismatch";
  };
  /** A joiner record for another key (or for a key this phone no longer holds) that already saved a Group. */
  const otherKeyBound = (): boolean => {
    const saved = local.ceremony(JOINER_CEREMONY_ID);
    return saved !== null && saved.side === "joiner" && saved.recipient !== publicKey && atOrAfter(JOINER_STEPS, saved.step as JoinerStep, "routes_saved");
  };
  /** Another key's record at a step this build does not know, over a saved Group: only a newer build can say what it is. */
  const otherKeyUnrecognized = (): boolean => {
    const saved = local.ceremony(JOINER_CEREMONY_ID);
    return saved !== null && saved.side === "joiner" && saved.recipient !== publicKey && !JOINER_STEPS.includes(saved.step as JoinerStep) && local.group() !== null;
  };

  function publish(): void {
    const saved = savedStep();
    // A saved step this build does not know (a newer build's, or a name that collides with the view's own no_key and
    // key_unavailable) is shown as one fixed step, which offers the discard.
    const known = saved === null || JOINER_STEPS.includes(saved) ? saved : UNRECOGNIZED_STEP;
    const step: JoinerView["step"] =
      custodyState === "unavailable" ? "key_unavailable" : publicKey === null ? "no_key" : otherKeyUnrecognized() ? OTHER_KEY_UNRECOGNIZED : pending ? "offer_reviewed" : (known ?? "key_ready");
    const canDiscard = discarding() || discardable();
    refusedThreads = refusedNow();
    view = { step, publicKey, review: pending?.review ?? null, acceptance: record()?.acceptance ?? null, refusal, busy, canDiscard, discardBlocked, refusedThreads };
    for (const listener of [...listeners]) listener(view);
  }

  /** Steps run one after another (as the admin saga's do): a second starts only after the first settles. */
  let chain: Promise<unknown> = Promise.resolve();
  let waiting = 0;

  /**
   * Runs one step with the busy flag set; a thrown error becomes its CeremonyRefusal. The step takes its place in the
   * chain before the busy notice is published, so a step a listener starts from that notice runs after it. A listener
   * that throws on the notice rejects this step, which then never runs (as before steps were serialised).
   */
  function step<T>(run: () => Promise<Outcome<T, CeremonyRefusal>>): Promise<Outcome<T, CeremonyRefusal>> {
    waiting++;
    busy = true;
    let dropped = false;
    const task = async (): Promise<Outcome<T, CeremonyRefusal>> => {
      if (dropped) return refuse("not_open");
      try {
        const outcome = await run();
        refusal = outcome.ok ? null : outcome.reason;
        return outcome;
      } catch (error) {
        refusal = ceremonyRefusal(error);
        return refuse(refusal);
      } finally {
        waiting--;
        busy = waiting > 0;
        publish();
      }
    };
    const result = chain.then(task, task);
    chain = result.catch(() => undefined);
    try {
      publish();
    } catch (error) {
      dropped = true;
      waiting--;
      busy = waiting > 0;
      return Promise.reject(error);
    }
    return result;
  }

  /** Saves the joiner record at `next` (with `extra`), durable before the caller returns anything. */
  async function save(next: JoinerStep, extra: Partial<CeremonyRecord> = {}): Promise<CeremonyRefusal | null> {
    if (publicKey === null) return "identity_unavailable";
    if (closed || discarded) return "not_open";
    if (otherKeyBound()) return "identity_mismatch";
    // A Group saved here with no joiner record (a finished demo start, row 641 review round 4) is never demoted to an
    // unfinished ceremony: the record would send the next launch to onboarding over it, or replace it.
    if (record() === null && local.group() !== null) return "not_open";
    try {
      const base: CeremonyRecord = record() ?? { side: "joiner", step: next, recipient: publicKey };
      const { refusal: _dropped, acceptance, ...rest } = base;
      // An acceptance belongs to its invitation: going back before acceptance_shown (a replacement offer) drops it.
      const kept = acceptance !== undefined && atOrAfter(JOINER_STEPS, next, "acceptance_shown") ? { acceptance } : {};
      // Admission is remembered through a later replacement offer, which takes the step back (rows 666, 635). The
      // saved step is read too: a record written before the field may still say admitted.
      const admitted = [base.step as JoinerStep, next].some((s) => atOrAfter(JOINER_STEPS, s, "admitted"));
      await local.saveCeremony(JOINER_CEREMONY_ID, { ...rest, ...kept, ...extra, ...(admitted ? { wasMember: true as const } : {}), step: next });
      return null;
    } catch {
      return "storage_failed";
    }
  }

  /** The saved Group for the confirmed offer, rewritten when missing; then the one session over it. */
  async function openSaved(): Promise<Outcome<TreehouseSession, CeremonyRefusal>> {
    const saved = record();
    // While a discard is unfinished nothing opens: the Group write below would bring the left Group back.
    // A closed ceremony writes and opens nothing: the connect that replaced it has its own.
    if (closed || !saved?.offer || discarding()) return refuse("not_open");
    const { group } = readOffer(saved.offer);
    if (JSON.stringify(local.group()) !== JSON.stringify(group)) {
      try {
        await local.saveGroup(group);
      } catch {
        return refuse("storage_failed");
      }
    }
    const key = JSON.stringify(group);
    // A closed ceremony opens nothing: a step still running when it was dropped (Confirm waiting on its save,
    // or the verify after it) must not ask for a session.
    if (closed) return refuse("not_open");
    const held = openedFor === key ? borrowed() : null;
    if (held) {
      watch(held);
      return ok(held);
    }
    watch(null);
    openedFor = null;
    const session = await ports.openGroup(group);
    // Dropped while it opened: the session is its owner's to close.
    if (closed) return refuse("not_open");
    openedFor = key;
    watch(session);
    return ok(session);
  }

  const sync = async (s: TreehouseSession): Promise<CeremonyRefusal | null> => {
    const offer = record()?.offer;
    return syncToJoin(s, offer ? readOffer(offer).group.space : null);
  };

  const offerScope = () => {
    const saved = record()!;
    return { invitationId: saved.invitationId!, threads: saved.threads ?? [] };
  };

  /**
   * After admission, current membership decides, not the saved step: a later removal (or a key or history
   * problem) refuses, from the held frames, without needing a sync.
   */
  const admissionLost = (s: TreehouseSession): CeremonyRefusal | null => {
    const phase = s.read().status.phase;
    if (phase === "member") return null;
    return phase === "identity_mismatch" || phase === "history_invalid" ? phase : "member_removed";
  };

  /** True when the held frames say the saved invitation can no longer admit this key (revoked or stale). */
  async function savedInvitationDead(): Promise<boolean> {
    const opened = await openSaved();
    if (!opened.ok) return false;
    const { invitationId, threads } = offerScope();
    const reviewed = await opened.value.reviewInvitation(invitationId, threads);
    return !reviewed.ok && REPLACEABLE_INVITATION.has(reviewed.reason);
  }

  /**
   * What follows a discard's first write (the record naming the new epoch): the close, the store pointer, the saved Group, then
   * the record, which is never deleted (a Group with no record launches as a finished Group). Each is safe to
   * repeat, so a relaunch or a second press finishes what a crash or a failed write left.
   */
  async function finishDiscard(): Promise<Outcome<null, CeremonyRefusal>> {
    const saved = record();
    if (publicKey === null || saved?.discardTo === undefined) return refuse("not_open");
    watch(null);
    openedFor = null;
    const epochs = local.setting("replicaStoreEpochs");
    const recipient = publicKey;
    const discardTo = saved.discardTo;
    // The session first: one that cannot close leaves the discard unfinished, so the next press tries it again.
    const writes = [
      () => ports.closeGroup(),
      () => local.setSetting("replicaStoreEpochs", { ...epochs, [recipient]: discardTo }),
      () => local.saveGroup(null),
      () => local.saveCeremony(JOINER_CEREMONY_ID, { side: "joiner", step: "request_shown", recipient }),
    ];
    try {
      for (const write of writes) {
        // A closed ceremony leaves the rest to the one that replaced it, which finishes an unfinished discard.
        if (closed) return refuse("not_open");
        await write();
      }
    } catch {
      return refuse("storage_failed");
    }
    return ok(null);
  }

  return {
    state: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: borrowed,
    async close() {
      closed = true;
      watch(null);
      openedFor = null;
    },
    async resume() {
      pending = null;
      refusal = null;
      custodyState = await custody.status();
      publicKey = custodyState === "available" ? await custody.publicKey() : null;
      // A Group saved for another key, or held without the key it was saved for: never continued or replaced.
      if (otherKeyBound() || (custodyState === "none" && local.group() !== null)) refusal = "identity_mismatch";
      const at = savedStep();
      publish();
      if (publicKey === null || refusal !== null || !atOrAfter(JOINER_STEPS, at, "routes_saved")) return;
      // A discard a crash interrupted is finished before anything opens.
      if (discarding()) {
        await step(finishDiscard);
        return;
      }
      const opened = await step(openSaved);
      // A relaunch at routes_saved checks the invitation again before anything is shown.
      if (opened.ok && at === "routes_saved") await this.verify();
      // A relaunch at admitted checks current membership before "You're in" is offered.
      if (opened.ok && at === "admitted") await step(async () => {
        const lost = admissionLost(opened.value);
        return lost ? refuse(lost) : ok(null);
      });
    },
    async createKey() {
      busy = true;
      publish();
      try {
        const status = await custody.status();
        if (status === "available") {
          // A key already in custody (an earlier attempt wrote it, then its read-back failed) is loaded, so the
          // ceremony continues with it; never a second key.
          custodyState = "available";
          publicKey = await custody.publicKey();
          if (publicKey === null) return refuse("identity_unavailable");
          if (otherKeyBound()) return refuse("identity_mismatch");
          // With a Group saved and no record, there is no ceremony to begin (row 641 review round 4).
          if (record() === null && local.group() === null && (await save("key_ready"))) return refuse("storage_failed");
          return refuse("key_exists");
        }
        if (status !== "none") {
          custodyState = status;
          return refuse("identity_unavailable");
        }
        // Checked before any key exists: a Group saved for a key this phone no longer holds is not replaced.
        if (otherKeyBound() || local.group() !== null) return refuse("identity_mismatch");
        try {
          publicKey = await custody.create();
        } catch (error) {
          return refuse(error instanceof Error && error.message === "key_exists" ? "key_exists" : "identity_unavailable");
        }
        custodyState = "available";
        // The key in custody is the durable fact for key_ready; the record only names the step.
        if (record() === null && (await save("key_ready"))) return refuse("storage_failed");
        return ok({ publicKey });
      } finally {
        busy = false;
        publish();
      }
    },
    joinRequest: () =>
      step(async () => {
        if (publicKey === null) return refuse("identity_unavailable");
        const text = encodeTreehouseJoinRequest({ publicKey });
        if (!atOrAfter(JOINER_STEPS, savedStep(), "request_shown")) {
          const failed = await save("request_shown");
          if (failed) return refuse(failed);
        }
        return ok(text);
      }),
    reviewOffer: (text) =>
      step(async () => {
        discardBlocked = false;
        if (publicKey === null) return refuse("identity_unavailable");
        const at = savedStep();
        if (at === "ready" || discarding() || otherKeyUnrecognized()) return refuse("not_open");
        // After the acceptance was shown (or admission was saved), only a replacement for an invitation that can
        // no longer admit this key: revoked, stale, or admitted and then removed (row 624 review round 2).
        const replacing = atOrAfter(JOINER_STEPS, at, "acceptance_shown");
        if (replacing && !(await savedInvitationDead())) return refuse("not_open");
        const read = readOffer(text);
        if (replacing && read.review.invitationId === record()!.invitationId) return refuse("not_open");
        // One Group per saved ceremony, from the first confirmed offer: this key's replica store then holds that
        // Group's Space, and a second Space in it fails the history check. Replacing a Group that never verified
        // takes a fresh store first (discardGroup, row 666); until then another Group's offer refuses.
        const held = local.group();
        if (held && atOrAfter(JOINER_STEPS, savedStep(), "routes_saved") && held.space !== read.group.space) return refuse("wrong_replica");
        pending = { text: text.trim(), ...read };
        return ok(read.review);
      }),
    confirmOffer: () =>
      step(async () => {
        if (!pending || discarding()) return refuse("not_open");
        const { text, review } = pending;
        // The record first: a crash before the Group write is repaired on resume from the saved offer.
        const failed = await save("routes_saved", { offer: text, invitationId: review.invitationId, threads: review.threads.map((t) => t.replica) });
        if (failed) return refuse(failed);
        pending = null;
        const opened = await openSaved();
        return opened.ok ? ok(null) : opened;
      }),
    verify: () =>
      step(async () => {
        discardBlocked = false;
        if (!atOrAfter(JOINER_STEPS, savedStep(), "routes_saved")) return refuse("not_open");
        const opened = await openSaved();
        if (!opened.ok) return opened;
        const s = opened.value;
        const { invitationId, threads } = offerScope();
        let reviewed = null;
        // The first pull may still be on its way (the Space is pulled first, its Threads after): try twice.
        for (let attempt = 0; attempt < 2; attempt++) {
          const failed = await sync(s);
          if (failed) return refuse(failed);
          reviewed = await s.reviewInvitation(invitationId, threads);
          if (reviewed.ok || reviewed.reason !== "invitation_not_found") break;
        }
        if (!reviewed!.ok) return refuse(reviewed!.reason);
        if (!atOrAfter(JOINER_STEPS, savedStep(), "invitation_verified")) {
          const failed = await save("invitation_verified");
          if (failed) return refuse(failed);
        }
        return ok(null);
      }),
    acceptance: () =>
      step(async () => {
        const at = savedStep();
        if (!atOrAfter(JOINER_STEPS, at, "invitation_verified")) return refuse("not_open");
        const saved = record()!;
        if (saved.acceptance) return ok(saved.acceptance);
        const opened = await openSaved();
        if (!opened.ok) return opened;
        const { invitationId, threads } = offerScope();
        const signed = await opened.value.signAcceptance(invitationId, threads);
        if (!signed.ok) return signed;
        const failed = await save("acceptance_shown", { acceptance: signed.value });
        if (failed) return refuse(failed);
        return ok(signed.value);
      }),
    checkAdmitted: () =>
      step(async () => {
        const at = savedStep();
        if (!atOrAfter(JOINER_STEPS, at, "acceptance_shown")) return refuse("not_open");
        const opened = await openSaved();
        if (!opened.ok) return opened;
        const failed = await sync(opened.value);
        if (failed) return refuse(failed);
        if (atOrAfter(JOINER_STEPS, at, "admitted")) {
          const lost = admissionLost(opened.value);
          return lost ? refuse(lost) : ok(true);
        }
        const { invitationId, threads } = offerScope();
        const reviewed = await opened.value.reviewInvitation(invitationId, threads);
        if (!reviewed.ok) return reviewed;
        // Admitted in the Space and holding an honored post grant in every scoped Thread.
        if (!reviewed.value.admitted || !reviewed.value.canPostEverywhere) return ok(false);
        // A grant held from before the relay refused its Thread does not let the phone in either.
        if (refusedNow().length > 0) return ok(false);
        const saveFailed = await save("admitted");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    finish: () =>
      step(async () => {
        if (!atOrAfter(JOINER_STEPS, savedStep(), "admitted")) return refuse("not_open");
        const opened = await openSaved();
        if (!opened.ok) return opened;
        if (savedStep() !== "ready") {
          // The saved admitted step is not enough: membership is checked again on the held frames.
          const lost = admissionLost(opened.value);
          if (lost) return refuse(lost);
          const failed = await save("ready");
          if (failed) return refuse(failed);
        }
        return opened;
      }),
    discardUnrecognized: () =>
      step(async () => {
        const saved = record();
        if (closed || !saved || JOINER_STEPS.includes(saved.step as JoinerStep)) return refuse("not_open");
        try {
          await local.saveCeremony(JOINER_CEREMONY_ID, null);
        } catch {
          return refuse("storage_failed");
        }
        discarded = true;
        return ok(null);
      }),
    discardGroup: () =>
      step(async () => {
        // Cleared by the next thing the person does, not by a background check, so the line stays on screen.
        discardBlocked = false;
        if (!discarding()) {
          if (!discardable()) return refuse("not_open");
          // An open that throws has read nothing, so nothing is judged and the discard waits for the next press. A
          // store that cannot open is not this case: its session opens with history_invalid and holds nothing.
          let saved: Outcome<TreehouseSession, CeremonyRefusal>;
          try {
            saved = await openSaved();
          } catch {
            return refuse("storage_failed");
          }
          if (!saved.ok) return saved;
          const opened = saved;
          // Refused on what is held already, before anything dials or changes; asked again after the pull, and
          // once more next to the write, since the feed may deliver an admission while the fresh store is opened.
          const stopped = (): Outcome<null, CeremonyRefusal> | null => {
            // Judged on the session it was asked over: one that is gone says nothing about what it held.
            if (borrowed() !== opened.value || !discardable()) return refuse("not_open");
            discardBlocked = ports.unsentCount() > 0;
            return discardBlocked ? refuse("not_open") : null;
          };
          const held = stopped();
          if (held) return held;
          // Best effort: the newest frames may show this key admitted. A relay that refuses or is away does not
          // keep a never-admitted key in the Group. Not while the person has sync paused: sync() would turn the
          // saved setting on, and a refusal must change nothing.
          if (opened.value.read().linkStatus.syncEnabled) {
            try {
              await sync(opened.value);
            } catch {
              // Judged below on whatever is held.
            }
          }
          const pulled = stopped();
          if (pulled) return pulled;
          try {
            const discardTo = await ports.freshStoreEpoch(publicKey!);
            const last = stopped();
            if (last) return last;
            await local.saveCeremony(JOINER_CEREMONY_ID, { ...record()!, discardTo });
          } catch {
            return refuse("storage_failed");
          }
        }
        const finished = await finishDiscard();
        if (finished.ok) discarded = true;
        return finished;
      }),
    cancel() {
      // The refusal clears at once, as before; a step still queued or running sets its own. The offer under review is
      // dropped at once when no step is queued, otherwise in call order, after the steps pressed before it (a Confirm
      // pressed just before Cancel still saves the offer it was pressed for).
      refusal = null;
      discardBlocked = false;
      const drop = () => {
        pending = null;
        publish();
      };
      if (waiting === 0) drop();
      else {
        publish();
        chain = chain.then(drop, drop).catch(() => undefined);
      }
    },
  };
}
