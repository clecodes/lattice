import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdminCeremonyView } from "../../src/session/ceremony/admin_saga";

// M2.4 People tab, as a pure function over projections of a fixture group authored with lattice-client's own
// helpers (buildGroup): Roster, InvitationDesk and Abilities, plus admin ceremony views as the saga gives them.

async function fixture(opts: { members?: number } = {}) {
  const { authorTreehouseIssueInvitation } = await import("@treetopdevs/lattice-client");
  const { viewReplica } = await import("../../src/session/projections/replica_view");
  const { projectRoster } = await import("../../src/session/projections/roster");
  const { projectAbilities } = await import("../../src/session/projections/abilities");
  const { projectInvitationDesk } = await import("../../src/session/projections/invitation_desk");
  const { buildGroup, testIdentity } = await import("../support/group_fixture");
  const { authorAs, rootCap } = await import("../support/authoring");
  const group = await buildGroup({ members: opts.members ?? 2 });
  const frames = [...group.space.frames];
  const issue = async (recipient: string) => {
    const issued = await authorTreehouseIssueInvitation({
      signer: group.admin.signer,
      replica: group.space.replica,
      frames,
      threadFrames: { [group.thread.replica]: group.thread.frames },
      routes: [{ replica: group.thread.replica }],
      recipient,
    });
    frames.push(issued.frame);
    return issued.frame.id;
  };
  const pending = testIdentity("pending");
  const tracked = testIdentity("tracked");
  const spare = testIdentity("spare");
  const pendingId = await issue(pending.pubkey);
  const trackedId = await issue(tracked.pubkey);
  const spareId = await issue(spare.pubkey);
  frames.push(await authorAs(group.admin, "Treehouse.Space", frames, { command: "revoke_invitation", invitationId: spareId }, rootCap(frames)));
  const space = viewReplica(group.space.replica, "Treehouse.Space", frames);
  const thread = viewReplica(group.thread.replica, "Treehouse.Thread", group.thread.frames);
  const models = (myKey: string, petname: (k: string) => string | null = () => null) => ({
    roster: projectRoster({ space, threads: [thread], myKey, petname, spaceRoute: null, waitingIds: new Set() }),
    // The desk lists the same invitation twice here, as a stale merge could: the tab shows it once.
    invitations: (() => {
      const desk = projectInvitationDesk({ ceremonies: [], space });
      return { ...desk, outstandingInvitations: [...desk.outstandingInvitations, ...desk.outstandingInvitations] };
    })(),
    abilities: projectAbilities({ views: [space, thread], myKey }),
    spaceReplica: group.space.replica,
  });
  return { group, models, pending, tracked, spare, pendingId, trackedId, spareId };
}

const name = (me: string) => (pubkey: string, petname: string | null) => (pubkey === me ? "You" : petname ?? `key ${pubkey.slice(0, 4)}`);

const ceremony = (recipient: string, invitationId: string | null, extra: Partial<AdminCeremonyView> = {}): AdminCeremonyView => ({
  recipient,
  step: invitationId ? "offer_shown" : "request_scanned",
  petname: "Sim joiner",
  joinerRealm: "m-x",
  invitationId,
  refusal: null,
  busy: false,
  invitationRevoked: false,
  invitationAdmitted: false,
  recipientRemoved: false,
  invitationStale: false,
  ...extra,
});

test("rows show You, petname or key check, Admin and Moderator pills and Started this group", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const { people } = await import("../../src/ui/strings");
  const f = await fixture();
  const [alice, bob] = f.group.members;
  const screen = peopleScreen(f.models(f.group.admin.pubkey, (k) => (k === alice!.pubkey ? "Alice" : null)), [], name(f.group.admin.pubkey));
  const row = (key: string) => screen.rows.find((r) => r.pubkey === key)!;
  assert.equal(row(f.group.admin.pubkey).name, "You");
  assert.deepEqual(row(f.group.admin.pubkey).pills, [people.admin, people.moderator]);
  assert.equal(row(f.group.admin.pubkey).startedGroup, true);
  assert.equal(row(alice!.pubkey).name, "Alice");
  assert.equal(row(bob!.pubkey).name, `key ${bob!.pubkey.slice(0, 4)}`);
  assert.deepEqual(row(alice!.pubkey).pills, []);
  assert.equal(row(alice!.pubkey).startedGroup, false);
  assert.equal(screen.empty, null);
});

test("Invite and in-progress ceremonies are hidden without issue_invitation", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const f = await fixture();
  const admin = [ceremony(f.tracked.pubkey, f.trackedId)];
  const asAdmin = peopleScreen(f.models(f.group.admin.pubkey), admin, name(f.group.admin.pubkey));
  assert.ok(asAdmin.inviteAction);
  assert.deepEqual(asAdmin.inProgress.map((r) => [r.recipient, r.name, r.resume, r.revoke]), [[f.tracked.pubkey, "Sim joiner", true, true]]);
  const member = f.group.members[0]!.pubkey;
  const asMember = peopleScreen(f.models(member), admin, name(member));
  assert.equal(asMember.inviteAction, null);
  assert.deepEqual(asMember.inProgress, [], "another role's ceremony records on a shared store stay hidden");
  assert.deepEqual(asMember.outstanding, []);
});

test("outstanding invitations are deduped against ceremony records and revoked ones hidden", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const f = await fixture();
  const screen = peopleScreen(f.models(f.group.admin.pubkey), [ceremony(f.tracked.pubkey, f.trackedId)], name(f.group.admin.pubkey));
  assert.deepEqual(
    screen.outstanding.map((o) => o.invitationId),
    [f.pendingId],
    "the tracked one is a ceremony row, the revoked one is hidden, and the duplicate is listed once",
  );
  // A ceremony whose invitation is revoked shows that state, with no second Revoke.
  const revoked = peopleScreen(f.models(f.group.admin.pubkey), [ceremony(f.spare.pubkey, f.spareId, { invitationRevoked: true })], name(f.group.admin.pubkey));
  assert.equal(revoked.inProgress[0]?.revoke, false);
});

test("only me shows Just you so far with Invite", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const { people } = await import("../../src/ui/strings");
  const f = await fixture({ members: 0 });
  const screen = peopleScreen(f.models(f.group.admin.pubkey), [], name(f.group.admin.pubkey));
  assert.equal(screen.empty, people.onlyMe);
  assert.deepEqual(screen.inviteAction, { label: people.invite });
});

test("Revoke is hidden without revoke_invitation", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const f = await fixture();
  const models = f.models(f.group.admin.pubkey);
  const space = models.abilities.replicas[f.group.space.replica]!;
  const withoutRevoke = {
    ...models,
    abilities: { replicas: { ...models.abilities.replicas, [f.group.space.replica]: { ...space, revoke_invitation: { allowed: false as const, reason: "no_capability" as const } } } },
  };
  const screen = peopleScreen(withoutRevoke, [ceremony(f.tracked.pubkey, f.trackedId)], name(f.group.admin.pubkey));
  assert.ok(screen.inviteAction, "issue_invitation is still allowed");
  assert.equal(screen.inProgress[0]?.revoke, false);
  assert.ok(screen.outstanding.length > 0 && screen.outstanding.every((o) => !o.revoke));
});

test("ceremonies show to a key that can issue or admit; Invite only to one that can issue (row 668)", async () => {
  const { peopleScreen } = await import("../../src/ui/people_view");
  const f = await fixture();
  const models = f.models(f.group.admin.pubkey);
  const space = models.abilities.replicas[f.group.space.replica]!;
  const refused = { allowed: false as const, reason: "no_capability" as const };
  const without = (...commands: string[]) => ({
    ...models,
    abilities: { replicas: { ...models.abilities.replicas, [f.group.space.replica]: { ...space, ...Object.fromEntries(commands.map((c) => [c, refused])) } } },
  });
  const admin = [ceremony(f.tracked.pubkey, f.trackedId)];
  const show = (...commands: string[]) => peopleScreen(without(...commands), admin, name(f.group.admin.pubkey));

  const admitOnly = show("issue_invitation");
  assert.equal(admitOnly.inviteAction, null);
  assert.deepEqual(admitOnly.inProgress.map((r) => [r.recipient, r.revoke]), [[f.tracked.pubkey, true]]);
  assert.ok(!admitOnly.outstanding.some((o) => o.invitationId === f.trackedId), "a ceremony row is not listed twice");

  const issueOnly = show("admit_member");
  assert.ok(issueOnly.inviteAction);
  assert.equal(issueOnly.inProgress.length, 1);

  assert.equal(show("revoke_invitation").inProgress[0]?.revoke, false);

  const revokeOnly = show("issue_invitation", "admit_member");
  assert.deepEqual(revokeOnly.inProgress, []);
  assert.ok(revokeOnly.outstanding.some((o) => o.invitationId === f.trackedId && o.revoke), "row 805: listed with Revoke");

  // At acceptance_scanned the ceremony stays reachable for any key, to paste a corrected acceptance or end it.
  const scanned = [ceremony(f.tracked.pubkey, f.trackedId, { step: "acceptance_scanned" })];
  for (const lost of [["issue_invitation", "admit_member"], ["issue_invitation", "admit_member", "revoke_invitation"]]) {
    const screen = peopleScreen(without(...lost), scanned, name(f.group.admin.pubkey));
    assert.deepEqual(screen.inProgress.map((r) => r.recipient), [f.tracked.pubkey], lost.join());
    assert.ok(!screen.outstanding.some((o) => o.invitationId === f.trackedId), "a ceremony row is not listed twice");
  }
});

test("a key survives the route parameter round trip, with + / and = in it", async () => {
  const { keyFromParam, keyToParam } = await import("../../src/ui/route_param");
  const { testIdentity } = await import("../support/group_fixture");
  const keys = ["ab+/cd+/ef+/gh+/ij+/kl+/mn+/op+/qr+/st+/uvw=", "+++/", ...Array.from({ length: 50 }, (_, i) => testIdentity(`k${i}`).pubkey)];
  assert.ok(keys.some((k) => /[+/=]/.test(k)));
  for (const key of keys) {
    const param = keyToParam(key);
    assert.match(param, /^[A-Za-z0-9_-]*$/, "URL-safe");
    assert.equal(keyFromParam(param), key);
    assert.equal(keyFromParam(encodeURIComponent(param)), key, "unchanged by URL encoding");
  }
});

test("the Person name field cannot be edited while Save is pending, so the saved name's sync never replaces typing (row 673)", async () => {
  // The race lives in the Person screen (React state and an effect), which Core does not render; this pins the
  // field's rule the screen runs through useReducer.
  const { petnameField } = await import("../../src/ui/people_view");
  let field = petnameField({ draft: "", pending: false }, { type: "synced", petname: null });
  field = petnameField(field, { type: "type", text: "Ada" });
  field = petnameField(field, { type: "save_started" });
  assert.equal(field.pending, true);
  // Typed while the write is pending: not taken, so the sync below cannot discard it.
  field = petnameField(field, { type: "type", text: "Ada Lovelace" });
  assert.equal(field.draft, "Ada");
  field = petnameField(field, { type: "synced", petname: "Ada" });
  field = petnameField(field, { type: "save_finished", saved: "Ada" });
  assert.deepEqual(field, { draft: "Ada", pending: false });
  // Once the write settles, typing is taken again; a failed write keeps the text typed before it.
  field = petnameField(field, { type: "type", text: "Ada L" });
  assert.equal(field.draft, "Ada L");
  field = petnameField(petnameField(field, { type: "save_started" }), { type: "save_finished", saved: undefined });
  assert.deepEqual(field, { draft: "Ada L", pending: false });
});
