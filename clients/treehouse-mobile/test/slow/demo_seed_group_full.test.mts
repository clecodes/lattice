import { test } from "node:test";
import { assertSeedReport, parseSeedArgs, seedGroup } from "../support/demo_seed_group_run.mjs";

// Row 700 (demo scaffolding; Core evidence, on demand: `npm run test:seed-group`, not part of test:core or CI): the seed script's own main function, run with nine members against a
// real local BEAM relay. The reference is each remaining member's own session view, compared with the others' and with
// an observer's own judgment of the relay log: the same ordered messages with the same text, edit, removal and standing,
// and the same roster. The removed member's post attempt is refused by its session for removed (row 638's removed phase), holds no new op on
// its phone and puts none on the relay, so no view holds it. Nothing is claimed about what the Thread judge would do
// with a post signed outside the session.

test("nine seeded members converge on one view, and the removed member's post is refused by its session", { timeout: 600_000 }, async (t) => {
  assertSeedReport(await seedGroup(parseSeedArgs(["--members", "9", "--seed", "core-test"]), () => undefined, t.signal), 9, "core-test");
});
