import { decodeTreehouseAcceptance, decodeTreehouseJoinRequest, encodeTreehouseOffer } from "@treetopdevs/lattice-client";
import { normalizePetname } from "../../local/local_store";
import type { CeremonyRecord, LocalStore } from "../../local/local_store";
import { ceremonyRefusal, ok, refuse } from "../outcomes";
import type { Outcome } from "../outcomes";
import type { RouteConfig } from "../ports";
import type { IssuedInvitation, TreehouseSession } from "../session";
import { relayAccess } from "../projections/link_status";
import { defaultJoinerRealm, offerRoute, validateJoinerRealm } from "./offer_routes";
import { adminCeremonyId, ADMIN_STEPS, atOrAfter } from "./types";
import type { AdminScope, AdminStep, CeremonyRefusal } from "./types";

// The admin's half of the enrollment ceremony (03, M2.2), one saved record per recipient key. Every record is
// durable before the next signature or artifact:
//   request_scanned      recipient, petname and transport realm, saved before any signature (the realm can be
//                        corrected by a rescan only at this step; a rescan after admission_on_relay starts afresh,
//                        though Create then refuses `already_admitted` while they are still a member, row 670)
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
// refuse `revoked` (waitOnRelay, at invitation_saved, also frees the record for a replacement, row 671), and Cancel
// clears it. The view is cached and replaced only when it changes, so a screen can
// read it with useSyncExternalStore; it is republished when the held Space's invitations change.
//
// Row 624 review: a ceremony belongs to the Space and the admin key that started it. Its record id and its saved
// fields name both, and the saga reads only the records of the scope the session holds now (its Space, and its
// own key in that Space's roster); with no scope nothing is listed and every step refuses `not_open`. The demo
// roles share one LocalStore, so this is what keeps one role's or one Space's ceremony from another. An
// invitation the held Space already admitted (here or on another admin phone) is spent: its offer is never handed
// out again (not even after this phone's own admit, row 671) and it is never revoked. Cancel signs nothing; an
// invitation already held for the person is left outstanding, where People offers Revoke with its confirmation.
//
// Row 670/671: a closed saga never writes, and a step that awaited a signature writes its result only onto the
// record it started from (the same realm), never onto a replacement another screen started meanwhile. A ceremony
// stale only because a posting grant was revoked after the admit is spent, not dead: a fresh scan refuses
// `grant_revoked` instead of starting over with the spent invitation.

export interface AdminPorts {
  session: TreehouseSession;
  local: LocalStore;
  /** The route book this phone dials: the offer's routes are taken from it. */
  routes(): RouteConfig;
  /**
   * The previous saga's `close()` (row 670 review): this saga's steps and `resume` start only once it has drained,
   * so a write the closed saga had in flight lands before this one reads a record.
   */
  after?: Promise<void>;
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
  /** The held Space counts an honored admit of this record's invitation (here or on another admin phone). */
  invitationAdmitted: boolean;
  /**
   * Past the admit (this phone's saved one, or one the held Space counts at acceptance_scanned), the recipient is no
   * longer in the held Space's roster (removed): they cannot finish joining with this invitation.
   */
  recipientRemoved: boolean;
  /**
   * Past the admit, still a member, but the invitation no longer passes the held review (a thread was added, so
   * the joiner's review refuses stale_scope) or a posting grant it covers is gone: their phone cannot finish
   * joining with it either (row 624 review round 2).
   */
  invitationStale: boolean;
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
  /**
   * Saves a pasted acceptance on its recipient's ceremony. With `expected` (the screen's own person), an acceptance
   * from anyone else refuses `invalid_acceptance` and touches no other ceremony.
   */
  scanAcceptance(text: string, expected?: string): Promise<Outcome<{ recipient: string }, CeremonyRefusal>>;
  admit(recipient: string): Promise<Outcome<{ admitId: string | null; grantIds: string[] }, CeremonyRefusal>>;
  waitAdmissionOnRelay(recipient: string): Promise<Outcome<boolean, CeremonyRefusal>>;
  /**
   * Ends the ceremony on this phone and signs nothing. A signed invitation stays; `revokeOffered` says one is still
   * usable, so Revoke (with its confirmation) should be offered. Refused `admission_incomplete` while the admit is
   * held without every Thread grant and Admit can still finish it (row 669).
   */
  cancel(recipient: string): Promise<Outcome<{ revokeOffered: boolean }, CeremonyRefusal>>;
  /**
   * Revokes the ceremony's invitation, then deletes the record (row 624). With no invitation saved, the record is
   * deleted and nothing is signed. One already revoked is not signed again. Refused `not_open` once the admit is saved.
   */
  revoke(recipient: string): Promise<Outcome<{ revokeId: string | null }, CeremonyRefusal>>;
  /**
   * Stops listening to the session and refuses every step not yet started (`not_open`). Resolves once the step
   * already running, if any, has finished; it writes nothing after this call.
   */
  close(): Promise<void>;
}

export function createAdminCeremony(ports: AdminPorts): AdminCeremony {
  const { session, local } = ports;
  const listeners = new Set<(views: AdminCeremonyView[]) => void>();
  const refusals = new Map<string, CeremonyRefusal>();
  /** Partly saved admissions a repeated Admit refused without adding a grant: Cancel is let through (row 669). */
  const admitStuck = new Set<string>();
  let running = 0;
  // Queued behind the previous saga's drain, so its last write lands before this saga's first read.
  let chain: Promise<unknown> = ports.after ?? Promise.resolve();
  let current: AdminCeremonyView[] = [];
  let currentKey = "";
  let closed = false;

  /** The Space held now and this key in its roster, or null before both are known. */
  const scope = (): AdminScope | null => {
    const models = session.read();
    const space = models.group?.replica ?? null;
    const admin = models.roster.members.find((m) => m.isMe)?.pubkey ?? null;
    return space && admin ? { space, admin } : null;
  };
  const inScope = (c: CeremonyRecord, sc: AdminScope): boolean => c.side === "admin" && c.space === sc.space && c.admin === sc.admin;
  const scopeKey = (sc: AdminScope | null): string => (sc ? `${sc.space}|${sc.admin}` : "");

  const record = (sc: AdminScope | null, recipient: string): CeremonyRecord | null => {
    if (!sc) return null;
    const saved = local.ceremony(adminCeremonyId(sc, recipient));
    return saved && inScope(saved, sc) && saved.recipient === recipient ? saved : null;
  };

  /** The held Space counts a revoke of `invitationId` (InvitationDesk: honored, not admitted, revoked flag). */
  const revokedHere = (invitationId: string | undefined): boolean =>
    invitationId !== undefined && session.read().invitations.outstandingInvitations.some((i) => i.id === invitationId && i.revoked);
  /** The held Space counts an honored admit of `invitationId`: spent, whatever its review says now. */
  const admittedHere = (invitationId: string | undefined): boolean =>
    invitationId !== undefined && session.read().invitations.admittedInvitations.includes(invitationId);
  /** The held Space knows `invitationId` at all (outstanding, revoked or admitted). */
  const knownHere = (invitationId: string | undefined): boolean =>
    invitationId !== undefined && (admittedHere(invitationId) || session.read().invitations.outstandingInvitations.some((i) => i.id === invitationId));
  const inRoster = (recipient: string): boolean => session.read().roster.members.some((m) => m.pubkey === recipient);
  /** The invitation was admitted: this phone saved its admit, or the held Space counts one at acceptance_scanned. */
  const pastAdmit = (c: CeremonyRecord): boolean =>
    atOrAfter(ADMIN_STEPS, c.step as AdminStep, "admission_saved") || (c.step === "acceptance_scanned" && admittedHere(c.invitationId));
  /**
   * Why an admitted invitation can no longer let its recipient finish joining, or null (row 624 review round 2).
   * Such a ceremony cannot advance: its polling stops, Cancel clears it, and a fresh scan of their join request
   * starts a new record. The spent invitation is never revoked.
   */
  const blocked = (c: CeremonyRecord): "removed" | "stale" | "grant_stale" | null => {
    if (!pastAdmit(c)) return null;
    if (!inRoster(c.recipient)) return "removed";
    const facts = session.admissionFacts(c.recipient, c.invitationId);
    if (facts === null) return "stale";
    // This phone's own admit saw a grant in every scoped thread; one gone since (revoked) leaves them unable to
    // post. The invitation itself still passes its review: it is spent, not dead (row 670).
    if (atOrAfter(ADMIN_STEPS, c.step as AdminStep, "admission_saved") && facts.grantIds.length !== facts.threads.length) return "grant_stale";
    return null;
  };

  /**
   * The admit is held, a scoped Thread's grant is not, and Admit can still finish it (row 669). Cancelling now
   * would delete the acceptance Admit needs and leave a member who cannot post everywhere. A key that may no
   * longer admit is never held here, nor is one whose repeated Admit got no further (`admitStuck`): whatever the
   * reason, Cancel is then the only way out.
   */
  const partlyAdmitted = (sc: AdminScope, rec: CeremonyRecord): boolean => {
    if (rec.step !== "acceptance_scanned" || !admittedHere(rec.invitationId) || blocked(rec) !== null) return false;
    if (session.read().abilities.replicas[sc.space]?.admit_member?.allowed !== true) return false;
    const facts = session.admissionFacts(rec.recipient, rec.invitationId);
    return facts !== null && facts.grantIds.length < facts.threads.length;
  };

  /** The last refusal kept for a record; the partly saved line goes once it no longer holds (Admit may be gone). */
  const refusalOf = (sc: AdminScope, c: CeremonyRecord): CeremonyRefusal | null => {
    const last = refusals.get(`${scopeKey(sc)}|${c.recipient}`) ?? null;
    return last === "admission_incomplete" && !partlyAdmitted(sc, c) ? null : last;
  };

  const compute = (): AdminCeremonyView[] => {
    const sc = scope();
    if (!sc) return [];
    return local
      .ceremonies()
      .filter((c) => inScope(c, sc))
      .map((c) => ({ c, why: blocked(c) }))
      .map(({ c, why }) => ({
        recipient: c.recipient,
        step: c.step as AdminStep,
        petname: c.petname ?? null,
        joinerRealm: c.joinerRealm ?? defaultJoinerRealm(c.recipient),
        invitationId: c.invitationId ?? null,
        refusal: refusalOf(sc, c),
        busy: running > 0,
        invitationRevoked: revokedHere(c.invitationId),
        invitationAdmitted: admittedHere(c.invitationId),
        recipientRemoved: why === "removed",
        invitationStale: why === "stale" || why === "grant_stale",
      }));
  };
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
  // A revoke or admit that arrives by sync (another admin phone) or lands from this one changes the flags; the
  // scope (the Space and this key) and the roster (a removal) change which records show and how.
  const unsubscribeDesk = session.subscribe((m) => m.invitations, () => publish());
  // A thread added to the Space makes an admitted invitation stale (row 624 review round 2). Only the judged
  // Space's Thread refs are selected (row 670): the Threads list also names Threads this phone holds before the
  // Space lists them, so the Space adding one of those leaves that list unchanged. A post never re-judges the Space.
  const unsubscribeThreads = session.subscribe((m) => (m.group?.threads ?? []).join(","), () => publish());
  // A revoked Thread grant makes an admitted invitation stale too (row 667): only grant ids and states are
  // selected, so a post never re-judges the Space.
  const unsubscribeGrants = session.subscribe(
    (m) =>
      (m.audit?.replicas ?? [])
        .filter((r) => r.product === "Treehouse.Thread")
        .map((r) => `${r.replica}:${r.grants.map((g) => `${g.id}=${g.state}`).join(",")}`)
        .join("|"),
    () => publish(),
  );
  // Losing or gaining admit_member (a handover, an ended Group) changes whether a partly saved admission is
  // still finishable here, so its line goes with the Admit button (row 669).
  const unsubscribeAdmit = session.subscribe(
    (m) => (m.group ? m.abilities.replicas[m.group.replica]?.admit_member?.allowed === true : false),
    () => publish(),
  );
  const unsubscribeScope = session.subscribe(
    (m) => `${m.group?.replica ?? ""}|${m.roster.members.map((r) => `${r.isMe ? "*" : ""}${r.pubkey}`).join(",")}`,
    () => publish(),
  );

  const realmOf = (c: CeremonyRecord): string => c.joinerRealm ?? defaultJoinerRealm(c.recipient);

  /**
   * Every record write goes through here (row 670 review): `closed` is checked with no await between the check
   * and the store call, so a step that was awaiting custody or the relay when close() ran writes nothing.
   */
  async function write(sc: AdminScope, recipient: string, value: CeremonyRecord | null): Promise<CeremonyRefusal | null> {
    if (closed) return "not_open";
    try {
      await local.saveCeremony(adminCeremonyId(sc, recipient), value);
      return null;
    } catch {
      return "storage_failed";
    }
  }

  /**
   * Updates a record that still exists; a record deleted meanwhile (Cancel, Revoke) is never written back, and a
   * closed saga writes nothing (row 671). With `from` (the record a step read before it awaited), a record whose
   * realm changed since (a replacement another screen started) is not written either: its offer would name the
   * old realm.
   */
  async function save(
    sc: AdminScope,
    recipient: string,
    next: AdminStep,
    extra: Partial<CeremonyRecord> = {},
    from?: CeremonyRecord,
  ): Promise<CeremonyRefusal | null> {
    if (closed) return "not_open";
    const base = record(sc, recipient);
    if (!base) return "not_open";
    if (from && realmOf(base) !== realmOf(from)) return "not_open";
    return write(sc, recipient, { ...base, ...extra, step: next });
  }

  /**
   * Runs one step after every earlier one, with busy set. The step names its recipient through `who` once it is
   * known (a pasted text names it only after decoding), and its refusal is kept for that recipient's record.
   */
  function run<T>(
    recipient: string | null,
    body: (sc: AdminScope, who: (r: string) => void) => Promise<Outcome<T, CeremonyRefusal>>,
  ): Promise<Outcome<T, CeremonyRefusal>> {
    let named = recipient;
    const task = async (): Promise<Outcome<T, CeremonyRefusal>> => {
      // Queued before close() and started after it: refused, so it never reads or writes (row 670 review).
      if (closed) return refuse("not_open");
      running++;
      publish();
      // The scope is fixed for the whole step: a switch of key or Space meanwhile never redirects its writes.
      const sc = scope();
      let outcome: Outcome<T, CeremonyRefusal>;
      try {
        outcome = sc
          ? await body(sc, (r) => {
              named = r;
            })
          : refuse("not_open");
      } catch (error) {
        outcome = refuse(ceremonyRefusal(error));
      } finally {
        running--;
      }
      if (named !== null && sc) {
        const key = `${scopeKey(sc)}|${named}`;
        if (outcome.ok) refusals.delete(key);
        else refusals.set(key, outcome.reason);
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
  async function release(sc: AdminScope, recipient: string, rec: CeremonyRecord): Promise<CeremonyRefusal | null> {
    const { invitationId: _id, threads: _threads, offer: _offer, acceptance: _acceptance, admitId: _admit, grantIds: _grants, ...kept } = rec;
    return write(sc, recipient, { ...kept, step: "request_scanned" });
  }
  const DEAD_INVITATION: ReadonlySet<CeremonyRefusal> = new Set<CeremonyRefusal>(["stale_scope", "revoked", "member_removed"]);
  /** An unused invitation that can no longer admit its recipient. A spent one keeps its record (`blocked`). */
  const deadInvitation = (reason: CeremonyRefusal, rec: CeremonyRecord): boolean =>
    DEAD_INVITATION.has(reason) && !admittedHere(rec.invitationId);
  /** Why the held Space shows the saved invitation dead, or null while it does not. */
  const deadNow = (recipient: string, rec: CeremonyRecord): CeremonyRefusal | null => {
    const problem = rec.invitationId ? session.invitationProblem(recipient, rec.invitationId) : null;
    return problem !== null && deadInvitation(problem, rec) ? problem : null;
  };

  function offerText(sc: AdminScope, rec: CeremonyRecord, issued: IssuedInvitation): string {
    const config = ports.routes();
    // The offer names the Space this ceremony belongs to, never another route book's.
    const space = config.routes.find((r) => r.replica === sc.space);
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
      await ports.after?.catch(() => undefined);
      if (closed) return;
      refusals.clear();
      publish();
    },
    close() {
      if (!closed) {
        closed = true;
        unsubscribeDesk();
        unsubscribeThreads();
        unsubscribeGrants();
        unsubscribeScope();
        unsubscribeAdmit();
        listeners.clear();
      }
      // Every queued step after the running one refuses at once, so this settles when that one finishes.
      return chain.then(
        () => undefined,
        () => undefined,
      );
    },
    scanRequest: (text, rawOpts = {}) =>
      run(null, async (sc, who) => {
        // The record keeps the petname exactly as the LocalStore will (trimmed, at most 40 code points).
        const opts = { ...rawOpts, petname: normalizePetname(rawOpts.petname ?? null) ?? undefined };
        const { publicKey: recipient } = decodeTreehouseJoinRequest(text);
        // Only a key that can issue an invitation in the held Space starts a ceremony (row 624 PR review): a
        // member who switched in on a shared store saves nothing.
        if (session.read().abilities.replicas[sc.space]?.issue_invitation?.allowed !== true) return refuse("no_capability");
        who(recipient);
        const prior = record(sc, recipient);
        const savedRealm = prior ? (prior.joinerRealm ?? defaultJoinerRealm(recipient)) : null;
        const joinerRealm = validateJoinerRealm(opts.joinerRealm ?? savedRealm ?? defaultJoinerRealm(recipient));
        const why = prior ? blocked(prior) : null;
        // Row 670: a posting grant revoked after the admit leaves the invitation spent but still passing its review,
        // so a restart would only find it again. This app does not repair grants: refused before anything is saved.
        if (why === "grant_stale") return refuse("grant_revoked");
        const fresh = prior === null || prior.step === "admission_on_relay" || why !== null;
        // A realm change after the invitation refuses below; it refuses before the petname is saved, so a refused
        // scan changes nothing.
        if (!fresh && joinerRealm !== savedRealm && prior.step !== "request_scanned") return refuse("not_open");
        if (opts.petname) {
          // Before any ceremony record: the name the admin just typed is saved or the scan refuses and leaves
          // nothing a relaunch could continue under a lost name.
          const named = await session.setPetname(recipient, opts.petname);
          if (!named.ok) return refuse(ceremonyRefusal(named.reason));
        }
        if (fresh) {
          // A finished ceremony is never reused: scanning that key's request again (say, after a removal) starts
          // a fresh record, keeping only the realm and the petname, so a new invitation is issued (row 624). So is
          // one whose admitted invitation can no longer let them finish (removed, or stale): it would never advance
          // (row 624 review round 2). Its spent invitation is not revoked.
          const petname = opts.petname ?? prior?.petname;
          const failed = await write(sc, recipient, {
            side: "admin",
            step: "request_scanned",
            recipient,
            space: sc.space,
            admin: sc.admin,
            joinerRealm,
            ...(petname ? { petname } : {}),
          });
          if (failed) return refuse(failed);
        } else if (joinerRealm !== savedRealm || (opts.petname && opts.petname !== prior.petname)) {
          // One open ceremony per recipient, and the realm goes into its offer: a different realm is saved only
          // before the invitation (and its offer text) is; after that it refuses, so the returned realm is
          // always the one the offer carries. Cancel and scan again to change it (row 624). A new petname is
          // saved on the record at any step, so the desk shows the name the admin gave.
          const failed = await save(sc, recipient, prior.step as AdminStep, { joinerRealm, ...(opts.petname ? { petname: opts.petname } : {}) });
          if (failed) return refuse(failed);
        }
        return ok({ recipient, joinerRealm });
      }),
    name: (recipient, petname) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec) return refuse("not_open");
        const name = normalizePetname(petname) ?? "";
        // The petname first: a failure after it leaves the record's older name, never a name the roster lacks.
        const named = await session.setPetname(recipient, name || null);
        if (!named.ok) return refuse(named.reason);
        const { petname: _old, ...rest } = rec;
        const failed = await write(sc, recipient, name ? { ...rest, petname: name } : rest);
        if (failed) return refuse(failed);
        return ok(null);
      }),
    createInvitation: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec) return refuse("not_open");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_saved"))
          return ok({ invitationId: rec.invitationId!, reused: true });
        const routed = ports.routes().routes.map((r) => r.replica);
        // Reuses an honored invitation already held for this recipient, so a resumed step signs nothing new.
        const issued = await session.issueInvitation(recipient, routed);
        if (!issued.ok) return issued;
        // The issue awaited custody: written only onto the record it started from (row 671).
        const failed = await save(
          sc,
          recipient,
          "invitation_saved",
          {
            invitationId: issued.value.invitationId,
            threads: issued.value.threads.map((t) => t.replica),
            offer: offerText(sc, rec, issued.value),
          },
          rec,
        );
        if (failed) return refuse(failed);
        return ok({ invitationId: issued.value.invitationId, reused: issued.value.reused });
      }),
    waitOnRelay: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_saved")) return refuse("not_open");
        if (revokedHere(rec.invitationId)) {
          // Row 671: still waiting on the relay, a revoked invitation is freed as a dead one below is, so Create
          // issues the replacement. Later steps keep it, where the revoked panel offers Cancel.
          if (rec.step === "invitation_saved") {
            const failedRelease = await release(sc, recipient, rec);
            if (failedRelease) return refuse(failedRelease);
          }
          return refuse("revoked");
        }
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay")) return ok(true);
        const failed = await synced();
        // Decided on what the sync brought, and also when it failed: an unreachable relay never keeps a dead one.
        const dead = deadNow(recipient, rec);
        if (dead) return refuse((await release(sc, recipient, rec)) ?? dead);
        if (failed) return refuse(failed);
        const facts = session.admissionFacts(recipient, rec.invitationId);
        if (!facts) {
          // The saved invitation is no longer usable: waiting would never end, so say why.
          const problem = rec.invitationId ? session.invitationProblem(recipient, rec.invitationId) : null;
          return problem === null ? ok(false) : refuse(problem);
        }
        if (!facts.invitationOnRelay) return ok(false);
        const saveFailed = await save(sc, recipient, "invitation_on_relay");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    offer: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        // 04 step 3: the joiner can only verify an invitation the relay already holds.
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "invitation_on_relay") || !rec.offer) return refuse("not_open");
        // Spent once this phone saved its own admit: the offer is never handed out again (row 671).
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return refuse("not_open");
        // A revoked invitation's offer stops working: it is never handed out again (row 624). An invitation spent
        // before this phone saved its own admit (another admin phone admitted them) is never handed out either; one
        // the held Space does not know is not offered at all.
        const unusable = (): CeremonyRefusal | null =>
          revokedHere(rec.invitationId) ? "revoked" : admittedHere(rec.invitationId) ? "not_open" : !knownHere(rec.invitationId) ? "invitation_not_found" : null;
        // Nor is one that can admit no one now (its recipient was removed since, or a thread was added): it is freed.
        // Nothing is awaited between a check that passes and the offer going out.
        const before = unusable();
        if (before) return refuse(before);
        const deadBefore = deadNow(recipient, rec);
        if (deadBefore) return refuse((await release(sc, recipient, rec)) ?? deadBefore);
        if (rec.step === "invitation_on_relay") {
          const failed = await save(sc, recipient, "offer_shown");
          if (failed) return refuse(failed);
          // A revoke or an admit merged while the step was saved counts too (row 671).
          const after = unusable();
          if (after) return refuse(after);
          const deadAfter = deadNow(recipient, rec);
          if (deadAfter) return refuse((await release(sc, recipient, rec)) ?? deadAfter);
        }
        return ok(rec.offer);
      }),
    scanAcceptance: (text, expected) =>
      run(expected ?? null, async (sc, who) => {
        const acceptance = decodeTreehouseAcceptance(text);
        // On a person's own screen, another person's acceptance is refused there and never reaches their ceremony.
        if (expected !== undefined && acceptance.recipient !== expected) return refuse("invalid_acceptance");
        const rec = record(sc, acceptance.recipient);
        if (rec) who(acceptance.recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "offer_shown")) return refuse("not_open");
        if (acceptance.invitationId !== rec.invitationId) return refuse("invalid_acceptance");
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return ok({ recipient: acceptance.recipient });
        // Saved before admit signs anything; a later scan of a corrected acceptance replaces it.
        const failed = await save(sc, acceptance.recipient, "acceptance_scanned", { acceptance: text.trim() });
        if (failed) return refuse(failed);
        // Another acceptance: Admit has not been tried with it yet.
        admitStuck.delete(`${scopeKey(sc)}|${acceptance.recipient}`);
        return ok({ recipient: acceptance.recipient });
      }),
    admit: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "acceptance_scanned") || !rec.acceptance) return refuse("not_open");
        if (rec.step === "acceptance_scanned") {
          // Retry-safe: parts already held are skipped, so a resumed admit authors only what is missing.
          const key = `${scopeKey(sc)}|${recipient}`;
          // The Admit that first saved a part never unlocks Cancel; only a later one that adds nothing does, also
          // when it throws or answers ok.
          const before = partlyAdmitted(sc, rec) ? new Set(session.admissionFacts(recipient, rec.invitationId)!.grantIds) : null;
          if (before === null) admitStuck.delete(key);
          else admitStuck.add(key);
          const authored = await session.admitAndGrant(rec.acceptance);
          // By id, not by count: a Thread that ended meanwhile takes its grant out of the facts.
          if (before !== null && session.admissionFacts(recipient, rec.invitationId)?.grantIds.some((id) => !before.has(id))) admitStuck.delete(key);
          if (!authored.ok) {
            // Stale or revoked since the offer went out: nothing was signed, and the ceremony is freed.
            if (deadInvitation(authored.reason, rec)) {
              const failedRelease = await release(sc, recipient, rec);
              if (failedRelease) return refuse(failedRelease);
            }
            return authored;
          }
        }
        const facts = session.admissionFacts(recipient, rec.invitationId);
        if (!facts || facts.admitId === null || facts.grantIds.length !== facts.threads.length) return refuse("quarantined");
        if (rec.step === "acceptance_scanned") {
          const failed = await save(sc, recipient, "admission_saved", { admitId: facts.admitId, grantIds: facts.grantIds });
          if (failed) return refuse(failed);
        }
        return ok({ admitId: facts.admitId, grantIds: facts.grantIds });
      }),
    waitAdmissionOnRelay: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec || !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return refuse("not_open");
        if (rec.step === "admission_on_relay") return ok(true);
        const failed = await synced();
        if (failed) return refuse(failed);
        if (!session.admissionFacts(recipient, rec.invitationId)?.admissionOnRelay) return ok(false);
        const saveFailed = await save(sc, recipient, "admission_on_relay");
        if (saveFailed) return refuse(saveFailed);
        return ok(true);
      }),
    cancel: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec) return ok({ revokeOffered: false });
        if (partlyAdmitted(sc, rec) && !admitStuck.has(`${scopeKey(sc)}|${recipient}`)) return refuse("admission_incomplete");
        // Cancel never signs (row 624 review): at request_scanned an invitation may already be held for this
        // person (a crash after it was appended, or one issued on another admin phone, whose offer may be live).
        // It is left outstanding; People lists it with Revoke, which asks first.
        const usable = (id: string | undefined) => id !== undefined && !revokedHere(id) && !admittedHere(id);
        const held = rec.step === "request_scanned" ? session.admissionFacts(recipient) : null;
        const revokeOffered =
          rec.step === "request_scanned"
            ? held !== null && held.admitId === null && usable(held.invitationId)
            : !atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved") && usable(rec.invitationId);
        const failed = await write(sc, recipient, null);
        if (failed) return refuse(failed);
        refusals.delete(`${scopeKey(sc)}|${recipient}`);
        return ok({ revokeOffered });
      }),
    revoke: (recipient) =>
      run(recipient, async (sc) => {
        const rec = record(sc, recipient);
        if (!rec) return ok({ revokeId: null });
        // Once the admit is signed the invitation is spent: removing the member is M2.5's action, not a revoke.
        if (atOrAfter(ADMIN_STEPS, rec.step as AdminStep, "admission_saved")) return refuse("not_open");
        // An admit already held (signed here before a crash, or on another admin phone) spent the invitation too.
        // The judged Space's admits are read directly: a review that no longer passes (a removal, a new thread)
        // must not hide one.
        if (admittedHere(rec.invitationId)) return refuse("not_open");
        if (rec.invitationId !== undefined && (session.admissionFacts(recipient, rec.invitationId)?.admitId ?? null) !== null) return refuse("not_open");
        let revokeId: string | null = null;
        if (rec.invitationId !== undefined) {
          // First the revoke, durable in the outbox; only then is the record deleted.
          const revoked = await session.revokeInvitation(rec.invitationId);
          if (revoked.ok) revokeId = revoked.value.id;
          else if (revoked.reason !== "already_revoked") return refuse(ceremonyRefusal(revoked.reason));
        }
        const failed = await write(sc, recipient, null);
        if (failed) return refuse(failed);
        refusals.delete(`${scopeKey(sc)}|${recipient}`);
        return ok({ revokeId });
      }),
  };
}
