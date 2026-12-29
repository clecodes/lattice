import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdmissionFacts, TreehouseSession } from "../../src/session/session";

// Row 624 review round 1: the admin ceremony over a scripted session (no relay). A ceremony belongs to the Space
// and the admin key that started it; an invitation the Space already admitted is never offered, revoked or shown
// as waiting; Cancel never signs; a pasted acceptance only ever touches the screen's own ceremony; a removed
// recipient is never told they can finish joining.

const SPACE_A = "replica:treehouse:space:aaaa";
const SPACE_B = "replica:treehouse:space:bbbb";

interface World {
  space: string | null;
  me: string | null;
  members: string[];
  outstanding: { id: string; recipient: string; revoked: boolean }[];
  admitted: string[];
  facts: Record<string, AdmissionFacts>;
  /** Keys that hold issue_invitation in the held Space (the founders by default). */
  inviters: string[];
  /** Keys that hold admit_member in the held Space (the founders by default). */
  admitters: string[];
  /** The Thread's grants as the audit read model shows them (id and state). */
  grants: { id: string; state: string }[];
  /** The judged Space's Thread refs, as the group summary lists them. */
  threads: string[];
  /** Thread replicas this phone holds that the Space does not list (yet): the Threads read model lists the union. */
  held: string[];
}

async function scripted(initial: Partial<World>) {
  const { ok } = await import("../../src/session/outcomes");
  let world: World = { space: SPACE_A, me: null, members: [], outstanding: [], admitted: [], facts: {}, inviters: [], admitters: [], grants: [], threads: [], held: [], ...initial };
  const calls = { issue: [] as string[], revoke: [] as string[] };
  // The desk keeps its identity while its inputs do, as the real read model does, so a subscription on it fires
  // only when the invitations change.
  let desk: { key: unknown[]; value: unknown } | null = null;
  const invitationsOf = () => {
    if (!desk || desk.key[0] !== world.outstanding || desk.key[1] !== world.admitted)
      desk = { key: [world.outstanding, world.admitted], value: { ceremonies: [], outstandingInvitations: world.outstanding, admittedInvitations: world.admitted } };
    return desk.value;
  };
  const build = () => ({
    group: world.space ? { replica: world.space, threads: world.threads } : null,
    roster: {
      members: [...(world.me ? [world.me] : []), ...world.members].map((pubkey) => ({ pubkey, isMe: pubkey === world.me, petname: null })),
    },
    invitations: invitationsOf(),
    // The saga's waits read the Space route's state since #267 (a refused route is relay_refused): live here.
    threads: { threads: [...new Set([...world.threads, ...world.held])].map((replica) => ({ replica })) },
    audit: { replicas: [{ replica: "replica:treehouse:thread:t1", product: "Treehouse.Thread", grants: world.grants }] },
    link: { configured: true, routes: world.space ? [{ replica: world.space, connection: "live" }] : [] },
    abilities: {
      replicas: world.space ? { [world.space]: { issue_invitation: { allowed: world.me !== null && world.inviters.includes(world.me) }, admit_member: { allowed: world.me !== null && world.admitters.includes(world.me) } } } : {},
    },
  });
  let models = build();
  const subs = new Set<{ select: (m: unknown) => unknown; listener: (v: unknown) => void; last: unknown }>();
  let n = 0;
  const session = {
    read: () => models,
    subscribe(select: (m: unknown) => unknown, listener: (v: unknown) => void) {
      const sub = { select, listener, last: select(models) };
      subs.add(sub);
      return () => subs.delete(sub);
    },
    syncNow: async () => ok({}),
    setPetname: async () => ok(null),
    async issueInvitation(recipient: string) {
      calls.issue.push(recipient);
      const invitationId = `inv-${world.space}-${++n}`;
      world.facts[recipient] = { invitationId, threads: [], invitationOnRelay: false, admitId: null, grantIds: [], admissionOnRelay: false };
      return ok({ invitationId, threads: [], reused: false });
    },
    admissionFacts: (recipient: string, invitationId?: string) => {
      const f = world.facts[recipient];
      return f && (invitationId === undefined || f.invitationId === invitationId) ? f : null;
    },
    invitationProblem: () => null,
    async revokeInvitation(id: string) {
      calls.revoke.push(id);
      return ok({ id: `revoke-${id}` });
    },
    admitAndGrant: async () => ok({ admit: null, grants: [] }),
  } as unknown as TreehouseSession;
  const routes = () => ({
    localRealm: "admin",
    routes: world.space ? [{ replica: world.space, url: "wss://relay.invalid/ws", expectedPeerRealm: "relay", expectedPeerPubkey: "relay-key" }] : [],
  });
  return {
    session,
    routes,
    calls,
    world: () => world,
    set(next: Partial<World>) {
      world = { ...world, ...next };
      models = build();
      for (const sub of [...subs]) {
        const value = sub.select(models);
        if (Object.is(value, sub.last)) continue;
        sub.last = value;
        sub.listener(value);
      }
    },
  };
}

async function setup(initial: Partial<World> = {}) {
  const { createCachedLocalStore, memoryLocalBackend, MemoryLocalDisk } = await import("../../src/local/local_store");
  const { createAdminCeremony } = await import("../../src/session/ceremony/admin_saga");
  const { encodeTreehouseJoinRequest, encodeTreehouseAcceptance } = await import("@treetopdevs/lattice-client");
  const { testIdentity } = await import("../support/group_fixture");
  const founderA = testIdentity("founder-a").pubkey;
  const founderB = testIdentity("founder-b").pubkey;
  const recipient = testIdentity("recipient").pubkey;
  const other = testIdentity("other").pubkey;
  const disk = new MemoryLocalDisk();
  const local = createCachedLocalStore(JSON.parse(JSON.stringify(disk.snapshot)), memoryLocalBackend(disk));
  const s = await scripted({ me: founderA, inviters: [founderA, founderB], admitters: [founderA, founderB], ...initial });
  const admin = createAdminCeremony({ session: s.session, local, routes: s.routes });
  const request = (key: string) => encodeTreehouseJoinRequest({ publicKey: key });
  const acceptance = (key: string, invitationId: string) =>
    encodeTreehouseAcceptance({ replica: SPACE_A, invitationId, recipient: key, acceptance: Buffer.alloc(64, 7).toString("base64") });
  /** Drives a ceremony for `key` to offer_shown and returns its invitation id. */
  const toOffer = async (key: string): Promise<string> => {
    assert.ok((await admin.scanRequest(request(key))).ok);
    const created = await admin.createInvitation(key);
    assert.ok(created.ok, JSON.stringify(created));
    s.world().facts[key]!.invitationOnRelay = true;
    assert.deepEqual(await admin.waitOnRelay(key), { ok: true, value: true });
    s.set({ outstanding: [...s.world().outstanding, { id: created.value.invitationId, recipient: key, revoked: false }] });
    assert.ok((await admin.offer(key)).ok);
    return created.value.invitationId;
  };
  return { s, admin, local, founderA, founderB, recipient, other, request, acceptance, toOffer };
}

test("a ceremony belongs to its Space and admin key: another Space or key neither sees nor continues it", async () => {
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  assert.equal(t.admin.state().length, 1);

  // The same phone, now the founder of Space B: A's ceremony is not listed, and scanning the same person's
  // request starts B's own ceremony, which signs B's own invitation (never reusing A's record).
  t.s.set({ space: SPACE_B, me: t.founderB });
  assert.deepEqual(t.admin.state(), [], "Space B's founder sees no ceremony of Space A");
  assert.deepEqual(await t.admin.createInvitation(t.recipient), { ok: false, reason: "not_open" });
  assert.equal(t.s.calls.issue.length, 0, "nothing signed for A's record under B");
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  const created = await t.admin.createInvitation(t.recipient);
  assert.ok(created.ok && !created.value.reused && created.value.invitationId.includes(SPACE_B), JSON.stringify(created));
  assert.equal(t.admin.state().length, 1);

  // Back to A: A's record is still at request_scanned, untouched by B.
  t.s.set({ space: SPACE_A, me: t.founderA });
  assert.deepEqual(
    t.admin.state().map((v) => [v.recipient, v.step, v.invitationId]),
    [[t.recipient, "request_scanned", null]],
  );

  // Another key in the same Space (a member who switched in): nothing is listed and every step refuses.
  t.s.set({ me: t.other });
  assert.deepEqual(t.admin.state(), []);
  assert.deepEqual(await t.admin.waitOnRelay(t.recipient), { ok: false, reason: "not_open" });
  assert.deepEqual(await t.admin.offer(t.recipient), { ok: false, reason: "not_open" });
  assert.deepEqual(await t.admin.revoke(t.recipient), { ok: true, value: { revokeId: null } });
  assert.equal(t.s.calls.revoke.length, 0);
  // That key cannot issue an invitation, so scanning a request saves nothing.
  const ceremoniesBefore = t.local.ceremonies().length;
  assert.deepEqual(await t.admin.scanRequest(t.request(t.recipient)), { ok: false, reason: "no_capability" });
  assert.equal(t.local.ceremonies().length, ceremoniesBefore);

  // No Space or no key held yet: nothing is listed and a scan refuses.
  t.s.set({ space: null });
  assert.deepEqual(t.admin.state(), []);
  assert.equal((await t.admin.scanRequest(t.request(t.recipient))).ok, false);
});

test("an invitation the held Space already admitted is never offered, revoked or listed as waiting", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const t = await setup();
  const invitationId = await t.toOffer(t.recipient);
  // Another admin phone admits them; this phone syncs.
  t.s.set({ outstanding: [], admitted: [invitationId], members: [t.recipient] });
  const view = t.admin.state()[0]!;
  assert.equal(view.invitationAdmitted, true);
  assert.deepEqual(await t.admin.offer(t.recipient), { ok: false, reason: "not_open" });
  assert.deepEqual(await t.admin.revoke(t.recipient), { ok: false, reason: "not_open" });
  assert.equal(t.s.calls.revoke.length, 0, "no revoke signed for a spent invitation");

  const abilities = { replicas: { [SPACE_A]: { issue_invitation: { allowed: true }, revoke_invitation: { allowed: true } } } };
  const screen = peopleScreen(
    { roster: { members: [] }, invitations: { ceremonies: [], outstandingInvitations: [] }, abilities, spaceReplica: SPACE_A } as never,
    t.admin.state(),
    (k, p) => p ?? k,
  );
  assert.equal(screen.inProgress[0]!.revoke, false);
  assert.notEqual(screen.inProgress[0]!.step, "Waiting for their acceptance");
  const panel = inviteScreen(view, { keyCheck: "1234", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.deepEqual(panel.actions.map((a) => a.id), ["cancel"], "only Cancel clears it");
  assert.deepEqual(await t.admin.cancel(t.recipient), { ok: true, value: { revokeOffered: false } });
});

test("a crash between the admit and admission_saved: Revoke stays refused even when the held review no longer passes", async () => {
  const t = await setup();
  const invitationId = await t.toOffer(t.recipient);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  // The admit was signed, then the phone crashed; meanwhile the recipient was removed, so the review of that
  // invitation fails (admissionFacts says nothing), but the judged Space still counts the admit.
  delete t.s.world().facts[t.recipient];
  t.s.set({ outstanding: [], admitted: [invitationId] });
  assert.deepEqual(await t.admin.revoke(t.recipient), { ok: false, reason: "not_open" });
  assert.equal(t.s.calls.revoke.length, 0);
  // Removed after the admit: Admit would refuse forever, so the screen reads as Done with Cancel (round 2).
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const removed = t.admin.state()[0]!;
  assert.equal(removed.invitationAdmitted, true);
  assert.equal(removed.recipientRemoved, true);
  const stuck = inviteScreen(removed, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.equal(stuck.panel, "done");
  assert.ok(stuck.actions.some((a) => a.id === "cancel"));
  // Still a member (only the crash): this phone's own admit stays resumable, not "Already admitted".
  t.s.world().facts[t.recipient] = { invitationId, threads: [], invitationOnRelay: true, admitId: "admit-1", grantIds: [], admissionOnRelay: false };
  t.s.set({ members: [t.recipient] });
  const view = t.admin.state()[0]!;
  assert.equal(view.recipientRemoved, false);
  assert.equal(inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true }).panel, "admit");
});

test("a saved admit step offers Cancel, which signs nothing and leaves the invitation for Revoke (row 669)", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const t = await setup();
  const invitationId = await t.toOffer(t.recipient);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  const view = t.admin.state()[0]!;
  assert.equal(view.refusal, null);
  const screen = inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.ok(screen.actions.some((a) => a.id === "cancel"), "Cancel is offered with no refusal");
  assert.deepEqual(await t.admin.cancel(t.recipient), { ok: true, value: { revokeOffered: true } });
  assert.deepEqual(t.s.calls.revoke, []);
  assert.deepEqual(t.admin.state(), []);
});

test("Cancel waits while an admission is partly saved, unless Admit can no longer finish it (row 669)", async () => {
  const { ok, refuse } = await import("../../src/session/outcomes");
  const hold = (t: Awaited<ReturnType<typeof setup>>, invitationId: string, grantIds: string[]) => {
    t.s.world().facts[t.recipient] = { invitationId, threads: ["t1", "t2"], invitationOnRelay: true, admitId: "admit-1", grantIds, admissionOnRelay: false };
    t.s.set({ outstanding: [], admitted: [invitationId], members: [t.recipient] });
  };
  /** At acceptance_scanned, nothing admitted yet. */
  const ready = async () => {
    const t = await setup();
    const invitationId = await t.toOffer(t.recipient);
    assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
    return { t, invitationId };
  };
  /** The admit held and one of two Thread grants missing. */
  const partly = async () => {
    const { t, invitationId } = await ready();
    hold(t, invitationId, ["g1"]);
    return t;
  };
  const admitWith = (t: Awaited<ReturnType<typeof partly>>, answer: () => unknown) => {
    (t.s.session as unknown as { admitAndGrant: () => Promise<unknown> }).admitAndGrant = async () => answer();
  };

  // Refused with its own reason, and the saved step and acceptance stay, so Admit can finish it.
  const t = await partly();
  assert.deepEqual(await t.admin.cancel(t.recipient), { ok: false, reason: "admission_incomplete" });
  assert.equal(t.admin.state()[0]!.refusal, "admission_incomplete");
  assert.ok(t.local.ceremonies()[0]!.acceptance);
  // Admit authors the missing grant and the ceremony goes on.
  admitWith(t, () => {
    t.s.world().facts[t.recipient]!.grantIds = ["g1", "g2"];
    return ok({ admit: null, grants: ["g2"] });
  });
  assert.ok((await t.admin.admit(t.recipient)).ok);
  assert.equal(t.admin.state()[0]!.step, "admission_saved");

  // The Admit that saved only a part does not unlock Cancel; a repeated one that adds nothing does, whatever its
  // reason, so an admin never has neither button working.
  const answers = {
    grant_revoked: () => refuse("grant_revoked"),
    thread_not_available: () => refuse("thread_not_available"),
    quarantined: () => ok({ admit: null, grants: [] }),
    storage_failed: () => {
      throw new Error("storage_failed");
    },
  };
  for (const [reason, answer] of Object.entries(answers)) {
    const { t: u, invitationId } = await ready();
    admitWith(u, () => {
      hold(u, invitationId, ["g1"]);
      return refuse("storage_failed");
    });
    assert.deepEqual(await u.admin.admit(u.recipient), { ok: false, reason: "storage_failed" });
    assert.deepEqual(await u.admin.cancel(u.recipient), { ok: false, reason: "admission_incomplete" });
    admitWith(u, answer);
    assert.deepEqual(await u.admin.admit(u.recipient), { ok: false, reason });
    // A bad paste changes nothing; a good one gives Admit something new to try, so Cancel waits again.
    assert.equal((await u.admin.scanAcceptance("not an acceptance", u.recipient)).ok, false);
    assert.ok((await u.admin.scanAcceptance(u.acceptance(u.recipient, invitationId), u.recipient)).ok);
    assert.deepEqual(await u.admin.cancel(u.recipient), { ok: false, reason: "admission_incomplete" }, reason);
    assert.deepEqual(await u.admin.admit(u.recipient), { ok: false, reason });
    assert.deepEqual(await u.admin.cancel(u.recipient), { ok: true, value: { revokeOffered: false } }, reason);
    assert.deepEqual(u.admin.state(), []);
  }

  // A repeat that adds a grant while another Thread ends made progress: Cancel still waits.
  const { t: v, invitationId: moved } = await ready();
  hold(v, moved, ["g1"]);
  admitWith(v, () => {
    hold(v, moved, ["g2"]);
    return refuse("storage_failed");
  });
  assert.deepEqual(await v.admin.admit(v.recipient), { ok: false, reason: "storage_failed" });
  assert.deepEqual(await v.admin.cancel(v.recipient), { ok: false, reason: "admission_incomplete" });

  // A key that may no longer admit is shown no Admit button, so Cancel is not held back.
  const demoted = await partly();
  // Refused first, then demoted: the line naming the Admit button goes with it.
  assert.deepEqual(await demoted.admin.cancel(demoted.recipient), { ok: false, reason: "admission_incomplete" });
  demoted.s.set({ admitters: [] });
  assert.equal(demoted.admin.state()[0]!.refusal, null);
  assert.deepEqual(await demoted.admin.cancel(demoted.recipient), { ok: true, value: { revokeOffered: false } });

  // Every grant is held and only the step was not saved: nothing is missing, so Cancel works.
  const whole = await partly();
  whole.s.world().facts[whole.recipient]!.grantIds = ["g1", "g2"];
  assert.deepEqual(await whole.admin.cancel(whole.recipient), { ok: true, value: { revokeOffered: false } });
});

test("Cancel on Is this them? signs nothing: an invitation already held is left for Revoke", async () => {
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  // An invitation for this person is held (signed elsewhere, or before a crash).
  t.s.world().facts[t.recipient] = { invitationId: "inv-elsewhere", threads: [], invitationOnRelay: true, admitId: null, grantIds: [], admissionOnRelay: false };
  t.s.set({ outstanding: [{ id: "inv-elsewhere", recipient: t.recipient, revoked: false }] });
  assert.deepEqual(await t.admin.cancel(t.recipient), { ok: true, value: { revokeOffered: true } });
  assert.equal(t.s.calls.revoke.length, 0, "Cancel never revokes without the Revoke confirmation");
  assert.deepEqual(t.admin.state(), []);
});

test("a pasted acceptance for another person refuses on this screen and never touches their ceremony", async () => {
  const t = await setup();
  const mine = await t.toOffer(t.recipient);
  const theirs = await t.toOffer(t.other);
  const before = t.admin.state().find((v) => v.recipient === t.other);
  const pasted = await t.admin.scanAcceptance(t.acceptance(t.other, theirs), t.recipient);
  assert.deepEqual(pasted, { ok: false, reason: "invalid_acceptance" });
  assert.deepEqual(t.admin.state().find((v) => v.recipient === t.other), before, "the other ceremony is unchanged");
  assert.equal(t.local.ceremonies().find((c) => c.recipient === t.other)?.step, "offer_shown");
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, mine), t.recipient)).ok);
});

test("Done never says their phone can finish once the recipient is no longer a member", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { inviteFlow } = await import("../../src/ui/strings");
  const t = await setup();
  const view = (step: string, removed: boolean) =>
    ({ recipient: t.recipient, step, petname: null, joinerRealm: "m-x", invitationId: "inv", refusal: null, busy: false, invitationRevoked: false, invitationAdmitted: true, recipientRemoved: removed, invitationStale: false }) as never;
  for (const step of ["admission_saved", "admission_on_relay"]) {
    const live = inviteScreen(view(step, false), { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
    assert.notEqual(live.body, inviteFlow.doneRemoved);
    const gone = inviteScreen(view(step, true), { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
    assert.equal(gone.body, inviteFlow.doneRemoved, step);
  }
  // The saga derives it from the roster: admitted, then removed.
  const invitationId = await t.toOffer(t.recipient);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  t.s.world().facts[t.recipient]!.admitId = "admit-1";
  t.s.set({ admitted: [invitationId], outstanding: [], members: [t.recipient] });
  assert.ok((await t.admin.admit(t.recipient)).ok);
  assert.equal(t.admin.state()[0]!.recipientRemoved, false);
  t.s.set({ members: [] });
  assert.equal(t.admin.state()[0]!.recipientRemoved, true);
});

// Row 624 review round 2: an admitted ceremony whose recipient was removed, or whose invitation went stale, never
// advances. It stops polling, offers Cancel (which signs nothing), and a fresh scan of their join request starts a
// new record and a new invitation; the spent invitation is never revoked.

/** Drives `key` to admission_saved: offer, acceptance, admit (held), still a member. */
async function admitted(t: Awaited<ReturnType<typeof setup>>, key: string): Promise<string> {
  const invitationId = await t.toOffer(key);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(key, invitationId), key)).ok);
  t.s.world().facts[key]!.admitId = "admit-1";
  t.s.set({ admitted: [invitationId], outstanding: [], members: [...t.s.world().members, key] });
  assert.ok((await t.admin.admit(key)).ok);
  assert.equal(t.admin.state().find((v) => v.recipient === key)!.step, "admission_saved");
  return invitationId;
}

test("removed before admission_on_relay: polling stops, Cancel clears it, and their request starts afresh", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { peopleScreen } = await import("../../src/ui/people_view");
  const { inviteFlow } = await import("../../src/ui/strings");
  const t = await setup();
  const first = await admitted(t, t.recipient);
  assert.equal(inviteScreen(t.admin.state()[0]!, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true }).poll, "admission");
  t.s.set({ members: [] });
  const view = t.admin.state()[0]!;
  assert.equal(view.recipientRemoved, true);
  const screen = inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.equal(screen.poll, null);
  assert.equal(screen.body, inviteFlow.doneRemoved);
  assert.deepEqual(screen.actions.map((a) => a.id), ["close", "cancel"]);
  const abilities = { replicas: { [SPACE_A]: { issue_invitation: { allowed: true }, revoke_invitation: { allowed: true } } } };
  const people = peopleScreen(
    { roster: { members: [] }, invitations: { ceremonies: [], outstandingInvitations: [] }, abilities, spaceReplica: SPACE_A } as never,
    t.admin.state(),
    (k, p) => p ?? k,
  );
  assert.equal(people.inProgress[0]!.step, inviteFlow.removedStep);
  assert.equal(people.inProgress[0]!.revoke, false);
  // Pasting their join request again starts a fresh record, and Create invitation issues a new one.
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  assert.equal(t.admin.state()[0]!.step, "request_scanned");
  const created = await t.admin.createInvitation(t.recipient);
  assert.ok(created.ok);
  assert.notEqual(created.value.invitationId, first);
  assert.equal(t.s.calls.revoke.length, 0, "the spent invitation is never revoked");
  // Or Cancel clears it, signing nothing.
  const u = await setup();
  await admitted(u, u.recipient);
  u.s.set({ members: [] });
  assert.deepEqual(await u.admin.cancel(u.recipient), { ok: true, value: { revokeOffered: false } });
  assert.deepEqual(u.admin.state(), []);
  assert.equal(u.s.calls.revoke.length, 0);
});

test("admitted elsewhere at acceptance_scanned, then removed: Cancel is offered and a fresh scan starts over", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const t = await setup();
  const invitationId = await t.toOffer(t.recipient);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  delete t.s.world().facts[t.recipient];
  t.s.set({ outstanding: [], admitted: [invitationId], members: [] });
  assert.deepEqual(await t.admin.admit(t.recipient), { ok: false, reason: "quarantined" });
  const screen = inviteScreen(t.admin.state()[0]!, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.ok(screen.actions.some((a) => a.id === "cancel"), JSON.stringify(screen.actions));
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  assert.equal(t.admin.state()[0]!.step, "request_scanned");
  assert.equal(t.s.calls.revoke.length, 0);
});

test("Done never promises joining once the admitted invitation is stale", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const { inviteFlow } = await import("../../src/ui/strings");
  const t = await setup();
  await admitted(t, t.recipient);
  t.s.world().facts[t.recipient]!.admissionOnRelay = true;
  assert.deepEqual(await t.admin.waitAdmissionOnRelay(t.recipient), { ok: true, value: true });
  assert.equal(inviteScreen(t.admin.state()[0]!, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true }).body, inviteFlow.doneOnRelay);
  // A thread is added: the held review of their invitation now refuses stale_scope (admissionFacts says nothing).
  delete t.s.world().facts[t.recipient];
  t.s.set({ threads: ["replica:treehouse:thread:added"] });
  const view = t.admin.state()[0]!;
  assert.equal(view.recipientRemoved, false);
  assert.equal(view.invitationStale, true);
  const screen = inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.equal(screen.body, inviteFlow.doneStale);
  assert.notEqual(screen.body, inviteFlow.doneOnRelay);
  // At admission_saved a grant gone since this phone's admit counts too, and stops the admission poll.
  const u = await setup();
  await admitted(u, u.recipient);
  Object.assign(u.s.world().facts[u.recipient]!, { threads: ["replica:t1"], grantIds: [] });
  u.s.set({ members: [u.recipient, u.other] });
  const saved = inviteScreen(u.admin.state()[0]!, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.equal(saved.body, inviteFlow.doneStale);
  assert.equal(saved.poll, null);
});

test("a stale scope refusing Admit before any admit frees the ceremony: Create issues the replacement", async () => {
  // Since #267 a stale or revoked invitation refused at Admit is released (back to request_scanned without it),
  // so the Admit panel's Revoke gives way to Create, which issues a fresh invitation instead of the dead one.
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const t = await setup();
  const invitationId = await t.toOffer(t.recipient);
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  const { refuse } = await import("../../src/session/outcomes");
  (t.s.session as unknown as { admitAndGrant: () => Promise<unknown> }).admitAndGrant = async () => refuse("stale_scope");
  assert.deepEqual(await t.admin.admit(t.recipient), { ok: false, reason: "stale_scope" });
  const view = t.admin.state()[0]!;
  assert.equal(view.step, "request_scanned");
  assert.equal(view.invitationId, null);
  const screen = inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true });
  assert.deepEqual(screen.actions.map((a) => a.id), ["create", "cancel"]);
  const replaced = await t.admin.createInvitation(t.recipient);
  assert.ok(replaced.ok && !replaced.value.reused && replaced.value.invitationId !== invitationId, JSON.stringify(replaced));
  assert.deepEqual(t.s.calls.revoke, []);
});

test("an unused invitation its recipient was removed after is not offered, and frees the ceremony", async () => {
  const { ok, refuse } = await import("../../src/session/outcomes");
  const removed = { ok: false, reason: "member_removed" };
  // Still waiting for the relay: the held review refuses it.
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  const created = await t.admin.createInvitation(t.recipient);
  assert.ok(created.ok);
  delete t.s.world().facts[t.recipient];
  // The relay is unreachable, and the ceremony is freed all the same.
  Object.assign(t.s.session, { invitationProblem: () => "member_removed", syncNow: async () => refuse("relay_unreachable" as never) });
  assert.deepEqual(await t.admin.waitOnRelay(t.recipient), removed);
  assert.equal(t.admin.state()[0]!.step, "request_scanned");
  const replaced = await t.admin.createInvitation(t.recipient);
  assert.ok(replaced.ok && !replaced.value.reused && replaced.value.invitationId !== created.value.invitationId, JSON.stringify(replaced));
  // Dead before the sync and usable after it: the ceremony is kept.
  const x = await setup();
  assert.ok((await x.admin.scanRequest(x.request(x.recipient))).ok);
  assert.ok((await x.admin.createInvitation(x.recipient)).ok);
  let problem: string | null = "stale_scope";
  Object.assign(x.s.session, {
    invitationProblem: () => problem,
    syncNow: async () => {
      problem = null;
      return ok({});
    },
  });
  assert.deepEqual(await x.admin.waitOnRelay(x.recipient), { ok: true, value: false });
  assert.equal(x.admin.state()[0]!.step, "invitation_saved");
  // Shown already: whether or not a thread was added as well.
  for (const reason of ["member_removed", "stale_scope"]) {
    const v = await setup();
    await v.toOffer(v.recipient);
    Object.assign(v.s.session, { invitationProblem: () => reason });
    assert.deepEqual(await v.admin.offer(v.recipient), { ok: false, reason });
    assert.equal(v.admin.state()[0]!.step, "request_scanned", "Create is offered again");
  }
  // At Admit.
  const u = await setup();
  const invitationId = await u.toOffer(u.recipient);
  Object.assign(u.s.session, { admitAndGrant: async () => refuse("member_removed") });
  assert.ok((await u.admin.scanAcceptance(u.acceptance(u.recipient, invitationId), u.recipient)).ok);
  assert.deepEqual(await u.admin.admit(u.recipient), removed);
  assert.equal(u.admin.state()[0]!.step, "request_scanned");
  assert.equal(u.admin.state()[0]!.invitationId, null);
  // Spent on another admin phone meanwhile: the record stays.
  for (const reason of ["member_removed", "stale_scope"] as const) {
    const w = await setup();
    const spent = await w.toOffer(w.recipient);
    assert.ok((await w.admin.scanAcceptance(w.acceptance(w.recipient, spent), w.recipient)).ok);
    Object.assign(w.s.session, { admitAndGrant: async () => refuse(reason) });
    w.s.set({ admitted: [spent] });
    assert.deepEqual(await w.admin.admit(w.recipient), { ok: false, reason });
    assert.equal(w.admin.state()[0]!.invitationId, spent);
  }
});

test("the Invite screen asks the saga for nothing once this key can neither invite nor admit", async () => {
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  assert.ok((await t.admin.createInvitation(t.recipient)).ok);
  const view = t.admin.state()[0]!;
  assert.equal(inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: true, canAdmit: true, canRevoke: true }).poll, "invitation");
  assert.equal(inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: false, canAdmit: true, canRevoke: true }).poll, "invitation", "a key that can still admit goes on waiting");
  assert.equal(inviteScreen(view, { keyCheck: "1", online: true, offer: null, canInvite: false, canAdmit: false, canRevoke: true }).poll, null);
});

test("a realm change refused after the invitation saves no petname either (agy confirming review)", async () => {
  // The petname is saved before the ceremony record (#267), so the realm refusal must come first: a refused scan
  // changes nothing on this phone.
  const t = await setup();
  await t.toOffer(t.recipient);
  const named: string[] = [];
  (t.s.session as unknown as { setPetname: (k: string, n: string) => Promise<unknown> }).setPetname = async (_k, n) => {
    named.push(n);
    const { ok } = await import("../../src/session/outcomes");
    return ok(null);
  };
  assert.deepEqual(await t.admin.scanRequest(t.request(t.recipient), { joinerRealm: "m-other", petname: "New name" }), {
    ok: false,
    reason: "not_open",
  });
  assert.deepEqual(named, []);
  assert.equal(t.admin.state()[0]!.petname, null);
});

test("a revoked Thread grant alone marks an admitted invitation stale (row 667)", async () => {
  // The roster, the invitations and the Thread ids stay the same: only the grant's state changes.
  const t = await setup({ grants: [{ id: "g1", state: "usable" }] });
  const invitationId = await t.toOffer(t.recipient);
  Object.assign(t.s.world().facts[t.recipient]!, { threads: ["replica:treehouse:thread:t1"], grantIds: ["g1"] });
  assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
  t.s.world().facts[t.recipient]!.admitId = "admit-1";
  t.s.set({ admitted: [invitationId], outstanding: [], members: [t.recipient] });
  assert.ok((await t.admin.admit(t.recipient)).ok);
  assert.equal(t.admin.state()[0]!.invitationStale, false);
  const seen: boolean[] = [];
  const off = t.admin.subscribe((views) => seen.push(views[0]!.invitationStale));
  t.s.world().facts[t.recipient]!.grantIds = [];
  t.s.set({ grants: [{ id: "g1", state: "revoked" }] });
  off();
  assert.deepEqual(seen, [true], "the grant change alone republished the stale view");
});

test("Done refreshes when the Space adds a Thread this phone already holds (row 670)", async () => {
  // The Thread is held (and routed) before the Space lists it, so the Threads read model's union does not change:
  // only the judged Space's Thread refs do.
  const T = "replica:treehouse:thread:held-first";
  const t = await setup({ held: [T] });
  await admitted(t, t.recipient);
  t.s.world().facts[t.recipient]!.admissionOnRelay = true;
  assert.deepEqual(await t.admin.waitAdmissionOnRelay(t.recipient), { ok: true, value: true });
  assert.equal(t.admin.state()[0]!.invitationStale, false);
  const seen: boolean[] = [];
  const off = t.admin.subscribe((views) => seen.push(views[0]!.invitationStale));
  delete t.s.world().facts[t.recipient];
  t.s.set({ threads: [T] });
  off();
  assert.deepEqual(seen, [true], "the Space's new Thread ref alone republished the stale view");
  assert.equal(t.admin.state()[0]!.invitationStale, true);
});

test("a grant-stale ceremony refuses a restart grant_revoked and changes nothing (row 670)", async () => {
  for (const step of ["admission_saved", "admission_on_relay"]) {
    const t = await setup({ grants: [{ id: "g1", state: "usable" }] });
    const invitationId = await t.toOffer(t.recipient);
    Object.assign(t.s.world().facts[t.recipient]!, { threads: ["replica:treehouse:thread:t1"], grantIds: ["g1"] });
    assert.ok((await t.admin.scanAcceptance(t.acceptance(t.recipient, invitationId), t.recipient)).ok);
    t.s.world().facts[t.recipient]!.admitId = "admit-1";
    t.s.set({ admitted: [invitationId], outstanding: [], members: [t.recipient] });
    assert.ok((await t.admin.admit(t.recipient)).ok);
    if (step === "admission_on_relay") {
      t.s.world().facts[t.recipient]!.admissionOnRelay = true;
      assert.deepEqual(await t.admin.waitAdmissionOnRelay(t.recipient), { ok: true, value: true });
    }
    // A posting grant the invitation covers is revoked after the admission: the invitation is spent, not dead.
    t.s.world().facts[t.recipient]!.grantIds = [];
    t.s.set({ grants: [{ id: "g1", state: "revoked" }] });
    assert.equal(t.admin.state()[0]!.invitationStale, true, step);
    const named: string[] = [];
    (t.s.session as unknown as { setPetname: (k: string, n: string) => Promise<unknown> }).setPetname = async (_k, n) => {
      named.push(n);
      const { ok } = await import("../../src/session/outcomes");
      return ok(null);
    };
    const before = JSON.stringify(t.local.ceremonies());
    assert.deepEqual(await t.admin.scanRequest(t.request(t.recipient), { petname: "Again" }), { ok: false, reason: "grant_revoked" }, step);
    assert.equal(JSON.stringify(t.local.ceremonies()), before, `${step}: the record is unchanged`);
    assert.deepEqual(named, [], `${step}: no petname saved`);
    assert.deepEqual(t.s.calls.issue, [t.recipient], `${step}: no second invitation`);
    assert.deepEqual(t.s.calls.revoke, []);
  }
});

test("a revoked invitation at invitation_saved is released, as a dead one is (row 671 i)", async () => {
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  const created = await t.admin.createInvitation(t.recipient);
  assert.ok(created.ok);
  t.s.set({ outstanding: [{ id: created.value.invitationId, recipient: t.recipient, revoked: true }] });
  assert.deepEqual(await t.admin.waitOnRelay(t.recipient), { ok: false, reason: "revoked" });
  const view = t.admin.state()[0]!;
  assert.equal(view.step, "request_scanned");
  assert.equal(view.invitationId, null);
});

test("a closed saga, or a replaced ceremony's realm, never takes an invitation written by an earlier step (row 671 ii)", async () => {
  const { createAdminCeremony } = await import("../../src/session/ceremony/admin_saga");
  const { ok } = await import("../../src/session/outcomes");
  for (const closeFirst of [true, false]) {
    const t = await setup();
    assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
    // The issue waits, as custody or the relay would, while another screen replaces the ceremony.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const issuing = new Promise<void>((r) => (started = r));
    (t.s.session as unknown as { issueInvitation: () => Promise<unknown> }).issueInvitation = async () => {
      started();
      await gate;
      return ok({ invitationId: "inv-late", threads: [], reused: false });
    };
    const pending = t.admin.createInvitation(t.recipient);
    // Closed while issuance awaits, not before the queued step starts (CodeRabbit, PR #285).
    await issuing;
    if (closeFirst) void t.admin.close();
    const other = createAdminCeremony({ session: t.s.session, local: t.local, routes: t.s.routes });
    assert.ok((await other.cancel(t.recipient)).ok);
    assert.ok((await other.scanRequest(t.request(t.recipient), { joinerRealm: "m-other" })).ok);
    release();
    assert.deepEqual(await pending, { ok: false, reason: "not_open" }, `closed first: ${closeFirst}`);
    const saved = t.local.ceremonies().find((c) => c.recipient === t.recipient)!;
    assert.equal(saved.step, "request_scanned", `closed first: ${closeFirst}`);
    assert.equal(saved.invitationId, undefined);
    assert.equal(saved.offer, undefined, "no offer naming the old realm");
    assert.equal(saved.joinerRealm, "m-other");
    other.close();
  }
  // Closed with the same realm: still nothing is written.
  const u = await setup();
  assert.ok((await u.admin.scanRequest(u.request(u.recipient))).ok);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const issuing = new Promise<void>((r) => (started = r));
  (u.s.session as unknown as { issueInvitation: () => Promise<unknown> }).issueInvitation = async () => {
    started();
    await gate;
    return ok({ invitationId: "inv-late", threads: [], reused: false });
  };
  const pending = u.admin.createInvitation(u.recipient);
  await issuing;
  void u.admin.close();
  release();
  assert.deepEqual(await pending, { ok: false, reason: "not_open" });
  assert.equal(u.local.ceremonies()[0]!.step, "request_scanned");
});

test("steps queued before close() never run, and close() settles after the running step (Codex, PR #285)", async () => {
  const { ok } = await import("../../src/session/outcomes");
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient), { petname: "Before" })).ok);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const issuing = new Promise<void>((r) => (started = r));
  let issued = 0;
  (t.s.session as unknown as { issueInvitation: () => Promise<unknown> }).issueInvitation = async () => {
    issued++;
    started();
    await gate;
    return ok({ invitationId: "inv-late", threads: [], reused: false });
  };
  const running = t.admin.createInvitation(t.recipient);
  await issuing;
  // Queued behind the running step: a second issue (which would sign), a rename, a rescan with another realm, and a
  // cancel (which deletes).
  const reissued = t.admin.createInvitation(t.recipient);
  const renamed = t.admin.name(t.recipient, "After");
  const rescanned = t.admin.scanRequest(t.request(t.recipient), { joinerRealm: "m-queued" });
  const cancelled = t.admin.cancel(t.recipient);
  let drained = false;
  const closing = t.admin.close().then(() => (drained = true));
  await Promise.resolve();
  assert.equal(drained, false, "close() waits for the running step");
  release();
  await closing;
  for (const queued of [running, reissued, renamed, rescanned, cancelled]) assert.deepEqual(await queued, { ok: false, reason: "not_open" });
  assert.equal(issued, 1, "the queued issue never reached custody");
  const saved = t.local.ceremonies().find((c) => c.recipient === t.recipient)!;
  assert.ok(saved, "the cancel queued before close() deleted nothing");
  assert.equal(saved.step, "request_scanned");
  assert.equal(saved.petname, "Before");
  assert.equal(saved.joinerRealm === "m-queued", false);
  assert.equal(saved.invitationId, undefined);
});

test("a replacement saga's steps wait until the closed saga's running step has finished (Codex, PR #285)", async () => {
  const { createAdminCeremony } = await import("../../src/session/ceremony/admin_saga");
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const naming = new Promise<void>((r) => (started = r));
  const original = t.s.session.setPetname.bind(t.s.session);
  (t.s.session as unknown as { setPetname: typeof original }).setPetname = async (...args) => {
    started();
    await gate;
    return original(...args);
  };
  const running = t.admin.name(t.recipient, "Late");
  await naming;
  const next = createAdminCeremony({ session: t.s.session, local: t.local, routes: t.s.routes, after: t.admin.close() });
  (t.s.session as unknown as { setPetname: typeof original }).setPetname = original;
  let cancelled = false;
  const cancel = next.cancel(t.recipient).then((o) => ((cancelled = true), o));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelled, false, "the new saga's step is queued behind the old saga's drain");
  release();
  assert.deepEqual(await running, { ok: false, reason: "not_open" }, "closed while naming: the record is not written");
  assert.ok((await cancel).ok);
  assert.equal(t.local.ceremonies().some((c) => c.recipient === t.recipient), false, "the new saga's cancel ran after, and stands");
  await next.close();
});

test("the offer is never handed out after this phone's admit (row 671 iii)", async () => {
  const t = await setup();
  await admitted(t, t.recipient);
  assert.deepEqual(await t.admin.offer(t.recipient), { ok: false, reason: "not_open" }, "admission_saved");
  t.s.world().facts[t.recipient]!.admissionOnRelay = true;
  assert.deepEqual(await t.admin.waitAdmissionOnRelay(t.recipient), { ok: true, value: true });
  assert.deepEqual(await t.admin.offer(t.recipient), { ok: false, reason: "not_open" }, "admission_on_relay");
});

test("a revoke that lands while offer_shown is saved stops the offer (row 671 iv)", async () => {
  const t = await setup();
  assert.ok((await t.admin.scanRequest(t.request(t.recipient))).ok);
  const created = await t.admin.createInvitation(t.recipient);
  assert.ok(created.ok);
  const id = created.value.invitationId;
  t.s.world().facts[t.recipient]!.invitationOnRelay = true;
  assert.deepEqual(await t.admin.waitOnRelay(t.recipient), { ok: true, value: true });
  t.s.set({ outstanding: [{ id, recipient: t.recipient, revoked: false }] });
  const inner = t.local.saveCeremony.bind(t.local);
  t.local.saveCeremony = async (cid, rec) => {
    await inner(cid, rec);
    // A pull merges another admin phone's revoke while the step is saved.
    if (rec?.step === "offer_shown") t.s.set({ outstanding: [{ id, recipient: t.recipient, revoked: true }] });
  };
  assert.deepEqual(await t.admin.offer(t.recipient), { ok: false, reason: "revoked" });
});
