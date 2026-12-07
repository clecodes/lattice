# Plan 695: The carrier closes a socket after a failed challenge and answers `unavailable` when the Holder is busy

> Scope note: this plan no longer ships a read budget. Step 3 is kept only as a record and must not be implemented; the budget belongs to ledger row 716. Marking this plan DONE does not close the read-starvation gap.

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Report your final status to whoever dispatched you; edit the `plans/README.md` row only
> if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- apps/lattice_carrier_server/lib/lattice_carrier_server/web_socket.ex apps/lattice_carrier_server/lib/lattice_carrier_server/holder.ex`
> If anything changed, compare the excerpts below with the live files; a mismatch is a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S (steps 1 and 2; step 3 is not executed)
- **Risk**: LOW (step 3, the risky part, is deferred to row 716)
- **Depends on**: none (plan 689 edits `holder.ex`; rebase if it landed)
- **Category**: security
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The carrier server (`apps/lattice_carrier_server`) faces the public internet on the demo relay.
Three gaps let one connection consume disproportionate work. (1) A failed authentication challenge
gets an error reply and the socket stays open for the rest of its 5-second window, so a peer can
send thousands of bad challenges, each costing a Holder call and a signature verification. (2) Read
requests (`frontier`, `pull`, `state`) call the single Holder process with the default 5-second
`GenServer.call` timeout and do not catch the exit, so when the Holder is busy the socket process
crashes instead of answering `unavailable`. (3) Every read page re-sorts every op id and
re-computes a whole-log topological walk inside the Holder, and reads have no per-connection rate
limit (writes do), so one authenticated or demo-admitted peer looping `pull` can starve relays.

## Current state

All paths are under `apps/lattice_carrier_server/lib/lattice_carrier_server/`.

- `web_socket.ex:269-284`:

```elixir
defp authentication_failure(reason, challenge, state) do
  peer_realm = Map.get(challenge, "local_realm")
  Telemetry.execute([:lattice, :carrier, :auth_failure], %{}, %{reason: auth_failure_reason(reason), ...})
  {%{type: "error", reason: "unauthenticated"}, state}
end
```

  The only thing that ends an unauthenticated socket is the deadline at `:125-127`
  (`websocket_info(:authentication_deadline, %{authenticated?: false} = state)` returns `{:stop, ...}`).
- `web_socket.ex:135-146`: `authenticate/2` calls `peer_key`, `Holder.session_context(state.holder)`
  and `Session.verify_challenge(...)` per attempt.
- `web_socket.ex:430-435`:

```elixir
defp read_page(holder, kind, have, cursor) do
  case Holder.read_page(holder, kind, have, cursor) do
    {:ok, reply} -> reply
    {:error, reason} -> %{type: "error", reason: Atom.to_string(reason)}
  end
end
```

- A relay token bucket already exists for writes: `take_relay_token/1` near `web_socket.ex:349-369`,
  seeded in the state at `:56` (`relay_refilled_at_ms`). Its comment says it is per connection, not
  per peer or address. Use it as the pattern for step 3.
- `holder.ex:234-236`: `handle_call({:read_page, kind, have_ids, cursor}, ...)` runs
  `build_read_page(state.log, ...)` inside the GenServer. `holder.ex:559-574`:

```elixir
ids = log |> Log.op_ids() |> Enum.sort()
have = have_ids |> Enum.uniq() |> Enum.sort()
snapshot = page_digest({:carrier_page_v1, kind, log.replica, ids})
...
entries = if kind == :pull, do: Sync.missing(log, MapSet.new(have)), else: ids
```

- The client side: `clients/lattice-client/src/carrier.ts` allows one request in flight and treats
  an `error` frame with a known reason as a refusal. Check which reasons it understands before
  choosing the reason string in step 3 (`grep -n '"rate_limited"\|"unavailable"' clients/lattice-client/src/carrier.ts`).
- Tests: `apps/lattice_carrier_server/test/lattice_carrier_server_test.exs` ("authentication
  failures stay coarse while telemetry retains the reason" at line 94 is the model for step 1),
  `pagination_test.exs`, `durability_test.exs`.
- Conventions: error frames are `%{type: "error", reason: "<coarse string>"}`; detailed reasons go
  only to telemetry. The server never judges semantic authority; do not add any.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
MIX=~/.asdf/shims/mix     # plain `mix` is a broken shim locally; in CI plain mix works
```

| Purpose | Command | Expected |
|---|---|---|
| Server tests | `$MIX test apps/lattice_carrier_server/test` | all pass |
| Format | `$MIX format --check-formatted` | exit 0 |
| TS relay gates | `npm --prefix clients/lattice-client ci && cd clients/lattice-client && npm run build && npm run carrier:relay && npm run carrier:relay-sync && npm run carrier:feed` | exit 0 |

## Scope

**In scope**: `web_socket.ex`; tests in `apps/lattice_carrier_server/test/`.

**Out of scope**: `holder.ex` (caching the page snapshot is a recorded follow-up, not this plan),
`demo_admission.ex`, `demo_slots.ex`, `apps/lattice_server`, per-address limits (the listener is
loopback behind a proxy and has no client address), and the TypeScript client.

## Git workflow

- Branch `claude/695-carrier-auth-and-read-budget` from `origin/main`. Commit style: `fix(carrier): ...`, one commit per step.
- Do not push or open a PR unless told.

## Steps

### Step 1: One failed challenge closes the socket

Make `authentication_failure/3` send the same `unauthenticated` error frame and then close: return
the reply and stop the handler. There is no close branch to copy: Cowboy enforces the frame size
itself, and `websocket_handle/2` (`web_socket.ex:60-76`) destructures every handler result as
`{reply, state}` and always returns one text reply. So add a third result shape, for example
`{:close, reply, state}`, returned only by `authentication_failure/3`, and a branch in
`websocket_handle/2` that returns `{:reply, [{:text, Jason.encode!(reply)}, {:close, 1008, "unauthenticated"}], state}`
(Cowboy sends both frames in order and closes). Every other path keeps the two-element shape.
Add a test beside the line-94 test: after one bad challenge the client receives the error and then
the socket closes; a second challenge on that socket is impossible. The probe-refusal path is
separate and stays as it is.

**Verify**: the server tests pass.

### Step 2: A busy Holder yields `unavailable`, not a crash

In `read_page/4` and every other `Holder.*` call made from a websocket request path
(`session_context`, `state_report`), catch `:exit, {:timeout, _}` and
`:exit, {:noproc, _}` and answer `%{type: "error", reason: "unavailable"}`. One call site needs its own
branch: `Holder.session_context/1` runs inside `authenticate/2`, whose catch-all `else` goes to
`authentication_failure/3`, which after step 1 closes the socket as `unauthenticated`. A Holder
that is busy or down during a challenge is not an authentication failure, so give `authenticate/2`
a distinct result for it that answers `unavailable` and does not close the socket itself, and test a
challenge against a stopped holder (`:noproc` returns at once, so the socket stays open until the
existing authentication deadline). Do not restart or extend that deadline: when the Holder really
times out, the call and `@authentication_timeout_ms` are both 5 seconds and the deadline started
first, so the client gets `unavailable` and the deadline then closes the still-unauthenticated
socket. That close is accepted; never assert an open socket after a timed-out challenge. Do **not** catch
them for `Holder.relay/4` (`web_socket.ex:390-394`) either: this step covers reads only. A relay whose Holder call exits keeps today's behaviour (the socket closes), so this plan changes nothing about how a pending op is retried. Make no claim that the close guarantees a resubmit: the sync socket is separate from the feed subscription, and with polling off and no later hint a failed manual sync already leaves the op pending until the next sync. Do **not** catch
them for `subscribe` or `unsubscribe` (`web_socket.ex:310-325`): a timed-out `Holder.subscribe`
can still run afterwards, so the Holder would record an outstanding notification for a socket whose
`subscribed?` flag is false (the socket ignores the hint), and a retried subscribe keeps that entry
(`holder.ex:246-251`, `:930-932`), so no later hint is ever sent. Leaving those two calls
uncaught keeps today's behaviour: the handler exits, the socket closes, the Holder drops the
monitored subscriber, and the client reconnects with a clean subscription. Add a test that a stubbed
Holder timing out on `subscribe` closes the socket (no `unavailable` frame). Add a test using a
holder stub that sleeps past the call timeout, asserting the client gets the error frame and the
socket stays open. The `Holder.*` functions call `GenServer.call` with its fixed 5-second default
and `holder.ex` is out of scope, so there is no shorter timeout to configure: the test uses the
real default (the stub sleeps 6 seconds) for one call, `read_page`, and is tagged
`@tag timeout: 30_000`. Cover the other calls and the `:noproc` case with a stopped holder, which
returns at once.

**Verify**: the server tests pass.

### Step 3: Per-connection read budget (DO NOT IMPLEMENT in this plan; blocked on ledger row 716)

> Deferred 2026-12-07. The client treats a refused read as fatal, and a legitimate sync can exceed
> any fixed burst: when another connection adds frames after this client's `advertise()`, relay
> submission gets an empty report for each now-duplicate frame and `syncCarrierOnce` calls
> `advertise()` again per frame (`clients/lattice-client/src/carrier.ts:1366-1368`). So the budget
> cannot ship before the client can back off and retry (row 716). The text below is kept as the
> specification for that later change. Execute steps 1 and 2 only.

Add a second token bucket in the socket state for `frontier`, `pull` and `state` requests, modelled
on `take_relay_token/1`. Size it so a legitimate full pull is never refused: the client pages up to
1,024 pages per read, and one sync runs `advertise()` and then `pull()` on the same connection
(`carrier.ts:1236-1237`), so one sync can make 2,048 reads. Allow a burst of 4,096 (two full syncs
back to back) and a refill of 200 per second.
When empty, answer `%{type: "error", reason: "rate_limited"}`. The TypeScript client treats every
error frame on a read as fatal today (`carrier.ts:1085` throws `CarrierPeerError`, and
`syncCarrierOnce` at `:1236-1237` does not catch it; the `rate_limited` handling at `:1350-1361`
covers relay submission only). That is acceptable here only because the budget is sized so that no
client in the tree can reach it: the largest legitimate burst is one sync of 2,048 reads, and the bucket holds two.
Client-side backoff for a refused read is ledger row 716. Add a test that 4,096 back-to-back reads succeed and a
sustained loop beyond the refill rate is refused, and that a relay on another connection still
succeeds during the loop.

**Verify**: the server tests pass; the TS relay gates pass; `$MIX format --check-formatted` exits 0.

## Done criteria

- [ ] New tests for: socket closed after one failed challenge; `unavailable` on Holder timeout (the read budget is deferred, see step 3)
- [ ] `$MIX test apps/lattice_carrier_server/test` passes
- [ ] The three TS relay gates exit 0
- [ ] `$MIX format --check-formatted` exits 0
- [ ] `git status --short` shows only `web_socket.ex` and test files

## STOP conditions

- A legitimate client retries a challenge on the same socket (search `carrier_challenge` in `clients/lattice-client/src/carrier.ts` and `apps/lattice_web_socket/lib`): if any does, report instead of closing on first failure.

## Maintenance notes

- Not claimed: the read budget is per connection. One peer can open several sockets and get a fresh budget on each (demo admission records are reusable across sessions), so this plan bounds what one socket can cost, not what one peer can cost. A per-peer or per-admission budget and a connection cap are part of ledger row 703. Do not describe this plan as preventing read starvation of the public demo.

- Follow-up recorded, not done: compute page snapshots (sorted ids, digest, topological order) once
  per log generation and serve pages from that immutable snapshot outside the Holder. That removes
  the per-page whole-log work that step 3 only rate-limits.
- Ledger text near "carrier egress and per-message work" still says `pull` builds the whole log into
  one frame and relay has no rate limit; both are stale (the code paginates and rate-limits per
  connection). Whoever maintains the index should rewrite those two bullets.
- Not addressed: `Carrier.Telemetry.execute` calls `Application.ensure_all_started(:telemetry)` on every event (`apps/lattice_core/lib/lattice/carrier/telemetry.ex:52-55`), a global call on these same flood paths.
