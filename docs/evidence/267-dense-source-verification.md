# Dense catalog source correction: verification record

# Plan 267: isolated dense-input source correction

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

Current local suite and final delta-review receipts will be appended after completion.
