import { decodeTreehouseAcceptance, decodeTreehouseJoinRequest, encodeTreehouseOffer } from "@treetopdevs/lattice-client";
import type { CeremonyRecord, LocalStore } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import type { RouteConfig } from "../ports";
import type { IssuedInvitation, TreehouseSession } from "../session";
import { relayAccess } from "../projections/link_status";
import { defaultJoinerRealm, offerRoute, validateJoinerRealm } from "./offer_routes";
import { adminCeremonyId, ADMIN_STEPS, atOrAfter } from "./types";
import type { AdminStep, CeremonyRefusal } from "./types";

// The admin's half of the enrollment ceremony (03, M2.2), one saved record per recipient key. Every record is
// durable before the next signature or artifact:
//   request_scanned      recipient, petname and transport realm, saved before any signature (the realm can be
//                        corrected by a rescan only at this step; a rescan after admission_on_relay starts afresh)
//   invitation_saved     the invitation id and scope (and its offer text, not yet handed out)
//   invitation_on_relay  the relay acknowledged the invitation; only now is the offer handed out (04 step 3)
//   offer_shown          the offer was handed out
//   acceptance_scanned   the acceptance text, saved before admit signs
//   admission_saved      the admit and grant ids, found again from held frames
//   admission_on_relay   the relay acknowledged the admit and every grant
// Resume relies on durable facts only: at request_scanned createInvitation reuses an invitation already held
// (a crash after appendAuthored never mints a second); at acceptance_scanned admit re-runs and lattice-client
// skips the parts already held. No admin screens exist yet (M2.4); the Node CLI drives this saga.

export interface AdminPorts {
  session: TreehouseSession;
  local: LocalStore;
  /** The route book this phone dials: the offer's routes are taken from it. */
  routes(): RouteConfig;
}

export interface AdminCeremonyView {
  recipient: string;
  step: AdminStep;
  petname: string | null;
  joinerRealm: string;
  invitationId: string | null;
  refusal: CeremonyRefusal | null;
}

export interface AdminCeremony {
  /** Every open ceremony on this phone, by recipient. */
  state(): AdminCeremonyView[];
  subscribe(listener: (views: AdminCeremonyView[]) => void): () => void;
  resume(): Promise<void>;
  scanRequest(text: string, opts?: { petname?: string; joinerRealm?: string }): Promise<Outcome<{ recipient: string; joinerRealm: string }, CeremonyRefusal>>;
  createInvitation(recipient: string): Promise<Outcome<{ invitationId: string; reused: boolean }, CeremonyRefusal>>;
  /** Syncs, then reports whether the relay has acknowledged the invitation. */
  waitOnRelay(recipient: string): Promise<Outcome<boolean, CeremonyRefusal>>;
  /** The offer text, only once the invitation is on the relay. */
  offer(recipient: string): Promise<Outcome<string, CeremonyRefusal>>;
  scanAcceptance(text: string): Promise<Outcome<{ recipient: string }, CeremonyRefusal>>;
  admit(recipient: string): Promise<Outcome<{ admitId: string | null; grantIds: string[] }, CeremonyRefusal>>;
  waitAdmissionOnRelay(recipient: string): Promise<Outcome<boolean, CeremonyRefusal>>;
  /** Ends the ceremony on this phone. A signed invitation stays; `revokeOffered` says Revoke should be offered (M2.4). */
  cancel(recipient: string): Promise<Outcome<{ revokeOffered: boolean }, CeremonyRefusal>>;
}

export function createAdminCeremony(ports: AdminPorts): AdminCeremony {
  const { session, local } = ports;
  const listeners = new Set<(views: AdminCeremonyView[]) => void>();
  const refusals = new Map<string, CeremonyRefusal>();

  const record = (recipient: string): CeremonyRecord | null => {
    const saved = local.ceremony(adminCeremonyId(recipient));
    return saved && saved.side === "admin" ? saved : null;
  };

  const views = (): AdminCeremonyView[] =>
    local
      .ceremonies()
      .filter((c) => c.side === "admin")
      .map((c) => ({
        recipient: c.recipient,
        step: c.step as AdminStep,
        petname: c.petname ?? null,
        joinerRealm: c.joinerRealm ?? defaultJoinerRealm(c.recipient),
        invitationId: c.invitationId ?? null,
        refusal: refusals.get(c.recipient) ?? null,
      }));
  const publish = () => {
    const current = views();
    for (const listener of [...listeners]) listener(current);
  };

  async function save(recipient: string, next: AdminStep, extra: Partial<CeremonyRecord> = {}): Promise<CeremonyRefusal | null> {
    try {
      const base: CeremonyRecord = record(recipient) ?? { side: "admin", step: next, recipient };
      await local.saveCeremony(adminCeremonyId(recipient), { ...base, ...extra, step: next });
      return null;
    } catch {
      return "storage_failed";
    }
  }

  async function run<T>(recipient: string | null, body: () => Promise<Outcome<T, CeremonyRefusal>>): Promise<Outcome<T, CeremonyRefusal>> {
    let outcome: Outcome<T, CeremonyRefusal>;
    try {
      outcome = await body();
    } catch (error) {
      outcome = refuse(ceremonyRefusal(error));
    }
    if (recipient !== null) {
      if (outcome.ok) refusals.delete(recipient);
      else refusals.set(recipient, outcome.reason);
    }
    publish();
    return outcome;
  }

  const synced = async (): Promise<CeremonyRefusal | null> => {
    const outcome = await session.syncNow();
    if (!outcome.ok) return ceremonyRefusal(outcome.reason === "link_failed" ? "relay_refused" : outcome.reason);
    // A refused Space route is an ok sync with that route state: nothing authored here can reach the relay, so
    // the waits say so instead of answering "not yet" forever (as the joiner's check does).
    const space = ports.routes().routes.find((r) => r.replica.startsWith("replica:treehouse:space:"))?.replica ?? null;
    return relayAccess(session.read().link, space) === "no_relay_access" ? "relay_refused" : null;
  };

  /**
   * The saved invitation can no longer admit this key (a Thread was added since, or it was revoked): back to
   * request_scanned without the invitation, its offer and any acceptance, so createInvitation issues the
   * replacement instead of returning the dead one.
   */
  async function release(recipient: string, rec: CeremonyRecord): Promise<CeremonyRefusal | null> {
    const { invitationId: _id, threads: _threads, offer: _offer, acceptance: _acceptance, admitId: _admit, grantIds: _grants, ...kept } = rec;
    try {
      await local.saveCeremony(adminCeremonyId(recipient), { ...kept, step: "request_scanned" });
      return null;
    } catch {
      return "storage_failed";
    }
  }
  const DEAD_INVITATION: ReadonlySet<CeremonyRefusal> = new Set<CeremonyRefusal>(["stale_scope", "revoked"]);

  function offerText(rec: CeremonyRecord, issued: IssuedInvitation): string {
    const config = ports.routes();
    const space = config.routes.find((r) => r.replica.startsWith("replica:treehouse:space:"));
    if (!space) throw new Error("routes_not_configured");
    const inScope = new Set([space.replica, ...issued.threads.map((t) => t.replica)]);
    return encodeTreehouseOffer({
      space: space.replica,
      invitationId: issued.invitationId,
      localRealm: rec.joinerRealm ?? defaultJoinerRealm(rec.recipient),
      routes: config.routes.filter((r) => inScope.has(r.replica)).map(offerRoute),
      threads: issued.threads,
    });
  }

  return {
    state: views,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async resume() {
      refusals.clear();
      publish();
    },
    scanRequest: (text, opts = {}) =>
      run(null, async () => {
        const { publicKey: recipient } = decodeTreehouseJoinRequest(text);
        const prior = record(recipient);
        const savedRealm = prior ? (prior.joinerRealm ?? defaultJoinerRealm(recipient)) : null;
        const joinerRealm = validateJoinerRealm(opts.joinerRealm ?? savedRealm ?? defaultJoinerRealm(recipient));
        if (opts.petname) {
          // Before any ceremony record: the name the admin just typed is saved or the scan refuses and leaves
          // nothing a relaunch could continue under a lost name.
          const named = await session.setPetname(recipient, opts.petname);
          if (!named.ok) return refuse(ceremonyRefusal(named.reason));
        }
        if (prior === null || prior.step === "admission_on_relay") {
          // A finished ceremony is never reused: scanning that key's request again (say, after a removal) starts
          // a fresh record, keeping only the realm and the petname, so a new invitation is issued (row 624).
          const petname = opts.petname ?? prior?.petname;
          try {
            await local.saveCeremony(adminCeremonyId(recipient), { side: "admin", step: "request_scanned", recipient, joinerRealm, ...(petname ? { petname } : {}) });
          } catch {
            return refuse("storage_failed");
          }
        } else if (joinerRealm !== savedRealm) {
          // One open ceremony per recipient, and the realm goes into its offer: a different realm is saved only
          // before the invitation (and its offer text) is; after that it refuses, so the returned realm is
          // always the one the offer carries. Cancel and scan again to change it (row 624).
          if (prior.step !== "request_scanned") return refuse("not_open");
          const failed = await save(recipient, "request_scanned", { joinerRealm });
          if (failed) return refuse(failed);
        }
        return ok({ recipient, joinerRealm });
      }),
    createInvitation: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec) return refuse("not_open");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_saved"))
          return ok({ invitationId: rec.invitationId!, reused: true });
        const routed = ports.routes().routes.map((r) => r.replica);
        // Reuses an honored invitation already held for this recipient, so a resumed step signs nothing new.
        const issued = await session.issueInvitation(recipient, routed);
        if (!issued.ok) return issued;
        const failed = await save(recipient, "invitation_saved", {
          invitationId: issued.value.invitationId,
          threads: issued.value.threads.map((t) => t.replica),
          offer: offerText(rec, issued.value),
        });
        if (failed) return refuse(failed);
        return ok({ invitationId: issued.value.invitationId, reused: issued.value.reused });
      }),
    waitOnRelay: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_saved")) return refuse("not_open");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay")) return ok(true);
        const failed = await synced();
        if (failed) return refuse(failed);
        const facts = session.admissionFacts(recipient, rec.invitationId);
        if (!facts) {
          // The saved invitation is no longer usable: waiting would never end, so say why.
          const problem = rec.invitationId ? session.invitationProblem(recipient, rec.invitationId) : null;
          if (problem === null) return ok(false);
          if (DEAD_INVITATION.has(problem)) {
            const failedRelease = await release(recipient, rec);
            if (failedRelease) return refuse(failedRelease);
          }
          return refuse(problem);
        }
        if (!facts.invitationOnRelay) return ok(false);
        const saveFailed = await save(recipient, "invitation_on_relay");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    offer: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        // 04 step 3: the joiner can only verify an invitation the relay already holds.
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay") || !rec.offer) return refuse("not_open");
        if (rec.step === "invitation_on_relay") {
          const failed = await save(recipient, "offer_shown");
          if (failed) return refuse(failed);
        }
        return ok(rec.offer);
      }),
    scanAcceptance: (text) =>
      run(null, async () => {
        const acceptance = decodeTreehouseAcceptance(text);
        const rec = record(acceptance.recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "offer_shown")) return refuse("not_open");
        if (acceptance.invitationId !== rec.invitationId) return refuse("invalid_acceptance");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return ok({ recipient: acceptance.recipient });
        // Saved before admit signs anything; a later scan of a corrected acceptance replaces it.
        const failed = await save(acceptance.recipient, "acceptance_scanned", { acceptance: text.trim() });
        if (failed) return refuse(failed);
        refusals.delete(acceptance.recipient);
        return ok({ recipient: acceptance.recipient });
      }),
    admit: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "acceptance_scanned") || !rec.acceptance) return refuse("not_open");
        if (rec.step === "acceptance_scanned") {
          // Retry-safe: parts already held are skipped, so a resumed admit authors only what is missing.
          const authored = await session.admitAndGrant(rec.acceptance);
          if (!authored.ok) {
            // Stale or revoked since the offer went out: nothing was signed, and the ceremony is freed.
            if (DEAD_INVITATION.has(authored.reason)) {
              const failedRelease = await release(recipient, rec);
              if (failedRelease) return refuse(failedRelease);
            }
            return authored;
          }
        }
        const facts = session.admissionFacts(recipient, rec.invitationId);
        if (!facts || facts.admitId === null || facts.grantIds.length !== facts.threads.length) return refuse("quarantined");
        if (rec.step === "acceptance_scanned") {
          const failed = await save(recipient, "admission_saved", { admitId: facts.admitId, grantIds: facts.grantIds });
          if (failed) return refuse(failed);
        }
        return ok({ admitId: facts.admitId, grantIds: facts.grantIds });
      }),
    waitAdmissionOnRelay: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return refuse("not_open");
        if (rec.step === "admission_on_relay") return ok(true);
        const failed = await synced();
        if (failed) return refuse(failed);
        if (!session.admissionFacts(recipient, rec.invitationId)?.admissionOnRelay) return ok(false);
        const saveFailed = await save(recipient, "admission_on_relay");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    cancel: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec) return ok({ revokeOffered: false });
        try {
          await local.saveCeremony(adminCeremonyId(recipient), null);
        } catch {
          return refuse("storage_failed");
        }
        refusals.delete(recipient);
        return ok({ revokeOffered: rec.invitationId !== undefined && rec.step !== "admission_on_relay" });
      }),
  };
}
