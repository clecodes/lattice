# Plan 760: Repository guard files and a workflow contract test

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding H5
(the part that lives in the repository) and two Low items.

## Status

IN PROGRESS (PR #311). The Design section below is as built, not as first written: the first
version scanned workflow text and did not survive review (decision D-1007). One pull request. It edits `.github/workflows`, so a second independent review is required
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
  (`node --test scripts/tests/required_job_results.mjs`, `client_dist_guard.mjs`).
- The repository has no YAML parser (root `package.json` has three dev dependencies, none of them
  one). `scripts/tests/fly_image_dockerfile.mjs` reads `flagship.yml` as text and cuts out the
  part it needs; do the same.
- Every `uses:` in the three workflows already names a 40-character commit SHA, and neither
  `formal.yml` nor `popcorn-spike.yml` names a secret or an environment.

## Design

`scripts/tests/workflow_secret_boundary.mjs` parses every file in `.github/workflows` with the
YAML parser in Ruby's standard library (through `spawnSync`; Ruby is on the hosted Ubuntu runner)
and checks the parsed documents with one pure function that returns a list of violations. A file
the parser refuses, or one with no `jobs` mapping, is itself a violation. If `ruby` is missing
the test fails. Rules:

1. The `environment` key appears only on the job `android_pilot` in `flagship.yml`.
2. No expression outside that job reads the `secrets` context, other than `GITHUB_TOKEN`, and no
   other job passes `secrets:` to a reusable workflow.
3. That job's `if:` is a chain of `&&` tests, one of which is
   `github.ref == 'refs/heads/main'`. Any other shape is reported, on purpose.
4. No workflow has a `pull_request_target` trigger.
5. Every `uses:` that is not a local path names a 40-character commit SHA.

The suite has two halves. The first runs the function on the real workflow files and expects no
violations. The second runs it on small workflow texts written in the test, each breaking exactly
one rule, and expects exactly that violation. It also holds harmless text that must not trip the
check. The second half is what shows the check can fail.

The test is a tripwire for accidental or careless changes. It is not a defence against an author
who sets out to defeat it: that author can edit the test in the same pull request. Review of
workflow changes (a ruleset on `main` and `CODEOWNERS`, row 790) is the control for that.

If a new workflow legitimately needs a secret, the rule list in the test is the place to change,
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
  violations, each of the five negative cases reports its one violation, and the unreadable layout
  is reported.
- `node --test scripts/tests/required_job_results.mjs` and `client_dist_guard.mjs` pass.
- `git diff --stat origin/main...HEAD` lists exactly the three files in Scope, and the
  `flagship.yml` diff is one added step. `git status --short` is empty.

## STOP conditions

- A real workflow breaks one of the five rules today. Report which, and do not weaken the rule.
- The step cannot be added without changing a job's `needs`, `if:` or the `required` job.
- The check cannot be written without a new npm dependency or a parser the runner lacks.

## Maintenance notes

`CODEOWNERS` follows in its own pull request once the operator names the owner account. Row 765
adds a workflow file; this test covers it without a change.
