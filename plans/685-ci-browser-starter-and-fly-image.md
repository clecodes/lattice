# Plan 685: CI builds the browser starter and the Fly demo image

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- .github/workflows/flagship.yml .github/scripts clients/lattice-browser-starter deploy/fly-demo`
> If any of these changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (lands before plans 688 and 692, which edit the same workflow file)
- **Category**: dx
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

`clients/lattice-browser-starter` is one of the two public demo surfaces, and the Fly image
(`deploy/fly-demo/Dockerfile`) builds it. No CI job typechecks, builds or tests the starter, and no
job builds the image. On 2026-11-30 a duplicate declaration broke the starter build on `main` and was
found only when the Fly image was built by hand (commit `9f253dec`, "duplicate declaration broke the
starter build"). After this plan, a change to the starter, the shell kit, the TS client, or the
deploy files cannot merge with a broken starter or an unbuildable image.

## Current state

- `.github/workflows/flagship.yml` is the only workflow that gates merges. It has a `changes` job
  that classifies changed paths into flags, product jobs gated on those flags, and a `required`
  fan-in job. `grep -n 'browser-starter' .github/workflows/*.yml` prints nothing today.
- Classifier (inside the `changes` job, `flagship.yml:56-77`):

```sh
core=false; township=false; treehouse=false; legacy=false; mobile=false; docs=false
...
  case "$path" in
    ...
    clients/lattice-shell-kit/*) treehouse=true; mobile=true ;;
    ...
    clients/treehouse-mobile/*|docs/treehouse-mobile/*) mobile=true ;;
    ...
    docs/*|*.md) docs=true ;;
    *) core=true ;;
  esac
...
if [ "$core" = true ]; then township=true; treehouse=true; legacy=true; mobile=true; fi
for k in core township treehouse legacy mobile; do echo "$k=${!k}" >> "$GITHUB_OUTPUT"; done
```

  Today `clients/lattice-browser-starter/*`, `deploy/*` and `fly.toml` fall to `*) core=true`, which
  runs every job except one that builds the starter.
- The model job to copy is `treehouse_mobile` (`flagship.yml:775-852`): `needs: changes`,
  `if: needs.changes.outputs.mobile == 'true'`, `permissions: contents: read`, checkout and
  setup-node pinned by commit SHA, `npm ci` per package, then the package scripts.
- Starter scripts (`clients/lattice-browser-starter/package.json`): `typecheck` = `vue-tsc --noEmit`,
  `build` = `npm run typecheck && vite build`, `test` = `tsx --preserve-symlinks test/custody_and_products.ts`.
  Its `file:` dependencies are `../lattice-client` (consumed through built `dist/`) and
  `../lattice-shell-kit` (source only).
- The Dockerfile builds in this order: `npm --prefix clients/lattice-client ci` and `run build`,
  copy `clients/lattice-shell-kit`, `npm --prefix clients/lattice-browser-starter ci` and `run build`,
  root `npm ci --omit=optional`, then in the runtime stage `mix deps.get --only prod`, `mix compile`,
  and `mix assets.build` for `apps/township_web`.
- Fan-in: the `required` job lists its `needs:` (`flagship.yml:1999`) and runs
  `.github/scripts/required_job_results.sh`, which accepts `success` or `skipped` for product jobs.
- `clients/treehouse-tauri-shell/test/enrollment_ci_contract.mjs` pins the text of some existing
  jobs by SHA-256 digest. Adding a new job and a new classifier flag must not change those digests,
  but the test must be run to prove it.
- Every third-party action in the workflow is pinned by 40-character commit SHA. Reuse the SHAs that
  already appear in the file; do not introduce a new action.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Node 22 on PATH (local) | `export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"; node --version` | `v22.x` |
| Starter install | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/lattice-browser-starter ci` | exit 0 |
| Starter gates | `npm --prefix clients/lattice-browser-starter run build && npm --prefix clients/lattice-browser-starter test` | exit 0 |
| Workflow contract | `npm --prefix clients/treehouse-tauri-shell ci && (cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs)` | all tests pass |
| Fan-in test | `node --test scripts/tests/required_job_results.mjs` | pass |
| Image build (needs Docker) | `docker build -f deploy/fly-demo/Dockerfile -t lattice-demo:ci .` | exit 0 |

## Scope

**In scope**: `.github/workflows/flagship.yml`; `scripts/tests/` (one new test file, optional, see step 4).

**Out of scope**: the starter's source, the Dockerfile, `fly.toml`, any deploy to Fly, every other
job's steps, `clients/treehouse-tauri-shell/test/enrollment_ci_contract.mjs` (if it fails, STOP).

## Git workflow

- Branch `claude/685-ci-browser-starter` from `origin/main`.
- Conventional commit subjects, as in `git log`: `ci(flagship): ...`.
- Do not push or open a PR unless told. A diff under `.github/workflows` needs a second independent
  review under the repo's working policy; say so in your report.

## Steps

### Step 1: Confirm the starter gates pass locally

Run the "Starter install" and "Starter gates" commands. If `npm test` needs a running relay or a
BEAM build, note it and use only `run build` (typecheck plus Vite build) in step 3.

**Verify**: both commands exit 0.

### Step 2: Add a `starter` flag to the classifier

In the `changes` job: add `starter=false` to the initialisation line; add `starter=true` to the
`workflow_dispatch`/unknown-base branch; add `starter=true` to the existing
`clients/lattice-shell-kit/*` arm; add `starter=true` to the `if [ "$core" = true ]` line; add
`starter` to the `for k in ...` output loop and to the job's `outputs:` map (copy the `mobile` line).

Also split `apps/township_web/*` out of the first (township) arm into its own arm placed directly
above it: `apps/township_web/*) township=true; starter=true ;;`. The Dockerfile copies
`apps/township_web` and runs its production asset build, so a Township-only change must run the
image job. Leave the other paths in the township arm as they are.

Do **not** add a case arm for `clients/lattice-browser-starter/*`, `deploy/*` or `fly.toml`. Those
paths fall to `*) core=true` today, which runs every job, and they must keep doing so: this plan
adds coverage and removes none. With the edits above, a core change turns `starter` on, and so does
a shell-kit change (which is not core) or a `apps/township_web` change.

**Verify**: `grep -c 'starter' .github/workflows/flagship.yml` prints at least 7. Then compare
old and new arms: `git diff -U0 .github/workflows/flagship.yml | grep '^[-+] '`. Modified lines show
as a `-` line followed by a `+` twin. Each `-` line (the initialiser, the `workflow_dispatch` branch,
the shell-kit arm, the `if [ "$core" = true ]` line, the `for k in` line, the `echo` line) must have a
`+` twin that is the same text plus `starter`. One exception: the township arm's `-` line has a `+`
twin that is the same text with only the `apps/township_web/*` pattern removed, plus the one new
`apps/township_web/*)` line. Every other path pattern on that arm must still be present, character
for character. A `-` line with no twin, or a path pattern that disappeared, is a removed route: STOP.
Also run `grep -n 'apps/township_web/\*) township=true; starter=true' .github/workflows/flagship.yml`
(one match) and confirm `grep -n 'apps/township_web/\*|' .github/workflows/flagship.yml` prints nothing.

### Step 3: Add the `browser_starter` job

Add a job after `treehouse_mobile`, modelled on it: `name: Browser starter and demo image`,
`needs: changes`, `if: needs.changes.outputs.starter == 'true'`, `runs-on: ubuntu-latest`,
`timeout-minutes: 30`, `permissions: contents: read`. Steps: checkout (same SHA and
`persist-credentials: false`), setup-node 22 (same SHA; `cache-dependency-path` listing the three
lockfiles), the install commands from the table, `npm run build` and `npm test` in
`clients/lattice-browser-starter`, then `docker build -f deploy/fly-demo/Dockerfile -t lattice-demo:ci .`
(no push, no login, no secrets). Add `browser_starter` to the `required` job's `needs:` list.

**Verify**: the "Workflow contract" and "Fan-in test" commands pass.

### Step 4: Prove the break is caught

Temporarily add a duplicate `const` declaration to `clients/lattice-browser-starter/src/App.vue`
script block, run `npm --prefix clients/lattice-browser-starter run build`, confirm it exits
non-zero, then revert the edit.

**Verify**: `git status --short clients/lattice-browser-starter` prints nothing.

## Done criteria

- [ ] `grep -n 'browser_starter' .github/workflows/flagship.yml` shows the job and the `required.needs` entry
- [ ] `cd clients/treehouse-tauri-shell && node test/enrollment_ci_contract.mjs` passes
- [ ] `node --test scripts/tests/required_job_results.mjs` passes
- [ ] `docker build -f deploy/fly-demo/Dockerfile -t lattice-demo:ci .` exits 0 (or, with no Docker locally, the hosted run's job is green)
- [ ] `git status --short` shows only `.github/workflows/flagship.yml`

## STOP conditions

- `enrollment_ci_contract.mjs` fails after your edit (a pinned digest moved): revert and report which pin.
- The starter's `npm test` needs a relay or network: keep `run build` only and report.
- The Docker build needs a secret or a network host other than package registries.

## Maintenance notes

- A new consumer of `clients/lattice-shell-kit` must add its flag to that classifier arm.
- The image build is the slowest step; if it passes 15 minutes, add a Docker layer cache rather than dropping it.
- Not done here: deploying the image, digest-pinning the base images (`node:22-bookworm-slim`, `caddy:2-alpine`).
