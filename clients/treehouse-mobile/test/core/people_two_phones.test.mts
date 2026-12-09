import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { timelineItems } from "../../src/ui/thread_view";
import { message as messageCopy } from "../../src/ui/strings";
import { auditGrantStates, observedGrantStates, observedRosterFacts, PeopleScenario, rosterFacts } from "../support/people_scenario";

// Row 638 (M2.5, Core tier): the member actions over the real local BEAM relay (pilot_node.exs) with phones built
// by the ceremony harness: the admin, and robin and sam admitted through the real ceremony. The reference is the
// observer's own pull of both relay logs, judged by lattice-client's observeTreehouse. The tests run in order on one
// scenario; each depends on the steps before it. Needs `MIX_ENV=test ~/.asdf/shims/mix compile` once.

let s: PeopleScenario;
let earlier: { robin: string; sam: string };
let offline: string[];

before(async () => {
  s = await PeopleScenario.start();
  earlier = await s.bothPost();
  // Robin names sam on robin's phone (device-local).
  const named = await s.session("robin").setPetname(s.sam.id.pubkey, "Sam");
  assert.ok(named.ok);
  offline = await s.samOfflinePosts(2);
}, { timeout: 600_000 });

after(async () => {
  await s?.stop();
});

test(
  "an offline member with unsent posts is removed; on reconnect it is removed, its unsent posts are Not counted with the removal line, and the observer counts none of them",
  { timeout: 600_000 },
  async () => {
    const removed = await s.removeSam();
    assert.equal(removed.revocations.length, 1, "sam's one Thread grant");
    assert.ok(removed.removal !== null);
    const models = await s.samOnline(offline);
    assert.equal(models.status.phase, "removed");
    const thread = models.timelines[s.thread]!;
    const mine = thread.messages.filter((m) => offline.includes(m.id));
    assert.equal(mine.length, 2);
    for (const m of mine) {
      assert.equal(m.standing, "not_counted");
      assert.equal(m.notCountedReason, "revoked_capability");
    }
    const items = timelineItems(thread, () => "You", () => ({ key: "d", label: "Today" }), undefined, models.status.phase);
    for (const id of offline) {
      const item = items.find((i) => i.kind === "message" && i.message.id === id);
      assert.ok(item && item.kind === "message" && item.reasonLine === messageCopy.notCountedRemoved, "the removal line");
    }
    const refused = await s.session("sam").postMessage(s.thread, "after the removal");
    assert.deepEqual(refused, { ok: false, reason: "removed" });
    const seen = await s.observe();
    for (const id of offline) assert.ok(!seen.postsBy(s.sam.id.pubkey).includes(id), "the observer counts none of the offline posts");
    assert.ok(seen.postsBy(s.sam.id.pubkey).includes(earlier.sam), "sam's earlier post still counts");
  },
);

test("after removeMember the observer's members, roles and grant states equal both phones' Roster and AuditView", { timeout: 300_000 }, async () => {
  await s.pullUntil("robin", (m) => !m.roster.members.some((e) => e.pubkey === s.sam.id.pubkey));
  const seen = await s.observe();
  assert.ok(!seen.members.includes(s.sam.id.pubkey));
  const samGrants = [...seen.threadGrants.values()].filter((g) => g.audience === s.sam.id.pubkey);
  assert.ok(samGrants.length >= 1 && samGrants.every((g) => g.refusal === "revoked_capability"), "every grant of sam's is revoked");
  for (const session of [s.admin.session, s.session("robin")]) {
    const m = session.read();
    assert.deepEqual(rosterFacts(m.roster), observedRosterFacts(seen));
    assert.deepEqual(auditGrantStates(m.audit, s.thread, seen.threadGrants.keys()), observedGrantStates(seen.threadGrants));
    assert.deepEqual(auditGrantStates(m.audit, s.space, seen.spaceGrants.keys()), observedGrantStates(seen.spaceGrants));
  }
});

test("the remaining member sees the removed member's earlier counted post under the petname it gave", { timeout: 300_000 }, async () => {
  const m = s.session("robin").read();
  assert.equal(m.petnames[s.sam.id.pubkey], "Sam");
  const thread = m.timelines[s.thread]!;
  const post = thread.messages.find((x) => x.id === earlier.sam)!;
  assert.equal(post.standing, "honored", "counted");
  const nameOf = (key: string) => m.petnames[key] ?? key.slice(0, 10);
  const item = timelineItems(thread, nameOf, () => ({ key: "d", label: "Today" })).find((i) => i.kind === "message" && i.message.id === earlier.sam);
  assert.ok(item && item.kind === "message" && item.authorName === "Sam");
});

test("after changeModerator the observer's Space and Thread moderator equal both phones'; the former moderator's directly authored archive is not counted", { timeout: 300_000 }, async () => {
  const moved = await s.moderatorToRobin();
  assert.equal(moved.transfers.length, 2, "the Thread and the Space");
  const seen = await s.observe();
  assert.equal(seen.spaceModerator, s.robin.id.pubkey);
  assert.equal(seen.threadModerator, s.robin.id.pubkey);
  for (const session of [s.admin.session, s.session("robin")]) {
    const m = session.read();
    assert.equal(m.roster.members.find((e) => e.roles.includes("moderator"))?.pubkey, seen.spaceModerator);
    assert.equal(m.roster.threadModerators[s.thread], seen.threadModerator);
  }
  const signs = s.admin.signs.count;
  assert.deepEqual(await s.admin.session.archiveThread(s.thread), { ok: false, reason: "not_holder" });
  assert.equal(s.admin.signs.count, signs, "nothing signed");
  const direct = await s.directArchiveByFormerModerator();
  const later = await s.observe();
  if (direct.accepted) assert.equal(later.quarantine.get(direct.id), "not_holder", "the relay holds it; the judge does not count it");
  else assert.ok(!later.threadFrames.some((f) => f.id === direct.id), "the relay refused it");
});

test("after transferAdmin the observer's admin equals both phones'; the former admin sees no Invite and issueInvitation refuses not_holder", { timeout: 300_000 }, async () => {
  await s.adminToRobin();
  const seen = await s.observe();
  assert.equal(seen.admin, s.robin.id.pubkey);
  for (const session of [s.admin.session, s.session("robin")])
    assert.equal(session.read().roster.members.find((e) => e.roles.includes("admin"))?.pubkey, seen.admin);
  const before = s.admin.session.read();
  assert.equal(before.abilities.replicas[s.space]?.issue_invitation?.allowed, false, "no Invite");
  const signs = s.admin.signs.count;
  assert.deepEqual(await s.admin.session.issueInvitation(s.env.observer.pubkey, [s.space, s.thread]), { ok: false, reason: "not_holder" });
  assert.equal(s.admin.signs.count, signs);
  assert.deepEqual(s.session("robin").read().abilities.replicas[s.space]?.issue_invitation, { allowed: true });
});
