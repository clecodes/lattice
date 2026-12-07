# Plan 689: A relay that can no longer accept writes says so at boot or restarts, instead of refusing forever

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex apps/lattice_carrier_server/lib/lattice_carrier_server/health.ex apps/lattice_core/lib/lattice/log.ex`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: MED (step 3 changes when the Holder process exits)
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The carrier server's `Holder` process owns one path-backed op log. Two conditions leave it running
and serving reads while every write ("relay") is refused, with nothing but a telemetry event to say
so. (a) Every relay first checks that the file on disk equals `Log.dump_bytes/1` of the in-memory
log; boot never makes that check, so if a code or OTP change ever makes dump-after-restore differ
from the file, the instance boots, reports ready, and refuses every write. (b) One persistence step
that exceeds the 4-second timeout sets `persistence_fenced: true`, which nothing ever clears; the
public demo's Fly health check uses `/livez`, which stays 200, so the machine is never restarted. A
third, smaller defect: `Log.restore/1` can raise on a damaged dump instead of returning an error.

## Current state

All paths are under `apps/lattice_carrier_server/lib/lattice_carrier_server/` unless noted.

- `holder.ex:161-173`, startup:

```elixir
with {:ok, lease} <- startup_lease(owner, key),
     {:ok, log} <- load_source(source),
     :ok <- rehearse_durability(source, relay_realms, durability),
     :ok <- startup_complete(owner, lease, key) do
```

  `load_source({:path, path})` calls `restore_path/1` (`:673-680`): cleanup temps, `Log.restore(path)`,
  `validate_log(log)`. `rehearse_durability/3` (`:893-905`) runs only for relay-enabled path holders
  (a non-empty `relay_realms` list).
- `holder.ex:745-760`, the check every relay makes and boot does not:

```elixir
defp disk_matches(path, log) do
  expected = Log.dump_bytes(log)
  ...
      case :file.read(file, byte_size(expected) + 1) do
        {:ok, ^expected} -> :ok
        _ -> {:error, :disk_history_diverged}
```

- `apps/lattice_core/lib/lattice/log.ex:294-296`:
  `:erlang.term_to_binary({:lattice_log_dump_v1, downgrade_structs(log)}, [:deterministic])`.
  The comment below it says dump after restore is the identity on old dumps; that is the invariant
  boot should check.
- Fencing: `holder.ex:716-723` (`persistence_refusal/3` sets `persistence_fenced: true` for any
  non-`:unchanged` disposition) and `:783-800` (the timeout branch calls `fence_write(context)` and
  returns `{:error, :persistence_timeout, :ambiguous}`). No clause sets the flag back to `false`.
  `holder.ex:219-220`: `handle_call(:ready?, ...)` returns `{:error, :persistence_ambiguous}` when
  fenced, so only `/readyz` reports it. `holder.ex:450` refuses every later relay.
- `holder.ex:807-808`: `fence_write(%{owner: nil})` is a no-op; with a release owner it calls
  `ReleaseGate.fence_writes/2`. The public demo runs with no release owner; the packaged pilot
  release has one.
- Supervision: `application.ex:59` uses `strategy: :rest_for_one`, so a Holder restart also restarts
  its listener. A restarted Holder runs `init/1` again: restore from disk, rehearse durability.
- `apps/lattice_core/lib/lattice/log.ex:329-339`: `restore/1` has no `rescue`. After
  `safe_binary_to_term` it calls `upgrade_structs(log)`, which pattern-matches on op structs and
  raises on a term-valid dump with the wrong shape. `restore_verified_bytes` in the same file does
  rescue; copy its approach.
- `fly.toml:25-30` checks `GET /livez`. `health.ex:128-129` answers 200 unconditionally.
- Tests live in `apps/lattice_carrier_server/test/`: `durability_test.exs` (see "a stalled durable
  relay is refused within a bounded time and the holder survives" at line 209), `holder_test.exs`,
  `health_test.exs`; and `apps/lattice_core/test/lattice2/log_restore_fresh_vm_test.exs`.
- Conventions: typed `{:error, atom}` refusals, never a raise, on anything reachable from disk or a
  peer; every module has `@moduledoc`; code is `mix format` clean.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
MIX=~/.asdf/shims/mix     # plain `mix` is a broken shim on the maintainer's machine; in CI plain mix works
```

| Purpose | Command | Expected |
|---|---|---|
| Format | `$MIX format --check-formatted` | exit 0 |
| Server tests | `$MIX test apps/lattice_carrier_server/test/holder_test.exs apps/lattice_carrier_server/test/durability_test.exs apps/lattice_carrier_server/test/health_test.exs` | all pass |
| Log tests | `$MIX test apps/lattice_core/test/lattice2/log_restore_fresh_vm_test.exs apps/lattice_core/test/lattice2/log_sync_test.exs` | all pass |
| Whole app | `$MIX test apps/lattice_carrier_server/test` | all pass |

## Scope

**In scope**: `holder.ex`; `runtime.ex` and `apps/lattice_carrier_server/lib/lattice_carrier_server.ex`
(passing one start option, step 3 only);
`apps/lattice_core/lib/lattice/log.ex` (`restore/1` only); the three server test files,
`demo_slots_test.exs` (one assertion) and `log_restore_fresh_vm_test.exs`.

**Out of scope**: `ReleaseGate`, the operator modules, `demo_admission.ex`, `demo_slots.ex`,
`health.ex` response codes, `fly.toml`, `deploy/` (plan 686 owns the Caddy side), and the dump
format itself.

## Git workflow

- Branch `claude/689-relay-write-liveness` from `origin/main`. Commit style: `fix(carrier): ...`, one commit per step.
- Do not push or open a PR unless told.

## Steps

### Step 1: `Log.restore/1` returns an error instead of raising

Wrap the `upgrade_structs/1` call so any exception becomes `{:error, :corrupt_dump}`, as
`restore_verified_bytes` already does. Add a test in `log_restore_fresh_vm_test.exs` (or the nearest
restore test) that writes `:erlang.term_to_binary({:lattice_log_dump_v1, %Lattice.Log{ops: :not_a_map}})`
to a temp file and asserts `Lattice.Log.restore(path) == {:error, :corrupt_dump}`.

**Verify**: the log tests pass.

### Step 2: Boot refuses a log that does not re-serialize to its own bytes

In `holder.ex`, for relay-enabled path holders only (the same clause head as
`rehearse_durability({:path, path}, [_realm | _realms], durability)`), call `disk_matches(path, log)`
after `load_source` and map a mismatch to `{:error, :disk_encoding_drift}` so `init/1` stops with
that reason. Read-only holders keep booting. Add a `holder_test.exs` case: write a valid dump, append
one byte to the file, start a relay-enabled holder, assert start fails with `:disk_encoding_drift`;
and a case showing a read-only holder on the same file still starts (if `Log.restore` accepts the
trailing byte; if it does not, assert the existing error instead and say so).

**Verify**: the server tests pass.

### Step 3: A fenced holder exits only where a restart is guaranteed to follow

Holders are supervised in two ways, and only one of them restarts:

- Manifest instances are started by `Runtime` through
  `LatticeCarrierServer.Runtime.RouteOwner` with `restart: :permanent` (`runtime.ex:286-292`). A
  holder that exits there is restarted and re-proves durability in `init/1`.
- Demo slot instances are started with `restart: :temporary` (`demo_slots.ex:565`); the module doc
  says "A crashed slot instance also stays down until the next boot". An exit there could turn a
  write refusal into a slot that is down until the machine restarts. Slots must keep today's behaviour.

`Runtime.start_route/2` passes options to `LatticeCarrierServer.start_link/1`, whose `init/1` builds
the Holder child from an explicit option list (`lattice_carrier_server.ex:66-74`) and drops anything
else. Forward the new option there with `Keyword.get(opts, :exit_on_fence, false)`.

So add a holder start option `exit_on_fence` (default `false`). Trace how `Runtime` and
`RouteOwner` pass options down to `Holder.start_link` and set `exit_on_fence: true` only on that
path, and only when the instance has no release owner (`release_owner: nil`, `runtime.ex:241`).
Do not set it in `demo_slots.ex`.

Where `persistence_refusal/3` and the timeout branch set `persistence_fenced: true`: when
`exit_on_fence` is true, reply to the caller as today and then stop the process with
`{:stop, {:shutdown, :persistence_ambiguous}, reply, state}`. Otherwise keep today's behaviour
exactly. Update the test at
`durability_test.exs:209`: for a holder started with `exit_on_fence: true`, assert the caller gets
the bounded refusal, the process exits with `{:shutdown, :persistence_ambiguous}`, and a holder
restarted on the same path accepts a relay. Keep the existing case (no option) asserting the holder
survives and stays fenced, and add an assertion in `demo_slots_test.exs` that a slot's holder is
started without the option. Also test the forwarding through the `Runtime` startup path: in the existing server test that starts a manifest instance through `Runtime` (find it with `grep -rln 'Runtime' apps/lattice_carrier_server/test`; that test file is in scope, and `runtime_isolation_test.exs` is in scope if it is the one). The assertion that the restarted instance accepts a relay is required, not optional, assert the instance's holder was started with `exit_on_fence: true` (and, where practical, that a fenced manifest holder is restarted).

**Verify**: the whole-app server tests pass and `$MIX format --check-formatted` exits 0.

## Done criteria

- [ ] `grep -n 'disk_encoding_drift' apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex` has a match on the startup path
- [ ] `grep -n ':shutdown, :persistence_ambiguous' apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex` has a match
- [ ] `$MIX test apps/lattice_carrier_server/test` passes, with the three new or changed tests named above
- [ ] `$MIX test apps/lattice_core/test/lattice2` passes
- [ ] `$MIX format --check-formatted` exits 0
- [ ] `grep -n 'exit_on_fence' apps/lattice_carrier_server/lib/lattice_carrier_server/demo_slots.ex` prints nothing
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- You cannot trace a single path by which `Runtime`/`RouteOwner` passes start options to the Holder, or slots and manifest instances share that path so the option cannot be set for one and not the other.
- Step 3 makes any existing test in `apps/lattice_carrier_server/test/operator/` or `release_test.exs` fail: revert step 3 and report.
- A restart loop appears in tests (the supervisor's restart intensity is exceeded).
- `Log.restore` already rejects a file with trailing bytes in a way that makes step 2's check unreachable; report what input does reach it.

## Maintenance notes

- Any new field on `Lattice.Op` or `Lattice.Delegation` must keep dump-after-restore the identity, or step 2 will (correctly) stop boot. `downgrade_structs/1` in `log.ex` is where that is handled.
- If persistence timeouts become frequent on the Fly volume, raise the timeout rather than removing the exit: the restart is what makes the failure visible to Fly.
- Deferred: an explicit operator "unfence after rehearsal" path for release-owned holders.
