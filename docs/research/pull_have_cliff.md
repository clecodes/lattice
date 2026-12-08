# Pull stays incremental past about 1,000 ops (plan 696)

Status: design and measurement only. No protocol code changed. Implementation is a separate plan
after the operator picks an option.

## Measurement

Probe: `clients/lattice-client/test/pull_have_cliff_probe.ts`, run with
`npm run carrier:have-cliff` in `clients/lattice-client`. It runs the real
`CarrierWebSocketClient` and the real `syncCarrierOnce` (so the real `pull` fallback and the real
per-frame hash and signature verification) against an in-process model of the relay read path. The
model mirrors `holder.ex` `build_read_page` and `fill_read_page`: exact set difference over the
log in causal order, pages filled to the 64,000-byte reply budget, the same cursor shape. It is a
model, not the Elixir server, so server-side cost is not measured. Every op is a real signed
`post` command frame (about 540 bytes of JSON each), chained by `deps`.

Each row is one sync where the client already holds the whole log and nothing is new. One run on a
loaded laptop (load average 5.77 at start; Node 22.15.1, one run per size, so treat wall times as
orders of magnitude):

| ops | have list bytes | sent empty have | pages | request bytes | response bytes | frames returned | frames verified | wall ms |
|---:|---:|:--:|---:|---:|---:|---:|---:|---:|
| 500 | 23,024 | no | 1 | 23,024 | 23 | 0 | 0 | 1 |
| 1,000 | 46,024 | no | 1 | 46,024 | 23 | 0 | 0 | 1 |
| 1,100 | 50,624 | yes | 10 | 2,429 | 580,959 | 1,100 | 1,100 | 208 |
| 2,000 | 92,024 | yes | 17 | 4,305 | 1,056,249 | 2,000 | 2,000 | 374 |
| 4,000 | 184,024 | yes | 34 | 8,861 | 2,112,839 | 4,000 | 4,000 | 773 |

The jump is between 1,000 and 1,100 ops, as the plan expected. The request is
`24 + 46 * n` bytes, so the 48,000-byte cap is crossed at 1,043 ops (1,042 ops is 47,956 bytes,
1,043 is 48,002). Past it the client sends `have: []`, the server returns the whole log, and the
client downloads and re-verifies all of it on every sync, including push-triggered ones. At 4,000
ops (the Treehouse rollover size) that is 2.1 MB and 4,000 verifications to learn nothing.

Two further facts from reading the code:

- The BEAM client has the same fallback (`apps/lattice_web_socket/lib/lattice/carrier/web_socket.ex`,
  `pull/2`, `@max_have_request_bytes`). Both clients need the change.
- Every page request repeats the whole `have` list (`readPages` spreads `initial` into each
  request). Under the cliff this is invisible when nothing is missing, but a sync with a large
  `have` and a multi-page answer re-uploads the list per page.

Not measured: server CPU per page. `build_read_page` sorts all ids, hashes them, and runs
`Sync.missing` (a whole-log topological sort) for every page. That cost is plan 695's subject.

## Options

Common facts. The log is a hash DAG and a replica refuses an op whose dependencies are missing, so
a peer that holds an op holds all of its ancestors. `Lattice.Log.frontier/1` returns the ids no
other op depends on. An old server matches `%{"have" => have}` when `is_list(have)`
(`lattice_carrier_server/web_socket.ex`) and ignores any other key in the message. The wire
version (`Wire.version()`, currently 1) is compared for equality in the handshake, so bumping it
would cut off every old peer; none of the options below needs a bump.

### 1. Frontier `have`

Wire change: `pull` gains an optional `frontier` list of ids (cap it, for example 64 ids). The
client sends `{type: "pull", have: [], frontier: [...]}`. The server treats the client as holding
the union of `have` and every ancestor of (and including) each `frontier` id it holds, and answers
with every other op in causal order. The cursor keeps its exact shape: the existing `have` digest
field is computed over the canonical selector (the `have` list plus the sorted `frontier` list),
so `decodeReadCursor` and the BEAM `cursor_valid?` do not change.

Rule for a frontier id the server does not hold: ignore it (treat as nothing claimed for that id)
and answer with more rather than less. Never error, so a client that is ahead of the server (it
authored ops offline) still gets a correct, if larger, answer. To avoid resending shared history
below an unknown local head, the client should send the frontier of the ops it knows the peer
holds: it already calls `advertise()` first, so it can send its stored last-verified peer frontier
plus its own frontier.

- Request size: constant, about 83 bytes for a single head (computed, not measured), independent
  of log size.
- Server cost per request: an ancestor closure from the frontier ids (`Dag.reachable`, already
  used by the shaped `Sync.missing/3`), then topological order minus the closure. Same order as
  today's `Sync.missing` (a whole-log topological sort), plus a walk bounded by the log. When the
  frontier equals the server frontier the answer is empty without further work.
- Old client, new server: sends `have` only; unchanged behavior.
- New client, old server: the `frontier` key is ignored and, because the client sends
  `have: []`, the reply is the whole log, which is exactly today's fallback. No error and no
  incorrect state, only no improvement. This relies on the reply being a superset; the client
  already deduplicates through `integrate`.
- Hostile client: it can claim any frontier. The log is readable by any authenticated realm
  already, so a false claim only withholds ops from itself. Cost to the server is bounded by the
  frontier cap and the log size; add the cap to the frame/cursor budget tests.
- Hostile server: it can withhold ops today by lying about the set difference; a frontier request
  does not make that easier. The client must still hash- and signature-verify every returned frame,
  unchanged.
- Does not make the server judge authority and holds no state beyond one request.

### 2. Client-side verified-frame cache only

Wire unchanged. The client keeps a persistent set of digests of whole frames it has already
verified (signature included) and skips `verifyCarrierOp` for a returned frame whose digest is in
the set. The key must be a digest of the whole frame, not the op id: the id does not cover `sig`,
so an id-keyed cache would accept the same payload with an altered signature. Plan 698 uses the
same whole-frame digest, so this option and plan 698 should share one cache.

- Request size: unchanged (still falls back to an empty list past the cliff).
- Server cost: unchanged.
- Old and new peers: nothing changes on the wire, so no compatibility question.
- Hostile peer: a returned frame is trusted only if its full digest is already in the local
  cache, which only ever contained frames the client verified; a tampered frame has a different
  digest and is verified from scratch. The cache itself is local state and must be treated like
  other local persistence.
- What it does not fix: bandwidth (2.1 MB per sync at 4,000 ops), the server's whole-log work, and
  JSON parsing and `integrate` over every frame. It removes the verification part of the wall time
  only. It also helps ledger row 657 (the mobile judge) and the Tauri shell's `verifyProfile`.

### 3. Paged `have`

Wire change: a new request type (or a `have_part` field) carries the id list across several
frames before the first page; the server accumulates them in per-connection state and then answers
from the exact set difference.

- Request size: still O(log). At 4,000 ops the list is 184,024 bytes, four or more frames, on every
  sync; at 10,000 ops about 460 KB. Upload cost is paid on every sync for a result that is almost
  always "nothing missing".
- Server cost: the same as today, plus buffering up to the whole list per connection, so it needs
  a hard cap and a rule for an abandoned partial upload (timeout, replace, close).
- Old client, new server: unchanged. New client, old server: the old server answers an unknown
  message type with an error, so the client needs a handshake-level capability bit or must try and
  fall back, which adds a round trip and a new failure path.
- Hostile peer: a client can park partial uploads to consume memory; the cap and the single
  connection scope bound it. It preserves exact set difference, which is its one advantage: no
  reasoning about the "holds ancestors" invariant.
- It stays within the "no per-peer state beyond one connection" boundary, but only just.

## Recommendation

Recommend option 1 (frontier `have`) as the protocol fix, with option 2 as an independent,
protocol-free improvement that is worth landing regardless.

- Option 1 is the only one that makes both the request and the response small in the common case
  (nothing or little new): 83 bytes up and 23 bytes down instead of 2.1 MB down at 4,000 ops, with
  no verification at all because nothing is returned.
- It degrades safely: against an old server the reply is a superset, which is today's behavior.
- Option 3 keeps the upload O(log) on every sync and adds server state. Option 2 does not touch
  bandwidth or server work.
- Option 2 still has value after option 1: a divergent sync (client far behind, or a rebuilt
  replica) returns many frames, and a whole-frame digest cache avoids re-verifying the ones it has
  seen. Because it needs no wire change it can land first and shares its cache with plan 698.

Tests and shared vectors option 1 needs:

- A shared vector under `clients/lattice-client/test/vectors` holding a small DAG, a client
  frontier, and the exact id list the server must return, consumed by both an ExUnit test over
  `Holder`/`Sync` and a TS test over the model relay. Cases: client equals server (empty reply),
  client behind on one branch, client ahead (unknown frontier id, superset reply), diamond/merge
  frontier with several heads, frontier over the cap (refused with a typed error), duplicate
  frontier ids, a frontier id that is a non-head ancestor.
- Pagination: the cursor binds the selector digest, a cursor replayed with a different frontier is
  `stale_cursor`, and the 512-byte cursor budget is unchanged.
- Old/new matrix: new TS client against the old model relay and new relay; old TS client against
  the new relay; BEAM client the same.
- Property test: for random DAGs and random causally closed client subsets, `have`-based and
  frontier-based answers return the same set when the frontier is the subset's true frontier.
- The two-review rule applies: this changes `apps/lattice_core/lib/lattice/carrier/`-adjacent wire
  behavior and `clients/lattice-client/src/carrier.ts`, so it needs two independent reviews.

## Compatibility and rollout

Order, so that neither side is ever broken:

1. Land option 2 first if wanted (client only, no wire change).
2. Server accepts both forms: it understands `frontier` and still answers a plain `have` exactly as
   today. Ship and deploy relays. Nothing about existing clients changes.
3. Add the shared vector and the model relay path to the TS test harness, then switch the TS
   client to send `frontier` (keeping the legacy `have` request as the fallback when the frontier
   is over the cap or empty). Then the BEAM client.
4. After every deployed relay is on step 2, optionally remove the empty-`have` fallback, which is
   the cliff itself. Until then a new client against a not-yet-upgraded relay behaves as it does
   today.

No handshake or `Wire.version()` change is planned, because the reply is a superset and an old
server ignores the extra key. If the operator wants the client to know whether the relay honored
the frontier (for telemetry or to avoid pointless frontier computation), a capability flag in the
nonce or status frame is the smaller change than a version bump.

## Open questions

- Causal closure on the client: the frontier claims "I hold every ancestor". The TS and BEAM
  clients must compute it over the causally complete subset only, not over pending ops whose
  dependencies are missing. Confirm that `integrate`/`frontier` in `src/sync.ts` give that, or
  define the frontier over the verified-closed set.
- Should the client send its own frontier, the last verified peer frontier, or both? The measured
  cost is small either way; "both" avoids resending shared history below a local-only head.
- Frontier cap value, and what error a larger frontier gets (a typed refusal versus truncating to
  the largest ids).
- Whether to add a capability bit so clients can tell if the relay honors `frontier`.
- Whether the server should keep a precomputed ancestor structure across requests or recompute per
  request (plan 695 owns the server-side cost question; this design is no worse than today).
- Treehouse rollover at 4,000 ops bounds the log for that app, but Township and other replicas have
  no such bound, so the cliff matters there at any size.
