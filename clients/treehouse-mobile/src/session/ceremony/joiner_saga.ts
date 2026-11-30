import { decodeTreehouseOffer, encodeTreehouseJoinRequest } from "@treetopdevs/lattice-client";
import type { TreehouseOfferThread } from "@treetopdevs/lattice-client";
import type { CeremonyRecord, LocalStore, SavedGroup } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import type { KeyCustody } from "../ports";
import { relayAccess } from "../projections/link_status";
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
//   admitted, ready           the group opens
// offer_reviewed is memory only: a relaunch there returns to request_shown with no Group saved.
// Signing goes through the session (signAcceptance), which reaches custody; nothing here holds a key.

export interface JoinerPorts {
  custody: KeyCustody;
  local: LocalStore;
  /** Opens the one session for the saved Group (the app's app session; a memory session in tests). */
  openGroup(group: SavedGroup): Promise<TreehouseSession>;
  now(): number;
}

export interface OfferReview {
  space: string;
  invitationId: string;
  localRealm: string;
  threads: TreehouseOfferThread[];
  /** Distinct relay origins (scheme, host and port) the offer's routes dial. */
  relayAddresses: string[];
}

export interface JoinerView {
  /** "no_key" before a key exists; "key_unavailable" when custody did not answer. */
  step: JoinerStep | "no_key" | "key_unavailable";
  publicKey: string | null;
  /** Set while an offer is reviewed in memory (offer_reviewed). */
  review: OfferReview | null;
  /** The saved acceptance text, once shown. */
  acceptance: string | null;
  /** Why the last step stopped, or null. */
  refusal: CeremonyRefusal | null;
  /** True while a step is running. */
  busy: boolean;
}

export interface JoinerCeremony {
  state(): JoinerView;
  subscribe(listener: (view: JoinerView) => void): () => void;
  resume(): Promise<void>;
  createKey(): Promise<Outcome<{ publicKey: string }, "key_exists" | "identity_unavailable" | "storage_failed">>;
  joinRequest(): Promise<Outcome<string, CeremonyRefusal>>;
  reviewOffer(text: string): Promise<Outcome<OfferReview, CeremonyRefusal>>;
  confirmOffer(): Promise<Outcome<null, CeremonyRefusal>>;
  verify(): Promise<Outcome<null, CeremonyRefusal>>;
  acceptance(): Promise<Outcome<string, CeremonyRefusal>>;
  checkAdmitted(): Promise<Outcome<boolean, CeremonyRefusal>>;
  finish(): Promise<Outcome<TreehouseSession, CeremonyRefusal>>;
  /** Drop an offer under review (memory only). Saved steps and the saved Group are never deleted here. */
  cancel(): void;
  /** The session opened for the saved Group, once one is open. */
  session(): TreehouseSession | null;
  /** Close the opened session (a relaunch in tests; the app hands it to the provider instead). */
  close(): Promise<void>;
}

/** The distinct `scheme://host[:port]` of each URL, in order. */
const origins = (urls: readonly string[]) => [...new Set(urls.map((u) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(u)?.[0] ?? u))];

/** Decode, validate the realm and the routes: the Group this offer would save, or a refusal. */
function readOffer(text: string): { review: OfferReview; group: SavedGroup } {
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

export function createJoinerCeremony(ports: JoinerPorts): JoinerCeremony {
  const { custody, local } = ports;
  const listeners = new Set<(view: JoinerView) => void>();
  let publicKey: string | null = null;
  let custodyState: "none" | "available" | "unavailable" = "none";
  let pending: { text: string; review: OfferReview; group: SavedGroup } | null = null;
  let refusal: CeremonyRefusal | null = null;
  let busy = false;
  let session: TreehouseSession | null = null;
  let openedFor: string | null = null;
  let view: JoinerView = { step: "no_key", publicKey: null, review: null, acceptance: null, refusal: null, busy: false };

  const record = (): CeremonyRecord | null => {
    const saved = local.ceremony(JOINER_CEREMONY_ID);
    return saved && saved.side === "joiner" && saved.recipient === publicKey ? saved : null;
  };
  const savedStep = (): JoinerStep | null => (record()?.step as JoinerStep | undefined) ?? null;

  function publish(): void {
    const step: JoinerView["step"] =
      custodyState === "unavailable" ? "key_unavailable" : publicKey === null ? "no_key" : pending ? "offer_reviewed" : (savedStep() ?? "key_ready");
    view = { step, publicKey, review: pending?.review ?? null, acceptance: record()?.acceptance ?? null, refusal, busy };
    for (const listener of [...listeners]) listener(view);
  }

  /** Runs one step with the busy flag set; a thrown error becomes its CeremonyRefusal. */
  async function step<T>(run: () => Promise<Outcome<T, CeremonyRefusal>>): Promise<Outcome<T, CeremonyRefusal>> {
    busy = true;
    publish();
    try {
      const outcome = await run();
      refusal = outcome.ok ? null : outcome.reason;
      return outcome;
    } catch (error) {
      refusal = ceremonyRefusal(error);
      return refuse(refusal);
    } finally {
      busy = false;
      publish();
    }
  }

  /** Saves the joiner record at `next` (with `extra`), durable before the caller returns anything. */
  async function save(next: JoinerStep, extra: Partial<CeremonyRecord> = {}): Promise<CeremonyRefusal | null> {
    try {
      const base: CeremonyRecord = record() ?? { side: "joiner", step: next, recipient: publicKey! };
      const { refusal: _dropped, ...rest } = base;
      await local.saveCeremony(JOINER_CEREMONY_ID, { ...rest, ...extra, step: next });
      return null;
    } catch {
      return "storage_failed";
    }
  }

  /** The saved Group for the confirmed offer, rewritten when missing; then the one session over it. */
  async function openSaved(): Promise<Outcome<TreehouseSession, CeremonyRefusal>> {
    const saved = record();
    if (!saved?.offer) return refuse("not_open");
    const { group } = readOffer(saved.offer);
    if (JSON.stringify(local.group()) !== JSON.stringify(group)) {
      try {
        await local.saveGroup(group);
      } catch {
        return refuse("storage_failed");
      }
    }
    const key = JSON.stringify(group);
    if (session && openedFor === key) return ok(session);
    if (session) await session.close();
    session = null;
    session = await ports.openGroup(group);
    openedFor = key;
    return ok(session);
  }

  async function sync(s: TreehouseSession): Promise<CeremonyRefusal | null> {
    const synced = await s.syncNow();
    if (!synced.ok) return synced.reason === "link_failed" ? "relay_refused" : ceremonyRefusal(synced.reason);
    const space = record()?.offer ? readOffer(record()!.offer!).group.space : null;
    if (relayAccess(s.read().link, space) === "no_relay_access") return "relay_refused";
    return null;
  }

  const offerScope = () => {
    const saved = record()!;
    return { invitationId: saved.invitationId!, threads: saved.threads ?? [] };
  };

  return {
    state: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: () => session,
    async close() {
      const open = session;
      session = null;
      openedFor = null;
      if (open) await open.close();
    },
    async resume() {
      pending = null;
      refusal = null;
      custodyState = await custody.status();
      publicKey = custodyState === "available" ? await custody.publicKey() : null;
      const saved = local.ceremony(JOINER_CEREMONY_ID);
      if (publicKey !== null && saved && saved.recipient !== publicKey) refusal = "identity_mismatch";
      const at = savedStep();
      publish();
      if (publicKey === null || refusal !== null || !atOrAfter(JOINER_STEPS, at, "routes_saved")) return;
      const opened = await step(openSaved);
      // A relaunch at routes_saved checks the invitation again before anything is shown.
      if (opened.ok && at === "routes_saved") await this.verify();
    },
    async createKey() {
      busy = true;
      publish();
      try {
        const status = await custody.status();
        if (status === "available") return refuse("key_exists");
        if (status !== "none") {
          custodyState = status;
          return refuse("identity_unavailable");
        }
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
        if (publicKey === null) return refuse("identity_unavailable");
        if (atOrAfter(JOINER_STEPS, savedStep(), "acceptance_shown")) return refuse("not_open");
        const read = readOffer(text);
        const held = local.group();
        if (held && atOrAfter(JOINER_STEPS, savedStep(), "routes_saved") && held.space !== read.group.space) return refuse("wrong_replica");
        pending = { text: text.trim(), ...read };
        return ok(read.review);
      }),
    confirmOffer: () =>
      step(async () => {
        if (!pending) return refuse("not_open");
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
        if (atOrAfter(JOINER_STEPS, at, "admitted")) return ok(true);
        const opened = await openSaved();
        if (!opened.ok) return opened;
        const failed = await sync(opened.value);
        if (failed) return refuse(failed);
        const { invitationId, threads } = offerScope();
        const reviewed = await opened.value.reviewInvitation(invitationId, threads);
        if (!reviewed.ok) return reviewed;
        // Admitted in the Space and holding an honored post grant in every scoped Thread.
        if (!reviewed.value.admitted || !reviewed.value.canPostEverywhere) return ok(false);
        const saveFailed = await save("admitted");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    finish: () =>
      step(async () => {
        if (!atOrAfter(JOINER_STEPS, savedStep(), "admitted")) return refuse("not_open");
        if (savedStep() !== "ready") {
          const failed = await save("ready");
          if (failed) return refuse(failed);
        }
        return openSaved();
      }),
    cancel() {
      pending = null;
      refusal = null;
      publish();
    },
  };
}
