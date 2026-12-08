import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSeedArgs, seedGroup } from "../support/demo_seed_group_run.mjs";

// Row 700 (demo scaffolding; Core evidence, on demand: `npm run test:seed-group`, not part of test:core or CI): the seed script's own main function, run with nine members against a
// real local BEAM relay. The reference is each remaining member's own session view, compared with the others' and with
// an observer's own judgment of the relay log: the same ordered messages with the same text, edit, removal and standing,
// and the same roster. The removed member's post attempt is refused by its session for no_capability, holds no new op on
// its phone and puts none on the relay, so no view holds it. Nothing is claimed about what the Thread judge would do
// with a post signed outside the session.

test("nine seeded members converge on one view, and the removed member's post is refused by its session", { timeout: 600_000 }, async () => {
  const size = 9;
  const report = await seedGroup(parseSeedArgs(["--members", String(size), "--seed", "core-test"]), () => undefined);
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
  assert.deepEqual(report.removedAttempt, { ok: false, reason: "no_capability" }, "the session refuses to sign the removed member's post");
  assert.equal(report.removedHeld.after, report.removedHeld.before, "the removed phone holds no new thread op");
  assert.equal(report.removedOnRelay.after, report.removedOnRelay.before, "no new op by the removed member reached the relay");
  assert.equal(first!.order.length, size + 3, "a first post each and three second posts, and no post by the removed member afterwards");
});
