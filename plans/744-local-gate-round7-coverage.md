# Plan 744: Local CI gate covers the four newer client packages

> **Executor instructions**: This plan is executed together with
> [plan 164](164-local-ci-parity-gate.md), in the same branch and PR: read plan 164 first, follow
> its steps, and apply the changes below where they differ. Run every verification command. If a
> STOP condition in plan 164 occurs, stop and report. When done, update rows 164 and 744 in
> `plans/README.md`.
>
> **Drift check (replaces plan 164's)**: plans 164 and 744 run last in Round 7, after rows 685 and
> 692 changed `.github/workflows/flagship.yml` (685 adds the `browser_starter` job, 692 adds an
> `export:fence` step to `treehouse_mobile`). That drift is expected and is not a STOP condition.
> Before step 1, re-read the live `unit`, `treehouse_mobile` and `browser_starter` jobs and use
> their current steps in place of plan 164's "Current state" excerpts and of the `flagship.yml`
> line numbers cited here (written at `f22b3a17`). STOP only if the `unit` job no longer exists or
> no longer runs the Elixir suite.

## Why this is a separate file

Plan 164 predates the 400-line cap and four client packages. This Round 7 addition was first
appended to plan 164 and moved here on 2026-12-07 so the older file does not grow.

## What changes

This plan overrides the "`unit` only" wording in plan 164 (its out-of-scope line, its required header
comment and its checker step 2). The header must say the script mirrors the `unit` job plus two named
product stages (`treehouse_mobile` and the browser starter) and still does not run `verify` or
`packaged_macos`; the parity checker reads the `unit` job and those two jobs, no others. For the two
product jobs the checker does not use step 2's three command patterns: it compares every `run:` step
against an explicit list (the commands the script runs, named setup steps such as `npm ci`, and the
one allowed exclusion, the Docker image build), so any other command fails the check. Done
criterion: adding an unlisted `run:` step to the browser job makes the checker exit non-zero
(demonstrated and reverted).

The command this plan builds (`scripts/verify_all.sh`) must also cover four client packages that plan
164's table does not list. Two of them, `clients/lattice-shell-kit` and
`clients/lattice-mobile-core`, are checked inside the `unit` job (`flagship.yml:287-298`), so add
their commands to the `unit` mirror and do not run them a second time. The other two,
`clients/treehouse-mobile` (job `treehouse_mobile`) and the browser starter, run outside `unit` and
belong in a second stage after the mirror. The parity checker must fail when the workflow runs one of
the four and the script does not (match each by its `working-directory:` or `npm --prefix` text in the
workflow). Plan 685 adds the `browser_starter` job; if it has not landed, cover that package from the
commands below and note it.

| Package | Local commands (each after its own `npm ci`) | Notes |
|---|---|---|
| `clients/lattice-shell-kit` | `npm run typecheck && npm run check` | `check` is the boundary script (`node scripts/boundary.mjs`); CI runs both (`flagship.yml:299`); the package has no test script |
| `clients/lattice-mobile-core` | `npm run build && npm test` (CI runs `npm run build`, `flagship.yml:287-291`; mirror that, not `typecheck`) | its `tsconfig.json` includes only `src`, so test files are not typechecked (row 706) |
| `clients/treehouse-mobile` | `npm run typecheck && npm run test:core`, plus `npm run export:fence` if plan 692 has landed (it adds that step to the `treehouse_mobile` job; this plan runs after 692, so mirror it or the checker fails) | needs `MIX_ENV=test mix compile` and a fresh `clients/lattice-client` build first, or Core reports "missing BEAM test build" |
| `clients/lattice-browser-starter` | `npm run build && npm test` | `build` already runs `vue-tsc`; the Docker image build is an intentional exclusion: the script header names it as not run locally, and the parity checker carries it as an explicit allowed exclusion (so a second unlisted command in that job still fails the check) |

## Done criteria

- [ ] `grep -c 'lattice-shell-kit' scripts/verify_all.sh` is at least 1 and a run shows its typecheck and `npm run check` boundary check executing
- [ ] `grep -c 'lattice-mobile-core' scripts/verify_all.sh` is at least 1 and a run shows its `npm run build` and tests executing
- [ ] `grep -c 'treehouse-mobile' scripts/verify_all.sh` is at least 1 and the script compiles the BEAM test build and rebuilds `clients/lattice-client` before the Core suite
- [ ] `grep -c 'lattice-browser-starter' scripts/verify_all.sh` is at least 1 and a run shows its build and test executing
- [ ] Removing one package's stage from the script makes the parity checker exit non-zero (demonstrated and reverted), for at least `treehouse-mobile`; for `lattice-mobile-core` demonstrate it by removing its commands from the `unit` mirror
- [ ] Plan 164's stale-`dist/` and vector-drift checks are unchanged and still pass
