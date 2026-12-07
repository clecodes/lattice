# Plan 690: The TypeScript judge walks ancestry without recursion and with one shared cache

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/lattice-client/src/dag.ts clients/lattice-client/src/authority.ts clients/lattice-client/src/materialize.ts`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (shared reducer path; verdicts must not change)
- **Depends on**: none. Ledger row 657 (incremental mobile judging) should start from this.
- **Category**: perf
- **Planned at**: commit `88d406b6`, 2026-12-06

> **Execution note, 2026-12-07**: executed as draft PR #291. Review found that `depth()` in the same
> file is recursive too and overflowed on the same chain, so the pull request also makes `depth()`
> iterative, refuses dependency cycles with `DagCycleError`, and clears the shared cache before
> reduction (decision R7-17). Anyone re-running this plan should include `depth()`.

## Why this matters

`clients/lattice-client` is the judge every app runs (the Expo app runs it on the React Native JS
thread). Its `ancestors` helper is recursive, one stack frame per link of a dependency chain, and a
group-chat thread is close to a linear chain. Seven call sites in `authority.ts` call it with no
cache, so each call re-walks the whole history from a cold start. A replica of this function on a
linear chain threw `RangeError: Maximum call stack size exceeded` at 3,000, 4,000, 5,000 and 6,000
ops on Node 22.15.1 (a replica holds up to 4,000 ops before rollover); Hermes has a smaller stack.
An iterative replica of the same function handled 5,000 ops in about 3.7 s using about 390 MB of
heap, because it still keeps one `Set` per op. `materialize` catches the throw and
reports it as an authority-validation failure, so the thread refuses to display with a misleading
message. Row 657 records that judging is slow near the 4,000-op rollover; this is one concrete cause.

## Current state

All paths are under `clients/lattice-client/`.

- `src/dag.ts:11-26`:

```ts
/** Transitive causal ancestors of `id` (exclusive of `id`). Memoized per call set. */
export function ancestors(id: string, byId: Map<string, Op>, cache = new Map<string, Set<string>>()): Set<string> {
  const hit = cache.get(id);
  if (hit) return hit;
  const acc = new Set<string>();
  const op = byId.get(id);
  if (op) {
    for (const d of op.deps) {
      if (!acc.has(d)) {
        acc.add(d);
        for (const a of ancestors(d, byId, cache)) acc.add(a);
      }
    }
  }
  cache.set(id, acc);
  return acc;
}
```

- Uncached call sites, all of the form `ancestors(op.id, byId as Map<string, Op>)`:
  `src/authority.ts:398` (heartbeat), `:587`, `:831`, `:856`, `:934`, `:948`, `:996`
  (transfer and succession paths). `src/authority.ts:1812` already passes an `ancCache`.
- `analyzeAuthority` (`src/authority.ts:263-270`) takes `(schema, ops, included, order, byId, expectedReplica)`.
  It has no cache parameter.
- `src/materialize.ts:133` creates `const ancCache = new Map<string, Set<string>>()` after the
  `analyzeAuthority` call at `:134-150` and passes it to `isQuarantined` (`:169`). The `catch`
  around `analyzeAuthority` wraps any error in `V01UnvalidatedAuthorityError`.
- `src/quarantine.ts` and `src/capability.ts` already share that cache. They walk ops in canonical
  (topological) order, so there each dependency is cached before its child and recursion depth is 1.
- Tests are plain `tsx` scripts using `node:assert`, wired as npm scripts in `package.json`
  (for example `"v01:guard": "tsx test/v01_authority_guard.ts"`). `npm run conformance` runs the
  BEAM-exported vector suite; it is the gate that verdicts did not change.
- `dist/` is committed build output. CI rebuilds it from empty and fails on any diff
  (`.github/workflows/flagship.yml:358-376`), so every `src` change needs
  `rm -rf dist && npm run build` and the result committed.
- A second cost exists and is **not** fixed here: `src/quarantine.ts:109-121` copies each policy
  op's whole causal past into new `Map`s, and the Treehouse policy iterates `context.visibleOps`
  (`src/treehouse.ts:371`). That is O(N) per command by design of the current policy interface.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"   # Node 22; other Node majors are wrong here
cd clients/lattice-client
```

| Purpose | Command | Expected |
|---|---|---|
| Install | `npm ci` | exit 0 |
| Typecheck | `npm run typecheck` | exit 0 |
| Vectors | `npm run conformance` | exit 0 |
| Authority guard | `npm run v01:guard` | exit 0 |
| Treehouse | `npm run treehouse && npm run member:continuity` | exit 0 |
| Rebuild dist | `rm -rf dist && npm run build && git status --short dist` | only expected `dist` changes |

## Scope

**In scope**: `src/dag.ts`, `src/authority.ts`, `src/materialize.ts`, a new `test/dag_depth.ts`,
`package.json` (one script), and the rebuilt `dist/`.

**Out of scope**: `src/quarantine.ts` policy copy, `src/treehouse*.ts`, every `treehouse_catalog_*`
file (parked track), the BEAM side, and any change to a verdict or reason string.

## Git workflow

- Branch `claude/690-ts-iterative-ancestors` from `origin/main`. Commit style: `perf(lattice-client): ...`.
- Do not push or open a PR unless told. `clients/lattice-client/src/authority.ts` diffs need a second
  independent review under the repo's working policy.

## Steps

### Step 1: Write the failing test

Create `test/dag_depth.ts`: build a linear chain of 4,000 minimal `Op` values (the rollover cap;
each op's `deps` is the previous id; copy the smallest `Op` literal shape from an existing test such
as `test/v01_authority_guard.ts`), call `ancestors(lastId, byId)` with no cache, and assert it
returns a set of size 3,999 without throwing. Do not use a longer chain: the function keeps one
`Set` per op, so memory grows with the square of the chain length (about 250 MB at 4,000, about
550 MB at 6,000). Add a second case: a diamond-heavy DAG of 2,000 ops (each op
depends on the previous two) returns the right size. Add the script `"dag:depth": "tsx test/dag_depth.ts"`.

**Verify**: `npm run dag:depth` fails with `RangeError` (the bug, reproduced).

### Step 2: Make `ancestors` iterative

Rewrite the function body with an explicit stack and a post-order visit so each op's set is built
after its dependencies' sets, keeping the signature, the returned `Set<string>`, and the cache
contract (every visited id ends up cached). Do not change what the set contains.

**Verify**: `npm run dag:depth` passes; `npm run conformance` passes.

### Step 3: Share one cache through `analyzeAuthority`

Add an optional trailing parameter `ancCache: Map<string, Set<string>> = new Map()` to
`analyzeAuthority` and pass it at the seven uncached call sites. In `materialize.ts`, create
`ancCache` before the `analyzeAuthority` call and pass the same map to both it and `isQuarantined`.
Other callers of `analyzeAuthority` keep working through the default.

**Verify**: `npm run typecheck`, `npm run conformance`, `npm run v01:guard`, `npm run treehouse`
and `npm run member:continuity` all exit 0.

### Step 4: Record the measurement and rebuild `dist`

In `test/dag_depth.ts`, print the elapsed milliseconds and `process.memoryUsage().heapUsed` for the
4,000-op cold call (print only; do not assert on time or memory). Run `rm -rf dist && npm run build` and commit `dist` with the source.

**Verify**: `git diff --stat -- dist` lists only files whose sources you changed, plus the new test's output.

## Done criteria

- [ ] `npm run dag:depth` exits 0 on a 4,000-op chain (it failed with `RangeError` before step 2)
- [ ] `grep -c 'ancestors(op.id, byId as Map<string, Op>)' src/authority.ts` prints `0` (it prints `7` on unmodified code; each of those seven calls must now pass `ancCache` as a third argument)
- [ ] `npm run conformance`, `npm run v01:guard`, `npm run treehouse`, `npm run member:continuity` exit 0
- [ ] `rm -rf dist && npm run build && git diff --exit-code -- dist` exits 0 after committing
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- Any conformance vector changes verdict or reason.
- The iterative version needs to change the returned type or the cache's key or value type.
- Step 1's test does not fail with `RangeError` on unmodified code (the stack limit differs on your Node): raise the chain to 6,000 once; if it still passes, report and stop.
- Heap for the 4,000-op chain exceeds about 1 GB after step 2; report the number, because the follow-up is a different data structure, not a tweak.

## Maintenance notes

- This removes the stack overflow and the repeated cold walks. It does not remove the quadratic
  memory of one `Set` per op, nor the per-command copy in `quarantine.ts:109-121`. Those belong to
  row 657 (incremental judging): replace materialized ancestor sets with a reachability query, and
  give the policy a view instead of copied maps.
- The Expo app and both Tauri shells consume this package through `dist/`; they need no change.
- A reviewer should diff verdict output on the largest vector before and after, not only exit codes.
