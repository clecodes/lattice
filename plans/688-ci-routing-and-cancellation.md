# Plan 688: CI stops spending the full matrix on ledger edits, superseded pushes and mobile-only changes

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- .github/workflows/flagship.yml .github/scripts scripts/tests`
> If anything changed (plan 685 changes the classifier), compare the excerpts below with the live
> file and adapt line numbers; a structural mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: 685 (same file; land it first)
- **Category**: perf
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

Three routing choices waste the most expensive runners. (1) A push to a pull request does not cancel
the run it supersedes, so stale runs keep three macOS Intel jobs and a 120-minute native build busy.
(2) `plans/*.html` (the decisions ledger, edited by a large share of commits) is classified as core
code and triggers every job. (3) The 120-minute `treehouse_native_variants` matrix runs on every
change, including mobile-only and docs-only ones, although nothing in it reads those paths. Recent
commits raised timeouts (unit to 60 minutes, native to 120) because cold caches made runs slow;
wasted runs compete for the same caches.

## Current state

- `.github/workflows/flagship.yml:18-20`:

```yaml
concurrency:
  group: flagship-${{ github.ref }}
  cancel-in-progress: false
```

- Classifier case arms (`flagship.yml:56-77`), the last two:

```sh
docs/*|*.md) docs=true ;;
*) core=true ;;
```

  `plans/*.md` matches `*.md` (shell `case` patterns let `*` cross `/`). `plans/*.html` matches
  only `*) core=true`, and `if [ "$core" = true ]` then turns every product flag on.
- `unit` (`flagship.yml:209-212`) and `treehouse_native_variants` (`:633-643`, a two-variant matrix,
  `timeout-minutes: 120`) have `needs: changes` and no `if:`. `unit` must keep running always: the
  comment above the docs arm says tests that pin prose run inside it.
- `treehouse_native` (`:882-885`) is the fan-in for the matrix: `needs: treehouse_native_variants`,
  `if: always()`.
- `.github/scripts/required_job_results.sh`:

```sh
if ! jq -e '
  type == "object" and
  (.changes.result == "success") and
  (.unit.result == "success") and
  (.treehouse_native.result == "success") and
  (to_entries | all(.value.result == "success" or .value.result == "skipped"))
' <<< "$RESULTS" > /dev/null; then
```

  Its table test is `scripts/tests/required_job_results.mjs` (run in `unit` by `node --test`).
- `clients/treehouse-tauri-shell/test/enrollment_ci_contract.mjs` pins the text of some jobs by
  digest and structure. It must still pass.
- `clients/treehouse-mobile` is consumed by nothing else in the tree (the classifier comment at
  `:64-67` says so). The Rust code built by `treehouse_native_variants` lives under
  `clients/treehouse-tauri-shell/src-tauri` and `clients/lattice-mobile-core/native`.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Node 22 on PATH | `export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"` | v22 |
| Fan-in test | `node --test scripts/tests/required_job_results.mjs` | pass |
| Workflow contract | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-tauri-shell ci && (cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs)` | pass |
| Classifier test (new) | `node --test scripts/tests/changes_classifier.mjs` | pass |

## Scope

**In scope**: `.github/workflows/flagship.yml`; `.github/scripts/classify_changes.sh` (create);
`.github/scripts/required_job_results.sh`; `scripts/tests/required_job_results.mjs`;
`scripts/tests/changes_classifier.mjs` (create).

**Out of scope**: merging or reordering the macOS jobs (their step text is digest-pinned), cache
keys, timeouts, `formal.yml`, `popcorn-spike.yml`, and any edit to `enrollment_ci_contract.mjs`.

## Git workflow

- Branch `claude/688-ci-routing` from `origin/main` (after plan 685 has merged, or stacked on it).
- Commit style: `ci(flagship): ...`, one commit per step. Do not push or open a PR unless told.
- `.github/workflows` diffs need a second independent review under the repo's working policy.

## Steps

### Step 1: Cancel superseded pull-request runs only

Change the concurrency block to:

```yaml
concurrency:
  group: flagship-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Pushes to `main` keep running to completion.

**Verify**: the workflow contract command passes.

### Step 2: Move the classifier into a script with a table test

Create `.github/scripts/classify_changes.sh`: it reads changed paths from stdin, one per line, and
prints `key=value` lines for every flag, with exactly today's case arms and the `core` fan-out.
Commit it executable (`chmod +x`, then `git ls-files -s .github/scripts/classify_changes.sh` must
show mode `100755`, like the two existing scripts there).
The script takes one optional argument, `--all`: with it, it reads nothing and prints every flag
as `true`. The workflow step keeps the event/base checks. On the branches where today's inline
code turns everything on (`workflow_dispatch`, an empty or all-zero base, a base commit that
cannot be resolved) it runs `.github/scripts/classify_changes.sh --all >> "$GITHUB_OUTPUT"`;
otherwise it runs the `git diff` and then
`.github/scripts/classify_changes.sh < "$RUNNER_TEMP/changed-paths.txt" >> "$GITHUB_OUTPUT"`.
The fallback must stay fail-closed: when the path list could not be computed, everything runs. A
path list that was computed and is empty (an empty commit against a valid base) is different and
keeps today's behaviour: the path loop has no iterations and every product flag stays false.
Create `scripts/tests/changes_classifier.mjs` (model it on `scripts/tests/required_job_results.mjs`,
which shells out to its script): a table of path to expected flags covering one path per existing
arm, plus `mix.exs` (core, everything on), plus `--all` (every flag true) and empty stdin without
`--all` (every product flag false, as today for an empty diff). Add a `node --test scripts/tests/changes_classifier.mjs`
step to `unit`, next to the existing two `node --test` steps.

**Verify**: the classifier test passes with behaviour unchanged from today.

### Step 3: Route ledger HTML as docs

First confirm who reads these files. Run
`grep -rlE 'plans/[A-Za-z0-9_.-]*\.html|plans-map|one_pager' apps clients scripts .github --include='*.ex' --include='*.exs' --include='*.ts' --include='*.mts' --include='*.mjs' --include='*.rs' --include='*.sh' | grep -v node_modules | grep -v /dist/`.
At the time of writing the only hit is `apps/lattice_core/test/treehouse/contract_test.exs`, which
runs inside `unit`, and `unit` runs on every change. If any other hit is a test that runs in a
path-gated job, route `plans/*.html` to that job's flag as well, or STOP.

Then add `plans/*.html` to the docs arm: `docs/*|*.md|plans/*.html) docs=true ;;`. Add table rows:
`plans/decisions-2026-10-17-backlog-run.html` gives `docs=true` and no product flag;
`plans/README.md` the same.

**Verify**: the classifier test passes with the two new rows.

### Step 4: Gate the native matrix

First list what the matrix reads. Open the `treehouse_native_variants` job and write down every
directory its steps install, build or run from (its `working-directory:` values, every
`npm --prefix` path, and whether it runs `mix`). Then run
`grep -rnE '\.\./\.\./\.\./(docs|plans|clients/treehouse-mobile|clients/lattice-browser-starter)' clients/treehouse-tauri-shell/src-tauri clients/lattice-mobile-core/native`
to find Rust tests that read files outside their crate. Every directory the job reads must set
`native=true`, either through an arm below or through `core`. If the job reads `docs/` or `plans/`,
keep it running for those paths too, or STOP.

Add a `native` flag: true for `clients/treehouse-tauri-shell/*`, `clients/lattice-mobile-core/*`,
`clients/lattice-shell-kit/*`, `tools/android-witness-validator/*`, `scripts/treehouse_*`, and
whenever `core` is true. The flag is additive: a path keeps every flag it gets today. Do not add a new `case` arm for these paths, because the first matching arm wins and a new `clients/lattice-mobile-core/*` arm would shadow the default `core=true` route that the Township shell depends on (it consumes that package from `package.json` and `src-tauri/Cargo.toml`). Compute `native` in a separate `case` on the same path, or after the existing one. Add `if: needs.changes.outputs.native == 'true'` to
`treehouse_native_variants`. In `treehouse_native`, make the fan-in succeed when the matrix was
skipped (its `needs.treehouse_native_variants.result` is `skipped`) and fail when it failed or was
cancelled. Keep `(.treehouse_native.result == "success")` in `required_job_results.sh` unchanged:
the fan-in job itself still always runs.

Add classifier table rows: `clients/treehouse-mobile/src/app/index.tsx` gives `mobile=true`,
`native=false`; `clients/lattice-mobile-core/native/src/storage.rs` gives `native=true` and still `core=true` (and so `township=true`); every row asserts all flags, not only the new one;
`apps/lattice_core/lib/lattice/op.ex` gives everything true.

**Verify**: all three test commands pass.

## Done criteria

- [ ] `grep -n "cancel-in-progress" .github/workflows/flagship.yml` shows the `pull_request` expression
- [ ] `node --test scripts/tests/changes_classifier.mjs` passes with at least 14 table rows
- [ ] `node --test scripts/tests/required_job_results.mjs` passes
- [ ] `cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs` passes
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- `enrollment_ci_contract.mjs` fails because a pinned job body moved: revert that step and report the pin.
- The `treehouse_native` fan-in cannot tell "skipped" from "failed" with the expression syntax available; report rather than weakening the required check.
- Branch protection names a job this plan would now skip (ask the operator which checks are required).

## Maintenance notes

- A new path that the native build reads must be added to the `native` arm; the default for unknown paths stays "run everything".
- The classifier is now tested: add a table row with every new arm.
- Deferred: merging `treehouse_packaged_macos` into `treehouse_offline_enrollment_macos` (the first is a strict subset of the second), Android Gradle/NDK caching, a pinned `rust-toolchain.toml`.
