import { decodeTreehouseAcceptance, encodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";
import type { CeremonyRecord, LocalStore, SavedGroup } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import { relayAccess } from "../projections/link_status";
import type { TreehouseSession } from "../session";
import { readOffer, syncToJoin } from "./joiner_saga";
import type { OfferReview } from "./joiner_saga";
import { JOINER_CEREMONY_ID, REJOIN_CEREMONY_ID } from "./types";
import type { CeremonyRefusal } from "./types";

// Joining the saved Group again after a removal (rows 636, 743): a confirmed offer is a second record beside the
// finished join, which stays `ready`, and the Group stays readable throughout. The one rule is that membership wins:
// while the held history lists this key as a member the record means nothing, whichever invitation admitted it, and
// deleting it is only cleanup. So no write here has to win a race with an admission.
//   no record          the join request to send the admin, and Paste
//   routes_saved       confirmed: the invitation is checked, then the acceptance signed
//   acceptance_shown   the acceptance text; waiting to be admitted
// The ceremony borrows the session and never opens or closes one. An offer whose routes differ from the ones the
// session dials needs another session: `redial` asks the provider to connect again, and that connect opens the
// Group through openForRejoin.

export interface RejoinPorts {
  local: LocalStore;
  /** This phone's key, or null while there is none. */
  publicKey(): string | null;
  /** The saved Group's session, asked at every use. */
  groupSession(): TreehouseSession | null;
  /** The Group that session was opened for: the saved one, or the confirmed offer's. */
  dialed(): SavedGroup | null;
}

export type RejoinStep = "request" | "offer_reviewed" | "routes_saved" | "acceptance_shown";

export interface RejoinView {
  /** This phone may join its saved Group again, or has begun to. False for a member and over a problem card. */
  offered: boolean;
  step: RejoinStep;
  /** The join request to send the admin: this phone's public key. */
  request: string | null;
  review: OfferReview | null;
  acceptance: string | null;
  refusal: CeremonyRefusal | null;
  busy: boolean;
  /** The session dials other routes than the ones wanted now: connect again. */
  redial: boolean;
}

export interface RejoinCeremony {
  state(): RejoinView;
  subscribe(listener: (view: RejoinView) => void): () => void;
  /** The Group's session was installed or replaced: judge the history it holds, and go on from a saved step. */
  refresh(): void;
  /** Review an offer in memory. Nothing is written, also over a saved step. */
  reviewOffer(text: string): Promise<Outcome<OfferReview, CeremonyRefusal>>;
  confirmOffer(): Promise<Outcome<null, CeremonyRefusal>>;
  /** Sync, then take the next step from the saved one. True once this phone is a member. */
  check(): Promise<Outcome<boolean, CeremonyRefusal>>;
  /** Drop the offer under review, or else the confirmed one. The saved Group and the finished join stay. */
  cancel(): Promise<Outcome<null, CeremonyRefusal>>;
  close(): Promise<void>;
}

const same = (a: SavedGroup | null, b: SavedGroup | null) => JSON.stringify(a) === JSON.stringify(b);

/** The saved acceptance is this key's, for this offer's invitation. Throws when it cannot be read. */
function accepts(saved: CeremonyRecord): boolean {
  const { replica, invitationId, recipient } = decodeTreehouseAcceptance(saved.acceptance ?? "");
  return replica === saved.space && invitationId === saved.invitationId && recipient === saved.recipient;
}

/** This key's confirmed offer for the saved Group, or null; a step or an offer this build does not know is not read. */
function savedRejoin(local: LocalStore, publicKey: string | null): CeremonyRecord | null {
  const saved = local.ceremony(REJOIN_CEREMONY_ID);
  if (!saved?.offer || !saved.invitationId || publicKey === null || saved.recipient !== publicKey) return null;
  if (saved.step !== "routes_saved" && saved.step !== "acceptance_shown") return null;
  if (saved.space === undefined || saved.space !== local.group()?.space) return null;
  try {
    const { review } = readOffer(saved.offer);
    const whole =
      review.space === saved.space &&
      review.invitationId === saved.invitationId &&
      JSON.stringify(review.threads.map((t) => t.replica)) === JSON.stringify(saved.threads) &&
      (saved.step === "routes_saved" || accepts(saved));
    return whole ? saved : null;
  } catch {
    return null;
  }
}

/** The Group a confirmed offer names, or null when there is none to dial. */
export function rejoinGroup(local: LocalStore, publicKey: string | null): SavedGroup | null {
  const saved = savedRejoin(local, publicKey);
  return saved ? readOffer(saved.offer!).group : null;
}

/** Opens the Group under a confirmed offer's routes, or under the saved ones when there is none or it cannot open. */
export async function openForRejoin<T>(local: LocalStore, publicKey: string, group: SavedGroup, open: (group: SavedGroup) => Promise<T>): Promise<{ opened: T; dialed: SavedGroup }> {
  const wanted = rejoinGroup(local, publicKey);
  if (wanted && !same(wanted, group)) {
    try {
      return { opened: await open(wanted), dialed: wanted };
    } catch {
      // The Group stays readable: its own routes open it, and the rejoin can be cancelled there.
    }
  }
  return { opened: await open(group), dialed: group };
}

export function createRejoin(ports: RejoinPorts): RejoinCeremony {
  const { local } = ports;
  const listeners = new Set<(view: RejoinView) => void>();
  let pending: { text: string; review: OfferReview } | null = null;
  let refusal: CeremonyRefusal | null = null;
  let waiting = 0;
  let redial = false;
  let closed = false;
  let settling = false;
  let watched: TreehouseSession | null = null;
  let unwatch: (() => void) | null = null;

  const record = () => savedRejoin(local, ports.publicKey());
  const phase = () => {
    const session = ports.groupSession();
    return session ? session.read().status.phase : null;
  };
  const isMember = () => phase() === "member";
  /** The session does not dial the confirmed offer's routes. */
  const fellBack = () => !same(ports.dialed(), rejoinGroup(local, ports.publicKey()));
  const groupEnded = () => ports.groupSession()?.read().group?.ended === true;

  /** Only over a finished join, or a Group saved without one (a demo start): an unfinished one has its own screen. */
  const offered = (): boolean => {
    const at = phase();
    const first = local.ceremony(JOINER_CEREMONY_ID);
    if (closed || local.group() === null || (first !== null && (first.step !== "ready" || first.recipient !== ports.publicKey()))) return false;
    if (record()) return at === "removed" || at === "joining" || at === "key_only";
    return (at === "removed" || at === "joining") && !groupEnded();
  };

  const look = (): RejoinView => {
    const saved = record();
    const key = ports.publicKey();
    return {
      offered: offered(),
      step: pending ? "offer_reviewed" : ((saved?.step as RejoinStep | undefined) ?? "request"),
      request: key === null ? null : encodeTreehouseJoinRequest({ publicKey: key }),
      review: pending?.review ?? null,
      acceptance: saved?.acceptance ?? null,
      refusal,
      busy: waiting > 0,
      redial,
    };
  };
  let view = look();

  function publish(): void {
    if (closed) return;
    const next = look();
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    for (const listener of [...listeners]) listener(view);
  }

  /** One step at a time. Its place is taken before the busy notice goes out. */
  let chain: Promise<unknown> = Promise.resolve();
  function step<T>(run: () => Promise<Outcome<T, CeremonyRefusal>>): Promise<Outcome<T, CeremonyRefusal>> {
    waiting++;
    const result = chain.then(async (): Promise<Outcome<T, CeremonyRefusal>> => {
      let outcome: Outcome<T, CeremonyRefusal>;
      try {
        outcome = closed ? refuse("not_open") : await run();
      } catch (error) {
        outcome = refuse(ceremonyRefusal(error));
      }
      refusal = outcome.ok ? null : outcome.reason;
      waiting--;
      publish();
      return outcome;
    });
    chain = result.catch(() => undefined);
    publish();
    return result;
  }

  /** The write under way: close() waits for it, so the next connect reads what it left. */
  let writing: Promise<unknown> = Promise.resolve();
  /** Runs one durable write; a closed ceremony starts none. */
  async function write(run: () => Promise<void>): Promise<CeremonyRefusal | null> {
    if (closed) return "not_open";
    try {
      const saving = run();
      writing = saving.catch(() => undefined);
      await saving;
      return null;
    } catch {
      return "storage_failed";
    }
  }

  /**
   * The held history says member: keep what the join needs next time and drop the record. The offer's routes become
   * the saved Group's only when its invitation was checked over them; the finished join names them first, since a
   * launch restores the Group from it. Each write is safe to repeat.
   */
  async function settle(): Promise<Outcome<boolean, CeremonyRefusal>> {
    // Queued behind another step: removed again meanwhile, the record still stands.
    if (!isMember()) return ok(false);
    pending = null;
    const saved = record();
    if (!saved) return ok(true);
    const { group } = readOffer(saved.offer!);
    const first = local.ceremony(JOINER_CEREMONY_ID);
    const checked = saved.step === "acceptance_shown";
    // Each on its own: an earlier take-over may have stopped between the two.
    const failed =
      (checked && first?.offer && !same(group, readOffer(first.offer).group)
        ? await write(() => local.saveCeremony(JOINER_CEREMONY_ID, { ...first, offer: saved.offer, invitationId: saved.invitationId, threads: saved.threads, acceptance: saved.acceptance }))
        : null) ??
      (checked && !same(group, local.group()) ? await write(() => local.saveGroup(group)) : null) ??
      (await write(() => local.saveCeremony(REJOIN_CEREMONY_ID, null)));
    if (failed) return refuse(failed);
    redial = !same(ports.dialed(), local.group());
    return ok(true);
  }

  /** Frames that arrive between steps may show this key admitted, or removed. */
  function changed(): void {
    if (closed) return;
    if (isMember() && record() && !settling) {
      settling = true;
      void step(settle).finally(() => (settling = false));
    } else publish();
  }

  /** Why the held history refuses an offer. An invitation it does not hold yet is checked after Confirm. */
  async function heldRefusal(review: OfferReview): Promise<CeremonyRefusal | null> {
    const session = ports.groupSession();
    if (!session || !offered()) return "not_open";
    if (groupEnded()) return "group ended";
    if (review.space !== local.group()!.space) return "wrong_replica";
    // A re-synced phone that has not pulled the Space cannot say it was removed: it may only go on or stop.
    if (phase() === "key_only") return "not_open";
    const held = await session.reviewInvitation(review.invitationId, review.threads.map((t) => t.replica));
    return held.ok || held.reason === "invitation_not_found" ? null : held.reason;
  }

  async function advance(): Promise<Outcome<boolean, CeremonyRefusal>> {
    const saved = record();
    const session = ports.groupSession();
    if (isMember()) return settle();
    if (!saved || !session) return refuse("not_open");
    // The offer's routes did not open and the saved ones stand in: nothing found over those vouches for the offer's.
    if (fellBack()) return refuse("invalid_route");
    let reviewed: Awaited<ReturnType<TreehouseSession["reviewInvitation"]>> | null = null;
    // The first pull may still be on its way: try twice, as the first join does.
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await syncToJoin(session, saved.space!);
      if (closed || ports.groupSession() !== session) return refuse("not_open");
      if (isMember()) return settle();
      if (failed) return refuse(failed);
      if (groupEnded()) return refuse("group ended");
      reviewed = await session.reviewInvitation(saved.invitationId!, saved.threads);
      if (reviewed.ok || reviewed.reason !== "invitation_not_found") break;
    }
    if (!reviewed!.ok) return refuse(reviewed!.reason);
    if (saved.step === "acceptance_shown") return ok(false);
    // Held history alone can answer the review. Only a sync the Space route completed lets the offer's routes be taken over.
    const { link } = session.read();
    if (relayAccess(link, saved.space!) !== "admitted" || !link.routes.find((r) => r.replica === saved.space)?.comparison) return refuse("relay_refused");
    const signed = await session.signAcceptance(saved.invitationId!, saved.threads ?? []);
    // Admitted while custody signed, so not by this invitation.
    if (isMember()) return settle();
    if (!signed.ok) return signed;
    const failed = await write(() => local.saveCeremony(REJOIN_CEREMONY_ID, { ...saved, step: "acceptance_shown", acceptance: signed.value }));
    return failed ? refuse(failed) : ok(false);
  }

  return {
    state: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh() {
      const session = ports.groupSession();
      if (closed) return;
      if (session !== watched) {
        unwatch?.();
        watched = session;
        unwatch = session?.subscribe((models) => models, changed) ?? null;
        // A saved step goes on by itself, unless the person paused sync: the check would turn it on.
        if (session && record() && !isMember() && offered() && local.setting("syncEnabled")) void step(advance);
      }
      changed();
    },
    reviewOffer: (text) =>
      step(async () => {
        const { review } = readOffer(text);
        const refused = await heldRefusal(review);
        if (refused) return refuse(refused);
        pending = { text: text.trim(), review };
        return ok(review);
      }),
    confirmOffer: () =>
      step(async () => {
        const offer = pending;
        if (!offer) return refuse("not_open");
        // Admitted meanwhile, by whichever invitation: there is nothing to join.
        if (isMember()) {
          const settled = await settle();
          return settled.ok ? ok(null) : settled;
        }
        const { text, review } = offer;
        // Asked again: the history may have moved on while the offer was read.
        const refused = await heldRefusal(review);
        if (refused) return refuse(refused);
        const failed = await write(() =>
          local.saveCeremony(REJOIN_CEREMONY_ID, {
            side: "joiner",
            rejoin: true,
            step: "routes_saved",
            recipient: ports.publicKey()!,
            space: review.space,
            offer: text,
            invitationId: review.invitationId,
            threads: review.threads.map((t) => t.replica),
          }),
        );
        if (failed) return refuse(failed);
        pending = null;
        redial = fellBack();
        if (redial) return ok(null);
        const checked = await advance();
        return checked.ok ? ok(null) : checked;
      }),
    check: () =>
      step(async () => {
        // Asked for by the person, or by the screen while no refusal stands: connect again to try the offer's routes.
        if (record() && !isMember() && fellBack()) {
          redial = true;
          return ok(false);
        }
        return advance();
      }),
    cancel: () =>
      step(async () => {
        if (pending) {
          pending = null;
          return ok(null);
        }
        if (isMember()) {
          const settled = await settle();
          return settled.ok ? ok(null) : settled;
        }
        const failed = await write(() => local.saveCeremony(REJOIN_CEREMONY_ID, null));
        if (failed) return refuse(failed);
        // What the next connect opens: the finished join's own Group, should its last take-over have stopped halfway.
        const first = local.ceremony(JOINER_CEREMONY_ID);
        redial = !same(ports.dialed(), first?.offer ? readOffer(first.offer).group : local.group());
        return ok(null);
      }),
    async close() {
      closed = true;
      unwatch?.();
      unwatch = null;
      watched = null;
      await writing;
    },
  };
}
