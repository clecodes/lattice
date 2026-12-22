# Plan 762: Carrier relay admission bounds

Written 2026-12-09 against origin/main @ b15c7c6b. Security review 2026-12-08, finding H3 (first part).

## Status

DONE. Merged in PR #326 and deployed 2026-12-22 (row 766, D-1013). Elixir only, inside
`apps/lattice_carrier_server`. This file was held outside the repository until then (D-1005).
Rows 772, 773 and 774 edit the same files and run after this row.

## Why this matters

**Wedge.** The relay accepts any inbound frame up to 64,000 bytes. It then serves stored
operations in pull pages that must also fit 64,000 bytes, and a page adds its own envelope and a
continuation cursor. An accepted operation can therefore be too large for any page. The server
sends that page anyway; every client refuses it and closes. The operation sits at a fixed place
in an append-only log, so every later pull by a client that lacks it fails at the same place.

**Growth.** Nothing bounds a relay-enabled log outside the demo-admission instances. A relaying
session can add operations from any author key, and bad-signature operations are stored as
quarantine evidence. Each accepted relay rewrites and syncs the whole log inside a 4 second
budget. Past that the holder fences itself and refuses every relay until restart. The only rate
limit is per socket and is fresh on every reconnect.

The invariant to reach:

1. Every operation the relay accepts fits one pull page of at most 64,000 bytes, with the page
   envelope and a maximum-length cursor, in the encoding the server sends.
2. Every relay-enabled instance has a hard cap on log bytes, entries and quarantine entries. At
   a cap the relay refuses with a specific error and keeps serving reads. Demo-admission limits
   keep working and can only be lower.
3. The relay budget is counted per (instance, realm) across connections.
4. A stored operation that cannot be served in a page is reported at every start of its holder,
   and that instance refuses relays.

**Consequence to accept before merge.** Client authoring budgets allow an operation up to 63,976
wire bytes: `member_continuity_authoring.ex:86`, `catalog_cutoff.ex:86` and `catalog_trust.ex:2486`
bound the `push` envelope at 64,000. The new admission limit is 63,450. An operation of 63,451 to
63,976 bytes is legal for a client today and will be refused by the relay. Lowering the authoring
budgets is client and core work, out of scope here (see Maintenance notes).

## Current state

All excerpts are from `apps/lattice_carrier_server/lib/lattice_carrier_server/` on `b15c7c6b`.

```elixir
# web_socket.ex:15, :26-27, :56
@max_frame_size 64_000
@relay_burst_capacity 120
@relay_refill_tokens_per_second 12
|> Map.put(:relay_token_units, @relay_capacity_units)      # per socket, set in websocket_init/1

# web_socket.ex:500-519, the only Holder errors the relay reply matches
{:error, :read_only} -> %{type: "error", reason: "read_only"}
{:error, :malformed_op} -> %{type: "error", reason: "malformed"}
{:error, {:persistence_failed, _reason} = reason} -> relay_unavailable(reason, state)
{:error, reason} when reason in [:persistence_ambiguous, :release_closed] -> ...

# holder.ex:26-27
@read_frame_budget 64_000
@cursor_byte_budget 512

# holder.ex:459-461, the manifest path: no size or storage check
MapSet.member?(state.relay_realms, peer_realm) ->
  {log, report} = Sync.deliver(state.log, [op])
  persist_relay(log, report, state)

# holder.ex:506-509, the scoped path turns every refusal into read_only
{:error, reason} ->
  DemoAdmission.telemetry(:relay, reason)
  {:reply, {:error, :read_only}, state}

# holder.ex:627-641, page fill
candidate_bytes = bytes + byte_size(Jason.encode!(value))
size = byte_size(Jason.encode!(page_reply(kind, [], next_cursor))) + candidate_bytes + count - 1
...
encoded == [] ->
  # A single oversized op cannot fit any page. Emit it once rather than loop
  {:ok, page_reply(kind, [value], next_cursor)}
```

Byte counts of the JSON shapes above. They were counted with Python `json.dumps` on the same
shapes, not with Jason; step 2 pins them in a test.

- Pull envelope `{"ops":[],"type":"ops"}`: 23 bytes. With `"next_cursor":` and its comma: 38.
- Emitted pull cursor (`page_cursor/3`, keys after, have, offset, snapshot, version): 229 bytes
  plus the digits of the offset, so 230 to 249.
- Relay request wrapper `{"op":,"type":"relay"}`: 22 bytes. Push wrapper: 24.

Claims in the review, checked against the code:

- `@max_frame_size`, `@read_frame_budget`, `@cursor_byte_budget` and the emit-once branch:
  confirmed at the lines above.
- "An operation of about 63,978 bytes is accepted and its page exceeds 64,000": confirmed by the
  counts (22 + 63,978 = 64,000 in; 23 + 63,978 = 64,001 out). Correction: the window is wider.
  Once any operation sorts after it, the page carries a cursor, and every operation above about
  63,730 bytes produces an oversized page.
- Client limits: confirmed. TypeScript `clients/lattice-client/src/carrier.ts:874` and `:931-933`;
  BEAM `apps/lattice_web_socket/lib/lattice/transport/web_socket/client.ex:21`, `:450-451`.
- "Relay checks hash, signature and deps only": corrected. `Lattice.Log.accept/2`
  (`log.ex:203-205`) also refuses a wrong replica, and the session must be a `relay_realms` realm
  (`holder.ex:459`) or an admitted demo key. The author key is unconstrained: confirmed.
  Bad-signature operations are stored by `quarantine_op/3` (`log.ex:276`): confirmed.
- "Nothing caps the log except demo admission": corrected in part. The courier path already
  refuses past 4,000 entries or 16 MiB (`courier_digest/1`, `holder.ex:407-418`), for courier
  calls only. On the shared demo logs a manifest realm may pass the ceiling by one operation
  (`holder.ex:526`).
- Per-connection budget that resets on reconnect: confirmed (`web_socket.ex:23-25`, `:56`).
- Whole-log rewrite within 4 seconds, then `persistence_fenced`: confirmed (`holder.ex:21`,
  `:704-733`, `:802-820`).
- "Re-encoding can change the size": confirmed. A delegation frame without `parent_id` decodes to
  nil and re-encodes with `"parent_id":null` (`apps/lattice_core/lib/lattice/carrier/wire.ex:497`,
  `:466`), 17 bytes more per delegation.
- "Reserve 512 for the cursor": the constant is the bound on a cursor the server accepts back
  (`holder.ex:593`), and both clients use the same bound (`carrier.ts:1213`,
  `apps/lattice_web_socket/lib/lattice/carrier/web_socket.ex:28`). The server emits at most 249.
- "Quarantine must persist": confirmed, pinned by `demo_admission_test.exs:469-476`, `:658-677`
  and `treehouse_route_boot_test.exs:103-109`, `:185-189`.
- Unknown relay error strings: `clients/lattice-shell-kit/src/sync/sync.ts:309-310` throws and
  fails the route; `clients/treehouse-mobile/src/demo/start_group.ts:283-286` reports
  "unreachable". A new string needs a client change, so this plan reuses existing strings.

Tests that pin today's behaviour:

- `test/lattice_carrier_server_test.exs:1175`, "a relay burst is limited per connection without
  blocking reads or a fresh drain". Its tail (`:1239-1251`) relies on the reconnect reset.
- `test/pagination_test.exs:164`, "one oversized operation is emitted once and is an explicit
  unsyncable limit", on a holder with no relay realms. It stays as it is.
- The `web_socket.ex` moduledoc (`:5-7`) and the comment at `:23-25`.

## Design

Two new modules. `LatticeCarrierServer.RelayBounds` holds pure functions.
`LatticeCarrierServer.RelayBudget` holds the shared budget table and its owner process.

### 1. Size limit for one operation

`RelayBounds` owns the page constants, and `Holder` reads them from there in place of its own
two attributes, so page fill and admission use one definition.

```elixir
@page_budget 64_000
@cursor_budget 512
@pull_envelope byte_size(Jason.encode!(%{"type" => "ops", "ops" => [], "next_cursor" => %{}})) - 2
def max_op_bytes, do: @page_budget - @pull_envelope - @cursor_budget             # 63_450
def max_served_op_bytes, do: @page_budget - @pull_envelope - @emitted_cursor     # 63_713
```

`@emitted_cursor` is the encoded size of a pull cursor of today's shape with the largest uint64
offset, 249 bytes. The size of an operation is `byte_size(Jason.encode!(frame))` where
`{:ok, frame} = Wire.encode_op_checked(op)`. That is the value `fill_read_page/6` adds, so the
measure is the re-encoded operation and never the inbound frame.

- `RelayBounds.admit_op(op)` returns `:ok` or `{:error, :op_too_large}` when the size is above
  `max_op_bytes/0`.
- An operation `encode_op_checked/1` refuses (`:unknown_atom`) is not measured and is admitted as
  today. It cannot arrive over the socket, because `Wire.decode_op/1` only creates listed atoms,
  and the read side already refuses it explicitly (`holder_test.exs:104`).
- The check runs in the Holder after the realm is known to be allowed and before
  `Sync.deliver/2`. On the manifest path that is after `MapSet.member?`. On the scoped path it is
  after `DemoAdmission.relay_check/5`. It runs on bad-signature operations too, so an oversized
  forgery is refused and never quarantined.
- The courier call (`handle_call({:courier, ...})`) gets the same check. Its caller,
  `operator/release_listing.ex:107`, passes an unknown error atom through.

Choice, assumed, reversible: reserve the full 512-byte cursor bound, giving 63,450. The tightest
bound for today's cursor shape is 63,713. The larger reservation keeps rule 1 true if the cursor
grows to anything both sides still accept.

### 2. Stored operations at holder start

In `Holder.init/1`, for a holder with at least one relay realm, measure every stored operation.

- Above `max_served_op_bytes/0`: the operation cannot share a page with a cursor. Log one
  `Logger.error` line with the instance, the count, and up to five ids with their sizes. Emit
  telemetry `[:lattice, :carrier, :stored_op_too_large]`. Set `relay_blocked: true` in the state.
  A blocked holder answers every relay with `{:error, :stored_op_too_large}` and serves reads as
  before.
- Above `max_op_bytes/0` but servable: log one `Logger.warning` line and do not block. Such an
  operation was legal before this change and still fits a page.

Choice, assumed, reversible: start read-only with a logged error and do not refuse the start. A
`{:stop, _}` from `Holder.init/1` reaches `Runtime.RouteOwner.init/1` and fails the whole
application, and `Runtime.preflight_instances/1` halts on the first instance. One poisoned log
would take every instance down. The check must not go into `Holder.restore_path/1` or
`validate_log/1`: preflight, the health storage check and demo slots share them. `Holder.ready?`
and `/readyz` do not change. A holder with no relay realms is unchanged.

### 3. Storage caps

`RelayBounds.limits/0` reads `Application.get_env(:lattice_carrier_server, :relay_limits)` on each
call. Each key takes `min(value, default)` when the value is a non-negative integer and the
default otherwise. This is the pattern of `DemoAdmission.parse_limits/1`
(`demo_admission.ex:433-451`), `persistence_timeout_ms/0` (`holder.ex:982-991`) and
`ProbeRealm.ttl_ms/0`. The manifest carries no limits today and gains none.

| Key | Default | Why (each assumed, reversible) |
|---|---|---|
| `max_log_bytes` | 16 MiB | the existing courier budget, `holder.ex:409` |
| `max_log_entries` | 4,000, operations plus quarantine | the existing courier budget, `holder.ex:408` |
| `max_quarantine_entries` | 64 | at most about 4 MiB of evidence, a quarter of the byte cap |

`RelayBounds.candidate_check(current_log, candidate_log)` runs after `Sync.deliver/2` and before
`persist_relay/3`, on both paths. It uses the measure of `candidate_size/1` (`holder.ex:532-533`).
A candidate may reach a cap and never pass it.

- An unchanged candidate returns `:ok` and is not serialized.
- Quarantine grew and is above the cap: `{:error, :quarantine_full}`. Valid operations are still
  accepted while quarantine is full. Evidence is kept up to the cap and never dropped silently.
- Entries above the cap: `{:error, :log_entries_cap}`. Dump bytes above: `{:error, :log_bytes_cap}`.
- On the scoped path this is in addition to `admitted_candidate/7`. Both apply and the lower
  limit wins, so demo limits are untouched. The defaults are above the demo ceilings (8 MiB,
  2,000).
- Inside `relay_scoped/4`, wrap a size or cap refusal as `{:error, {:relay_bounds, reason}}` and
  add an `else` clause ahead of the generic one that replies `{:error, reason}`. Without it the
  generic clause turns an oversized operation into `read_only`.

The byte check serializes the candidate once more per changed relay. Row 774 removes the rewrite.

### 4. Budget per (instance, realm)

`RelayBudget.take(instance, realm)` returns `:ok` or `{:error, :rate_limited}`. It is a token
bucket with the numbers of the socket guard: burst 120, refill 12 per second (assumed,
reversible).

- Table: a named public ETS set owned by `RelayBudget.Owner`, a GenServer placed in
  `application.ex` right after `ProbeRealm.Owner` (`:50`), so it starts before the Registry and
  `RuntimeSupervisor`. Row: `{key, units, refilled_at_ms}` with
  `key = :erlang.term_to_binary({instance, realm})`.
- Atomic across socket processes: read the row, compute, then `:ets.select_replace/2` matching
  the exact old row, as `DemoAdmission.charge/3` does (`demo_admission.ex:336-341`). The first
  take uses `:ets.insert_new/2`. Retry a lost race up to five times, then refuse. If
  `select_replace` rejects the spec, serialize through a call to the owner. The public function
  and the tests stay the same.
- Missing table: refuse with `rate_limited`. The table is absent only while its owner restarts,
  and `rest_for_one` restarts the routes after it.
- Cleanup: the owner sweeps every 60 seconds and deletes rows not touched for 10 seconds. Such a
  row has refilled to full, so deleting it changes nothing. `sweep/1` takes the time as an
  argument for tests. `reset/0` clears the table, for tests only.
- Call site: `authenticated_request("relay", ...)` in `web_socket.ex`. The socket guard runs
  first and is unchanged; then `RelayBudget.take(Map.get(state, :instance), state.peer_realm)`.
  Every relay frame is charged, malformed ones too, as today. Both refusals emit the existing
  `[:lattice, :carrier, :rate_limited]` event, with an added `scope: :socket | :realm`.

### 5. Errors

Every new Holder error needs its own clause in `handle_message("relay", ...)`. An unmatched one
raises `WithClauseError` and kills the socket.

| Holder error | Wire reason | Client effect |
|---|---|---|
| `:op_too_large` | `malformed` | a verdict on that frame; the outbox continues (`sync.ts:250-255`) |
| `:quarantine_full` | `malformed` (assumed, reversible) | same |
| `:log_entries_cap`, `:log_bytes_cap` | `read_only` | submission stops, as at a demo ceiling (`sync.ts:304-308`) |
| `:stored_op_too_large` | `read_only` | same |
| realm budget, no Holder call | `rate_limited` | wait and retry (`carrier.ts:1356-1359`) |

Each Holder refusal emits `[:lattice, :carrier, :relay_refused]` with
`%{reason: atom, peer_realm: telemetry_realm(...), side: :server}`. No reason is added to the
report's `rejected` or `quarantined` pairs; `Wire` report reasons are a closed list.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$PATH"
cd apps/lattice_carrier_server && ~/.asdf/shims/mix test
cd apps/lattice_carrier_server && ~/.asdf/shims/mix test test/relay_bounds_test.exs test/relay_budget_test.exs
~/.asdf/shims/mix format --check-formatted
~/.asdf/shims/mix compile --warnings-as-errors
~/.asdf/shims/mix test          # repository root, after the client preparation in AGENTS.md
```

Read `AGENTS.md` in the worktree first. The Sobelow commands there cover other apps, not this one.

## Scope

In scope, all under `apps/lattice_carrier_server/`:

- `lib/lattice_carrier_server/relay_bounds.ex` (new)
- `lib/lattice_carrier_server/relay_budget.ex` (new, with `RelayBudget.Owner`)
- `lib/lattice_carrier_server/holder.ex`
- `lib/lattice_carrier_server/web_socket.ex`, including the moduledoc and the comment at `:23-25`
- `lib/lattice_carrier_server/application.ex`, one child added
- `test/relay_bounds_test.exs` and `test/relay_budget_test.exs` (new)
- `test/lattice_carrier_server_test.exs`, the test at `:1175` only
- `test/demo_admission_test.exs` and `test/courier_test.exs`, one added test each
- a `RelayBudget.reset()` line in the `setup` of an existing test file, only if step 4 needs it

Out of scope:

- the journal and recovery from a fenced holder (rows 774, 721)
- read-side rate limits (rows 716, 709, 745) and per-source limits on the admit routes (row 703)
- `apps/lattice_core`, including `wire.ex` and the authoring budgets
- every file under `clients/`
- `manifest.ex`, `runtime.ex`, `health.ex`, `demo_slots.ex`, and the logic of `demo_admission.ex`
- `config/`, `deploy/`, `docs/`, `plans/`, `CLAUDE.md`, vectors and fixtures

## Git workflow

Work on the branch `claude/762-carrier-relay-bounds` in the worktree. Use a conventional prefix
that names the row, for example `test(carrier-server): row 762 ...` and
`fix(carrier-server): row 762 ...`. Under D-1005, commit messages do not describe the input that
triggers the problem. Do not push, and do not open a pull request; the operator pushes rows 762
and 763 together after both are verified.

## Steps

Rules for every test: no test reads a source file as text. Keys are disposable, made per test
with `:crypto.generate_key(:eddsa, :ed25519)` as in `disposable/0` (`demo_admission_test.exs:1115`),
with a unique realm string. Operations are sized by measuring their encoded bytes in the test,
not by a literal payload length. A test that sets `:relay_limits` is `async: false` and restores
the environment in `on_exit`.

### Step 1: Failing tests first

Write both tests with assertions for the fixed behaviour. Run them on the unmodified code. Each
must fail for the stated reason. Commit them before any change under `lib/`. If either passes on
unmodified code, stop: the finding does not reproduce.

- `relay_bounds_test.exs`, "a relayed operation never puts a pull page over the frame budget".
  Start a path-backed server with one relay realm and a base operation. Relay `big`, whose
  encoded size is between 63,800 and 63,970 bytes, then `tail`, a small operation that depends on
  it. Accept any reply to both. Assert that a fresh connection's `WebSocket.pull/2` returns
  `{:ok, _, _}` and that every page drained through `Holder.read_page/4` encodes to at most
  64,000 bytes. On unmodified code the pull fails and one page is larger.
- `relay_budget_test.exs`, "reconnecting does not reset a realm's relay budget". Send 240
  `%{type: "relay"}` envelopes on one authenticated socket and close it. Open a second socket as
  the same realm on the same instance and send 60 more. Assert at least 30 of the 60 replies are
  `rate_limited`. On unmodified code all 60 are `malformed`.

### Step 2: Size limit and the start-up report

Implement Design 1, 2 and the matching rows of 5. Tests in `relay_bounds_test.exs`:

- "the largest admitted operation and a full-length cursor fill one page exactly":
  `max_op_bytes/0` is 63,450; an operation of exactly that size is admitted; a reply map with
  that operation and a 512-byte cursor encodes to exactly 64,000 bytes; one byte more returns
  `{:error, :op_too_large}`.
- "an emitted cursor never exceeds the reserved size": every cursor of a real paged pull is at
  most 249 bytes.
- "an operation over the limit is refused as malformed and nothing is stored": the socket reply
  is `malformed`, the log file bytes are unchanged, `relay_refused` telemetry carries
  `:op_too_large`, and the next small relay on the same socket is accepted.
- "the limit is measured on the server's own encoding": `Holder.relay/4`, called directly with
  no inbound frame, returns `{:error, :op_too_large}`.
- "a bad-signature operation over the limit is refused and not quarantined".
- "a relay-enabled holder with an unservable stored operation starts, reports it, serves reads
  and refuses relays": the captured log names the instance and the id; `Holder.ready?/1` is
  `:ok`; a frontier read succeeds; a small relay answers `read_only`.
- "a stored operation over the admission limit that still fits a page is logged and does not
  block relays".

In `courier_test.exs`: "the courier refuses an operation over the relay size limit".

### Step 3: Storage caps

Implement Design 3 and the matching rows of 5. Tests in `relay_bounds_test.exs`, with lowered
limits:

- "the entry cap refuses the relay that would pass it and reads keep working": the reply is
  `read_only`; `Holder.relay/4` returns `{:error, :log_entries_cap}`; the file is unchanged; a
  pull returns every held operation; a duplicate of a held operation still answers `{:ok, _}`.
- "the byte cap is checked on the exact candidate": a relay that would pass the cap returns
  `{:error, :log_bytes_cap}`; a smaller one is accepted and the file stays at or under the cap.
- "the quarantine cap refuses new evidence and still accepts valid operations": with a cap of 1,
  a second distinct forgery answers `malformed`; the first forgery resent answers
  `already_quarantined`; a valid operation is accepted; the stored evidence survives a restart.
- "configuration lowers a limit and cannot raise it": a larger, negative or non-integer value
  yields the default.

In `demo_admission_test.exs`: "a general cap below the demo ceiling also binds a manifest realm
on a scoped instance, and a size refusal there is malformed, not read_only".

### Step 4: Budget per realm

Implement Design 4. In `lattice_carrier_server_test.exs:1175`, delete the tail at `:1239-1251`
and rename the test to "a relay burst is limited per connection without blocking reads". Tests
in `relay_budget_test.exs`:

- "two realms on one instance have separate budgets".
- "one realm on two instances has separate budgets".
- "concurrent takes never grant more than the burst": 400 tasks on one key get at most 125 `:ok`.
- "a drained budget refills": after exhaustion, a bounded retry gets a relay accepted.
- "an idle row is swept and the budget is full again", through `sweep/1` with a later time.

If an existing test now sees `rate_limited` because it shares a fixed instance and realm with
other tests, add `RelayBudget.reset()` to that file's `setup`. Anything more is a STOP.

### Step 5: Documentation in code

Update the `web_socket.ex` moduledoc and the comment at `:23-25` to state the new rules: the
admission limit, that an oversized page is emitted only for an operation stored before the
limit or on a holder with no relay realms, and that the realm budget survives reconnects.

### Step 6: Gates

Run the commands above in order. The root `mix test` is a gate, because the reciprocal
TypeScript suites drive a real relay. If the client preparation in `AGENTS.md` cannot be done,
say so in the final report; do not skip silently.

## Done criteria

- Both step 1 tests fail on `b15c7c6b` and pass on the branch, and their commit precedes every
  `lib/` change.
- `cd apps/lattice_carrier_server && ~/.asdf/shims/mix test` passes. No test is removed or
  skipped. The only existing test edited is the one at `:1175`, plus any `RelayBudget.reset()`
  setup line.
- `pagination_test.exs`, `treehouse_route_boot_test.exs` and every other test in
  `demo_admission_test.exs` and `demo_slots_test.exs` pass unchanged.
- `mix format --check-formatted`, `mix compile --warnings-as-errors` and the root `mix test` pass.
- `git diff --stat origin/main...HEAD` lists only files in Scope, and no vector, fixture or
  `apps/lattice_core` file. `git status --short` is empty. Nothing is pushed.

## STOP conditions

- Either step 1 test passes on unmodified code.
- The fix needs a change to `wire.ex`, to any file under `clients/`, to the manifest format, or
  to the journal and fence recovery of rows 774 and 721.
- An existing test relays or couriers an operation above 63,450 wire bytes and expects it to be
  accepted. Report the test; a product path depends on that size.
- An existing demo-admission, demo-slot or route-boot test fails for any reason other than a
  shared budget row that one `RelayBudget.reset()` fixes.
- A TypeScript or reciprocal suite fails with `rate_limited`, `malformed` or `read_only` that it
  did not see before.
- The start-up check would have to move into `restore_path/1`, `validate_log/1`, `Runtime` or
  `Health` to work.
- A committed vector or any wire byte would change.
- A default cap in Design 3 makes an existing test's log refuse relays.

## Maintenance notes

Not confirmed from the code:

- No branch named `claude/762-*` appeared in `git branch -a` when this plan was written. The
  worktree read was at `7ddf09d4`, one documentation commit after `b15c7c6b`, with `apps/` and
  `clients/` identical to `b15c7c6b`.
- The byte counts (23, 38, 22, 24, 230 to 249) come from Python, not Jason. If the first test of
  step 2 disagrees, trust the test and correct the numbers in comments and in this file.
- Cowboy's exact behaviour for a frame of exactly 64,000 bytes was not read; there is no `deps/`
  in the worktree. The step 1 test avoids that boundary.
- Whether a 16 MiB rewrite fits the 4 second persistence budget on the deployed volume is
  unmeasured. If it does not, lower `max_log_bytes` in configuration; the holder otherwise fences
  before it reaches the cap.
- `carrier.ts:931` measures the page after `JSON.stringify`, not the frame bytes. The two should
  agree for server output, but this was not tested.
- Whether the shell kit drops a frame answered `malformed` from its outbox or offers it again on
  the next sync was not read. Only the handling within one sync was.
- The TypeScript authoring budget (`treehouse_catalog_artifact_budget.ts`) was not read.
- The reciprocal TypeScript suites and `scripts/demo_relay_node.exs` flows were not checked for
  reconnects that relay more than 120 frames in ten seconds.

Follow-ups for the ledger:

- Lower the authoring budgets in `apps/lattice_core` and the TypeScript client to the relay's
  admission limit, so no client authors an operation the relay will refuse. Needs a new row.
- A blocked instance needs an operator repair of the log. No tool exists (rows 774, 721).
- A realm shared by many clients shares one budget.
- A holder with no relay realms still emits an oversized page for an operation provisioned into
  its log. That is unchanged and pinned by `pagination_test.exs:164`.
- The demo slot claim route writes an empty log (`demo_slots.ex:964-972`), so it is not a second
  write path for operations. A restored slot log is covered by the start-up check, because slot
  instances are relay-enabled.
- `deploy/fly-demo/RUNBOOK.md` should state the new limits after the deploy in row 766, not
  before (D-1005). Now row 803.

## As built (2026-12-22)

The text above is the plan as written; the merged code differs here:

- One gate, `RelayBounds.wire_round_trip/1`, decides whether an operation can be admitted and served:
  it must survive encoding, JSON and `Wire.decode_op` with the same id and the same recomputed
  content hash.
- An exact replay of a stored operation answers as before, on a blocked holder too.
- The courier path has the same size limit on every holder and the same caps on relay-enabled ones.
- `max_log_entries` stays 4,000, because demo slots seed about 2,000 operations.
- A log's total wire bytes are capped so a fresh client can always pull it (D-1011).

Follow-up work is row 803. Carrier storage is row 774.
