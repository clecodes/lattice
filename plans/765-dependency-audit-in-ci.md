# Plan 765: Dependency audit in CI

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding H4
(so it does not recur). Do it with row 707.

## Status

TODO. Depends on row 761 (merged) and row 760 (merged). One pull request. It adds a file under
`.github/workflows`, so a second independent review is required (rule 3).

## Why this matters

The web stack fell behind on security releases and no check said so: `mix hex.audit` was last run
by hand, on a Hex version that reported only retired packages. Row 761 brings the lockfile up to
date once. This plan makes the audit run by itself.

The invariant to reach: when a pull request changes a dependency file, and once a week on `main`,
CI runs the three ecosystem audits and fails if a production dependency has an open advisory.

## Current state

- No workflow runs `mix hex.audit`, `npm audit` or `cargo audit`.
- Tracked lockfiles: `mix.lock`; `package-lock.json` at the root and in
  `clients/lattice-client`, `lattice-mobile-core`, `lattice-shell-kit`, `lattice-browser-starter`,
  `township-tauri-shell`, `treehouse-tauri-shell`, `treehouse-mobile`; `Cargo.lock` in
  `clients/treehouse-tauri-shell/src-tauri`, `clients/township-tauri-shell/src-tauri`,
  `clients/lattice-mobile-core/native`. There are also lockfiles under
  `apps/lattice_popcorn_spike` and `apps/township_bench`.
- `flagship.yml` has no path filter on purpose (its comment at the top says why): a required check
  that never starts blocks a merge. So the audit must not become a required check if it is
  path-filtered.
- Hex 2.6.0 reports advisories and exits 1 when it finds one (run on 2026-12-09; output saved at
  `/Users/nicholas/.claude/security-run-2026-12-09/761-hex-audit-baseline.txt`).

## Design

A new workflow, `.github/workflows/dependency-audit.yml`, separate from `flagship.yml`.

- Triggers: `pull_request` with a `paths` filter listing every tracked lockfile, every `mix.exs`,
  `package.json` and `Cargo.toml`, and the workflow file itself; `schedule` weekly; and
  `workflow_dispatch`.
- It is not added to the `required` job. Assumed, reversible: a path-filtered check cannot be
  required, and an advisory published overnight should not block unrelated pull requests. The
  weekly run on `main` is what surfaces those.
- `permissions: contents: read`. No secrets, no environment. Every action is pinned by commit SHA;
  reuse the SHAs `flagship.yml` already uses for checkout, the BEAM setup and Node setup.
- Three jobs, each a matrix or a loop over the lockfiles above:
  - **hex**: set up the same OTP and Elixir as `flagship.yml`, `mix deps.get`, print
    `mix hex.info`, run `mix hex.audit`.
  - **npm**: for each directory, `npm audit --omit=dev --audit-level=high`.
  - **cargo**: install `cargo-audit` at a pinned version with `--locked`, then `cargo audit` in
    each directory.
- The spike and bench lockfiles are listed in the workflow as not audited, with one line each
  saying why (not built into any shipped artifact). Assumed, reversible.
- An advisory with no fixed release is ignored by its id on the command line, with a comment
  giving the id, the reason and the date. No separate allowlist file.

Row 760's contract test reads every workflow file, so it checks this one for secrets,
environments and unpinned actions without a change.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
~/.asdf/shims/mix hex.info && ~/.asdf/shims/mix hex.audit
(cd clients/lattice-client && npm audit --omit=dev --audit-level=high)
cargo audit --version   # may be absent locally; say so if it is
node --test scripts/tests/workflow_secret_boundary.mjs
```

## Scope

In scope: `.github/workflows/dependency-audit.yml` (new). Nothing else.

Out of scope: `flagship.yml`, any lockfile or manifest, `dependabot.yml` (row 707), `plans/`.

## Git workflow

The branch `claude/765-dependency-audit-ci` already exists in the worktree. Commit there with a
conventional prefix naming row 765. Do not push; the workflow's last step does that.

## Steps

### Step 1: Baseline

Run each audit command locally in every directory the workflow will cover and record the result.
After row 761 all of them should be clean. If one is not, stop and report the advisory: the
workflow must not be born red, and the fix belongs in a dependency row, not here.

### Step 2: The workflow file

Write it as designed. Use `flagship.yml` as the model for the checkout step
(`persist-credentials: false`), the toolchain setup and the timeouts.

### Step 3: Check it

- `node --test scripts/tests/workflow_secret_boundary.mjs` passes with the new file present.
- Confirm by reading the file that it has the three jobs and the three triggers, and with
  `git ls-files` that every tracked lockfile from Current state is in the `paths` list.
- The path filter includes the workflow file, so the pull request for this plan starts the
  workflow. The hosted run is the real check; the coordinator reads it after the pull request
  opens.

## Done criteria

- Step 1's local audits are recorded, each clean or stopped on.
- The contract test passes with the new workflow file in the tree.
- `git diff --stat origin/main...HEAD` lists one file. `git status --short` is empty.

## STOP conditions

- A local audit reports an open advisory in a production dependency.
- The workflow would need a secret, a write permission or a change to `flagship.yml`.
- `cargo-audit` cannot be installed at a pinned version without building for more than about ten
  minutes on a hosted runner. Report it and propose the pinned prebuilt action instead.

## Maintenance notes

Row 707 (Dependabot configuration) would open the update pull requests this workflow asks for.
The audit is not required for merge by design; if the operator wants it required, it has to lose
its path filter first.
