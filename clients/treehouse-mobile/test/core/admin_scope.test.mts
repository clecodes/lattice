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
}

async function scripted(initial: Partial<World>) {
  const { ok } = await import("../../src/session/outcomes");
  let world: World = { space: SPACE_A, me: null, members: [], outstanding: [], admitted: [], facts: {}, inviters: [], ...initial };
  const calls = { issue: [] as string[], revoke: [] as string[] };
  const build = () => ({
    group: world.space ? { replica: world.space } : null,
    roster: {
      members: [...(world.me ? [world.me] : []), ...world.members].map((pubkey) => ({ pubkey, isMe: pubkey === world.me, petname: null })),
    },
    invitations: { ceremonies: [], outstandingInvitations: world.outstanding, admittedInvitations: world.admitted },
    abilities: {
      replicas: world.space ? { [world.space]: { issue_invitation: { allowed: world.me !== null && world.inviters.includes(world.me) } } } : {},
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
  const s = await scripted({ me: founderA, inviters: [founderA, founderB], ...initial });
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
  const panel = inviteScreen(view, { keyCheck: "1234", online: true, offer: null });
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
  // This phone's own admit stays resumable: the screen still offers Admit, not "Already admitted".
  const { inviteScreen } = await import("../../src/ui/invite_view");
  const view = t.admin.state()[0]!;
  assert.equal(view.invitationAdmitted, true);
  assert.equal(inviteScreen(view, { keyCheck: "1", online: true, offer: null }).panel, "admit");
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
    ({ recipient: t.recipient, step, petname: null, joinerRealm: "m-x", invitationId: "inv", refusal: null, busy: false, invitationRevoked: false, invitationAdmitted: true, recipientRemoved: removed }) as never;
  for (const step of ["admission_saved", "admission_on_relay"]) {
    const live = inviteScreen(view(step, false), { keyCheck: "1", online: true, offer: null });
    assert.notEqual(live.body, inviteFlow.doneRemoved);
    const gone = inviteScreen(view(step, true), { keyCheck: "1", online: true, offer: null });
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
