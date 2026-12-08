import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSeedArgs, seedGroup } from "../support/demo_seed_group_run.mjs";

// Row 700 (demo scaffolding; Core evidence): the seed script's own main function, run with four members (the admin plus three, one of them removed) against a
// real local BEAM relay. The reference is each remaining member's own session view, compared with the others':
// the same ordered messages and the same roster. The removed member's post attempt is refused by its session, so
// no view holds it. Nothing is claimed about what the Thread judge would do with a post signed outside the session.

test("four seeded members converge on one view, and the removed member's post is refused by its session", { timeout: 120_000 }, async () => {
  const report = await seedGroup(parseSeedArgs(["--members", "4", "--seed", "core-test"]), () => undefined);
  assert.equal(report.seeded, 4);
  assert.equal(report.members, 3, "one member was removed");
  assert.equal(report.removed, 1);
  assert.equal(report.views.length, 3, "every remaining member is compared");
  const [first, ...rest] = report.views;
  for (const view of rest) {
    assert.deepEqual(view.order, first!.order, `${view.name} sees the same ordered messages`);
    assert.deepEqual(view.roster, first!.roster, `${view.name} sees the same roster`);
  }
  assert.equal(first!.roster.length, 3);
  assert.equal(report.removedAttempt.ok, false, "the session refuses to sign the removed member's post");
  assert.equal(first!.order.length, 4 + 3, "four first posts and three second posts, and no post by the removed member afterwards");
  assert.equal(report.edits, 1);
  assert.equal(report.deletions, 1);
});
