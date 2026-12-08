import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { activityRoles, awaitAdmissionOnRelay, boundedLineReader, InputLineTooLong, parseSeedArgs, SeedArgumentError, SeedRefusal, seedGroup, SeedTimeout, viewsDisagree } from "../support/demo_seed_group_run.mjs";
import type { ConvergenceOracle, MemberView, SeedReport, SharedMessage } from "../support/demo_seed_group_run.mjs";
import { pubkeyFingerprint } from "../../src/session/key_check";

// Row 700 (demo scaffolding; Core evidence): the seed script's own main function, run with four members (the admin plus three, one of them removed) against a
// real local BEAM relay. The reference is each remaining member's own session view, compared with the others' and with
// an observer's own judgment of the relay log: the same ordered messages with the same text, edit, removal and standing,
// and the same roster. The removed member's post attempt is refused by its session for no_capability, holds no new op on
// its phone and puts none on the relay, so no view holds it. Nothing is claimed about what the Thread judge would do
// with a post signed outside the session.

/** The same assertions as the on-demand nine-member test (test/slow/demo_seed_group_full.test.mts). */
function assertConverged(report: SeedReport, size: number): void {
  assert.equal(report.seeded, size);
  assert.equal(report.members, size - 1, "one member was removed");
  assert.equal(report.removed, 1);
  assert.equal(report.views.length, size - 1, "every remaining member is compared");
  assert.deepEqual(report.quarantined, [], "the judge quarantined nothing");
  const [first, ...rest] = report.views;
  for (const view of rest) {
    assert.deepEqual(view.messages, first!.messages, `${view.name} renders the same messages, text, edits and removals`);
    assert.deepEqual(view.roster, first!.roster, `${view.name} sees the same roster`);
  }
  for (const view of report.views) {
    assert.equal(view.edits, 1, `${view.name} sees one edit`);
    assert.equal(view.deletions, 1, `${view.name} sees one deletion`);
  }
  assert.deepEqual(first!.roster, report.views.map((v) => v.pubkey).sort(), "the roster is exactly the remaining members");
  assert.equal(report.legend.length, size);
  for (const entry of report.legend) assert.equal(entry.keyCheck, pubkeyFingerprint(entry.pubkey));
  assert.deepEqual(report.legend.filter((e) => e.removed).map((e) => e.pubkey), report.legend.map((e) => e.pubkey).filter((k) => !first!.roster.includes(k)), "the legend marks exactly the removed member");
  assert.deepEqual(report.removedAttempt, { ok: false, reason: "no_capability" }, "the session refuses to sign the removed member's post");
  assert.equal(report.removedHeld.after, report.removedHeld.before, "the removed phone holds no new thread op");
  assert.equal(report.removedOnRelay.after, report.removedOnRelay.before, "no new op by the removed member reached the relay");
  assert.equal(first!.order.length, size + 3, "a first post each and three second posts, and no post by the removed member afterwards");
}

test("four seeded members converge on one view, and the removed member's post is refused by its session", { timeout: 120_000 }, async () => {
  assertConverged(await seedGroup(parseSeedArgs(["--members", "4", "--seed", "core-test"]), () => undefined), 4);
});

test("the seed arguments refuse what they cannot honour instead of falling back", () => {
  assert.deepEqual(parseSeedArgs([]), { members: 12, seed: "treehouse", keep: false, joinRequest: null });
  assert.deepEqual(parseSeedArgs(["--members", "9", "--keep", "--join-request", "r", "--seed", "s"]), { members: 9, seed: "s", keep: true, joinRequest: "r" });
  for (const argv of [
    ["--members"],
    ["--members", "--keep"],
    ["--members=9"],
    ["--members", "2"],
    ["--members", "16"],
    ["--members", "9.5"],
    ["--members", "1e1"],
    ["--members", "4", "--members", "5"],
    ["--seed"],
    ["--join-request", "r"],
    ["--keep", "--keep"],
    ["--keep", "--join-request", ""],
    ["--keep", "--join-request", " "],
    ["--verbose"],
  ])
    assert.throws(() => parseSeedArgs(argv), SeedArgumentError, JSON.stringify(argv));
});

test("a direct seedGroup call gets the same member limits before any relay starts", async () => {
  for (const members of [100_000_000, 2, 3.5])
    await assert.rejects(seedGroup({ members, seed: "x", keep: false, joinRequest: null }, () => undefined), SeedArgumentError, String(members));
  await assert.rejects(seedGroup({ members: 4, seed: "x", keep: false, joinRequest: "r" }, () => undefined), SeedArgumentError);
  for (const joinRequest of ["", "  "])
    await assert.rejects(seedGroup({ members: 4, seed: "x", keep: true, joinRequest }, () => undefined), SeedArgumentError, JSON.stringify(joinRequest));
});

const message = (root: string, over: Partial<SharedMessage> = {}): SharedMessage => ({ root, latest: root, author: "a", text: `t${root}`, edited: false, removed: null, standing: "honored", ...over });
const view = (name: string, messages: SharedMessage[], roster = ["a", "b"]): MemberView => ({
  name,
  pubkey: name,
  order: messages.map((m) => m.root),
  messages,
  roster,
  edits: 0,
  deletions: 0,
  unread: 0,
});

test("views with the same post ids but a stale edit or deletion do not count as converged", () => {
  const settled = [message("1", { latest: "1e", text: "new", edited: true }), message("2", { text: "", removed: "by_author" }), message("3")];
  const judgedPosts = [{ id: "1", author: "a", text: "new" }, { id: "3", author: "a", text: "t3" }];
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["b", "a"], judgedPosts };
  assert.equal(viewsDisagree([view("a", settled), view("b", settled)], oracle), null);
  // Before the fix only root ids were compared: each of these views has the same roots as `settled`.
  const staleEdit = [message("1"), settled[1]!, settled[2]!];
  const staleDelete = [settled[0]!, message("2"), settled[2]!];
  assert.deepEqual(viewsDisagree([view("a", settled), view("b", staleEdit)], oracle), { kind: "member_differs", member: "b" });
  assert.deepEqual(viewsDisagree([view("a", settled), view("b", staleDelete)], oracle), { kind: "member_differs", member: "b" });
  // Every member agreeing on a stale thread is still refused: the observer's judgment of the relay log disagrees.
  assert.deepEqual(viewsDisagree([view("a", staleEdit), view("b", staleEdit)], oracle), { kind: "observer_differs" });
});

test("members agreeing on a stale roster do not count as converged", () => {
  const settled = [message("1")];
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["a", "b"], judgedPosts: [{ id: "1", author: "a", text: "t1" }] };
  // Same length, wrong member: the removed key is still listed and a remaining one is missing.
  const swapped = ["a", "removed"];
  assert.deepEqual(viewsDisagree([view("a", settled, swapped), view("b", settled, swapped)], oracle), { kind: "roster_differs" });
  // The removal not yet pulled: every member still lists the removed key.
  const stale = ["a", "b", "removed"];
  assert.deepEqual(viewsDisagree([view("a", settled, stale), view("b", settled, stale)], oracle), { kind: "roster_differs" });
  // The members are right but the observer's judgment of the Space still holds the removed key.
  assert.deepEqual(viewsDisagree([view("a", settled), view("b", settled)], { ...oracle, judgedRoster: stale }), { kind: "observer_differs" });
});

test("members disagreeing about who wrote a post, or all wrong about it, do not count as converged", () => {
  const right = [message("1", { author: "b" })];
  const wrong = [message("1", { author: "a" })];
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["a", "b"], judgedPosts: [{ id: "1", author: "b", text: "t1" }] };
  assert.equal(viewsDisagree([view("a", right), view("b", right)], oracle), null);
  assert.deepEqual(viewsDisagree([view("a", right), view("b", wrong)], oracle), { kind: "member_differs", member: "b" });
  assert.deepEqual(viewsDisagree([view("a", wrong), view("b", wrong)], oracle), { kind: "observer_differs" });
});

test("every allowed group size gets three second posts, an edit and a deletion by distinct members", () => {
  for (let size = 3; size <= 15; size++) {
    const roles = activityRoles(size);
    assert.equal(roles.removed, size - 1, String(size));
    assert.equal(new Set(roles.seconders).size, 3, String(size));
    for (const i of [roles.editor, roles.deleter, ...roles.seconders]) assert.ok(i >= 0 && i < size, String(size));
    assert.notEqual(roles.editor, roles.deleter, String(size));
    assert.ok(roles.editor !== roles.removed && roles.deleter !== roles.removed, String(size));
  }
});

test("--keep waits for the admit and grants on the relay before saying admitted", async () => {
  let calls = 0;
  const later = { waitAdmissionOnRelay: async () => ({ ok: true as const, value: ++calls >= 3 }) };
  await awaitAdmissionOnRelay(later, "k", { pauseMs: 1 });
  assert.equal(calls, 3, "it kept syncing until the relay held the admission");
  const never = { waitAdmissionOnRelay: async () => ({ ok: true as const, value: false }) };
  await assert.rejects(awaitAdmissionOnRelay(never, "k", { tries: 3, pauseMs: 1 }), SeedTimeout);
  const refused = { waitAdmissionOnRelay: async () => ({ ok: false as const, reason: "quarantined" as const }) };
  await assert.rejects(awaitAdmissionOnRelay(refused, "k", { pauseMs: 1 }), (error: unknown) => error instanceof SeedRefusal && error.reason === "quarantined");
});

test("the acceptance prompt refuses an over-long line before buffering all of it", async () => {
  const input = new PassThrough();
  const next = boundedLineReader(input, 16);
  input.write("short\r\nsecond line\n");
  assert.equal(await next(), "short");
  assert.equal(await next(), "second line");
  const pending = next();
  input.write("A".repeat(10));
  input.write("A".repeat(10));
  await assert.rejects(pending, (error: unknown) => error instanceof InputLineTooLong && error.max === 16);
  input.destroy();
});
