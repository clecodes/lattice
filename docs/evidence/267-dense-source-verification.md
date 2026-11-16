# Dense catalog source correction: verification record

## Scope and provenance

Prepared on `codex/catalog-dense-source-fix`, based on source checkpoint
`4032b6abb`, in `/Users/nicholas/.codex/worktrees/catalog-dense-source-correction/lattice`.
The patch contains source/client tests, reciprocal test peers and generated
mirrors; it does not adopt a correction into the native worktree or change Rust.
Reproduction and checks ran against `a9778edb1` plus this source patch before
isolation. The production TypeScript/Elixir owners, client package and ordinary
catalog test files are byte-identical between those two baseline commits.
The unchanged density peers are carried across so this source patch is self-contained.

Repository inspection found an existing isolated correction at `34465779c`
(`codex/treehouse-catalog-input-capture`). This patch reuses its exact capture
helper and eight safety tests rather than introducing another capture algorithm.
It adds a real-engine reduced regression and an explicit npm command. The original
native baseline did not contain that correction. Later preclone-admission work is
separate and is not implicitly adopted here.

## Reproduction and cause

On Node 26.13.0, the unchanged producer failed on the 64 MiB frozen array page:

- TypeScript: `reject / malformed_catalog`.
- Elixir: `retain_blocked / authority_changed`, with no routes.
- Frozen array: 33,551,287 scalar members; exactly 67,108,864 encoded bytes;
  SHA-256 `e217f1ce9a5178a2dfde7500f7fd734f262b1991335d01804a8f1ae6043f73ce`.

All four profiles were generated before failure. The unblocked array and both
wide-object controls agreed between the actual owners. The 1 MiB corpus passed.
The reduced public-owner regression uses 16,777,216 zeros inside a malformed proof
row alongside a genuine signed authority transfer; it failed before the patch.

`copyInput` eagerly enumerated every own key and queued every child before calling
`structuredClone`. V8 raises `RangeError: Too many properties to enumerate` for
these arrays. `Object.getOwnPropertyNames` and `Object.getOwnPropertyDescriptors`
have the same ceiling; `structuredClone` succeeds. The candidate capture failure
therefore hid the later authenticated security freeze. This is not a different
canonical, signature, authority, or product resource rule.

## Source correction and approved metadata policy

The reused helper traverses child iterators with an active-path cycle check and
bucketed completed-object weak sets. For ordinary inputs it retains all-own-key
validation. Only an array own-key `RangeError` selects indexed-descriptor traversal,
after the existing node limit, own enumerable names and symbols are checked.
It uses own-only `Object.keys`, never `for-in` traversal of array prototypes.

The user explicitly authorized ignoring hidden named array metadata without
reading or copying it. The implementation applies that permission narrowly to
the engine-ceiling fallback; ordinary arrays keep the previous strict policy.
Indexed accessors (including hidden indices), enumerable non-index metadata and
symbols still fail there. Cycles fail; aliases and holes retain clone semantics.
`structuredClone` remains responsible for synchronous ownership and Proxy refusal.
Saved corruption still wins over incoming capture errors. Both origins are captured
before asynchronous authentication. No bounds were lowered and no Rust exception,
IPC, installation, route or freshness surface was added.

## Reproducible checks

Run from the source worktree. Prepare the client with `npm --prefix
clients/lattice-client ci` and `npm --prefix clients/lattice-client run build`.

- Reduced RED/GREEN: `npm --prefix clients/lattice-client run catalog:capture-density`.
- Safety and source suite: `npm --prefix clients/lattice-client run catalog:trust`.
- Four full profiles: pass `{"directory":"<fresh directory>"}` on stdin to
  `node --max-old-space-size=12288 --import tsx test/support/native_catalog_density_peer.ts`
  from `clients/lattice-client`. The directory must exist and be empty.
- Build a manifest reference `{path,bytes,sha256}` from the emitted `manifest.json`,
  and pass it to `scripts/treehouse_native_catalog_density_peer.exs` through
  `MIX_ENV=test ~/.asdf/shims/mix run --no-compile --no-start`, with the required
  OTP 28.3.1/Elixir 1.19.5-otp-28 PATH prefix. Compare complete decisions, not just
  kinds/reasons; require identical snapshot/page hashes for cross-run comparisons.

Current-run evidence is retained under `/tmp/lattice-density-red-max` and
`/tmp/lattice-density-final-max`, with corresponding `.log` files; Elixir's initial
full replay is `/tmp/lattice-density-red-max-beam.json`. The reduced RED log is
`/tmp/lattice-density-minimal-red.log`; final capture tests are in
`/tmp/lattice-density-final-capture.log`.

Validation on 2026-11-14:

- Client build: PASS; generated JavaScript/declarations rebuilt, including after
  isolation onto the source baseline.
- Focused capture tests: 9 PASS, including the real V8 ceiling regression; rerun
  successfully on the final isolated source branch. Final log:
  `/tmp/lattice-density-isolated-capture.log`.
- Full `catalog:trust`: 65 PASS, zero failures or skips.
- All four fresh 64 MiB profiles: complete TypeScript/Elixir decision equality.
  Final snapshot/page hashes equal the original RED corpus hashes. The fresh
  Elixir replay is `/tmp/lattice-density-final-max-beam.json`; comparison summary
  is `/tmp/lattice-density-final-summary.json`.
- `mix format --check-formatted` and `git diff --check`: PASS.
- Broad `mix check`: NOT GREEN. Interrupted after six timeout failures while
  the large checks were running concurrently. No deadline, exclusion or test was
  changed. Log: `/tmp/lattice-density-source-mix-check.log`. Credo was not reached.
  All six affected checks passed serial retries (`mix test --max-cases 1` with
  their original line selections and deadlines): incoming signatures (44.3s),
  vocabulary declarations (10.0s), TS artifact parity (44.5s), overflow witnesses
  (121.6s), exact raw resource bounds (30.3s), and BEAM artifact parity (64.1s).
  These focused retries do not substitute for a complete repository gate.

## Adoption boundary

This is a reviewable source-only patch, not Plan 267 closure. Source review and
exact-tip hosted verification must precede native adoption. Native aggregate peak
memory/temporary-view gates and native publication remain separate. Do not clear
the native worktree's source STOP merely because this branch has a local fix.


## Independent review disposition (2026-11-15)

Standards review found missing hosted density execution and misplaced receipts.
Both are addressed by the explicit Flagship source gate and this evidence record.
The reduced engine regression now uses plain JSON data; metadata behavior remains
covered independently, so an engine raising its enumeration ceiling cannot make
a correct implementation fail merely because a hidden getter was present.

Specification review confirmed the same hosted gap. Its reentrant Proxy probe
was reproduced against both old and new capture orders: each can be made to invoke
a getter by mutating an already-inspected field and removing the Proxy. This is
a preexisting in-process mutation limitation, not a new wire-input defect. The
public documentation now states the stable-input-during-capture precondition,
consistent with the established source decision in 7a491bba3. No cloning behavior,
refusal reason, metadata exception or after-Promise mutation isolation changed.

GitHub confirms PR #188 merged the reused helper into the source stack; PR #187
was its parent. This branch is an isolated verification follow-up, not a duplicate
implementation PR. Native adoption remains blocked.

### Standards review

The independent standards reviewer closed the hosted execution/receipt-placement
findings after `ae87b8baf`. Its follow-up found that a dirty ending checkout was
recorded but did not fail the gate. `0345bc815` fixes that: clean start, clean end,
unchanged revision, and workflow SHA/cleanliness checks around both commands.
The reviewer statically verified that repair and reported no remaining defect.

### Specification review

The independent specification reviewer accepted the stable-input clarification
after comparison with the old capture order. It independently found the dirty
checkout issue and statically verified the same `0345bc815` repair, including
retention of completion-failure receipts. No remaining concrete finding was
reported. These are two independent agent reviews, not hosted execution evidence.

## Completed local checks (2026-11-15)

Source/runtime and gate revision: `0345bc8156a17395e0fae9e34538b13854f4c21f`.
The umbrella run began at `3c1d21b0f`; subsequent changes were gate/test additions,
documentation and generated comment mirrors, with no production runtime change.
The focused checks below ran after those review fixes.

- Dependency preparation and client build: PASS; tracked generated output clean.
- Whole-repository formatting and strict Credo: PASS (exit 0). Credo still reports
  existing suggestions; this is not a claim of zero suggestions.
- Client conformance, catalog bootstrap/codec/cutoff, all 65 catalog trust tests,
  member-continuity codec/policy, continuation profile and Treehouse suites: PASS.
- Desktop consumer complete npm test and build/typecheck: PASS.
- Both boundary Sobelow scans (`--exit --skip`): PASS.
- Real-engine dense capture regression: PASS, one test, no skips.
- Fresh density gate: PASS. Four exact 67,108,864-byte profiles were authored,
  hash/density checked, then evaluated by both real owners. Complete decisions
  agree: unblocked inputs reject as malformed; frozen inputs retain the authority
  block with no routes. No Rust compatibility exception is involved.
- Dirty-checkout negative probe: PASS. A temporary untracked file caused refusal
  before the evidence directory was created; the probe file was removed.
- `git diff --check` and workflow syntax validation with
  `actionlint -shellcheck=''`: PASS. Full ShellCheck validation has existing
  unquoted `MIX_ENV=test` warnings outside the new step.

The density receipt records `dirty: false`, identical starting/ending revision,
`producerStatus: 0`, four cases and no failures. Manifest SHA-256:
`c580b02d54411b60f23ded1577a45203af25b058a26875f6dd344f74b5e1538c`.
Full inputs, manifest, decisions and result remain in
`/tmp/lattice-source-density-0345bc81`; this is local evidence, not a hosted artifact.
Command results/log paths are in `/tmp/lattice-source-check-results.tsv`;
Credo, real-engine capture and dirty-refusal logs are respectively
`/tmp/lattice-source-credo.log`, `/tmp/lattice-source-capture-density.log`, and
`/tmp/lattice-source-density-dirty-refusal.log`.

### Full umbrella blocker

The complete `mix test --max-cases 1` run (seed 68006, `ERL_FLAGS='+S 2:2'`)
finished with exit 2: 1,773 tests and 27 properties, 31 failures. Existing
190 skips and three exclusions were unchanged. No timeout was increased and no
additional test was skipped. Application results:

| Application | Tests | Properties | Failures |
| --- | ---: | ---: | ---: |
| township_bench | 13 | 0 | 0 |
| lattice_core | 937 | 26 | 1 |
| lattice_web_socket | 24 | 0 | 4 |
| lattice_server | 15 | 0 | 1 |
| township_web | 56 | 0 | 0 |
| lattice_demo | 3 | 0 | 0 |
| lattice_stress | 52 | 1 | 1 |
| lattice_node_spike | 30 | 0 | 1 |
| lattice_carrier_server | 643 | 0 | 23 |

The core failure was the member-continuity cold-process test's existing 120-second
deadline. Other failures involve WebSocket setup, carrier connection deadlines,
projection recovery, courier shutdown and route/reseed/operator checks. The host
reported load averages 441.15/467.13/436.57 during this run. This is evidence of
contention, not proof that every failure is environmental. Captured output is in
`/tmp/lattice-source-20261115-full-suite-captured.log`; verbose vector-generation
output was truncated by the tool, while failure locations and application totals
were retained. The complete run is FAILED, regardless of focused retry results.

All 31 failures were retried serially by their original file/line locations,
using the same seed, scheduler count and unchanged deadlines: 17 passed, 14
failed. The cold-process test passed in 62.1 seconds; LiveOps, stress, listener
routes, projection recovery and probe authentication also passed. Results and
individual log paths are in `/tmp/lattice-source-retry-results.tsv`. Remaining
failures (paths relative to the source checkout):

| Test file | Failing test declaration lines |
| --- | --- |
| `apps/lattice_web_socket/test/client_setup_test.exs` | 6 |
| `apps/lattice_node_spike/test/township_carrier_test.exs` | 125 |
| `apps/lattice_carrier_server/test/operator/release_runtime_test.exs` | 327 |
| `apps/lattice_carrier_server/test/lattice_carrier_server_test.exs` | 142, 224, 262, 306, 341, 613, 740 |
| `apps/lattice_carrier_server/test/courier_test.exs` | 155 |
| `apps/lattice_carrier_server/test/treehouse_route_boot_test.exs` | 267, 292 |
| `apps/lattice_carrier_server/test/relay_reseed_test.exs` | 37 |

For example, the drained-listener check received `{:error, :timeout}` instead of
`{:error, :econnrefused}`; the courier check received a persistence timeout instead
of its expected synchronization message. These remain real gate failures in
unchanged transport/integration code. No unrelated production or test behavior
was modified to manufacture a green gate. A complete green run in an adequately
resourced environment, with diagnosis of any persistent failures, is still needed.

## Prepared hosted gate

The branch remains `codex/catalog-dense-source-fix`. PRs
[#188](https://github.com/treetopdevs/lattice/pull/188) and
[#187](https://github.com/treetopdevs/lattice/pull/187) are merged source-stack
history, not hosted verification of this follow-up. No duplicate implementation
PR is needed. The existing Flagship workflow supports `workflow_dispatch` and
contains the new full-density step and receipt upload.

No branch push or workflow dispatch has been performed for this follow-up.
The prepared commands, run from this clean source worktree when publishing the
verification branch, are:

```sh
source_sha="$(git rev-parse HEAD)"
test -z "$(git status --porcelain)"
git push origin HEAD:refs/heads/codex/catalog-dense-source-fix
gh workflow run flagship.yml --repo treetopdevs/lattice --ref codex/catalog-dense-source-fix
gh run list --repo treetopdevs/lattice --workflow flagship.yml \
  --branch codex/catalog-dense-source-fix --event workflow_dispatch \
  --json databaseId,headSha,status,conclusion,url
```

Select the dispatch whose `headSha` equals `source_sha`; do not reuse a prior run
or a run on another source branch. Require its relevant jobs/aggregate to succeed
and inspect the `catalog-density-source-<sha>-<attempt>` artifact: matching clean
start/end revision, producer success, all four exact-size profiles, and complete
owner decision equality. Dispatch classifies every product path as changed, so
broader jobs also run. A hosted failure remains a blocker, not permission to skip
or reduce this gate. The final documentation-only receipt commit does not change
the reviewed implementation, but its hosted run must still identify its own tip.

Native adoption remains BLOCKED pending a green complete repository gate and
exact-tip hosted verification. The source fix, independent reviews, focused
reciprocity and local density success do not clear that stop. No native source,
IPC or installation surface was changed by this follow-up.
