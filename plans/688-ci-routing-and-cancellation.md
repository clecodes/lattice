# Plan 688 (revised 2026-12-22): CI routing and cancellation, with row 725

**Status (2026-12-22): steps 1-4 are implemented on `claude/688-ci-routing` (row 725 is step 3). Step 5,
the flagship concurrency change, is waiting for the operator: it needs an edit under
`clients/township-tauri-shell`, and `flagship.yml` keeps its previous concurrency block until then.**

Planned at `9096d9bd` (origin/main). Replaces the 2026-12-06 version of this file (planned at `88d406b6`).
Branch `claude/688-ci-routing`.

**NOT READY as a whole.** Steps 1-4 can be implemented now. Step 5 (flagship cancellation) needs operator
approval to re-pin one test under the frozen `clients/township-tauri-shell`.

## Problem (current code and hosted data)

1. `flagship.yml:18-20`: `group: flagship-${{ github.ref }}`, `cancel-in-progress: false`. A new PR push waits
   behind the run it supersedes.
2. The same block loses evidence on main: a concurrency group keeps one pending run, so a later push evicts
   it. Run 51199180905, the push run for merge commit `adfef9ca`, was cancelled with 0 jobs at 23:35:49Z,
   one second after the next push run (`9096d9bd`) was created, while `7f683504` was still in progress.
3. `formal.yml:14-16`: per-ref group with `cancel-in-progress: true`, so a main push cancels the previous main
   run in flight.
4. `popcorn-spike.yml` has no concurrency block: superseded PR runs keep going.
5. Classifier (`flagship.yml:58-79`, fan-out at 83): `plans/*.html` falls to `*) core=true`, so a ledger HTML edit runs everything.
6. `treehouse_native_variants` (`flagship.yml:638-648`, two variants, 120 min) has `needs: changes` and no `if:`.
7. Row 725: nothing checks that each gated job reaches `required`. `required_job_results.sh` only insists on
   `changes`, `unit`, `treehouse_native`; a job dropped from `required.needs` goes unnoticed.

## Property

On pull requests a newer push cancels the superseded run of flagship, formal and popcorn; no run of any other
event shares a concurrency group with another run. A change only to ledger/prose files or the mobile app skips
the native matrix; any change under `apps/`, in the Treehouse native inputs or in an unrecognised path runs it,
and `required` fails if the matrix was due and did not succeed. Every job other than the main-only pilot
jobs is visible to `required`.

## Design

- **Classifier stays inline.** `android_pilot_signing_contract.mjs:551-553` matches the `docs/android_pilot_*`
  arm inside `classify.run`. Test it by executing the extracted `run:` block, not by moving it.
- **Ledger HTML**: docs arm becomes `docs/*|*.md|plans/*.html) docs=true ;;`. The one reader found,
  `treehouse/contract_test.exs` (`plans/treehouse_one_pager.html`), runs in `unit`, which always runs.
  `.dockerignore` excludes `plans`.
- **`native` flag**, derived from existing flags, no new path list: true when `treehouse` is true (which
  includes every unrecognised path through `core`) or any changed path matches `apps/*`. The job runs
  `mix compile --force --warnings-as-errors` over the whole umbrella (`mix.exs:6`), so `apps/township_web`,
  `lattice_server`, `lattice_demo` and the like must count. Compute it with a separate `case` inside the loop
  (`apps/*) native=true`) and `[ "$treehouse" = true ] && native=true` in an `if` after the `core` fan-out
  (a bare `&&` list is fine under `set -e`, but an `if` is clearer). Add `native` to outputs and the echo.
  Rust reads found outside the crate: `clients/lattice-client/**`, `clients/lattice-mobile-core/products.json`
  (both core), `scripts/treehouse_*` peers and `scripts/strict_signature_peer.exs` (core). None under docs/plans.
- **Fan-in**: `treehouse_native` needs `[changes, treehouse_native_variants]`, keeps `if: always()`, and passes
  only `success:true:success` or `success:false:skipped` for (changes result, native output, variants result).
  An empty flag fails. `required_job_results.sh` is unchanged.
- **Concurrency** (all three workflows):
  `group: <name>-${{ github.event_name == 'pull_request' && github.run_attempt == 1 && github.ref || github.run_id }}` and
  `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`.
  A re-run has a group of its own: it may carry an older commit, and even a waiting run evicts the pending one.
  A newer push therefore does not cancel a re-run.
  A superseded PR run loses nothing: the newer run classifies the whole PR diff (PR base SHA).

- **Changed-path lists** are NUL separated (`-z`), so Git quotes no name.
- **Popcorn trigger**: no `paths` filter. GitHub judges it on the whole PR diff, so a push that reverts the last
  matching change would start no run and leave the old one going. A `changes` job picks the paths instead and
  fails closed. The cost is one short job on every PR.

### Rejected
- `cancel-in-progress` expression with the per-ref group (old plan step 1): main still evicts pending runs.
- Classifier script (old plan step 2): breaks the frozen contract above.
- Directory allow-list for `native` (old plan step 4): omitted the non-core apps the compile step reads.
- A separate workflow holding `actions: write` to cancel old runs: adds a write token on a public repo, and
  still leaves main evicting pending runs.
- GitHub queueing options to keep main serialized: not verified here, and they need the same re-pin.

## Scope (exact files)

Steps 1-4: `.github/workflows/flagship.yml`, `.github/workflows/formal.yml`,
`.github/workflows/popcorn-spike.yml`, `scripts/tests/flagship_routing.mjs` (create).
Step 5 adds: `clients/township-tauri-shell/test/android_pilot_signing_contract.mjs` (one test block, 529-535).
Out of scope: `required_job_results.sh` and its test, the enrollment contract, step bodies of product jobs,
cache keys, timeouts, `plans/README.md`, `plans/decisions-*.html`, merging macOS jobs.

## Steps (one commit each; write the failing test first)

The first commit also replaces the stale `plans/688-ci-routing-and-cancellation.md` with this file.

**1. Ledger HTML as docs.** Create `scripts/tests/flagship_routing.mjs` (`node --test`). Parse workflows with
Ruby's YAML as `scripts/tests/workflow_secret_boundary.mjs` does. Run `jobs.changes` step `classify`'s `run`
with `bash` in a temp git repo (base commit, then a commit touching the row's paths), env `EVENT`, `BASE`,
`HEAD`, `GITHUB_OUTPUT`, `RUNNER_TEMP`; assert **all** flags per row. Set git identity per command
(`git -c user.name=ci -c user.email=ci@invalid`). Rows: one per existing arm, `mix.exs`, an unknown path,
`EVENT=workflow_dispatch`, zero BASE, unresolvable BASE, empty commit (all product flags false), a rename from
`apps/lattice_core` into `docs/` (both sides count), and the two ledger rows (`plans/decisions-...html`,
`plans/README.md`). The HTML row fails first. Then edit the arm. Add the `node --test` step to `unit` beside the
other three.
Commit `ci(688): treat ledger HTML as documentation`.

**2. Gate the native matrix.** Add `native` to every row's expectation (fails first). Rows that matter:
mobile app, `docs/x.md`, plans HTML, `clients/township-tauri-shell/x`, `scripts/lattice_x`, `tests/x` give
`native=false`; `apps/township_web/x`, `apps/lattice_server/x`, `apps/lattice_core/x`, shell kit, Treehouse
shell, `scripts/treehouse_x`, `scripts/strict_signature_peer.exs`, `clients/lattice-mobile-core/native/x`,
unknown path, dispatch give `true`. Add a fan-in table that runs the `treehouse_native` step's script over
changes {success, failure} x native {true, false, ""} x result {success, failure, cancelled, skipped}: exactly
two combinations pass. Then add the output, `if: needs.changes.outputs.native == 'true'` and the fan-in.
Commit `ci(688): run the native matrix only when its inputs change`.

**3. Row 725 contract** (same test file; droppable). On the parsed `flagship.yml`: every job id except
`required`, `android_pilot`, `android_pilot_required` is in `required.needs`, except
`treehouse_native_variants`, which must be in `treehouse_native.needs` with `treehouse_native` in
`required.needs`; and every `needs.changes.outputs.<x>` used in any `if:` names a declared output. Prove it
fails by running the same check function on a copy with `browser_starter` removed and on a misspelled output.
It runs in `unit`, so a failure fails the aggregate. Commit `ci(725): require every gated job to reach the required check`.

**4. Cancel superseded PR runs in formal and popcorn.** Test first: for those two files, assert the parsed
`concurrency` object equals the form above. Then edit them.
Commit `ci(688): cancel only superseded pull request runs in formal and popcorn`.

**5. BLOCKED on operator approval. Flagship concurrency.** Add `flagship.yml` to the step 4 assertion, apply
the form with prefix `flagship-`, and re-pin lines 529-535: title "flagship cancels only superseded pull
request runs", expected `group: "flagship-${{ github.event_name == 'pull_request' && github.run_attempt == 1 && github.ref || github.run_id }}"`,
`"cancel-in-progress": "${{ github.event_name == 'pull_request' }}"`; keep the push-branches assertion.
Commit `ci(688): cancel superseded pull request runs, keep every main run`.
Consequence to accept: main runs no longer serialize, so two `android_pilot` runs may overlap; version codes
come from first-parent count (`version_code.mjs`), so ordering by commit is unchanged.

## Gates

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
node --test scripts/tests/flagship_routing.mjs
node --test scripts/tests/required_job_results.mjs
node --test scripts/tests/workflow_secret_boundary.mjs
node --test scripts/tests/fly_image_dockerfile.mjs
node --test scripts/tests/client_dist_guard.mjs
(cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs)
actionlint -shellcheck= .github/workflows/*.yml   # with shellcheck on, baseline already reports SC2209
```
Then, alone, after compile: `mix test apps/lattice_core/test/township/export_vectors_test.exs` (reads
`flagship.yml`), with the PATH prefix from AGENTS.md.
```sh
(cd clients/township-tauri-shell && node --test test/frontend_shell.mjs test/runtime_wiring_contract.mjs test/mobile_core_native_ci_contract.mjs)
```
Baseline at `9096d9bd`: the five existing `scripts/tests` and enrollment checks, actionlint and the three
township files above passed. Not run: the mix test, and `android_pilot_signing_contract.mjs` (cannot import
`yaml`; township `node_modules` is absent). From reading its workflow accesses, steps 1-4 touch nothing it
asserts; step 5 changes what lines 530-533 assert. The hosted run is its evidence.
`.github/workflows` diffs need a second independent review (working policy rule 3).

## Stop conditions

- A change to any frozen-product file beyond the approved step 5 block.
- A required-check setting names a matrix check ("Treehouse native ordinary"/"tracing"), which would not
  report when skipped. None was seen at planning time.
- A native-job input is found that neither is under `apps/` nor sets `treehouse`.
- The fan-in cannot distinguish a due skip from a failure.

## Unproven after implementation

- Real cancellation and non-eviction: only hosted runs show it (push twice to the PR; merge twice quickly and
  check that both main runs have jobs).
- A skipped matrix on a hosted runner, until a mobile-only or ledger-only PR runs.
- `native=false` rests on the reads found by grep; a future read of a skipped path needs a routing row.
- A push classifies only its own range: a later ledger push does not re-run what an earlier red main run failed.

## Ledger text (dispatcher applies)

- 688: "TODO (plan revised 2026-12-22): steps 1-4 ready; flagship cancel needs approval to re-pin a frozen
  Township contract test"
- 725: "planned as step 3 of plan 688."
