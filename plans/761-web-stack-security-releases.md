# Plan 761: Move the web stack to releases with no open advisory

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding H4.

## Status

TODO. One pull request. No second review needed (no rule 3 path).

## Why this matters

`mix hex.audit` reports open security advisories against the packages that serve the public demo:
the Phoenix page at `/township` and `/live`, and the carrier WebSocket routes at `/ws/*`. Several are
rated HIGH. The fix is to move each package to a release with no open advisory and to raise the
declared floors so a later `mix deps.update` cannot go back.

This plan changes dependency versions only. It adds no CI audit step (that is row 765, which edits
`flagship.yml` and needs a second review).

## Current state

Run on `b15c7c6b` with Hex 2.6.0, Elixir 1.19.5, OTP 28.3.1. `mix hex.audit` exits 1. The full
output is saved at `/Users/nicholas/.claude/security-run-2026-12-09/761-hex-audit-baseline.txt`.
Advisories by package:

| Package | Locked | Advisories |
|---|---|---|
| bandit | 1.12.0 | 20 (15 HIGH) |
| cowlib | 2.16.0 | 8 (4 HIGH) |
| cowboy | 2.14.2 | 3 (1 HIGH) |
| phoenix | 1.8.9 | 2 (2 HIGH) |
| phoenix_live_view | 1.1.32 | 3 |
| plug | 1.20.3 | 1 |
| plug_crypto | 2.1.1 | 1 |
| phoenix_html | 4.3.0 | 1 |
| lazy_html | 0.1.11 | 1 (LOW) |

The review listed the first seven. `phoenix_html` and `lazy_html` come from the same audit run and
are in scope.

An older Hex printed only retired packages for this command, so "exits 0" proves something only
on a Hex that reports advisories. Record `mix hex.info` next to every audit result.

Where the packages are declared:

- `apps/township_web/mix.exs:33` `{:bandit, "~> 1.12"}`, `:37` `{:phoenix, "~> 1.8.9"}`,
  `:39` `{:phoenix_live_view, "~> 1.1.32"}`.
- `apps/lattice_carrier_server/mix.exs:38`, `apps/lattice_node_spike/mix.exs:30` and
  `apps/lattice_server/mix.exs:31`: `{:cowboy, "~> 2.12"}`.
- `cowlib`, `plug`, `plug_crypto`, `phoenix_html` and `lazy_html` are not declared; they arrive
  through the packages above.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
~/.asdf/shims/mix hex.info
~/.asdf/shims/mix hex.audit
~/.asdf/shims/mix deps.update <package> [<package> ...]
~/.asdf/shims/mix format --check-formatted
~/.asdf/shims/mix compile --warnings-as-errors
```

Read `AGENTS.md` in the worktree for the client preparation that `mix test` and `mix check` need
on a fresh checkout, and for the two Sobelow commands.

## Scope

In scope:

- `mix.lock`
- The version requirement of the packages in the table, in `apps/township_web/mix.exs`,
  `apps/lattice_carrier_server/mix.exs`, `apps/lattice_node_spike/mix.exs` and
  `apps/lattice_server/mix.exs`. Editing `apps/township_web/mix.exs` is covered by decision D-1003
  (the Township web app is served on the public demo).
- The smallest source change that a new release forces so the tree compiles without warnings and
  its tests pass, in those four apps only. See STOP conditions for the limit.

Out of scope: `.github/`, `deploy/`, any `package.json` or `Cargo` file, `plans/`, and every other
source file.

## Git workflow

The branch `claude/761-web-stack-releases` already exists in the worktree. Commit there with a
conventional prefix naming row 761, for example `fix(deps): row 761 ...`. Do not push; the
workflow's last step does that.

## Steps

### Step 1: Baseline

Run `mix deps.get`, then `mix hex.info` and `mix hex.audit`. Expect exit 1 and the packages in the
table. If the audit already exits 0, or Hex is older than 2.6.0 and prints only retired packages,
stop: the finding does not reproduce here.

### Step 2: Update only the affected packages

`mix deps.update bandit cowboy cowlib plug plug_crypto phoenix phoenix_live_view phoenix_html lazy_html`.
Then read `git diff mix.lock`. Every changed entry must be one of those nine packages or a package
one of them requires at a newer version (for example `thousand_island`, `websock_adapter`, `ranch`).
List each changed package with its old and new version in the commit message.

If `mix deps.update` leaves a package where it was because a requirement holds it back, find which
requirement and widen only that one, within the same major version.

### Step 3: Audit again

`mix hex.audit` must exit 0 on the same Hex version as step 1. If an advisory remains because no
fixed release exists, do not hide it: report the package, the advisory id and what the advisory
says about affected versions, and go on with the rest.

### Step 4: Raise the floors

For each declared package, set the requirement so its lowest allowed version is the one now locked
(for example `{:cowboy, "~> 2.12"}` becomes `{:cowboy, "~> 2.N"}` where `2.N.x` is the locked
release, or `">= 2.N.P and < 3.0.0"` when the fix is in a patch release). For the transitive
packages that had advisories (`cowlib`, `plug`, `plug_crypto`, `phoenix_html`), add an explicit
requirement with the fixed floor to the app that pulls them in, so the floor is recorded. Run
`mix deps.get` and confirm `mix.lock` does not change.

### Step 5: Gates

Run, one at a time:

1. `mix format --check-formatted`
2. `mix compile --warnings-as-errors`
3. `mix test` in `apps/township_web`, `apps/lattice_carrier_server`, `apps/lattice_server` and
   `apps/lattice_node_spike` (prepare the client packages first, as `AGENTS.md` says).
4. Both Sobelow commands from `AGENTS.md`.
5. `node scripts/tests/fly_image_dockerfile.mjs` if that file exists, since the demo image builds
   from this lockfile.

## Done criteria

- `mix hex.audit` exits 0 on Hex 2.6.0 or newer, with the `mix hex.info` output recorded; or it
  lists only advisories that have no fixed release, each named in the report.
- `git diff origin/main -- mix.lock` touches only the nine packages and packages they require.
- The requirement of every declared package has the fixed release as its floor.
- All five gates in step 5 pass. `git status --short` is empty.

## STOP conditions

- A fixed release exists only in a new major version (Phoenix 2, Bandit 2, Cowboy 3, Plug 2).
  Report which package and stop work on that package; finish the others.
- A new release needs more than about 30 changed source lines, or any change in behaviour, to
  keep the gates green.
- A committed vector or wire fixture changes.
- The lockfile diff includes a package unrelated to the nine.

## Maintenance notes

Row 765 adds the audit to CI so this does not recur. The demo image must be rebuilt and deployed
for this to reach the public host (row 766).
