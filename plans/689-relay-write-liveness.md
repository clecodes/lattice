# Plan 689: A relay whose log no longer round-trips says so at boot, and a damaged dump is an error, not a crash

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
- **Risk**: LOW–MED (step 2 can stop a boot that used to succeed)
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `88d406b6`, 2026-12-06; line cites refreshed against `f22b3a17` on 2026-12-07 (PR #289 shifted `holder.ex` below line 465 by 9)

## Why this matters

The carrier server's `Holder` process owns one path-backed op log. Two conditions leave it running
and serving reads while every write ("relay") is refused, with nothing but a telemetry event to say
so. (a) Every relay first checks that the file on disk equals `Log.dump_bytes/1` of the in-memory
log; boot never makes that check, so if a code or OTP change ever makes dump-after-restore differ
from the file, the instance boots, reports ready, and refuses every write. (b) One persistence step
that exceeds the 4-second timeout sets `persistence_fenced: true`, which nothing ever clears; the
public demo's Fly health check uses `/livez`, which stays 200, so the machine is never restarted. (Condition (b) is described here for context; its fix is ledger row 721, not this plan.) A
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

  `load_source({:path, path})` calls `restore_path/1` (`:677-689`): cleanup temps, `Log.restore(path)`,
  `validate_log(log)`. `rehearse_durability/3` (`:902-914`) runs only for relay-enabled path holders
  (a non-empty `relay_realms` list).
- `holder.ex:754-769`, the check every relay makes and boot does not:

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
- Fencing: `holder.ex:725-732` (`persistence_refusal/3` sets `persistence_fenced: true` for any
  non-`:unchanged` disposition) and `:792-809` (the timeout branch calls `fence_write(context)` and
  returns `{:error, :persistence_timeout, :ambiguous}`). No clause sets the flag back to `false`.
  `holder.ex:219-220`: `handle_call(:ready?, ...)` returns `{:error, :persistence_ambiguous}` when
  fenced, so only `/readyz` reports it. `holder.ex:450` refuses every later relay.
- `holder.ex:816-817`: `fence_write(%{owner: nil})` is a no-op; with a release owner it calls
  `ReleaseGate.fence_writes/2`. Every server started with a manifest, the public demo included, has a release gate and an owner, so the fence is real there (recovery is design row 721, not this plan).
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

**In scope**: `holder.ex`;
`apps/lattice_core/lib/lattice/log.ex` (`restore/1` only); the three server test files,
`log_restore_fresh_vm_test.exs`.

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
one byte to the file, start a relay-enabled holder, assert start fails with `{:source_error, :disk_encoding_drift}` (the existing catch-all at `holder.ex:192` wraps the reason; add no new `init/1` branch);
and a case showing a read-only holder on the same file still starts (if `Log.restore` accepts the
trailing byte; if it does not, assert the existing error instead and say so).

**Verify**: the server tests pass.

### Step 3: removed from this plan (2026-12-07)

An earlier version made a fenced holder exit so its supervisor would restart it, gated on the
instance having no release owner. That gate is wrong: any server started with a manifest, which
includes the public demo (`pilot_node.exs`), creates a `ReleaseGate` and passes its owner to every
route (`application.ex:43-45`, `:118-123`; `runtime.ex:205-214`), so the option would never be set
where it is needed. Whether a restarted holder can accept writes again also depends on the gate's
write latch, which this plan did not examine. Recovery from a fenced holder is ledger row 721, a
design row. Do not implement `exit_on_fence` here.

## Done criteria

- [ ] `grep -n 'disk_encoding_drift' apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex` has a match on the startup path
- [ ] `$MIX test apps/lattice_carrier_server/test` passes, with the new tests named above
- [ ] `$MIX test apps/lattice_core/test/lattice2` passes
- [ ] `$MIX format --check-formatted` exits 0
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- `Log.restore` already rejects a file with trailing bytes in a way that makes step 2's check unreachable; report what input does reach it.

## Maintenance notes

- Any new field on `Lattice.Op` or `Lattice.Delegation` must keep dump-after-restore the identity, or step 2 will (correctly) stop boot. `downgrade_structs/1` in `log.ex` is where that is handled.
- Deferred: an explicit operator "unfence after rehearsal" path for release-owned holders.
