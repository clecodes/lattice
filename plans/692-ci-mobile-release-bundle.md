# Plan 692: CI exports the Treehouse Mobile release bundle and checks the demo fence in it

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- .github/workflows/flagship.yml clients/treehouse-mobile/package.json clients/treehouse-mobile/metro.config.cjs`
> If anything changed (plans 685 and 688 edit the workflow), find the `treehouse_mobile` job by name
> and adapt; a structural mismatch is a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: 685 and 688 (same workflow file; land them first)
- **Category**: tests
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The Expo app has a "demo fence": a release build must contain none of the demo relay's origin,
public demo keys, or developer self-check strings. Today that is proven by a person running
`expo export` and counting literals, and the progress log records at least one slice where it was
not run. CI runs only `tsc` and a Node test suite, so two classes of break are invisible: a demo
literal reaching the release bundle, and a bundling failure (Metro resolution through the `file:`
dependencies, or an API that exists in Node but not in Hermes). After this plan, CI builds the
release JavaScript bundle on every mobile change and fails if a fenced literal is in it.

## Current state

- The `treehouse_mobile` job (`.github/workflows/flagship.yml:775-852`) ends with:

```yaml
      - name: Typecheck
        working-directory: clients/treehouse-mobile
        run: npm run typecheck
      - name: Core suite
        working-directory: clients/treehouse-mobile
        run: npm run test:core
```

  Before those steps it installs `clients/lattice-client`, `clients/lattice-shell-kit` and
  `clients/treehouse-mobile` with `npm ci` and builds the TS client.
- `docs/treehouse-mobile/PROGRESS.md` (the M1a.6 row, near line 49) records the manual check:
  a release `expo export --platform ios` holds 0 `lattice-demo-wss`, 0
  `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 `DEMO_KEYS_PUBLIC`, 0 "Their keys are public", 0
  "Run Self-check", 0 `demo-endpoints.json`.
- `clients/treehouse-mobile/package.json` scripts: `start`, `ios`, `android`, `typecheck`, `test`,
  `test:core`, `test:smoke`, several `demo:*`. There is no export or lint script.
  The Expo SDK is `~58.0.26`.
- In a release build the demo is enabled only by `EXPO_PUBLIC_TREEHOUSE_DEMO=1`
  (`clients/treehouse-mobile/src/composition.tsx:26`). `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` (read in
  `src/demo/manifest.ts`) only selects the origin once the demo is on. With the flag unset, the
  release bundle must not include the demo modules.
- `clients/treehouse-mobile/test/core/demo_fence.test.mts` checks the import graph in Node. Keep it.
- Repo rule: every mobile commit must add a line to `docs/treehouse-mobile/PROGRESS.md`
  (`scripts/check_treehouse_mobile_progress.sh` enforces it for paths under `clients/treehouse-mobile`
  and `docs/treehouse-mobile`). Read `clients/treehouse-mobile/AGENTS.md` before committing.
- Repo rule: no new test may assert on the text of source files. This check reads the built bundle,
  which is an artifact, not source; that is allowed.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"   # Node 22
```

| Purpose | Command | Expected |
|---|---|---|
| Install | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-mobile ci && npm --prefix clients/treehouse-tauri-shell ci` | exit 0 (the last install is for the workflow contract test in step 4, which imports `yaml`) |
| Export | `cd clients/treehouse-mobile && env -u EXPO_PUBLIC_TREEHOUSE_DEMO -u EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN npx expo export --platform ios --output-dir "${TMPDIR:-/tmp}/treehouse-export"` | exit 0, a bundle under `_expo/static/js/ios/` |
| Fence check (new) | `cd clients/treehouse-mobile && npm run export:fence` | exit 0 |
| Existing gates | `cd clients/treehouse-mobile && npm run typecheck && npm run test:core` | exit 0 (needs `MIX_ENV=test ~/.asdf/shims/mix compile` and the built TS client first) |
| Progress rule | `scripts/check_treehouse_mobile_progress.sh` (read its header for arguments) | exit 0 |

Check the current Expo CLI flags with `npx expo export --help` before relying on the table.

## Scope

**In scope**: `clients/treehouse-mobile/package.json` (two scripts);
`clients/treehouse-mobile/test/support/export_fence.mts` (create);
`clients/treehouse-mobile/.gitignore` (one line);
`.github/workflows/flagship.yml` (two steps in `treehouse_mobile`);
`docs/treehouse-mobile/PROGRESS.md` (the required log line).

**Out of scope**: app source, `metro.config.cjs`, `app.json`, lint setup, any simulator or device
job, and the other workflow jobs.

## Git workflow

- Branch `claude/692-ci-mobile-export` from `origin/main`. Commit style: `ci(treehouse-mobile): ...`.
- Each commit touching `clients/treehouse-mobile` must also edit `docs/treehouse-mobile/PROGRESS.md`.
- Do not push or open a PR unless told. `.github/workflows` diffs need a second independent review.

## Steps

### Step 1: Run the export by hand and record what it produces

Run the Install and Export commands. Note the bundle path and size, and whether the output is a
Hermes bytecode file (`.hbc`) or plain JavaScript. String literals survive in both, but confirm
with `grep -c 'Treehouse' <bundle>` that a known app string is found (so the grep is meaningful).

**Verify**: export exits 0 and the known-string count is at least 1.

### Step 2: Add the fence script

Create `test/support/export_fence.mts`: it takes the export directory as its argument, reads every
file under `_expo/static/js/`, and fails (non-zero exit, listing file and literal) if any contains
one of: `lattice-demo-wss`, `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, `DEMO_KEYS_PUBLIC`,
`Their keys are public`, `Run Self-check`, `demo-endpoints.json`, and the self-check module's
developer strings `treehouse_selfcheck_throwaway_v1`, `treehouse_selfcheck_v1.db` and
`9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60` (the RFC 8032 test seed in
`src/native/selfcheck.ts`), so the module cannot enter the bundle without its UI label unnoticed. It also fails if no bundle file
is found or if the known app string from step 1 is absent. Add scripts:
`"export:release": "expo export --platform ios --output-dir .export-ci"` and
`"export:fence": "npm run export:release && tsx test/support/export_fence.mts .export-ci"`.
Add `.export-ci/` to `clients/treehouse-mobile/.gitignore` (it exists and has no pattern for it;
`git check-ignore -v clients/treehouse-mobile/.export-ci` confirms afterwards).

**Verify**: `npm run export:fence` exits 0 with the demo variable unset.

### Step 3: Prove the check can fail

Run `EXPO_PUBLIC_TREEHOUSE_DEMO=1 npm run export:fence`. The demo modules are required only when
`EXPO_PUBLIC_TREEHOUSE_DEMO === "1"` in a release build (`src/composition.tsx:26`); the origin
variable only selects the origin once the demo is on, so setting it alone proves nothing.

**Verify**: it exits non-zero and names at least one literal. If it exits 0, the fence does not
depend on that variable at build time: STOP and report.

### Step 4: Wire it into CI

In `treehouse_mobile`, after "Core suite", add a step "Release bundle and demo fence" with
`working-directory: clients/treehouse-mobile` and `run: npm run export:fence`, with
`EXPO_PUBLIC_TREEHOUSE_DEMO` and `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` explicitly empty in `env:` and
`EXPO_NO_TELEMETRY: "1"`.
Raise the job's `timeout-minutes` only if the measured export time requires it.

**Verify**: `cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs` passes (it
pins parts of this workflow), and `npm run typecheck && npm run test:core` still pass.

## Done criteria

- [ ] `npm run export:fence` exits 0 with the demo variable unset and non-zero with it set
- [ ] `grep -n 'export:fence' .github/workflows/flagship.yml` shows the new step in `treehouse_mobile`
- [ ] `node test/enrollment_ci_contract.mjs` (in `clients/treehouse-tauri-shell`) passes
- [ ] `docs/treehouse-mobile/PROGRESS.md` has the log line for this change
- [ ] `git status --short` shows only in-scope files (no `.export-ci` directory tracked)

## STOP conditions

- `expo export` needs network access beyond the npm registry, an Expo account, or a simulator.
- The export takes more than 15 minutes on a hosted runner.
- Step 3 does not fail.
- The export fails on `main` before any change (a real bundling break): report it as a finding; do not fix app code under this plan.

## Maintenance notes

- New fenced literals belong in the script's list in the same PR that introduces them.
- This is still Core-tier evidence. It proves the bundle builds and is fenced; it does not prove the app runs on a simulator or device.
- Deferred: `expo install --check` (dependency compatibility) and lint, which `clients/treehouse-mobile/AGENTS.md` asks for but the package cannot run today.
