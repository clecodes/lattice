# Plan 760: Repository guard files and a workflow contract test

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding H5
(the part that lives in the repository) and two Low items.

## Status

TODO. One pull request. It edits `.github/workflows`, so a second independent review is required
(rule 3). The `CODEOWNERS` file is not in this plan: it waits on the operator naming an owner
account that agents cannot act as (D-1002). The signing job split is row 783 (D-1006).

## Why this matters

Two things can be fixed in the tree today.

1. `.deja/` and `.playwright-mcp/` are untracked but not ignored. `.deja/` holds rules that an
   agent-memory tool lifts from review comments, so one `git add -A` would commit text that later
   agents read as instructions.
2. Nothing checks the shape of the workflows. Today one job, `android_pilot` in `flagship.yml`,
   names the `android-pilot` environment and reads the three signing secrets, and that job runs
   only on `main`. A later edit could name the environment in a second job, read a secret in a job
   that runs on pull requests, add a `pull_request_target` trigger, or use an action by tag. Each
   would pass every existing check.

The invariant to reach: both directories are ignored, and a test that runs on every pull request
fails when a workflow breaks one of the five rules under Design.

## Current state

- `.gitignore` has no entry for `.deja/` or `.playwright-mcp/` (`git check-ignore .deja` exits 1).
- `.github/workflows/` holds `flagship.yml`, `formal.yml` and `popcorn-spike.yml`.
- `flagship.yml:1782` is the only `environment:` key. Every `secrets.` reference is inside the
  `android_pilot` job (`:1822-1824`, `:1872`, `:1883-1884`). The job's `if:` at `:1773` requires
  `github.ref == 'refs/heads/main'`.
- Existing workflow tests live in `scripts/tests/` and run as steps at `flagship.yml:358-360`
  (`node --test scripts/tests/required_job_results.mjs`, `client_dist_guard.mjs`). Read
  `required_job_results.mjs` to see how this repo loads and inspects a workflow file, and do it
  the same way.

## Design

`scripts/tests/workflow_secret_boundary.mjs` exports one pure function that takes the parsed
workflows and returns a list of violations, and a `node --test` suite that calls it. Rules:

1. The `environment` key appears only on the job `android_pilot` in `flagship.yml`.
2. Every `secrets.<NAME>` reference other than `secrets.GITHUB_TOKEN` is inside that job.
3. That job's `if:` requires `github.ref == 'refs/heads/main'`.
4. No workflow has a `pull_request_target` trigger.
5. Every `uses:` that is not a local path names a 40-character commit SHA.

The suite has two halves. The first runs the function on the three real workflow files and
expects no violations. The second runs it on small workflow objects built in the test, one per
rule, each breaking exactly that rule, and expects exactly that violation. The second half is
what shows the check can fail; without it the suite would pass on any tree.

If a new workflow legitimately needs a secret, the rule list in this file is the place to change,
in a pull request that says so.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
node --test scripts/tests/workflow_secret_boundary.mjs
node --test scripts/tests/required_job_results.mjs
git check-ignore .deja .playwright-mcp
```

## Scope

In scope:

- `.gitignore`
- `scripts/tests/workflow_secret_boundary.mjs` (new)
- `.github/workflows/flagship.yml`: one added step beside the existing `node --test` steps, and
  nothing else

Out of scope: every other line of every workflow, `CODEOWNERS`, `.claude/`, `plans/`, the
`android_pilot` job body, and all source code.

## Git workflow

The branch `claude/760-repository-guard-files` already exists in the worktree. Commit there with
a conventional prefix naming row 760. Do not push; the workflow's last step does that.

## Steps

### Step 1: Baseline

Run `git check-ignore .deja .playwright-mcp`. On `origin/main` it exits 1 and prints nothing. If
it already exits 0 for both, the ignore half is done: say so and continue with the test.

### Step 2: Ignore entries

Add `.deja/` and `.playwright-mcp/` under the "Local editor/session artifacts" block of
`.gitignore`. Confirm `git check-ignore` now prints both.

### Step 3: The contract test

Write the function and both halves of the suite. Write the five negative cases first and confirm
each fails against a function that returns no violations, then implement the function.

### Step 4: Wire it in

Add `node --test scripts/tests/workflow_secret_boundary.mjs` as a step next to
`flagship.yml:358-360`, in the same job, with the same shape as its neighbours. Run
`node --test scripts/tests/required_job_results.mjs` to confirm the existing workflow test still
passes.

## Done criteria

- `git check-ignore .deja .playwright-mcp` prints both paths and exits 0.
- `node --test scripts/tests/workflow_secret_boundary.mjs` passes: the real workflows have no
  violations and each of the five negative cases reports its one violation.
- `node --test scripts/tests/required_job_results.mjs` and `client_dist_guard.mjs` pass.
- `git diff --stat origin/main...HEAD` lists exactly the three files in Scope, and the
  `flagship.yml` diff is one added step. `git status --short` is empty.

## STOP conditions

- A real workflow breaks one of the five rules today. Report which, and do not weaken the rule.
- The step cannot be added without changing a job's `needs`, `if:` or the `required` job.
- Loading the workflows needs a new npm dependency.

## Maintenance notes

`CODEOWNERS` follows in its own pull request once the operator names the owner account. Row 765
adds a workflow file; this test covers it without a change.
