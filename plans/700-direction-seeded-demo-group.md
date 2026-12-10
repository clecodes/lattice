# Plan 700 (direction): A script that seeds a 9 to 15 person Treehouse group on a local relay

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/treehouse-mobile/test/support clients/treehouse-mobile/package.json clients/treehouse-mobile/src/session/ceremony`
> If anything changed, re-read the harness files named below before starting.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (test-support code only)
- **Depends on**: none (plan 699's guide gains a section when this lands; plan 701 does not need it)
- **Category**: direction
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The product is described as a group chat for 9 to 15 people (`plans/177-group-first-antifragile-reaim.md`),
but nothing in the tree ever exercises more than two or three participants, and a person evaluating
it with one simulator sees an empty group. The repository already has a Node admin and a Node
joiner that run the real invitation ceremony against a local relay. A script that loops them can
give a lone evaluator a populated group: a roster, unread counts, an edited post, a deleted post, a
removed member, all produced by the real ceremony and command code. It also gives the project its
first evidence at the group size it is designed for, at the Core tier.

## Current state

All paths are under `clients/treehouse-mobile/`.

- `test/support/ceremony_admin.mts`: a Node admin. Its header (`:15-22`) says: run
  `npm run ceremony:admin`, paste the join request, later the acceptance; it prints the offer and
  each post by the joiner "pulled over an observer's own connection and judged by lattice-client";
  it needs the BEAM test build (`MIX_ENV=test ~/.asdf/shims/mix compile`) and "Stops its own relay
  on exit".
- `test/support/loopback_demo_server.mts` (`npm run ceremony:relay`): a local relay for the demo path.
- `test/support/demo_own_key_run.mts`, `demo_start_group_run.mts`, `demo_relay_loss_run.mts`:
  scripted runs through the session API (`npm run demo:own-key`, `demo:start-group`, `demo:relay-loss`).
  Read all three; they show how to open a session with a Node key custody, run saga steps, post and sync.
- `src/session/ceremony/admin_saga.ts` and `joiner_saga.ts`: the real ceremony state machines. The
  admin saga serialises its steps; the joiner saga is step-at-a-time.
- Limits that shape the script: an invitation offer names at most 16 routes and 16 threads
  (`src/session/route_validators.ts:8`; the offer decoder in `clients/lattice-client/src/treehouse_enrollment.ts`);
  a replica holds up to 4,000 ops before rollover; messages are text only, at most 4,000 characters.
- The app shows demo scaffolding with explicit labels (the demo bar). Seeded members must be
  labelled as scripted, in the same spirit.
- Rules: every commit under this package adds a line to `docs/treehouse-mobile/PROGRESS.md`
  (`scripts/check_treehouse_mobile_progress.sh`). Nothing may reach the public relay
  (`lattice-demo-wss.fly.dev`); local loopback only. Tests exercise behaviour and never read source
  files as text. Read `clients/treehouse-mobile/AGENTS.md` first.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
```

| Purpose | Command | Expected |
|---|---|---|
| Prerequisites | `MIX_ENV=test ~/.asdf/shims/mix compile && npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-mobile ci` | exit 0 |
| Existing scripted run | `cd clients/treehouse-mobile && npm run demo:start-group` | exits 0 and prints its summary |
| Typecheck | `cd clients/treehouse-mobile && npm run typecheck` | exit 0 |
| Core suite | `cd clients/treehouse-mobile && npm run test:core` | all pass |
| New script | `cd clients/treehouse-mobile && npm run demo:seed-group -- --members 12` | exits 0, prints the summary described in step 3 |

## Scope

**In scope**: `test/support/demo_seed_group_run.mts` (create); `package.json` (two scripts,
`demo:seed-group` and `test:seed-group`); one Core test `test/core/demo_seed_group.test.mts` and one
on-demand test `test/slow/demo_seed_group_full.test.mts` (see step 4);
`docs/treehouse-mobile/PROGRESS.md` (the log line).

**Out of scope**: anything under `src/` (if the sagas need a change to be driven N times, STOP),
the public relay, the browser starter, simulator automation.

## Git workflow

- Branch `claude/700-seeded-demo-group` from `origin/main`. Commit style: `test(treehouse-mobile): ...`, each commit with its `PROGRESS.md` line.
- Do not push or open a PR unless told.

## Steps

### Step 1: Read the three existing scripted runs and run one

**Verify**: `npm run demo:start-group` exits 0 on your machine.

### Step 2: Seed members

Write `demo_seed_group_run.mts`. Arguments: `--members N` (default 12, allowed 3 to 15),
`--seed <text>` (deterministic petnames and message text; keys still come from the platform's
secure random source), `--keep` (leave the relay and the admin's ceremony side running and print how the mobile app on a
Simulator can join it through the ceremony; the browser starter has no join flow, so do not
mention it; without it the script stops its relay on exit). It starts the local relay as the existing
runs do, creates the group with one admin, then for each further member runs the joiner and admin
sagas through all three hand-offs (join request, offer, acceptance), exactly as the app would.
Petnames carry a visible "(scripted)" suffix.

**Verify**: with `--members 12` the script reports 12 members and the admin's roster projection
lists 12.

### Step 3: Play a short activity script and print a summary

After seeding: every member posts once; three members post a second time; one member edits a post;
one deletes a post; the admin removes one member; the removed member's session syncs until its local status is
`removed` (the session refuses to sign only after it has received the removal, as
`m1_close.test.mts` does); only then the removed member attempts a post through the mobile session. Assert that the session refuses to sign it
(`test/core/m1_close.test.mts:54` shows a removed key gets no composer and signs nothing) and print
"refused by the session". Non-claim: the Thread grant can still be live after the Space removal, so a
post signed some other way (outside the session) could be honored by the Thread judge; this script does
not claim the judge rejects it and does not require a quarantined op. Sync all. Then print, from the admin's judged view: member count,
thread count, posts visible, edits, deletions, quarantined ops with reasons (zero is allowed), total ops in each
replica, and wall time for the whole run and for the final full judge of the largest replica. If that final
judge takes more than 10 seconds in Node, this is not a STOP: keep the post counts above, print the
number, and put it in the report and the `PROGRESS.md` line (it bears on ledger row 657).

**Verify**: the summary shows 11 current members, 1 removed, at least 14 visible posts, 1 edit,
1 deletion, and the removed member's post attempt shown as refused by the session (no quarantined op is required, and nothing is claimed about the Thread judge).

### Step 4: Two tests that it converges (revised 2026-12-08 after the first run)

The first run of this plan measured a nine-member test at 136 seconds on a busy machine, most of it
member joins (the first join took about 2 seconds, the eighth about 26). That is too slow for the
Core suite, so the convergence check is split in two. Both call the script's exported main function
against the local relay and assert the same things: every remaining member's judged view of the
thread is identical (same ordered post ids, same roster), and the removed member's post attempt is
refused by the session (so no member's view contains it). Neither test makes a claim about what the
Thread judge would do with a post signed outside the session.

- `test/core/demo_seed_group.test.mts` runs with `--members 4` (the admin plus three, one of them
  removed). It is part of `npm run test:core` and keeps the script from rotting.
- `test/slow/demo_seed_group_full.test.mts` runs with `--members 9`. It is not matched by the
  `test:core` glob. Add one `package.json` script, `test:seed-group`, that runs only this file, and
  give the test an explicit timeout of 600 seconds. This is the test that backs the 9 to 15 person
  statement; say in `PROGRESS.md` that it runs on demand and not in CI.

**Verify**: `npm run typecheck && npm run test:core` pass and the four-member test takes under 60
seconds (if it does not, STOP and report the time). `npm run test:seed-group` passes; report its run
time and the machine's load average, and do not treat a slow run as a failure.

## Done criteria

- [ ] `npm run demo:seed-group -- --members 12` exits 0 and prints the summary
- [ ] `demo_seed_group.test.mts` passes inside `npm run test:core`
- [ ] `grep -rn 'lattice-demo-wss' clients/treehouse-mobile/test/support/demo_seed_group_run.mts` prints nothing
- [ ] `docs/treehouse-mobile/PROGRESS.md` has the log line, stating tier "Core" and the measured times
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- Driving the sagas for N members needs a change under `src/` (for example the admin saga cannot hold more than one invitation in progress): report the limit you hit, with the line; that is a product finding.
- The invitation offer size or the route limit stops the group before 9 members.

## Maintenance notes

- This is Core-tier evidence at group size. It says nothing about a phone's performance with 12 members; that needs a Simulator pass using `--keep`.
- The summary's quarantine reasons are a cheap regression signal: if they change, a judge rule changed.
- This group is created with one admin and no witnesses. Plan 701's spike builds its own witnessed fixture (witnesses are a creation-time decision); it does not need this script, only reuses its relay and roster scaffolding if convenient. Adding witnesses here is deliberately out of scope: no builder under `test/support` creates them today.
