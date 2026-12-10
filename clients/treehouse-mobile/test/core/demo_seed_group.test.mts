import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { activityRoles, assertSeedReport, awaitAdmissionOnRelay, boundedLineReader, InputLineTooLong, parseSeedArgs, postingPlan, SeedAborted, SeedArgumentError, SeedRefusal, seedGroup, SeedTimeout, viewsDisagree } from "../support/demo_seed_group_run.mjs";
import type { ConvergenceOracle, MemberView, SeedReport, SharedMessage } from "../support/demo_seed_group_run.mjs";
import { pubkeyFingerprint } from "../../src/session/key_check";

// Row 700 (demo scaffolding; Core evidence): the seed script's own main function, run with four members (the admin plus three, one of them removed) against a
// real local BEAM relay. The reference is each remaining member's own session view, compared with the others' and with
// an observer's own judgment of the relay log: the same ordered messages with the same text, edit, removal and standing,
// and the same roster. The removed member's post attempt is refused by its session for removed (row 638's removed phase), holds no new op on
// its phone and puts none on the relay, so no view holds it. Nothing is claimed about what the Thread judge would do
// with a post signed outside the session.

test("four seeded members converge on one view, and the removed member's post is refused by its session", { timeout: 300_000 }, async (t) => {
  assertSeedReport(await seedGroup(parseSeedArgs(["--members", "4", "--seed", "core-test"]), () => undefined, t.signal), 4, "core-test");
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
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["b", "a"], judgedPosts, judgedAuthors: { "1": "a", "2": "a", "3": "a" } };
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
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["a", "b"], judgedPosts: [{ id: "1", author: "a", text: "t1" }], judgedAuthors: { "1": "a" } };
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
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["a", "b"], judgedPosts: [{ id: "1", author: "b", text: "t1" }], judgedAuthors: { "1": "b" } };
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

test("a deleted post that every member credits to the wrong author does not count as converged", () => {
  // Post 2 was deleted: its placeholder is not among the judged live posts, so only the judged authors catch it.
  const settled = [message("1"), message("2", { author: "b", text: "", removed: "by_author" })];
  const oracle: ConvergenceOracle = { expectedRoster: ["a", "b"], judgedRoster: ["a", "b"], judgedPosts: [{ id: "1", author: "a", text: "t1" }], judgedAuthors: { "1": "a", "2": "b" } };
  assert.equal(viewsDisagree([view("a", settled), view("b", settled)], oracle), null);
  const misattributed = [settled[0]!, { ...settled[1]!, author: "a" }];
  assert.deepEqual(viewsDisagree([view("a", misattributed), view("b", misattributed)], oracle), { kind: "observer_differs" });
  // A placeholder for a post the observer never judged is refused too.
  assert.deepEqual(viewsDisagree([view("a", settled), view("b", settled)], { ...oracle, judgedAuthors: { "1": "a" } }), { kind: "observer_differs" });
});

test("every allowed group size posts a first post per member and three second posts, by the planned members", () => {
  for (let size = 3; size <= 15; size++) {
    const plan = postingPlan(size, "s");
    assert.deepEqual(plan.filter((p) => p.round === 1).map((p) => p.who), Array.from({ length: size }, (_, i) => i), String(size));
    assert.deepEqual(plan.filter((p) => p.round === 2).map((p) => p.who), [0, 1, 2], String(size));
    assert.equal(new Set(plan.map((p) => p.text)).size, plan.length, `${size}: every planned text differs`);
  }
});

/** A report for `size` members exactly as the activity script plans it, for checking assertSeedReport itself. */
function plannedReport(size: number, seed: string): SeedReport {
  const keys = Array.from({ length: size }, (_, i) => Buffer.alloc(32, i + 1).toString("base64"));
  const { editor, deleter, removed } = activityRoles(size);
  const messages = postingPlan(size, seed).map((p, n): SharedMessage => {
    const edited = p.round === 1 && p.who === editor;
    const deleted = p.round === 1 && p.who === deleter;
    return { root: `r${n}`, latest: edited ? `e${n}` : `r${n}`, author: keys[p.who]!, text: deleted ? "" : edited ? `${p.text} (edited)` : p.text, edited, removed: deleted ? "by_author" : null, standing: "honored" };
  });
  const current = keys.filter((_, i) => i !== removed);
  const views = current.map((k): MemberView => ({ name: k, pubkey: k, order: messages.map((m) => m.root), messages, roster: [...current].sort(), edits: 1, deletions: 1, unread: 0 }));
  return {
    seeded: size,
    members: size - 1,
    removed: 1,
    threads: 1,
    postsVisible: messages.length - 1,
    edits: 1,
    deletions: 1,
    quarantined: [],
    opsSpace: 0,
    opsThread: 0,
    removedAttempt: { ok: false, reason: "removed" },
    removedOnRelay: { before: 1, after: 1 },
    removedHeld: { before: 1, after: 1 },
    wallMs: 0,
    judgeMs: 0,
    judgedReplica: "thread",
    judgeSpaceMs: 0,
    judgeThreadMs: 0,
    views,
    legend: keys.map((k, i) => ({ pubkey: k, keyCheck: pubkeyFingerprint(k), name: `m${i}`, removed: i === removed })),
    adminUnread: 0,
  };
}

/** Applies `change` to every view's messages (so the members still agree with each other). */
function everyView(report: SeedReport, change: (messages: SharedMessage[]) => SharedMessage[]): SeedReport {
  return { ...report, views: report.views.map((v) => ({ ...v, messages: change(v.messages.map((m) => ({ ...m }))) })) };
}

test("the seed report check refuses posts by the wrong members, even when every view agrees", () => {
  for (const size of [4, 9]) {
    const report = plannedReport(size, "core-test");
    assertSeedReport(report, size, "core-test");
    const keys = report.legend.map((e) => e.pubkey);
    // The admin carries the fourth member's first post.
    const fourth = report.views[0]!.messages.findIndex((m) => m.author === keys[3]);
    assert.throws(() => assertSeedReport(everyView(report, (ms) => ms.map((m, n) => (n === fourth ? { ...m, author: keys[0]! } : m))), size, "core-test"), assert.AssertionError, `${size}: admin posts for the fourth`);
    // The deleted post is credited to the second member instead of the third.
    assert.throws(() => assertSeedReport(everyView(report, (ms) => ms.map((m) => (m.removed ? { ...m, author: keys[1]! } : m))), size, "core-test"), assert.AssertionError, `${size}: deleted post misattributed`);
    // A second post by the fourth member in place of the third member's (the old second-post loop at a small size).
    const thirdSecond = report.views[0]!.messages.findLastIndex((m) => m.author === keys[2]);
    assert.throws(() => assertSeedReport(everyView(report, (ms) => ms.map((m, n) => (n === thirdSecond ? { ...m, author: keys[3]! } : m))), size, "core-test"), assert.AssertionError, `${size}: wrong second poster`);
  }
});

test("an abort stops the seed run at once, with its relay, and leaves no signal handler behind", { timeout: 120_000 }, async () => {
  const handlers = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const controller = new AbortController();
  const started = Date.now();
  // The first progress line is printed once the relay is up; abort there, before any member joins.
  await assert.rejects(seedGroup(parseSeedArgs(["--members", "4", "--seed", "abort"]), () => controller.abort(), controller.signal), SeedAborted);
  assert.ok(Date.now() - started < 60_000, "rejected well inside one join's 240 s deadline");
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], handlers);
  await assert.rejects(seedGroup(parseSeedArgs(["--members", "4"]), () => undefined, AbortSignal.abort()), SeedAborted);
});

test("an abort while a member is joining stops the ceremony in flight instead of waiting out its deadline", { timeout: 120_000 }, async () => {
  const handlers = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  for (const delayMs of [0, 200]) {
    const controller = new AbortController();
    let abortedAt = 0;
    // After the second member's join line the third member's ceremony is running; abort inside it.
    const say = (text: string) => {
      if (text.includes("member 2/4 joined")) setTimeout(() => ((abortedAt = Date.now()), controller.abort()), delayMs);
    };
    await assert.rejects(seedGroup(parseSeedArgs(["--members", "4", "--seed", "abort"]), say, controller.signal), SeedAborted);
    assert.ok(abortedAt > 0, `${delayMs}: the abort fired during a join`);
    assert.ok(Date.now() - abortedAt < 30_000, `${delayMs}: rejected well inside one join's 240 s deadline`);
  }
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], handlers);
});
