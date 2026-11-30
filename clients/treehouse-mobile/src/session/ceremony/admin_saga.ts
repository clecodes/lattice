import { decodeTreehouseAcceptance, decodeTreehouseJoinRequest, encodeTreehouseOffer } from "@treetopdevs/lattice-client";
import { normalizePetname } from "../../local/local_store";
import type { CeremonyRecord, LocalStore } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import type { RouteConfig } from "../ports";
import type { IssuedInvitation, TreehouseSession } from "../session";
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
// skips the parts already held.
//
// Row 624 (M2.4, the Invite screens): steps run one at a time (a 2 s poll and a tap never interleave, so a wait
// that finishes after Revoke or Cancel cannot write a deleted record back); a save only ever updates a record
// that still exists. `revoke` signs revoke_invitation first (durable in the outbox) and only then deletes the
// record, so a crash between the two leaves a record whose invitation is revoked: offer and waitOnRelay then
// refuse `revoked`, and Cancel clears it. The view is cached and replaced only when it changes, so a screen can
// read it with useSyncExternalStore; it is republished when the held Space's invitations change.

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
  /** A step of this saga is running (any recipient: steps run one at a time). */
  busy: boolean;
  /** The held Space counts a revoke of this record's invitation. */
  invitationRevoked: boolean;
}

export interface AdminCeremony {
  /** Every open ceremony on this phone, by recipient. The same array until something changes. */
  state(): AdminCeremonyView[];
  subscribe(listener: (views: AdminCeremonyView[]) => void): () => void;
  resume(): Promise<void>;
  scanRequest(text: string, opts?: { petname?: string; joinerRealm?: string }): Promise<Outcome<{ recipient: string; joinerRealm: string }, CeremonyRefusal>>;
  /** The name this phone gives the recipient (row 624): saved on the record at any step and as the petname. Empty clears it. */
  name(recipient: string, petname: string): Promise<Outcome<null, CeremonyRefusal>>;
  createInvitation(recipient: string): Promise<Outcome<{ invitationId: string; reused: boolean }, CeremonyRefusal>>;
  /** Syncs, then reports whether the relay has acknowledged the invitation. */
  waitOnRelay(recipient: string): Promise<Outcome<boolean, CeremonyRefusal>>;
  /** The offer text, only once the invitation is on the relay. */
  offer(recipient: string): Promise<Outcome<string, CeremonyRefusal>>;
  scanAcceptance(text: string): Promise<Outcome<{ recipient: string }, CeremonyRefusal>>;
  admit(recipient: string): Promise<Outcome<{ admitId: string | null; grantIds: string[] }, CeremonyRefusal>>;
  waitAdmissionOnRelay(recipient: string): Promise<Outcome<boolean, CeremonyRefusal>>;
  /** Ends the ceremony on this phone. A signed invitation stays; `revokeOffered` says Revoke should be offered. */
  cancel(recipient: string): Promise<Outcome<{ revokeOffered: boolean }, CeremonyRefusal>>;
  /**
   * Revokes the ceremony's invitation, then deletes the record (row 624). With no invitation saved, the record is
   * deleted and nothing is signed. One already revoked is not signed again. Refused `not_open` once the admit is saved.
   */
  revoke(recipient: string): Promise<Outcome<{ revokeId: string | null }, CeremonyRefusal>>;
  /** Stops listening to the session. */
  close(): void;
}

export function createAdminCeremony(ports: AdminPorts): AdminCeremony {
  const { session, local } = ports;
  const listeners = new Set<(views: AdminCeremonyView[]) => void>();
  const refusals = new Map<string, CeremonyRefusal>();
  let running = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let current: AdminCeremonyView[] = [];
  let currentKey = "";

  const record = (recipient: string): CeremonyRecord | null => {
    const saved = local.ceremony(adminCeremonyId(recipient));
    return saved && saved.side === "admin" ? saved : null;
  };

  /** The held Space counts a revoke of `invitationId` (InvitationDesk: honored, not admitted, revoked flag). */
  const revokedHere = (invitationId: string | undefined): boolean =>
    invitationId !== undefined && session.read().invitations.outstandingInvitations.some((i) => i.id === invitationId && i.revoked);

  const compute = (): AdminCeremonyView[] =>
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
        busy: running > 0,
        invitationRevoked: revokedHere(c.invitationId),
      }));
  const publish = () => {
    const next = compute();
    const key = JSON.stringify(next);
    if (key === currentKey) return;
    current = next;
    currentKey = key;
    for (const listener of [...listeners]) listener(current);
  };
  current = compute();
  currentKey = JSON.stringify(current);
  // A revoke that arrives by sync (another admin phone) or lands from this one changes invitationRevoked.
  const unsubscribe = session.subscribe((m) => m.invitations, () => publish());

  /** Updates a record that still exists; a record deleted meanwhile (Cancel, Revoke) is never written back. */
  async function save(recipient: string, next: AdminStep, extra: Partial<CeremonyRecord> = {}): Promise<CeremonyRefusal | null> {
    const base = record(recipient);
    if (!base) return "not_open";
    try {
      await local.saveCeremony(adminCeremonyId(recipient), { ...base, ...extra, step: next });
      return null;
    } catch {
      return "storage_failed";
    }
  }

  /**
   * Runs one step after every earlier one, with busy set. The step names its recipient through `who` once it is
   * known (a pasted text names it only after decoding), and its refusal is kept for that recipient's record.
   */
  function run<T>(recipient: string | null, body: (who: (r: string) => void) => Promise<Outcome<T, CeremonyRefusal>>): Promise<Outcome<T, CeremonyRefusal>> {
    let named = recipient;
    const task = async (): Promise<Outcome<T, CeremonyRefusal>> => {
      running++;
      publish();
      let outcome: Outcome<T, CeremonyRefusal>;
      try {
        outcome = await body((r) => {
          named = r;
        });
      } catch (error) {
        outcome = refuse(ceremonyRefusal(error));
      } finally {
        running--;
      }
      if (named !== null) {
        if (outcome.ok) refusals.delete(named);
        else refusals.set(named, outcome.reason);
      }
      publish();
      return outcome;
    };
    const result = chain.then(task, task);
    chain = result.catch(() => undefined);
    return result;
  }

  const synced = async (): Promise<CeremonyRefusal | null> => {
    const outcome = await session.syncNow();
    return outcome.ok ? null : ceremonyRefusal(outcome.reason === "link_failed" ? "relay_refused" : outcome.reason);
  };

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
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async resume() {
      refusals.clear();
      publish();
    },
    close() {
      unsubscribe();
      listeners.clear();
    },
    scanRequest: (text, rawOpts = {}) =>
      run(null, async (who) => {
        // The record keeps the petname exactly as the LocalStore will (trimmed, at most 40 code points).
        const opts = { ...rawOpts, petname: normalizePetname(rawOpts.petname ?? null) ?? undefined };
        const { publicKey: recipient } = decodeTreehouseJoinRequest(text);
        who(recipient);
        const prior = record(recipient);
        const savedRealm = prior ? (prior.joinerRealm ?? defaultJoinerRealm(recipient)) : null;
        const joinerRealm = validateJoinerRealm(opts.joinerRealm ?? savedRealm ?? defaultJoinerRealm(recipient));
        if (prior === null || prior.step === "admission_on_relay") {
          // A finished ceremony is never reused: scanning that key's request again (say, after a removal) starts
          // a fresh record, keeping only the realm and the petname, so a new invitation is issued (row 624).
          const petname = opts.petname ?? prior?.petname;
          try {
            await local.saveCeremony(adminCeremonyId(recipient), { side: "admin", step: "request_scanned", recipient, joinerRealm, ...(petname ? { petname } : {}) });
          } catch {
            return refuse("storage_failed");
          }
        } else if (joinerRealm !== savedRealm || (opts.petname && opts.petname !== prior.petname)) {
          // One open ceremony per recipient, and the realm goes into its offer: a different realm is saved only
          // before the invitation (and its offer text) is; after that it refuses, so the returned realm is
          // always the one the offer carries. Cancel and scan again to change it (row 624). A new petname is
          // saved on the record at any step, so the desk shows the name the admin gave.
          if (joinerRealm !== savedRealm && prior.step !== "request_scanned") return refuse("not_open");
          const failed = await save(recipient, prior.step as AdminStep, { joinerRealm, ...(opts.petname ? { petname: opts.petname } : {}) });
          if (failed) return refuse(failed);
        }
        if (opts.petname) await session.setPetname(recipient, opts.petname);
        return ok({ recipient, joinerRealm });
      }),
    name: (recipient, petname) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec) return refuse("not_open");
        const name = normalizePetname(petname) ?? "";
        // The petname first: a failure after it leaves the record's older name, never a name the roster lacks.
        const named = await session.setPetname(recipient, name || null);
        if (!named.ok) return refuse(named.reason);
        const { petname: _old, ...rest } = rec;
        try {
          await local.saveCeremony(adminCeremonyId(recipient), name ? { ...rest, petname: name } : rest);
        } catch {
          return refuse("storage_failed");
        }
        return ok(null);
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
        if (revokedHere(rec.invitationId)) return refuse("revoked");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay")) return ok(true);
        const failed = await synced();
        if (failed) return refuse(failed);
        const facts = session.admissionFacts(recipient, rec.invitationId);
        if (!facts || !facts.invitationOnRelay) return ok(false);
        const saveFailed = await save(recipient, "invitation_on_relay");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    offer: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        // 04 step 3: the joiner can only verify an invitation the relay already holds.
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay") || !rec.offer) return refuse("not_open");
        // A revoked invitation's offer stops working: it is never handed out again (row 624).
        if (revokedHere(rec.invitationId)) return refuse("revoked");
        if (rec.step === "invitation_on_relay") {
          const failed = await save(recipient, "offer_shown");
          if (failed) return refuse(failed);
        }
        return ok(rec.offer);
      }),
    scanAcceptance: (text) =>
      run(null, async (who) => {
        const acceptance = decodeTreehouseAcceptance(text);
        const rec = record(acceptance.recipient);
        if (rec) who(acceptance.recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "offer_shown")) return refuse("not_open");
        if (acceptance.invitationId !== rec.invitationId) return refuse("invalid_acceptance");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return ok({ recipient: acceptance.recipient });
        // Saved before admit signs anything; a later scan of a corrected acceptance replaces it.
        const failed = await save(acceptance.recipient, "acceptance_scanned", { acceptance: text.trim() });
        if (failed) return refuse(failed);
        return ok({ recipient: acceptance.recipient });
      }),
    admit: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "acceptance_scanned") || !rec.acceptance) return refuse("not_open");
        if (rec.step === "acceptance_scanned") {
          // Retry-safe: parts already held are skipped, so a resumed admit authors only what is missing.
          const authored = await session.admitAndGrant(rec.acceptance);
          if (!authored.ok) return authored;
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
        if (rec.step === "request_scanned") {
          // A crash after the invitation was appended and before invitation_saved leaves this step with a usable
          // invitation held: Cancel revokes it first, so Cancel on "Is this them?" never leaves one behind.
          const held = session.admissionFacts(recipient);
          if (held && held.admitId === null) {
            const revoked = await session.revokeInvitation(held.invitationId);
            if (!revoked.ok && revoked.reason !== "already_revoked") return refuse(ceremonyRefusal(revoked.reason));
          }
        }
        try {
          await local.saveCeremony(adminCeremonyId(recipient), null);
        } catch {
          return refuse("storage_failed");
        }
        refusals.delete(recipient);
        return ok({ revokeOffered: rec.invitationId !== undefined && rec.step !== "admission_on_relay" });
      }),
    revoke: (recipient) =>
      run(recipient, async () => {
        const rec = record(recipient);
        if (!rec) return ok({ revokeId: null });
        // Once the admit is signed the invitation is spent: removing the member is M2.5's action, not a revoke.
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return refuse("not_open");
        // An admit already held (signed, then a crash before admission_saved) spent the invitation too.
        if (rec.invitationId !== undefined && (session.admissionFacts(recipient, rec.invitationId)?.admitId ?? null) !== null) return refuse("not_open");
        let revokeId: string | null = null;
        if (rec.invitationId !== undefined) {
          // First the revoke, durable in the outbox; only then is the record deleted.
          const revoked = await session.revokeInvitation(rec.invitationId);
          if (revoked.ok) revokeId = revoked.value.id;
          else if (revoked.reason !== "already_revoked") return refuse(ceremonyRefusal(revoked.reason));
        }
        try {
          await local.saveCeremony(adminCeremonyId(recipient), null);
        } catch {
          return refuse("storage_failed");
        }
        refusals.delete(recipient);
        return ok({ revokeId });
      }),
  };
}
