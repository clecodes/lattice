# Plan 764: The Township page verifies its audit bundle once, not on every request

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding M9
(the part reachable on the public demo).

## Status

TODO. One pull request. Township is frozen under working-policy rule 10; this plan runs under the
security exception in decision D-1003, limited to the files in Scope.

## Why this matters

Every plain HTTP `GET /township` reads the audit bundle from disk, verifies every signature in it,
builds the read model and the causal replay, and signs three demo vouches. The route is public on
the demo host and needs no login, so anyone can make the server repeat that work as fast as they
can send requests.

The invariant to reach: after the application has started, a request for the page does no bundle
read and no signature check. The verified result is computed once and reused.

## Current state

`apps/township_web/lib/township_web/instrument_live.ex` on `b15c7c6b`:

```elixir
# :160
def mount(_params, _session, socket) do
  socket = initialize_action_intent(socket)

  case configured_projection(socket) do
    {:ok, projection_state} -> {:ok, apply_projection(socket, projection_state)}
    :disabled -> load_snapshot(socket)
  end
end

# :292
defp configured_projection(socket) do
  with true <- connected?(socket),
       server when not is_nil(server) <- projection_server() do
    subscribe_projection(server)
  else
    _disabled -> :disabled
  end
end

# :319
defp load_snapshot(socket) do
  case InstrumentSource.load() do
```

The first render of a LiveView is a disconnected mount, so `connected?(socket)` is false and
`load_snapshot/1` runs on every HTTP request, whether or not a carrier projection is configured.

`TownshipWeb.InstrumentSource.load/1` (`instrument_source.ex`) reads `:instrument_source` and
`:bundle_dir` from the application environment and calls `source.load(opts)`. The configured source
is `TownshipWeb.InstrumentSource.Bundle` (`config/config.exs:13-14`), whose `load/1` calls
`Township.AuditBundle.load_verified/1`, then `ReadModel.observe/2`, `ReadModel.replay/1` and
`demo_vouches/0` (three `Attestation.cast_vouch/3` signatures).

The supervision tree (`application.ex:10-13`) is PubSub, the optional `CarrierProjection`, then the
Endpoint.

Existing tests: `apps/township_web/test/township_web/instrument_source_test.exs` calls `load/1`
with explicit `bundle_dir:` options, and `instrument_live_test.exs` renders the page.

## Design

Add `TownshipWeb.InstrumentSource.Cache`, a supervised process started before the Endpoint.

- On start it calls the configured source once and stores the result, success or error, where a
  request can read it without messaging the process (`:persistent_term` or a protected ETS table
  with read concurrency).
- `InstrumentSource.load/0` with no options returns the stored result. `InstrumentSource.load/1`
  with any explicit option (`source:` or `bundle_dir:`) bypasses the cache and loads directly, so
  existing callers and tests keep their behaviour.
- An error result is stored too. Otherwise a missing or damaged bundle would bring back the
  per-request cost.
- `InstrumentSource.refresh/0` reloads and replaces the stored result. Nothing calls it on a
  request path. In production the bundle ships inside the image, so a restart is the refresh.
- If the cache process is not running (a test that starts the Endpoint alone), `load/0` falls back
  to a direct load.

What the page shows does not change: the disconnected render still shows the bundle snapshot and
the connected mount still switches to the live projection when one is configured. Serving the
projection's snapshot on the first render is not part of this plan.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
cd apps/township_web && ~/.asdf/shims/mix test
~/.asdf/shims/mix format --check-formatted
~/.asdf/shims/mix compile --warnings-as-errors
```

Read `AGENTS.md` in the worktree first for the preparation a fresh checkout needs.

## Scope

In scope:

- `apps/township_web/lib/township_web/instrument_source.ex`
- `apps/township_web/lib/township_web/instrument_source/cache.ex` (new)
- `apps/township_web/lib/township_web/application.ex`
- `apps/township_web/lib/township_web/instrument_live.ex`, only if the call site must change
- `apps/township_web/test/township_web/` test files, and a test-support source module under
  `apps/township_web/test/support/`

Out of scope: `apps/lattice_core` (including `Township.AuditBundle`), `CarrierProjection`, the Vue
assets, `config/` other than a test-only setting if one is unavoidable, `deploy/`, `plans/`,
`CLAUDE.md`, and every other Township or Toolshed file.

## Git workflow

The branch `claude/764-township-page-verify-once` already exists in the worktree. Commit there
with a conventional prefix naming row 764. Do not push; the workflow's last step does that.

## Steps

### Step 1: Failing test first

Add a source module in test support that implements the `TownshipWeb.InstrumentSource` behaviour,
counts its `load/1` calls, and returns a payload taken from the real bundle source so the page
renders. In a new test, configure it as `:instrument_source`, request `GET /township` ten times
through `Phoenix.ConnTest`, and assert the count. On `origin/main` the count is ten. Commit the
test with the assertion written for the fixed behaviour (one load, made at start) and confirm it
fails for that reason before writing the fix.

If the count on `origin/main` is already one, stop: the finding does not reproduce.

### Step 2: The cache

Implement the design above. Start the cache before the Endpoint in `application.ex`.

### Step 3: Tests for the edges

- An error result is loaded once and reused across ten requests; the page shows the same
  unavailable state as today.
- `refresh/0` causes exactly one more load, and the page then shows the new result.
- `load/1` with an explicit `bundle_dir:` does not read or write the stored result.
- With the cache process absent, `load/0` still returns a result.

No test may read source files as text.

### Step 4: Gates

The three commands above, then the Sobelow command for `apps/township_web` from `AGENTS.md`.

## Done criteria

- The step 1 test fails on `origin/main` and passes on the branch.
- `cd apps/township_web && mix test` passes with no test removed or skipped.
- `mix format --check-formatted` and `mix compile --warnings-as-errors` pass.
- `git diff --stat origin/main...HEAD` lists only files in Scope. `git status --short` is empty.

## STOP conditions

- The fix needs a change in `apps/lattice_core` or to what the page renders.
- An existing test fails for a reason other than the application now starting one more process.
- Storing the payload in `:persistent_term` would need a per-request update (it must be written
  only at start and on `refresh/0`).

## Maintenance notes

Read-side limits for the carrier routes are separate work (rows 716, 709, 745, 703). The demo
image must be rebuilt and deployed for this to reach the public host (row 766).
