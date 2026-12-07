# Plan 691: An op whose dependency list is not sorted and unique is refused at admission on every platform

> **REJECTED (2026-12-07, Round 7 review of PR #290). Do not execute this plan.** Accepting an op whose
> `deps` are reordered or duplicated is a recorded, tested decision, not an oversight: commits
> `05dcd883` and `c17eedaa` (2026-09-06) added the parity vector
> `clients/lattice-client/test/vectors/township_beacon_witnessed_raw_duplicate_deps.json` and the test
> "raw duplicate outer dependencies stay authenticated and effective after wire decoding"
> (`witnessed_beacon_test.exs:163`), and `3f9ea77a` added "a valid re-encoding of a held op is an
> idempotent duplicate" (`log_sync_test.exs:238`). Refusing at admission would break those pins, fail
> restore of any persisted log that holds such an op, and make already-retained client profiles throw
> `invalid_retained_history`. The real divergence this plan found (judges comparing the raw list) is
> fixed at the judges instead, tracked by row 717. The text below is kept only as the record of the
> rejected approach.

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- apps/lattice_core/lib/lattice/op.ex apps/lattice_core/lib/lattice/log.ex apps/lattice_core/lib/lattice/carrier/wire.ex clients/lattice-client/src/codec.ts`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW–MED (admission rule change; must match in Elixir and TypeScript)
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

Lattice's core promise is that two replicas holding the same set of ops compute the same state and
the same quarantine set. An op's id and signature are computed over its dependency list after
sorting and de-duplicating it, so the same signed op can travel with its `deps` reordered or
duplicated and still verify under the same id. Logs store whichever variant arrives first. Two
application judges then compare the raw, as-received list, so one replica can honor a command that
another quarantines. Honest authors always emit the normalized list; this plan makes every admission
point refuse anything else, so only one byte form of an op can exist.

## Current state

- `apps/lattice_core/lib/lattice/op.ex`:
  - `:60-62` (`new/6`): `sorted_deps = normalize_deps(deps)` is what gets hashed and stored.
  - `:97`: `canonical_bytes(op.replica, op.author, normalize_deps(op.deps), op.kind, op.body, op.cap)`
    is what `valid?/1` (`:106-111`) hashes and verifies. So `valid?` passes for any permutation.
  - `:119`: `def normalize_deps(deps) when is_list(deps), do: deps |> Enum.uniq() |> Enum.sort()`.
- `apps/lattice_core/lib/lattice/carrier/wire.ex:190-203`: `decode_op` checks only
  `Enum.all?(deps, &is_binary/1)` and builds `%Op{deps: deps}` as received.
- `apps/lattice_core/lib/lattice/log.ex:215-227`: `accept` quarantines an op when
  `not Op.valid?(op)` (reason `:bad_signature`), otherwise inserts it as given. `:252-255`: a second
  arrival under a held id is treated as a duplicate; the held op is never replaced.
- Judges that compare the raw list:
  - `apps/lattice_core/lib/treehouse/member_continuity.ex:116`: `cert.claim.deps == op.deps`
  - `apps/lattice_core/lib/treehouse/space.ex:497`: pattern `deps: [id]`; `:517`: `deps == [genesis.id]`
  - TypeScript twin: `clients/lattice-client/src/treehouse_member_continuity.ts:71`:
    `!same(certificate.claim.deps, op.deps)`
  - The correct pattern already exists at `space.ex:664`: `claim.deps == Enum.sort(Enum.uniq(op.deps))`.
- TypeScript: `clients/lattice-client/src/codec.ts:120` encodes `uniqueSorted(frame.deps)` into the
  signed bytes and `:141-154` `verifyCarrierOp` returns `{ hash, signature, valid: hash && signature }`,
  so it too accepts any permutation. `uniqueSorted` (`:768-770`) is `[...new Set(values)].sort()`.
  Authoring already normalizes (`:212`).
- Op ids are unpadded base64url SHA-256 strings (`op.ex:126`), so plain string order, Erlang term
  order and JavaScript's default sort agree on them.
- Conventions: admission failures are typed results, never raises; Elixir tests are ExUnit under
  `apps/lattice_core/test/lattice2/` (see `log_authenticity_test.exs`, `carrier_wire_test.exs`);
  TypeScript tests are `tsx` scripts using `node:assert`, wired as npm scripts
  (`npm run canonical`, `npm run conformance`). `clients/lattice-client/dist/` is committed and CI
  fails if it differs from a fresh build.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
MIX=~/.asdf/shims/mix     # plain `mix` is a broken shim locally; in CI plain mix works
```

| Purpose | Command | Expected |
|---|---|---|
| Client prerequisites for `mix test` | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci && npm --prefix clients/treehouse-tauri-shell ci` | exit 0 |
| Core tests | `$MIX test apps/lattice_core/test/lattice2 apps/lattice_core/test/treehouse` | all pass |
| Format | `$MIX format --check-formatted` | exit 0 |
| TS gates | `cd clients/lattice-client && npm run typecheck && npm run conformance && npm run canonical && npm run carrier:relay-sync && npm run member:continuity` | exit 0 |
| Rebuild dist | `cd clients/lattice-client && rm -rf dist && npm run build` | then commit `dist` |

## Scope

**In scope**: `apps/lattice_core/lib/lattice/op.ex`; `apps/lattice_core/lib/lattice/carrier/wire.ex`;
`clients/lattice-client/src/codec.ts` and rebuilt `dist/`; new tests in
`apps/lattice_core/test/lattice2/log_authenticity_test.exs`, `carrier_wire_test.exs` and a
`clients/lattice-client/test/` script.

**Out of scope**: the three judge sites (they become correct once only normalized ops exist; leave
them), `log.ex`, every `catalog_*` file, the Rust code, and test vector JSON unless step 4 says so.

## Git workflow

- Branch `claude/691-refuse-non-normalized-deps` from `origin/main`. Commit style: `fix(core): ...`.
- Do not push or open a PR unless told. `carrier/` and `codec.ts` diffs need a second independent
  review under the repo's working policy.

## Steps

### Step 1: Failing tests (Elixir)

In `log_authenticity_test.exs`, build a valid op with two dependencies using the file's existing
helpers, then make two variants with `%{op | deps: Enum.reverse(op.deps)}` and
`%{op | deps: op.deps ++ [hd(op.deps)]}`. Assert `Op.valid?/1` is false for both and that
`Log.accept/2` quarantines each. In `carrier_wire_test.exs`, encode a valid op, reverse `"deps"` in
the JSON map, and assert `Wire.decode_op/1` returns an error.

**Verify**: the new tests fail (the bug, reproduced).

### Step 2: Refuse in Elixir

In `Op.valid?/1`, add the conjunct `op.deps == normalize_deps(op.deps)` before the hash check. In
`Wire.decode_op`, add `true <- deps == Op.normalize_deps(deps)` to the `with` chain so a malformed
frame is refused before an `%Op{}` is built.

**Verify**: the core test command passes, including step 1's tests.

### Step 3: Refuse in TypeScript

In `verifyCarrierOp`, compute `const depsCanonical = frame.deps.length === new Set(frame.deps).size && frame.deps.every((d, i) => i === 0 || frame.deps[i - 1]! < d)`
and return `valid: hash && signature && depsCanonical` (add `deps: depsCanonical` to the result type
if the type is declared in this file; keep `hash` and `signature` meanings unchanged). Add a test
script case: a valid authored frame verifies; the same frame with reversed `deps` and with a
duplicated dep both return `valid: false`.

**Verify**: the TS gates pass; then rebuild and commit `dist`.

### Step 4: Search for fixtures that relied on the old behaviour

Run the whole core suite and the TS `conformance` suite. If a test vector or fixture contains an op
with non-normalized `deps`, STOP and report it (it means some author emits them).

**Verify**: `$MIX test apps/lattice_core/test` passes and `npm run conformance` exits 0.

## Rollout order (read before merging anything)

A client that refuses these frames fails hard when it meets one:
`clients/lattice-client/src/carrier.ts:1246-1247` throws `carrier op verification failed: <id>` for
any pulled frame whose verification is not valid, which aborts the whole sync, and the Treehouse
desktop app throws `invalid_retained_history` when a stored frame fails verification. So:

1. Land steps 1 and 2 (Elixir) first, as their own pull request. Before that server build is
   deployed to any relay with a persisted log, scan each log with
   `Lattice.Log.restore(path)` and count ops where `op.deps != Lattice.Op.normalize_deps(op.deps)`.
   The expected count is 0 (every author in the tree normalizes). A non-zero count is a STOP for the
   deployment: report it; do not deploy.
2. Land step 3 (TypeScript) only after every relay the apps talk to runs the server change, so no
   relay can serve such a frame.
3. The client keeps today's behaviour for a frame that fails verification (it throws). Do not add a
   skip path: silently dropping an op a relay served would hide a hostile or broken relay.

## Done criteria

- [ ] New Elixir tests for reversed and duplicated `deps` pass
- [ ] New TypeScript test for reversed and duplicated `deps` passes
- [ ] `$MIX test apps/lattice_core/test` passes; `$MIX format --check-formatted` exits 0
- [ ] `cd clients/lattice-client && rm -rf dist && npm run build && git diff --exit-code -- dist` exits 0 after committing
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- Any existing vector, fixture, persisted demo log or test relies on a non-normalized `deps` list.
- An author in the tree (grep `deps:` in `clients/*/src`) builds a frame without `uniqueSorted` or `normalize_deps`.
- The Rust side decodes carrier op frames into a judge outside the parked catalog code; report where, because it needs the same rule.

## Maintenance notes

- After this lands, `member_continuity.ex:116` and `space.ex:497,517` are correct as written, because only the normalized form can be admitted. A later cleanup can make them use `normalize_deps` for clarity.
- A relay holding an old log with a non-normalized op would now quarantine it on restore; none is known. The public demo logs are fixture-authored through `Op.new/6`.
- A reviewer should confirm the Elixir and TypeScript refusals agree on the same three inputs: reversed, duplicated, and normalized.
