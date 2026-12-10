# Plan 694: Delegation chains are validated once per delegation, not once per descendant

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- apps/lattice_core/lib/lattice/authority.ex`
> If it changed, compare the excerpts below with the live file; a mismatch is a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: LOW–MED (authority judge; verdicts must not change)
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

`Lattice.Authority` decides which ops a replica honors. For every delegation in the log it validates
the delegation's signature and then recurses into its parent, re-validating the parent's signature,
and the grandparent's, with no memo. A chain of D delegations therefore costs about D²/2 Ed25519
verifications on every analysis, and analysis runs on every state read on every reader (relay,
projection, phone-side BEAM tests). At roughly 130 microseconds per verification, a 300-deep chain
costs about 6 seconds and a 1,000-deep chain about a minute. Any holder of a delegation can extend a
chain, and nothing caps depth. This plan removes the quadratic term without changing any verdict.
A depth cap would change verdicts and needs matching TypeScript and Rust rules, so it is left as a
recorded decision, not done here.

## Current state

In `apps/lattice_core/lib/lattice/authority.ex`, `Delegation` is the alias of `Lattice.Authority.Delegation` (the `alias Lattice.Authority.{... Delegation ...}` group at `:76-82`); `valid_sig?/1` is defined at `apps/lattice_core/lib/lattice/authority/delegation.ex:119`. No module named `Lattice.Delegation` exists.

`apps/lattice_core/lib/lattice/authority.ex`:

- `:990-999`:

```elixir
defp validate_delegations(delegations, commitment, genesis_ids, succession_ids, log_replica) do
  Map.new(delegations, fn
    {id, %{deleg: %Delegation{} = d}} ->
      {id, validate_delegation(d, delegations, commitment, genesis_ids, succession_ids, log_replica)}

    {id, %{deleg: nil}} ->
      {id, {:error, :bad_delegation_sig}}
  end)
end
```

- `:1001-1031` `validate_delegation/6`: a `cond` whose first arm is
  `not Delegation.valid_sig?(d) -> {:error, :bad_delegation_sig}`, then replica mismatch
  (`{:error, :wrong_replica}`), then `is_nil(d.parent_id)` (root-less rules), else
  `validate_child_delegation/6`.
- `:1058-1078` `validate_child_delegation/6`:

```elixir
case Map.fetch(delegations, d.parent_id) do
  {:ok, %{deleg: %Delegation{} = parent}} ->
    parent_validation =
      validate_delegation(parent, delegations, commitment, genesis_ids, succession_ids, log_replica)

    validate_attenuation(d, parent, parent_validation)
```

- A delegation's id is a content hash that covers `parent_id`, so a chain cannot contain a cycle.
- The result for one delegation depends only on that delegation and its ancestors, never on which
  child asked. So a per-id memo is semantically safe.
- Existing tests: `apps/lattice_core/test/lattice2/authority_test.exs` (chains at lines 189, 215,
  342), `malformed_delegation_test.exs`, `delegation_lease_test.exs`, and
  `formal_authority_corpus_test.exs` (a Lean-differential corpus; it must stay green).
- Conventions: pure functions, `@spec` on public functions, `mix format` clean, typed
  `{:error, reason}` results. Ledger history: plans 005 and 016 removed other quadratic rescans in
  this file by threading precomputed maps through; follow that style.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
MIX=~/.asdf/shims/mix     # plain `mix` is a broken shim locally; in CI plain mix works
```

| Purpose | Command | Expected |
|---|---|---|
| Client prerequisites for `mix test` | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-tauri-shell ci` | exit 0 |
| Authority tests | `$MIX test apps/lattice_core/test/lattice2/authority_test.exs apps/lattice_core/test/lattice2/malformed_delegation_test.exs apps/lattice_core/test/lattice2/delegation_lease_test.exs apps/lattice_core/test/lattice2/formal_authority_corpus_test.exs` | all pass |
| Engine suite | `$MIX test apps/lattice_core/test/lattice2 apps/lattice_core/test/treehouse` | all pass |
| Vector drift | `OUT=$(mktemp -d) && $MIX lattice.export_vectors --out "$OUT" && for f in "$OUT"/*.json; do if ! cmp "$f" "clients/lattice-client/test/vectors/$(basename "$f")"; then echo "DRIFT $f"; fi; done` | no `DRIFT` lines. The task has no check mode; `--out` to a scratch directory leaves the tree (including `wire_vocabulary.ts`) untouched |
| Format | `$MIX format --check-formatted` | exit 0 |

## Scope

**In scope**: `apps/lattice_core/lib/lattice/authority.ex` (the three functions above and their
private helpers); one new test file `apps/lattice_core/test/lattice2/delegation_chain_cost_test.exs`.

**Out of scope**: any change to a verdict or reason atom, a depth cap, `Delegation.valid_sig?/1`,
`authority/` submodules, the TypeScript judge (`clients/lattice-client/src/authority.ts` has its own
bounded cache), and test vectors.

## Git workflow

- Branch `claude/694-delegation-validation-memo` from `origin/main`. Commit style: `perf(core): ...`.
- Do not push or open a PR unless told. `authority.ex` diffs need a second independent review under
  the repo's working policy.

## Steps

### Step 1: Characterization test first

Create `delegation_chain_cost_test.exs`. Using `Lattice.Sim` (see `authority_test.exs` for setup:
`Sim.new`, `Sim.create_replica`, `Sim.grant(sim, issuer_realm, audience_realm, ops: [...])`), build
a replica with a delegation chain 200 deep, each delegation granted to a fresh realm by the previous
audience. `Sim.grant/4` takes no `parent_id` option: it finds the issuer's own delegation and uses
it as the parent (`apps/lattice_core/lib/lattice/sim.ex:93-99`, `parent_delegation/3`), so granting
from realm N to realm N+1 extends the chain. Assert the chain's shape by checking each returned
delegation's `parent_id` equals the previous delegation's `id`. To corrupt a signature or widen ops
mid-chain, build that one delegation directly with `Lattice.Authority.Delegation.new/4` (as
`authority_test.exs:342` does) and deliver it in a `{:grant, d}` op the way the file's other
malformed-delegation tests do. Record
`Authority.analyze` output (the reasons map and the valid delegation set) for: the honest chain; the
chain with delegation 100's signature corrupted (everything below must become invalid for the same
reason as today); the chain with delegation 100 widening its parent's ops (attenuation failure). `Delegation.new/4`
includes `ops` in the id, so a widened delegation 100 has a new id: build it first, then rebuild
delegations 101 to 200 on top of it (each with `parent_id` set to the previous new id) instead of
swapping it into the honest chain, whose descendants would still point at the old id.
Assert the exact results the current code produces, so the test passes before any change.

**Verify**: the new test passes on unmodified `authority.ex`.

### Step 2: Memoize

Change `validate_delegations/5` to fold over the delegations carrying an accumulator map
`%{id => result}`. `validate_delegation` and `validate_child_delegation` take and return that map:
look up `d.id` first; on a miss compute as today (recursing with the map) and store the result.
Each delegation's validation result is then computed once per analysis (its signature is still also checked once when delegations are collected, so expect about two `valid_sig?` calls per delegation, linear in chain depth, not one). Do not reorder the `cond`
arms and do not change any returned value.

**Verify**: the authority tests and the new test pass with identical assertions.

### Step 3: Prove the cost changed

In the new test, count calls instead of timing them. `:erlang.trace_pattern/3` is VM-wide, so the
test module must be `async: false`, and the pattern must be reset with
`:erlang.trace_pattern({Lattice.Authority.Delegation, :valid_sig?, 1}, false, [:local])` in an
`on_exit` (or `after`) so a failed assertion cannot leave it installed. First confirm the trace sees a non-zero count on unmodified code (run the traced analysis once before step 2 and look at the count, which should be about D²/2; this is a one-off check, do not commit an assertion for it, because step 2 makes it false); a zero count means the pattern names the wrong module or the analysis runs in another process. Trace `Lattice.Authority.Delegation.valid_sig?/1` for
a separate worker process: a process cannot be its own tracer, so the test process is the tracer and the analysis runs in a spawned worker. Set `:erlang.trace_pattern({Lattice.Authority.Delegation, :valid_sig?, 1}, true, [:local])`,
spawn a worker that waits for a go message, call `:erlang.trace(worker, true, [:call])`, send go, let the worker run the analysis of the 200-deep chain, send its result back and then wait for a release message (a worker that has exited makes `:erlang.trace/3` raise `badarg`), turn tracing
off while the worker is still alive, release the worker only after the barrier below, then call `ref = :erlang.trace_delivered(worker)` and wait with
`assert_receive {:trace_delivered, _, ^ref}` (trace messages are delivered asynchronously, so
counting before this barrier can see only a prefix and let the old code pass), and only then count
the `{:trace, _, :call, _}` messages in the mailbox. Assert the count is greater than zero (a trace that silently observes nothing must fail) and at most 3 per delegation (the analysis also checks each signature once when it collects delegations and once more for the genesis delegation, so a correct result is about 2 per delegation plus 1).
in the log (the old code makes about 20,000 calls for this chain). If the analysis runs in another
process so no calls are seen, STOP and report; do not fall back to a wall-clock ratio, which is
flaky on a loaded machine and in CI.

**Verify**: the engine suite passes; `$MIX format --check-formatted` exits 0; vectors are unchanged.

## Done criteria

- [ ] `delegation_chain_cost_test.exs` exists with the three verdict cases and the call-count assertion, and passes
- [ ] `$MIX test apps/lattice_core/test/lattice2 apps/lattice_core/test/treehouse` passes
- [ ] No test vector file under `clients/lattice-client/test/vectors` changed (`git status --short`)
- [ ] `$MIX format --check-formatted` exits 0
- [ ] `git status --short` shows only the two in-scope files

## STOP conditions

- Any existing authority test or the formal corpus changes result.
- A delegation's validation result turns out to depend on the asking child (it should not): report the case.
- The Sim API cannot build a 200-deep chain in reasonable test time (over 30 seconds): reduce to 100 and say so; if still slow, report.

## Maintenance notes

- Open decision for the operator, recorded here and not implemented: a maximum delegation chain
  depth as an explicit quarantine reason. It bounds worst-case work and stack depth on every
  platform, but it changes verdicts, so it needs an ADR, a shared test vector, and the same rule in
  the TypeScript judge.
- Other per-read costs found in the same audit and not addressed: `Lattice.state/2` topologically
  sorts the log four times per read (`authority.ex:731-732`, `reduce.ex:52,76`), and
  `Treehouse.MemberContinuity` recomputes ancestor walks per command (`member_continuity.ex:133-142`).
