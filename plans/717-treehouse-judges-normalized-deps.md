# Plan 717: Treehouse judges compare normalized dependency lists

Written 2026-12-09 against `origin/main` @ `b15c7c6b`. Security review 2026-12-08, finding M3.
Row 717 was filed 2026-12-07 from the Round 7 review of PR #290.

## Status

TODO. One pull request, Elixir and TypeScript together. No rule 3 path is touched. Row 750 adds
the generated property afterwards.

## Why this matters

An op's id and signature are computed over its dependency list after it is sorted and
de-duplicated (`Lattice.Op.canonical_encoding/1`), but the list is stored as it arrived. So anyone
who relays an honest op can reorder its `deps` or repeat an entry, and the id and signature still
verify. A replica keeps whichever copy it received first.

Some Treehouse judges then compare the stored list as it is. Two replicas holding the same op,
one with the author's list and one with a reordered copy, reach different verdicts. Row 691
proposed refusing such ops at admission and was rejected on 2026-12-07: raw duplicate deps are a
pinned behaviour with a committed vector. The fix is in the judges.

The invariant to reach: a Treehouse verdict or status depends on an op's dependency **set**. Two
copies of one op that differ only in the order or repetition of `deps` give the same result in
the BEAM and in TypeScript. An op accepted today is still accepted, with two exceptions that
follow from the invariant (as built, PR #312): a wrapper whose stored list repeats an entry was
refused and is now judged like the author's list; and where two wrappers compete for one target,
a repeated entry on one stored copy used to drop that copy and let the other through, and now
both are refused, as they already are when neither copy is altered.

## Current state

Sites that read the raw list, on `b15c7c6b`:

| Site | What it does |
|---|---|
| `apps/lattice_core/lib/treehouse/member_continuity.ex:116` | `cert.claim.deps == op.deps` |
| `apps/lattice_core/lib/treehouse/space.ex:497` | matches `deps: [id]` to decide `:ready` |
| `apps/lattice_core/lib/treehouse/space.ex:516-517` | `deps == [genesis.id]` for a competing `create_space` |
| `clients/lattice-client/src/treehouse_member_continuity.ts:71` | `same(certificate.claim.deps, op.deps)` |
| `clients/lattice-client/src/treehouse.ts:156` and `:180` | `op.deps.length === 1 && ...` |
| `clients/lattice-client/src/treehouse_bounded.ts:85` | the same test for the bounded path |

The form to copy is already in the tree: `space.ex:664`
(`claim.deps == Enum.sort(Enum.uniq(op.deps))`) and `treehouse.ts:450-452`.

Helpers that exist: `Lattice.Op.normalize_deps/1` (`op.ex:118`) and `compareUtf8` in
`clients/lattice-client/src/op.ts:245`. Check whether `op.ts` already exports a TypeScript
twin of `normalize_deps`; if it does, use it, and if not, add one beside `compareUtf8`.

Sites that only test membership or walk the graph (`Enum.all?(deps, ...)`, `frame.deps.some(...)`,
`pending.push(...frame.deps)`) do not depend on order or repetition and are not part of this plan.

## Design

- Every site in the table compares `Lattice.Op.normalize_deps(op.deps)` (TypeScript: the twin),
  not the raw list.
- At the two claim comparisons (`member_continuity.ex:116`, `treehouse_member_continuity.ts:71`)
  normalize **both** sides. The claim is inside a signed certificate, so a relay cannot change
  it, but nothing found so far proves an honest claim's list is already sorted. Normalizing both
  sides can only accept a copy that was refused before; it cannot refuse one that passes today.
  If Step 1 shows the claim decoder already refuses a list that is not sorted and unique, say so
  in the pull request and keep both sides normalized anyway.
- Nothing is rewritten in the log, on the wire or in a vector. Stored ops keep their raw lists.

## Commands you will need

```sh
export PATH="$HOME/.nvm/versions/node/v22.15.1/bin:$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
~/.asdf/shims/mix deps.get                       # fresh worktree
(cd apps/lattice_core && ~/.asdf/shims/mix test test/treehouse)
(cd clients/lattice-client && npm ci && npm run typecheck && npm run treehouse && npm run member:continuity && npm run conformance)
~/.asdf/shims/mix format --check-formatted
```

`AGENTS.md` lists the client preparation the root `mix test` needs. The committed `dist/` of
`clients/lattice-client` must match a fresh build (`scripts/tests/client_dist_guard.mjs` checks
it in CI), so rebuild and commit `dist/` with the source change.

## Scope

In scope:

- `apps/lattice_core/lib/treehouse/member_continuity.ex`, `apps/lattice_core/lib/treehouse/space.ex`
- `clients/lattice-client/src/treehouse_member_continuity.ts`, `treehouse.ts`,
  `treehouse_bounded.ts`, and `op.ts` only to add the helper if it is missing
- `clients/lattice-client/dist/` as rebuilt
- New or extended tests under `apps/lattice_core/test/treehouse/` and
  `clients/lattice-client/test/`
- New vector files, if a shared vector is the cleanest proof. Existing vector files do not change.

Out of scope: `lattice/op.ex`, `lattice/authority.ex`, `lattice/carrier/`, any `catalog_trust` or
`treehouse_catalog_*` file (parked, D-993), Township and Toolshed (rule 10), admission rules, and
every existing vector.

## Git workflow

The branch `claude/717-treehouse-judges-normalized-deps` already exists in the worktree. Commit
there with a conventional prefix naming row 717. Do not push; the workflow's last step does that.

## Steps

### Step 1: Failing tests first

For each site, build one honestly authored op, then a second copy whose `deps` is (a) reversed
where there are two or more entries and (b) has one entry repeated. Assert both copies pass
`Lattice.Op.valid?/1` and have the same id. Then assert the judge gives the same verdict or status
for the copy as for the original. On `b15c7c6b` these assertions fail for the copies; record
which ones. If a site turns out not to differ (for example because an earlier check already
refuses the copy for another reason), report that and drop the site rather than force a test.

The same in TypeScript, in the client suite.

### Step 2: The fix

Apply the Design at each site that Step 1 showed to differ. Rebuild `dist/`.

### Step 3: Both runtimes agree

For at least the member-continuity case, add one case the two runtimes both run (a BEAM-written
vector in a new file, or the existing reciprocal test pattern under
`apps/lattice_core/test/treehouse/*_reciprocal_test.exs`), so the verdict and reason are compared
across runtimes and not only within each.

### Step 4: Gates

Run the commands above. `git diff --stat origin/main...HEAD -- clients/lattice-client/test/vectors`
must show only added files.

## Done criteria

- Every test from Step 1 fails on `b15c7c6b` (or its site is reported as not differing) and
  passes on the branch.
- The Treehouse suites in both runtimes pass, with typecheck and format clean.
- No existing vector file changed. `township_beacon_witnessed_raw_duplicate_deps.json` still
  passes unchanged.
- `git status --short` is empty.

## STOP conditions

- An op that is accepted on `main` would be refused after the change.
- The fix needs a change to `lattice/op.ex`, `lattice/authority.ex`, an admission rule, or an
  existing vector.
- A site outside the table compares the raw list and is in a parked or frozen file: report it as
  a follow-up row, do not edit it.

## Maintenance notes

Row 750 generates reordered and duplicated lists in the property tests once this is merged. The
differential check in row 767 should include reordered and repeated `deps` among its inputs.
