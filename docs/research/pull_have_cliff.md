# Pull stays incremental past about 1,000 ops (plan 696)

Status: design and measurement only. No protocol code changed. Implementation is a separate plan
after the operator picks an option.

## Measurement

Probe: `clients/lattice-client/test/pull_have_cliff_probe.ts`, run with
`npm run carrier:have-cliff` in `clients/lattice-client`. It runs the real
`CarrierWebSocketClient` and the real `syncCarrierOnce` (so the real `advertise` and `pull`, the real
`pull` fallback, and the real per-frame hash and signature verification) against an in-process
model of the relay read path. The model mirrors `holder.ex` `build_read_page` and
`fill_read_page` for both read kinds: a `frontier` request (what `advertise()` sends) is answered
with every op id in the log, sorted and paged; a `pull` is answered with the exact set difference
in causal order. Pages fill to the 64,000-byte reply budget with the same cursor shapes. Before
each row the probe checks that the model's `advertise()` reply is the whole sorted id list. It is a
model, not the Elixir server, so server-side cost is not measured. Like the relay
(`lattice_carrier_server/web_socket.ex` routes a `pull` only when `have` is a list), the model
answers a `pull` without a `have` list with a `read_only` error, and the probe checks that before
measuring, so a client that dropped the field cannot pass as the empty-`have` fallback. Every op is a real signed
`post` command frame (about 540 bytes of JSON each), chained by `deps`.

Each row is one `syncCarrierOnce` (one `advertise` then one `pull`) where the client already holds
the whole log and nothing is new. "pull have ids sent" is read from the first pull request the
model socket received. One run on a loaded laptop (load average 5.61 at start; Node 22.15.1, one
run per size, so treat wall times as orders of magnitude):

| ops | have list bytes | pull have ids sent | adv pages | adv resp bytes | pull pages | pull req bytes | pull resp bytes | frames verified | wall ms |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 500 | 23,024 | 500 | 1 | 23,034 | 1 | 23,024 | 23 | 0 | 2 |
| 1,000 | 46,024 | 1,000 | 1 | 46,034 | 1 | 46,024 | 23 | 0 | 3 |
| 1,042 | 47,956 | 1,042 | 1 | 47,966 | 1 | 47,956 | 23 | 0 | 3 |
| 1,043 | 48,002 | 0 | 1 | 48,012 | 9 | 2,161 | 550,707 | 1,043 | 197 |
| 1,100 | 50,624 | 0 | 1 | 50,634 | 10 | 2,429 | 580,959 | 1,100 | 210 |
| 2,000 | 92,024 | 0 | 2 | 92,242 | 17 | 4,305 | 1,056,249 | 2,000 | 399 |
| 4,000 | 184,024 | 0 | 3 | 184,450 | 34 | 8,861 | 2,112,839 | 4,000 | 790 |

The jump is between 1,042 and 1,043 ops. The request is `24 + 46 * n` bytes, so the 48,000-byte
cap is crossed at 1,043 ops (1,042 ops is 47,956 bytes, 1,043 is 48,002). The probe checks this on
the wire: at 1,042 ops it requires the exact list and an empty reply, and at 1,043 it requires
`have: []` and the whole log back, and it fails otherwise. Past the cap the client sends
`have: []`, the server returns the whole log, and the client downloads and re-verifies all of it
on every pull. `syncCarrierOnce` pulls on every call. Since 2026-12-25 `syncRoute` sends no pull when
it already holds every listed id (below), but one new id still costs the whole log, push-triggered
syncs included. At 4,000 ops (the op count Treehouse Mobile shows as its rollover threshold) the
pull is 2.1 MB and 4,000 verifications, even when there is nothing to learn.

The advertise is a second, separate O(log) cost that the cliff does not cause and no option below
removes. `syncCarrierOnce` calls `advertise()` before every pull, and the relay answers it with
every op id, not the DAG tips: about 46 bytes per op, 184,450 bytes in 3 pages at 4,000 ops, also
below the cliff (23 KB at 500 ops). One caught-up `syncCarrierOnce` at 4,000 ops therefore downloads
about 2.30 MB today (184,450 advertise + 2,112,839 pull) and would still download about 184 KB with
a fix that shrinks the pull reply (option 1 against a relay that honors the frontier selector).
Option 2 does not shrink the reply, so with it the pull still downloads 2,112,839 bytes. A whole
Treehouse route sync used to make three advertises and one pull, about 2.67 MB at 4,000 ops. Since
2026-12-25 `syncRoute` (`clients/lattice-shell-kit/src/sync/sync.ts`) reads its opening list once
and skips the pull when every listed id is held, so a caught-up route with an empty outbox downloads
one list and sends no pull, above and below the cliff (184,450 bytes at 4,000 ops). A route with
something to send reads a second list after it. A route with something to receive still pulls, and
past the cliff that pull is the whole log (about 2.49 MB for the whole sync, up and down, at 4,000
ops). Measured on the model relay with the real `syncRoute` and `CarrierWebSocketClient`.
`syncCarrierOnce` and `syncRoute` use the advertised set to decide which local frames to push and
which to acknowledge, so shrinking it is its own design question (see open questions).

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
other op depends on. The relay's `frontier` request (the one `advertise()` sends) is not this
frontier: `holder.ex` answers it with every op id in the log, paged. An old server matches `%{"have" => have}` when `is_list(have)`
(`lattice_carrier_server/web_socket.ex`) and ignores any other key in the message. The wire
version (`Wire.version()`, currently 1) is compared for equality in the handshake, so bumping it
would cut off every old peer; none of the options below needs a bump.

### 1. Frontier `have`

Wire change: `pull` gains an optional `frontier` list of ids (cap it, for example 64 ids). The
client keeps sending today's exact request, byte for byte, whenever the full `have` list fits the
48,000-byte threshold, and sends `{type: "pull", have: [], frontier: [...]}` only past it, where
today it already sends `have: []`. Switching unconditionally would regress against an old relay,
which ignores `frontier`: the probe shows 500 small ops going from 0 frames (23 bytes) to 500
frames (264,013 bytes in 5 pages), and 1,025 ops of about 40 KB each going from 0 frames to a
failed sync (`carrier pagination page limit exceeded` after 1,024 one-op pages). The server treats the client as holding
the union of `have` and every ancestor of (and including) each `frontier` id it holds, and answers
with every other op in causal order. The cursor keeps its exact shape: the existing `have` digest
field is computed over the canonical selector (the `have` list plus the sorted `frontier` list),
so `decodeReadCursor` and the BEAM client's `valid_read_cursor?/2` do not change.

Rule for a frontier id the server does not hold: ignore it (treat as nothing claimed for that id)
and answer with more rather than less. Never error, so a client that is ahead of the server (it
authored ops offline) still gets a correct, if larger, answer.

Rule for what the client may claim: every frontier id must be an op the client itself holds in its
causally closed, verified set at the moment it sends the request. A claim means "I hold this op and
every ancestor", so an id the client only remembers (a stored peer tip, or an op it held before a
snapshot restore) must never be sent. The probe models the failure: the relay holds A -> B, the
client holds only A but claims a remembered tip B, and a frontier-honoring relay returns 0 ops, so
the client never receives B; claiming its own held A returns B. A sound choice that also avoids
resending shared history below a local-only head: because `advertise()` already returns every peer
op id, the client sends the frontier of (its held closed set intersected with the advertised ids).
Every id is held by both sides, so the relay knows it and the claim is true.

- Request size: constant, about 83 bytes for a single head (computed, not measured), independent
  of log size. This is the pull request only; the advertise before it stays O(log).
- Server cost per request: an ancestor closure from the frontier ids (`Dag.reachable`, already
  used by the shaped `Sync.missing/3`), then topological order minus the closure. That is today's
  per-page work (`Sync.missing`, a whole-log topological sort) plus an ancestor walk bounded by
  the log, on every page. When the frontier equals the server frontier the answer is empty
  without further work, but a client behind a long shared chain misses that shortcut and pays the
  extra walk per page. Fewer pages (a smaller reply) may offset it; this design does not measure
  either, so it does not claim the server cost is no worse than today (see open questions).
- Old client, new server: sends `have` only; unchanged behavior.
- New client, old server: below the threshold the request is today's exact `have`, so nothing
  changes. Past it the `frontier` key is ignored and, because the client sends `have: []`, the
  reply is the whole log, which is exactly today's fallback (including its failure for very large
  frames). No new error and no incorrect state, only no improvement. This relies on the reply being
  a superset; the client already deduplicates through `integrate`.
- Hostile client: it can claim any frontier. The log is readable by any authenticated realm
  already, so a false claim only withholds ops from itself. Cost to the server is bounded by the
  frontier cap and the log size; add the cap to the frame/cursor budget tests.
- Hostile server: it can withhold ops today by lying about the set difference; a frontier request
  does not make that easier. The TS client (the path the probe measures) hash- and
  signature-verifies every returned frame and must keep doing so. The BEAM client does not
  re-verify every returned frame: `Lattice.Log.accept_known/2` accepts an op that is strictly
  identical (`===`) to one the log already holds before any cryptographic check, so after the
  fallback a caught-up BEAM client accepts 1,043 identical ops without re-verifying them. Neither
  rule changes with this option; the per-frame reverification cost in the measurement applies to
  the TS path only.
- Does not make the server judge authority and holds no state beyond one request.

### 2. Client-side verified-frame cache only

Wire unchanged. The client keeps a set of digests of whole frames it has already verified
(signature included) and skips `verifyCarrierOp` for a returned frame whose digest is in the set.
The recommended form is in memory only, owned by one verifier instance, and dropped with it
(see the persistence rule below). The key must be a digest of the whole frame, not the op id: the id does not cover `sig`,
so an id-keyed cache would accept the same payload with an altered signature. Plan 698 uses the
same whole-frame digest, so this option and plan 698 should share one in-memory cache, under the
validity and persistence rules below.

A verdict is only valid for the verifier that produced it. `verifyCarrierOp(frame, verifier)`
takes a caller-supplied verifier, and two verifiers can disagree about one frame (for example a
stricter key policy rejecting a key the other accepts) while the frame digest is identical. A
shared digest-only cache would let the lenient verifier's success skip the strict check. Each
cached success must therefore be keyed by (verifier identity and policy version, whole-frame
digest), or the cache must belong to one verifier instance and be dropped when its policy changes.
Cache only successes; a failure is always re-verified.

A verdict is also only valid while its inputs stay the same. A verifier whose answer depends on
anything outside the frame bytes (a key accepted until a given time, a revocation list, an epoch)
can accept a frame at 11:59 and reject it at 12:01, while a cached success would keep returning
success. Rule: cache only the part of verification whose result depends on the frame bytes alone,
which is the canonical hash and the Ed25519 signature check over a fixed author key. Any
time-, epoch- or state-dependent policy runs on every call, outside the cache. If such a policy is
ever folded into the cached verdict, the cache key must include its full validity context (for
example the policy version and the validity window), and an entry must expire when that window
ends. The `Verifier` interface today has no way to declare which kind it is, so until it does, a
cache may wrap only a verifier the caller knows to be a pure signature check.

Persistence rule. A cache stored on disk is not a verified fact: anyone who can write the store
can add a record for a frame with one altered signature byte, and a lookup by that frame's digest
would then pass it. That is exactly the check the Tauri shell's `verifyProfile`
(`clients/treehouse-tauri-shell/src/treehouse_workflow.ts`) relies on to reject a tampered
retained frame with `invalid_retained_history`; a cache kept next to the frames would be writable
by whoever can rewrite the frames. So the cache stays in memory for the life of one verifier
instance and is never loaded from storage. An in-memory cache filled only by this process's own
successful checks with the same pure verifier (`strictVerifier` in the Tauri shell) stays sound
for `verifyProfile` within a session: a tampered stored frame has a different whole-frame digest,
misses, and is verified from scratch, so it is still rejected with `invalid_retained_history`.
Reusing verdicts across restarts needs independently authenticated cache records (for example a
MAC under a key that the frame store cannot read or write), which is a separate design and out of
scope here.

- Request size: unchanged (still falls back to an empty list past the cliff).
- Server cost: unchanged.
- Old and new peers: nothing changes on the wire, so no compatibility question.
- Hostile peer: a returned frame is trusted only if its full digest is already in the in-memory
  cache, which only ever contained frames this verifier instance verified; a tampered frame has a
  different digest and is verified from scratch. Local storage cannot inject entries, because the
  cache is never loaded from storage.
- What it does not fix: bandwidth (2.1 MB per sync at 4,000 ops), the server's whole-log work, and
  JSON parsing and `integrate` over every frame. It removes the verification part of the wall time
  only, and only within one process lifetime: a cold start re-verifies everything. It may help
  ledger row 657 (the mobile judge) and the Tauri shell's `verifyProfile` (plan 698) within a
  session; the first check after a restart stays full until authenticated persisted records exist.

### 3. Paged `have`

Wire change: a new request type (or a `have_part` field) carries the id list across several
frames before the first page; the server accumulates them in per-connection state and then answers
from the exact set difference.

- Request size: still O(log). At 4,000 ops the list is 184,024 bytes on every sync; at 10,000 ops
  about 460 KB. The part count depends on the per-part cap, which this option must state: with
  parts filled to the 64,000-byte frame limit, 4,000 ids fit in three parts (chunks of 1,334,
  1,334 and 1,332 ids, about 61 KB each in a simple envelope, computed); with today's
  48,000-byte request threshold as the cap, four. Upload cost is paid on every sync for a result that is almost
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
  (nothing or little new): the pull drops to about 83 bytes up and 23 bytes down instead of 2.1 MB
  down at 4,000 ops, with no verification at all because nothing is returned. The whole sync is
  still not constant: the advertise before it downloads every op id, about 184 KB at 4,000 ops, so
  one caught-up `syncCarrierOnce` goes from about 2.30 MB to about 184 KB, not to a few hundred
  bytes. A caught-up Treehouse `syncRoute` is already at about 184 KB since 2026-12-25 (one list, no
  pull; before that, three advertises and one pull, about 2.67 MB), so option 1 would not shrink it.
  Making the advertise incremental is a separate follow-up.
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
  frontier with several heads, duplicate frontier ids, a frontier id that is a non-head ancestor.
  A raw frontier over the cap sent to the relay gets whatever the open question below decides (a
  typed refusal or truncation); its vector case is pinned only after that decision, not before.
  The client never sends an oversized frontier (it falls back to today's request), which is a
  separate client-side test below.
- Client-side claim tests: a remembered peer tip the client does not hold (after a snapshot
  restore) is never sent; the frontier sent is over (held closed set intersected with advertised
  ids); below the threshold the request bytes are identical to today's exact `have` request; a
  log wider than the frontier cap falls back to today's request; a pull-only caller (the Township
  feed) that passes held ops with no advertised set sends the frontier of its held closed set past
  the threshold, and a caller that passes plain ids never sends a frontier; the exact `have` list
  below the threshold is the caller's full id list even when part of it is not causally closed;
  a Township feed whose signed-frame archive lacks one frame of a complete semantic log still
  recovers that frame from an upgraded relay.
- Old-relay tests, as the probe's compatibility table: small logs keep their 0-frame reply, and a
  large-frame log that fits the exact `have` still syncs.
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
   client to send `frontier` only when the exact `have` request is over the threshold, keeping the
   exact request byte for byte below it, and today's empty-`have` request when the frontier is
   over the cap or empty. Then the BEAM client.

   The selector must live in, or be reachable from, `client.pull` itself, not only in
   `syncCarrierOnce`, because some callers pull without advertising. The Township Tauri feed
   (`refreshTownshipFromCarrier` in `clients/township-tauri-shell/src/township_feed.ts`) calls
   `client.pull(localOps.map((op) => op.id))` with held ids only and never advertises; wired only
   through `syncCarrierOnce`, a caught-up 2,000-op Township feed would keep sending `have: []`
   and downloading the whole log. So the client API gains a pull form that takes the caller's
   held, causally closed, verified ops (ids plus `deps`, which the feed already has from its local
   log) and an optional advertised id set. With an advertised set the frontier is computed over
   (held closed set intersected with advertised ids), as above. Without one, as in the feed, it is
   the frontier of the held closed set alone. That claim is still sound, because every id is held
   with all its ancestors, but it is efficient only when the relay knows each head. The feed's
   local log is not guaranteed to hold only relay-served ops: it may hold ops the app authored and
   has not yet relayed, or ops pulled from a previous peer before `replacePeer`. The relay ignores
   such an unknown head, so everything below it comes back, and with a single local-only tip on
   a linear log that is the whole log again (the cliff, still correct). Mitigation, in order of
   preference: (a) a caller that knows which held ops this relay already holds (pulled from it or
   acknowledged by it in this session) claims the frontier of that closed subset, which is sound
   because a claim over a smaller closed set only claims less; (b) otherwise the caller advertises
   first and uses the intersection rule, paying one O(log) advertise (184 KB at 4,000 ops) to
   avoid the 2.1 MB pull; (c) otherwise it claims its own held frontier and accepts the superset.
   Any caller that passes plain ids (today's `pull(have)` signature) keeps today's behavior
   exactly, including the empty-`have` fallback; it never sends a frontier, because a bare id list
   cannot prove causal closure.

   Two inputs, kept apart. The exact `have` list sent below the threshold is the caller's full
   id list, unchanged, even when some of those ids are not in a causally closed set; the closed
   set only decides which ids are eligible for a frontier claim past the threshold. Filtering the
   legacy list to the closed set would change exact pulls against old relays: on a 1,025-op chain
   of about 40 KB frames, a caller holding only the signed tip today sends `have: [tip]` and gets
   the other 1,024 frames in 1,024 pages (probe: "exact have, tip id only"), while a filtered,
   empty list needs 1,025 pages and trips the 1,024-page limit (probe: "frontier-only: have []").

   The claim must also be backed by what the caller can prove to the relay's checks, not only by
   its semantic log. The Township feed validates the relay's state report against its signed-frame
   archive merged with the frames just pulled (`validateCarrierStateReport` in
   `township_feed.ts`), and today's full pull refills a frame missing from that archive. If the
   feed claimed the tip of a complete 1,043-op semantic log while its archive lacked one frame, an
   upgraded relay would return zero frames and the feed would throw `carrier state report does not
   match verified frames`. So such a caller derives its frontier from the closed set of ops whose
   signed frames it holds in its archive (an archive gap then shrinks the claim and the relay
   returns the missing frame), or, on that mismatch, retries once with today's full request as a
   recovery pull.

   Direct `pull` callers in this checkout, each of which the rollout must migrate or leave on
   today's request on purpose:

   - TS: `syncCarrierOnce` (`clients/lattice-client/src/carrier.ts`, advertises first, and is
     what `syncRoute` uses); `refreshTownshipFromCarrier` (Township Tauri feed, pull-only, no
     advertise); `clients/treehouse-mobile/src/demo/start_group.ts` and the shell-kit test relay
     observer (`clients/lattice-shell-kit/src/testing/relay.ts`, `pull([])`) both fetch the whole
     log on purpose, so no change.
   - BEAM: `Lattice.Carrier.sync/4` (`apps/lattice_core/lib/lattice/carrier.ex`, advertises
     first); `TownshipWeb.CarrierProjection` (`apps/township_web/lib/township_web/carrier_projection.ex`,
     advertises first, then pulls with `Log.op_ids`); the carrier server's operator
     `release_readiness.ex`, the `fault_scenario.ex` test support, and the demo smokes
     `scripts/demo_admit_smoke.exs` and `scripts/demo_slot_smoke.exs` (`WebSocket.pull(conn,
     MapSet.new())`) all pull with an empty set on purpose, so no change.
4. Do not remove the empty-`have` fallback, even after every relay is on step 2. It remains the
   only answer for a log whose frontier is wider than the cap: for example a 2,000-op DAG with 65
   heads exceeds a 64-head cap and its exact `have` request is 92,024 bytes, over the 64,000-byte
   frame limit. Removing it would need another selector for wide logs first (a higher cap, the
   paged `have` of option 3, or sending the frontier of a causally closed subset with fewer
   heads), which is out of scope here. Below the threshold, a new client against a
   not-yet-upgraded relay behaves exactly as it does today.

No handshake or `Wire.version()` change is planned, because the reply is a superset and an old
server ignores the extra key. If the operator wants the client to know whether the relay honored
the frontier (for telemetry or to avoid pointless frontier computation), a capability flag in the
`carrier_nonce` frame is the smaller change than a version bump.

## Open questions

- Causal closure on the client: the frontier claims "I hold every ancestor". The TS and BEAM
  clients must compute it over the causally complete subset they hold now, not over pending ops
  whose dependencies are missing and never over remembered ids. Confirm that `integrate`/`frontier`
  in `src/sync.ts` give that, or define the frontier over the verified-closed set.
- The recommended claim is the frontier of (held closed set intersected with advertised ids). That
  depends on the advertise returning every id. If the advertise is later made incremental, the
  client needs another sound source of shared ids; a stored peer tip is sound only after it is
  checked against the current held set.
- The advertise is O(log) on every sync (184 KB at 4,000 ops) and `syncCarrierOnce` uses the full
  id set to choose which local frames to push. Making it incremental is a separate design.
- Frontier cap value, and what error a larger frontier gets (a typed refusal versus truncating to
  the largest ids). Truncating stays sound (dropping held ids only claims less) but
  returns more than needed. Until that is decided, the client keeps today's request for wide logs.
- Whether to add a capability bit so clients can tell if the relay honors `frontier`.
- Whether the server should keep a precomputed ancestor structure across requests or recompute per
  request. Plan 695 owns the server-side cost question; the per-page ancestor walk this design
  adds is not measured here, so whether it is offset by fewer pages is open.
- Treehouse rollover at 4,000 ops is not an enforced bound. Treehouse Mobile displays it as a
  policy threshold in Thread health (`ROLLOVER_OPS` in
  `clients/treehouse-mobile/src/session/projections/thread_timeline.ts`), and "Continue in a new
  thread" is still pending, so a valid Thread can hold 4,001 or more frames. Township and other
  replicas have no threshold at all. The cliff therefore matters for every replica past 1,042 ops,
  and the 4,000-op rows above are a reference size, not a ceiling.
