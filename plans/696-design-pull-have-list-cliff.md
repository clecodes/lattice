# Plan 696 (design and measurement): Pull stays incremental past about 1,000 ops

> **Executor instructions**: This is a design plan. Its output is a measurement, a short design
> document and a recommendation. Do not change protocol code. Follow the steps in order, run every
> verification command, and stop at the STOP conditions. Report your final status to whoever
> dispatched you; edit the `plans/README.md` row only if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- clients/lattice-client/src/carrier.ts apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex apps/lattice_core/lib/lattice/sync.ex`
> If anything changed, re-read the cited lines before measuring.

## Status

- **Priority**: P2
- **Effort**: M (design and measurement only)
- **Risk**: LOW (no production code changes)
- **Depends on**: none. Informs ledger row 657.
- **Category**: perf
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

When a TypeScript client syncs, it tells the relay which op ids it already has, as a JSON list. If
that list exceeds 48,000 bytes the client silently sends an empty list. Each id is about 46 bytes
of JSON, so the fallback starts near 1,040 ops. From then on every sync, including every
push-triggered one, downloads the whole log and re-verifies every op's hash and signature. The app
keeps working and gets slower with each message. A Treehouse replica may hold up to 4,000 ops
before rollover, so a busy thread spends three quarters of its life past the cliff. A fix needs a
wire change agreed between the Elixir server and the TypeScript client, so it starts with a design.

## Current state

- `clients/lattice-client/src/carrier.ts:872-874` and `:913-919`:

```ts
const maxCarrierReadPages = 1_024;
const maxCarrierHaveRequestBytes = 48_000;
const maxCarrierReadFrameBytes = 64_000;
...
async pull(have: string[]): Promise<unknown[]> {
  let initial = { type: "pull", have: [...new Set(have)].sort() };
  if (textEncoder.encode(JSON.stringify(initial)).length > maxCarrierHaveRequestBytes) {
    initial = { type: "pull", have: [] };
  }
  return this.readPages("pull", initial);
}
```

- `clients/lattice-client/src/carrier.ts:1237`: `syncCarrierOnce` calls
  `client.pull(localOps.map((op) => op.id))`, then decodes and verifies every returned frame
  (`:1238-1248`).
- Server: `apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex:559-574`:
  `entries = if kind == :pull, do: Sync.missing(log, MapSet.new(have)), else: ids`, an exact set
  difference over the whole log, recomputed for every page.
- The server's frame limit is 64,000 bytes; that is why the client caps the request.
- The log is a hash DAG: each op names its dependencies by id, and `Lattice.Log.frontier/1` returns
  the ids no other op depends on. A client that holds an op holds all of its ancestors (the log
  refuses an op whose dependencies are missing).
- The wire protocol is versioned (`Wire.version()`, checked in the session handshake). Both the BEAM
  client (`apps/lattice_web_socket`) and the TS client speak it; the Tauri shells and the Expo app
  use the TS client.
- Repo rules that bind the design: the carrier server never judges semantic authority; a wire change
  under `apps/lattice_core/lib/lattice/carrier/` or `clients/lattice-client/src/carrier.ts` needs two
  independent reviews; vectors shared by both platforms live under `clients/lattice-client/test/vectors`.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
```

| Purpose | Command | Expected |
|---|---|---|
| Client build | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build` | exit 0 |
| Existing relay sync test | `cd clients/lattice-client && npm run carrier:relay-sync` | exit 0 |
| BEAM test build (for a local relay) | `MIX_ENV=test ~/.asdf/shims/mix compile` | exit 0 |

## Scope

**In scope**: a new document `docs/research/pull_have_cliff.md`; a throwaway measurement script
under `clients/lattice-client/test/` named `pull_have_cliff_probe.ts` (kept, wired as an npm script
`carrier:have-cliff`, prints numbers, asserts nothing about time).

**Out of scope**: any change to `carrier.ts`, `holder.ex`, `sync.ex` or `wire.ex`, and any `dist/`
change other than the probe's own build output (`tsconfig.json` includes `test`, so the committed
`dist/test/pull_have_cliff_probe.*` files appear and must be committed).

## Git workflow

- Branch `claude/696-pull-have-cliff-design` from `origin/main`. Commit style: `docs(research): ...` and `test(lattice-client): ...`.
- Do not push or open a PR unless told.

## Steps

### Step 1: Measure the cliff

Write `pull_have_cliff_probe.ts`, modelled on the harness `test/carrier_relay_sync.ts` uses to
script a relay. For logs of 500, 1,000, 1,100, 2,000 and 4,000 ops, record for one sync that has
nothing new to fetch: request bytes, response bytes, pages, frames verified, and wall time.

**Verify**: the script prints a table and shows the jump between 1,000 and 1,100 ops.

### Step 2: Write the options

In `docs/research/pull_have_cliff.md`, describe and compare at least these three, each with the wire
change, the server cost per request, what an old client or old server does when it meets a new peer,
and what a hostile peer can do with it:

1. **Frontier `have`**: the client sends only its frontier ids; the server answers with every op not
   an ancestor of (or equal to) those ids. Small request, needs an ancestor walk on the server, and
   needs a rule for a frontier id the server does not hold.
2. **Client-side verified-frame cache only**: keep the wire as it is, keep a persistent set of
   digests of whole frames already verified, signature included, and skip re-verification of a
   returned frame whose digest is cached. The key must not be the op id: the id does not cover
   `sig`, so an id-keyed cache would accept the same payload with an altered signature. Plan 698
   uses the same whole-frame digest.
   No protocol change; bandwidth cost remains.
3. **Paged `have`**: send the id list across several request frames before the first page.
   Preserves exact set difference; adds protocol state on the server.

State which is recommended and why, what tests and shared vectors it needs, and the order of
landing so that neither side is ever broken (server accepts both forms first, then the client
switches).

**Verify**: the document has sections "Measurement", "Options", "Recommendation",
"Compatibility and rollout", "Open questions" (`grep -c '^## ' docs/research/pull_have_cliff.md`
prints at least 5).

### Step 3: Stop for a decision

Report the recommendation. Implementation is a separate plan written after the operator chooses.

## Done criteria

- [ ] `npm run carrier:have-cliff` (in `clients/lattice-client`) prints the five-row table
- [ ] `docs/research/pull_have_cliff.md` exists with the five sections and the measured numbers
- [ ] `git status --short` shows only the document, the probe script, `package.json`, and rebuilt `dist/` for the probe
- [ ] `npm run typecheck` (in `clients/lattice-client`; the package has no formatter script) exits 0
- [ ] `rm -rf dist && npm run build && git diff --exit-code -- dist` exits 0 after committing

## STOP conditions

- The measurement shows no jump at about 1,040 ops (the fallback is not reached in practice): report the numbers and stop; the finding is wrong or already fixed.
- Any option appears to need the server to judge authority or hold per-peer state beyond one connection.

## Maintenance notes

- Option 2 alone would also help ledger row 657 (the mobile judge) and the Tauri shell's
  `verifyProfile`, which re-verifies every retained frame on each post (plan 698).
- The server-side cost of each page (a whole-log sort and walk) is a separate issue recorded in plan 695's notes.
