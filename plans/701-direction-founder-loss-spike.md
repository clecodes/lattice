# Plan 701 (direction, design spike): Can the app show a group surviving the loss of its admin?

> **Executor instructions**: This is a design spike. Its output is a written answer with evidence
> and, at most, a throwaway prototype under `test/support/`. Do not change product code or user-facing
> copy. Follow the steps in order and stop at the STOP conditions. Report your final status to whoever
> dispatched you; edit the `plans/README.md` row only if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/treehouse-mobile/src/ui/strings.ts clients/treehouse-mobile/src/session/projections/abilities.ts clients/treehouse-mobile/src/demo/start_group_frames.ts apps/lattice_core/lib/lattice/authority`
> If anything changed, re-read the cited lines.

## Status

- **Priority**: P2
- **Effort**: M (spike only; a build would be L)
- **Risk**: LOW for the spike. Any later build touches authority-adjacent code and needs two reviews.
- **Depends on**: none. Plan 700's group has one admin and no witnesses, so this spike builds its own witnessed fixture in step 4; 700's relay and roster scaffolding may be reused if present
- **Category**: direction
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The product is pitched as an "antifragile" group chat. Of the properties behind that word, an
observer of the app can watch exactly one today: a relay losing its copy and a member reseeding it.
The app's own Safety card states the opposite for the admin: "If the admin's phone is lost, the
group does not survive that today." Meanwhile the engine has had witnessed beacons and leased
grants, the mechanism for a founder-loss clock, done at the Core tier since plan 179. Nobody has
checked whether the gap between engine and app is a few calls or a redesign. This spike answers
that, so the maintainer can decide whether founder loss becomes the second visible beat or stays an
honest non-claim.

## Current state

- `clients/treehouse-mobile/src/ui/strings.ts:210-211`:

```ts
  adminLost:
    "If the admin's phone is lost, the group does not survive that today. Handing admin to someone else beforehand is the only handoff.",
```

- `clients/treehouse-mobile/src/session/projections/abilities.ts:74`: the app judges abilities with
  `{ visibleOps, verdicts, validBeacons: [] }`. (Corrected 2026-12-08 by the spike: lapse is still applied in `view.live` through `treehouseDelegationStates`; the empty `validBeacons` feeds only the archived-thread policy probe.)
- `clients/treehouse-mobile/src/demo/start_group_frames.ts:18-22`: a group started in the app is
  one person; the comment says "a one-person group has no nominee or witnesses for
  prepareTreehouseBoundedThreadCreation", so its Thread is rooted by a fresh one-shot key "with no
  continuation pin".
- `grep -rn 'witness' clients/treehouse-mobile/src` finds only that comment: the app has no witness,
  beacon or succession code.
- Engine facts (Elixir, `apps/lattice_core`): `Lattice.Sim.beacon/3` authors a root-signed
  `{:beacon, epoch}` logical tick; `grant/4` and `transfer/5` take `expires_epoch:` for a leased
  delegation; a lapsed lease quarantines with `:lease_expired`; invalid beacons quarantine as
  `:unauthorized_beacon` or `:stale_beacon`. Certificates live in
  `apps/lattice_core/lib/lattice/authority/` (`beacon_certificate.ex`, `succession_certificate.ex`,
  `continuation_certificate.ex`, `succession_witness_artifact.ex`).
  The TypeScript twin is in `clients/lattice-client/src/authority.ts` and `continuation.ts`.
- Constraints the answer must respect:
  - `after: {:dormant_ticks, n}` succession is not dormancy detection: the tick is asserted by the
    author and untrusted (ADR 0004, `docs/research/succession_tick_provenance.md`). Do not design on it.
  - Plan 177 (`plans/177-group-first-antifragile-reaim.md`) defines the loss gates AF-1 (relay),
    AF-2 (founder) and AF-3 (member device), and says witnesses are a creation-time decision with no
    later repair. Read its AF-2 section and its qualifier on unleased founder grants.
  - `docs/treehouse-mobile/05-capability-matrix.md` lists "Admin phone loss: AF-2 fails today, out of scope".
  - No key rotation, recovery or end-to-end encryption exists, and none may be assumed.
  - Evidence tiers: Core (Node, ExUnit) and Simulator only. No physical device.
  - User-facing copy must never claim more than the evidence tier that ran.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
MIX=~/.asdf/shims/mix
```

| Purpose | Command | Expected |
|---|---|---|
| Engine tests on leases and beacons | `$MIX test apps/lattice_core/test/lattice2/delegation_lease_test.exs` | all pass |
| Find the founder-loss tests | `grep -rln 'beacon' apps/lattice_core/test/lattice2 apps/lattice_core/test/treehouse` | a list to read |
| TS continuation tests | `cd clients/lattice-client && npm run continuation:codec && npm run continuation:authoring` | exit 0 |
| Witnessed-group authoring examples | `cd clients/lattice-client && npx tsx test/treehouse_bounded.ts && npm run continuation:authoring` (read those two test files for how a group with nominee, witnesses and a continuation pin is built) | exit 0 |
| Mobile progress rule (only if step 4 adds a file) | `scripts/check_treehouse_mobile_progress.sh` | exit 0 |

## Scope

**In scope**: `docs/research/founder_loss_in_app.md` (create); optionally a prototype
`clients/treehouse-mobile/test/support/founder_loss_probe.mts` that runs in Node against the local relay,
with `docs/treehouse-mobile/PROGRESS.md` (one log line, required by `clients/treehouse-mobile/AGENTS.md`
for any commit under that package, checked by `scripts/check_treehouse_mobile_progress.sh`).

**Out of scope**: everything under `clients/treehouse-mobile/src`, `apps/lattice_core/lib`,
`clients/lattice-client/src`; the Safety card string; any roadmap or plan-177 edit.

## Git workflow

- Branch `claude/701-founder-loss-spike` from `origin/main`. Commit style: `docs(research): ...`.
- Do not push or open a PR unless told.

## Steps

### Step 1: State precisely what the engine can do today

From the engine tests and plan 179's file in `plans/`, write down the exact sequence of ops by
which a group whose admin stops acting ends up with a new admin: who must sign what, how many
witnesses, what each replica must have seen, and which quarantine reasons appear along the way.
Mark each fact with the test that proves it.

**Verify**: every claim in the section cites a test file and test name that you ran green.

### Step 2: Find what the TypeScript client can and cannot author

For each op in step 1, find the authoring and judging function in `clients/lattice-client/src`, or
record that none exists. Note which need the identity key, which need a Thread key, and which need
a key the app does not hold.

**Verify**: a table of op, BEAM function, TS authoring function (or "missing"), TS judging function.

### Step 3: Decide where the app would have to change

Answer in writing: (a) Can a group be created in the app with witnesses and a leased admin grant,
given that Start a group makes a one-person group? If not, what is the smallest creation flow that
could (for example, promotion at the moment the third member joins) and is that allowed by plan 177's
"creation-time decision" rule? (b) Who authors beacons, and what happens to the group if nobody
does? (c) What would a member see, screen by screen, between the admin's last action and the new
admin's first? (d) What does a hostile relay or a hostile witness gain? (e) What would the Safety
card be allowed to say afterwards, at the Core tier and at the Simulator tier?

**Verify**: the document has those five lettered answers, each with a cited constraint.

### Step 4 (optional): Prototype in Node

If the probe is committed, the same commit adds the `PROGRESS.md` line and passes
`scripts/check_treehouse_mobile_progress.sh`. If steps 1 to 3 found no blocker, write `founder_loss_probe.mts`. No fixture builder under `test/support` creates witnesses or a
continuation pin (`grep -rln witness clients/treehouse-mobile/test` finds nothing), so the probe builds
its own witnessed five-member group from the lattice-client authoring functions the engine tests use
(`prepareTreehouseBoundedSpaceCreation` followed by `authorTreehouseContinuationPin`, both in
`clients/lattice-client/src/treehouse_bounded.ts`; the question is the Space's `admin` role, so do
not build it on `prepareTreehouseBoundedThreadCreation`, which covers a Thread's `moderator`). Those two helpers alone do not make witnessed beacons
valid: the Space helper writes an empty policy map and the pin adds only `__continuation__`. The
working founder-loss fixture in
`apps/lattice_core/test/treehouse/continuation_product_integration_test.exs` puts both
`__continuation__` and `__beacon__` in the root-signed pin. Read it and author the same combined
pin. The fixture also transfers `admin` to a holder with a lease (`expires_epoch`) before it
deletes the founder's state, and it accepts the nominee's continuation at epoch 1 while that lease
runs to epoch 6: the judge checks the continuation's own expiry bound and the current predecessor
by op id, not whether the predecessor's lease has lapsed. Author the same leased transfer and sync
it; whether an unleased transfer could hand off is untested, so do not state that it cannot. Record
in the research document's threat analysis that witnesses can authorize a continuation before the
predecessor's lease expires, and that this changes the holder at once: the fixture refuses the
predecessor's later command as `:not_holder` (it does not test a concurrent command).
Record the early continuation and the holder change; do not claim both admins keep authority. Without the beacon policy every post-loss beacon is refused as `unauthorized_beacon` and the
lease never advances. If no TypeScript helper can author that combined pin, that is itself a
finding for the research document: STOP the prototype step and record it. On that group, as a required step before any witnessed beacon advances, delete the founder's realm, log and capability state as the fixture does (`:64-69`); then, once the leased transfer has synced, delete the leased holder's realm, log and capability state too. The holder is the current admin, and the fixture keeps it alive (it authors a later command), so deleting only the founder shows witness replacement with the admin still present, not admin loss; this step goes beyond the fixture, and a handoff that fails without the holder is a finding to record. The verify condition below counts only after both deletions. Then advance witnessed beacons, have the witnesses and the nominee
complete the handoff, and print each member's judged roster before and after.

**Verify**: the probe exits 0 and every remaining member's view names the same new admin; or the
probe fails at a named step, which you record as the blocker.

### Step 5: Recommend

End the document with one of: "build it" (with a slice list and the reviews each slice needs),
"build the creation-time half only", or "keep the non-claim" (with the reason). Stop there.

## Done criteria

- [ ] `docs/research/founder_loss_in_app.md` exists with sections for steps 1, 2, 3 and 5
- [ ] Every engine claim in it cites a passing test
- [ ] No file under `src/` or `lib/` changed (`git status --short`)
- [ ] The Safety card string is unchanged (`git diff -- clients/treehouse-mobile/src/ui/strings.ts` is empty)

## STOP conditions

- The only route to a working handoff relies on `dormant_ticks` succession.
- The design needs key rotation, recovery, or a key held by the relay.
- Step 1 cannot be backed by passing tests (the Core claim for plan 179 does not hold as described): report exactly which statement failed.

## Maintenance notes

- If the answer is "keep the non-claim", this plan does not edit the ledger (roadmap and ledger edits are out of scope): put the proposed rejected-list line, with a date, in your report for the ledger maintainer so the question is not re-audited.
- Related and separate: the relay-loss beat reseeds a relay at the same address; plan 177's AF-1 asks for a new relay on a different path, and no screen lets a group move to a new relay address. That is its own design question.
