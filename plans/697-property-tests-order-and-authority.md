# Plan 697: Property tests cover delivery order, authority operations, and list edits and deletes

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. This plan adds tests only. If a new property fails, that is a finding: report it; do
> not change engine code. Report your final status to whoever dispatched you; edit the
> `plans/README.md` row only if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- apps/lattice_core/test/lattice2/convergence_property_test.exs apps/lattice_core/test/lattice2/crdt_property_test.exs`
> If anything changed, compare the excerpts below with the live files.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (tests only)
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The project's central claims are that replicas holding the same ops converge to the same state and
the same quarantine set, and that the CRDT merges are commutative, associative and idempotent. The
property tests that back those claims are narrower than they read. The convergence property
compares realms only after a full sync, when every realm holds the same set, so it cannot detect a
bug where the result depends on the order ops arrived. Its action generator never produces a
revoke, a succession, a beacon, a leased grant or a heartbeat. The CRDT properties generate only
list inserts and compare only the visible value, so the edit and delete paths that carry message
edits and deletions in the chat app have no property at all. This plan adds the missing properties.

## Current state

- `apps/lattice_core/test/lattice2/convergence_property_test.exs`:
  - `:32-45`, the action generator: `:post`, `:title`, `:join`, `:leave`, `:lock`, `:unlock`,
    `:transfer`, `:partition`, `:heal`, `:sync`. Nothing else.
  - `:108-121`, property "a+d":

```elixir
sim = run(actions, seed)
states = Enum.map(@realms, &Sim.state(sim, &1))
quarantines = Enum.map(@realms, &Sim.authority(sim, &1).quarantine)
assert states |> Enum.uniq() |> length() == 1, "states diverged: #{inspect(states)}"
assert quarantines |> Enum.uniq() |> length() == 1, "quarantine sets diverged"
```

    `run/2` ends by healing and syncing everything, so all realms hold one op set.
  - The replica is created with a succession policy (`successor: "r1", dormant_ticks: 2`, near
    line 55) that no generated action exercises.
- `apps/lattice_core/test/lattice2/crdt_property_test.exs`:
  - `:50` builds OR-Sets with `OrSet.remove_elem(set, e)`.
  - `:66-74` compare `OrSet.value(...)` of merges, not the structures.
  - `:95-103` build lists only with `CausalList.insert(acc, id, value, {height, id})`.
    `CausalList.edit` and `CausalList.delete` appear in no property.
- Shuffled delivery exists only as fixed examples in
  `apps/lattice_core/test/lattice2/replica_reduce_test.exs` (near lines 74, 117, 134). Read them for
  how to deliver ops into a fresh log in a chosen order.
- Sim API (use these real signatures): `Lattice.Sim.new/4`, `create_replica/2` (`policies:`),
  `grant/4` (`ops:`, `expires_epoch:`), `transfer/5`, `succeed/4`, `request/4`, `command/5`,
  `beacon/3`, `partition/3`, `heal/3`, `sync_all/1`, `state/2`, `log/2`, `holder/3`, `identity/2`,
  `quarantined/3` (returns `false` or `{true, reason}`), `authority/2`.
  `Lattice.Log`: `op_ids/1`, `topo_ops/1`, `frontier/1`. `Lattice.Authority.analyze` returns the
  reasons map. Find how a revoke is authored with `grep -n 'revoke' apps/lattice_core/lib/lattice/sim.ex`.
- Property tests use StreamData (`use ExUnitProperties`, `check all(...)`), with `max_runs:` set per
  property. CI runs the full suite in the `unit` job with a 60-minute limit; keep each new property
  under about 30 seconds locally.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
MIX=~/.asdf/shims/mix     # plain `mix` is a broken shim locally; in CI plain mix works
```

| Purpose | Command | Expected |
|---|---|---|
| The two files | `$MIX test apps/lattice_core/test/lattice2/convergence_property_test.exs apps/lattice_core/test/lattice2/crdt_property_test.exs` | all pass |
| New file | `$MIX test apps/lattice_core/test/lattice2/delivery_order_property_test.exs` | all pass |
| Format | `$MIX format --check-formatted` | exit 0 |

## Scope

**In scope**: the two existing property test files; a new
`apps/lattice_core/test/lattice2/delivery_order_property_test.exs`.

**Out of scope**: everything under `apps/lattice_core/lib`. No engine change, even to fix a failure.

## Git workflow

- Branch `claude/697-property-tests-order-authority` from `origin/main`. Commit style: `test(core): ...`, one commit per step.
- Do not push or open a PR unless told.

## Steps

### Step 1: Delivery-order property

Create `delivery_order_property_test.exs`. Generate a scenario with the existing `run/2` approach
(copy the generator; do not import across test files), take the fully synced log of one realm, and
get its ops with `Log.topo_ops/1`. Then, for several random orders that respect dependencies
(repeatedly pick a random op whose dependencies are already delivered), deliver the ops into a fresh
log the way `replica_reduce_test.exs` does. Assert that for every order: the op id set is equal,
`Authority.analyze(...)`'s reasons map is equal, and the materialized state is equal to the
original realm's. Add a second property delivering in an order that does not respect dependencies
(a random shuffle through the sync delivery path that buffers missing dependencies) with the same
assertions. `max_runs: 150`.

**Verify**: the new file passes. A failure here is a STOP condition.

### Step 2: Authority actions in the generator

In `convergence_property_test.exs`, add actions for: a revoke of a previously granted delegation, a
succession claim by the configured successor, a root beacon at a small epoch, a grant with
`expires_epoch:`, and a heartbeat (if the Sim exposes one; skip with a comment if it does not).
Each new action must be a no-op when its precondition is absent (for example, nothing to revoke),
as the existing actions are. Keep the existing properties' assertions.

**Verify**: the convergence file passes at its existing `max_runs`.

### Step 3: List edit and delete, and structural equality

In `crdt_property_test.exs`: extend the list generator with `CausalList.edit` and
`CausalList.delete` steps against ids already inserted; add a property that merge is commutative,
associative and idempotent comparing the whole structure (`==` on the structs), not only the value;
change the OR-Set merge property to compare structures as well as values. If structural equality
fails where value equality holds, check whether the structure carries an order-dependent field
before concluding; report what differs.

**Verify**: the CRDT file passes; `$MIX format --check-formatted` exits 0.

## Done criteria

- [ ] `delivery_order_property_test.exs` exists with two properties and passes
- [ ] `grep -c 'revoke\|succeed\|beacon\|expires_epoch' apps/lattice_core/test/lattice2/convergence_property_test.exs` prints at least 4
- [ ] `grep -c 'CausalList.edit\|CausalList.delete' apps/lattice_core/test/lattice2/crdt_property_test.exs` prints at least 2
- [ ] The three test commands pass and `$MIX format --check-formatted` exits 0
- [ ] `git status --short` shows only the three test files

## STOP conditions

- Any new property fails on unmodified engine code. Save the failing seed and the shrunk
  counterexample in your report. That is a correctness finding for the maintainer, not something to
  work around by weakening the property.
- A new property takes more than 60 seconds locally at the stated `max_runs`.

## Maintenance notes

- Related gap found in the same audit: an op delivered with a reordered or duplicated dependency
  list is accepted on purpose (plan 691 was rejected for that reason). After row 717 makes the
  judges compare normalized lists, add a generator case that reorders `deps` and asserts the same
  verdicts and state.
- When a new authority op kind is added, add it to the generator in the same PR.
