# Plan 698: Treehouse desktop shell: store commands off the UI thread, verified-frame cache, judge-spike variant removed

> **Executor instructions**: Follow this plan step by step. The three steps are independent; each
> can land alone. Run every verification command and confirm the expected result before moving on.
> If a STOP condition occurs, stop and report; do not improvise. Report your final status to whoever
> dispatched you; edit the `plans/README.md` row only if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/treehouse-tauri-shell/src-tauri/src/lib.rs clients/treehouse-tauri-shell/src/treehouse_workflow.ts clients/treehouse-tauri-shell/src/main.ts clients/treehouse-tauri-shell/package.json`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition for that step.

## Status

- **Priority**: P3
- **Effort**: S + M + S
- **Risk**: LOW (steps 1 and 3), MED (step 2: it sits next to the integrity check)
- **Depends on**: none (plan 687 edits the same Rust crate; rebase if it landed)
- **Category**: tech-debt
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

Three unrelated loose ends in `clients/treehouse-tauri-shell`. (1) The nine store commands are
synchronous Tauri commands, which Tauri runs on the main thread; they take a file lock and make
Keychain and SQLite calls, so each one blocks the window's event loop (SQLite's busy timeout is 5
seconds). (2) Every post, every pulled batch and every launch re-verifies the hash and Ed25519
signature of every retained frame, so cost per post grows with thread length, on the webview's main
thread. (3) A "judge-spike" build variant from an experiment that ended NO-GO (ledger row 185) is
still buildable with one npm command; it loosens the content security policy and loads a WebAssembly
bundle into a page that has the full native command surface, including signing.

## Current state

All paths are under `clients/treehouse-tauri-shell/`.

1. `src-tauri/src/lib.rs:31-44` holds the store in `struct AppState(Mutex<Result<PreviewStore, String>>)`
   and a `with_store` helper. Commands at `:45-105` look like:

```rust
#[tauri::command]
fn treehouse_open(state: tauri::State<'_, AppState>) -> Result<OpenResult, String> {
    with_store(&state, |s| s.open())
}
```

   The same crate already uses the non-blocking form: `src-tauri/src/space_export.rs:226` and `:251`
   are `#[tauri::command(async)]`. Confirm the attribute's meaning for the Tauri version in
   `src-tauri/Cargo.toml` against the Tauri documentation before relying on it.

2. `src/treehouse_workflow.ts:304-311`, inside `verifyProfile`:

```ts
const ids = new Set<string>();
for (const frame of profile.frames) {
  if (frame.replica !== profile.replica || ids.has(frame.id))
    throw new Error("invalid_retained_history");
  ids.add(frame.id);
  const checked = await verifyCarrierOp(frame, strictVerifier);
  if (!checked.valid) throw new Error("invalid_retained_history");
}
```

   `verifyProfile` is called at `:239` and `:395` (open), `:717` (queue a Space frame) and `:902`
   (every command). `verifyCarrierOp` (`clients/lattice-client/src/codec.ts:141-154`) recomputes the
   canonical bytes, the hash and the signature each time; it has no cache. A profile holds up to
   4,000 frames.

3. Judge-spike variant: `package.json:19` (`"tauri:build:judge-spike": ...`), `src/main.ts:5-10`
   (`if (import.meta.env.VITE_TREEHOUSE_JUDGE_SPIKE === "1") { void import("./judge_spike")... }`),
   `src/judge_spike.ts`, `src-tauri/tauri.judge-spike.conf.json`. No workflow references it. Ledger
   row 185 is DONE with verdict NO-GO. `vite.config.ts` guards only the enrollment and dev-trace
   variant flags.

Conventions: Rust commands return `Result<T, String>` with fixed lowercase error labels; TypeScript
tests are `tsx` scripts listed in the package's `test` script; `test/product_contract.mjs` and
`test/enrollment_ci_contract.mjs` assert on file contents and may name the judge-spike files.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"   # Node 22
```

| Purpose | Command | Expected |
|---|---|---|
| Install | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-tauri-shell ci` | exit 0 |
| TS suite | `npm --prefix clients/treehouse-tauri-shell test` | exit 0 |
| Typecheck | `cd clients/treehouse-tauri-shell && npx vue-tsc --noEmit` (or the package's `typecheck` script if present) | exit 0 |
| Native tests | `cd clients/treehouse-tauri-shell/src-tauri && cargo test --locked` | all pass |
| Dev-trace variant | `cd clients/treehouse-tauri-shell/src-tauri && cargo test --locked --features treehouse-dev-trace` | all pass |

Native builds are slow (tens of minutes cold). Run them once per step.

## Scope

**In scope**: `src-tauri/src/lib.rs` (command attributes only); `src/treehouse_workflow.ts`; a test
in `test/`; the four judge-spike files and `package.json`; contract tests only where they name a
removed file.

**Out of scope**: `src-tauri/src/preview.rs` logic, `catalog_eval/`, witness modules,
`capabilities/*.json`, `clients/lattice-client` (no cache inside `verifyCarrierOp`),
`apps/lattice_popcorn_spike` (the spike app itself stays).

## Git workflow

- Branch `claude/698-treehouse-shell-hygiene` from `origin/main`. One commit per step: `fix(treehouse): ...`, `perf(treehouse): ...`, `chore(treehouse): ...`.
- Do not push or open a PR unless told. `src-tauri/src` diffs need a second independent review.

## Steps

### Step 1: Store commands run off the main thread

Change the attribute on each store command in `lib.rs:45-105` from `#[tauri::command]` to
`#[tauri::command(async)]`. Change nothing else: the `Mutex` in `AppState` already serialises them.

**Verify**: both cargo commands pass (the crate's own test resolves the compiled command
permissions); `npm --prefix clients/treehouse-tauri-shell test` passes.

### Step 2: Verify each retained frame once per session

In the workflow class, keep a private `Map<string, string>` from frame id to a digest of the exact
frame content that was verified (id, replica, author, deps, kind, body, cap and signature,
serialised deterministically, hashed with `canonicalHash` from `lattice-client` (`clients/lattice-client/src/codec.ts:128`, async, SHA-256 base64url; `verifyProfile` is already async) or `crypto.subtle.digest("SHA-256", ...)` as `witness_adapter.ts:216` does. `treehouse_workflow.ts` imports no hash function today; do not import `@noble/hashes`, which this package does not declare, and do not touch the lockfile). In
`verifyProfile`, skip `verifyCarrierOp` only when the map holds the same digest for that id;
otherwise verify and record. Keep the replica check, the duplicate-id check and every later
observation step unchanged. Clear the map when the identity changes or the workflow closes.

Add a test in `test/workflow.ts` style: a verifier that counts calls; opening a 50-frame profile
verifies 50; one further command verifies 1, not 51; changing one byte of a retained frame's
signature while keeping its id makes the next `verifyProfile` throw `invalid_retained_history`.

**Verify**: `npm --prefix clients/treehouse-tauri-shell test` passes with the new test.

### Step 3: Remove the judge-spike variant

Delete `src/judge_spike.ts` and `src-tauri/tauri.judge-spike.conf.json`; remove the branch in
`src/main.ts:5-10` and the `tauri:build:judge-spike` script. Run
`grep -rn 'judge-spike\|judge_spike\|JUDGE_SPIKE' clients/treehouse-tauri-shell .github docs plans/README.md`
and update any test that names a removed file. Leave historical mentions in `plans/` and `docs/`.

**Verify**: the grep finds nothing under `clients/treehouse-tauri-shell` or `.github`; the TS suite passes.

## Done criteria

- [ ] `grep -c '#\[tauri::command\]$' clients/treehouse-tauri-shell/src-tauri/src/lib.rs` prints `0`
- [ ] The new verification-count test passes
- [ ] `ls clients/treehouse-tauri-shell/src/judge_spike.ts` fails (file gone)
- [ ] `npm --prefix clients/treehouse-tauri-shell test`, `cargo test --locked`, and the dev-trace cargo run all pass
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- Tauri's documentation for the pinned version says `command(async)` on a function taking `tauri::State<'_, _>` needs a different signature: report instead of restructuring.
- A packaged macOS gate fails after step 1 with a timing or ordering difference.
- The digest in step 2 cannot cover every field `verifyCarrierOp` covers: do not ship a weaker cache; report.
- A contract test pins the judge-spike files by digest in a way that needs a re-pin you cannot derive.

## Maintenance notes

- The cache in step 2 lives for one process; nothing is persisted, so a tampered store is still caught at the next launch.
- Not done here, recorded: `preview.rs` is 1,315 lines mixing five concerns; four copies of a CBOR byte-string header encoder truncate lengths with `as u16`; TypeScript workflow tests run against in-memory fakes that skip the Rust store's rules; `fs2` is unmaintained.
