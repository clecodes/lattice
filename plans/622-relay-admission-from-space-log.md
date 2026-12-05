# Plan 622: relay transport admission derived from the Space log (G-1 option c)

> **Executor instructions**: This is a design plan. It moves no code. Each build PR below is its own
> PR. Line numbers drift: grep the named function. Run mix as `~/.asdf/shims/mix`. If anything in
> "STOP conditions" occurs, stop and report; do not improvise.

## Status

DESIGN, parked (working policy rule 8) on two things: the operator's written approval of the
boundary amendment in "The boundary question", and an answer to every finding listed open at the
end of this plan. No code has moved. Written against
`claude/treehouse-mobile-m1`; the carrier server files named here are identical on `origin/main`, and the `Authority`, `Reduce` and `Treehouse.Space` functions named
here exist on both. Catalog trust work (plans 267, 269, 245, row 381) is paused and this plan does
not depend on it.

- **Priority**: P1 for any real use of the Treehouse mobile app. **Effort**: L (four PRs).
  **Risk**: HIGH. It changes who the relay serves and amends a sentence the project has held since
  Plan 128.
- **Replaces**: the demo admit endpoint (G-1 option b), which stays on the Fly testbed only.
- **Source of the requirement**: `docs/treehouse-mobile/05-capability-matrix.md` gap G-1, option (c).

## Objective

A relay instance serving a Treehouse Space, and the Thread instances bound to it, admit a key for
transport when the Space log the relay itself holds says the key is a current member, a current
authority holder, the Space root, or the recipient of an honored, unrevoked, unconsumed invitation.
A removal that reaches the relay ends that key's access, including its open sockets. No operator
edits a manifest per joiner.

## Non-claims

- Not semantic authority. The relay still accepts operations structurally (`Sync.deliver/2` in
  `Holder.relay_owned/3`) and never decides what is honored. Clients keep judging every op.
- Not confidentiality. The relay stores plaintext; its operator can read it and deny service
  (Plan 177 D1). Ending relay access does not erase what a removed key already pulled, and other
  members can still hand it frames. E2EE stays M3.
- Not replica provisioning (G-2), not catalog trust, not route discovery, not key rotation.
- Not a membership oracle for clients. No client may read the relay's admission result as a fact
  about the group. No wire message exposes it.
- No high availability, no multi-relay agreement. Two relays holding different logs may admit
  different keys.
- Legacy unbound replicas get no derived admission. They keep static `trusted_peers`.
- Removal does not end the root's access. The key a bound Space replica id commits to is always
  admitted for submit on that Space instance, and no operation can change that. "Removal ends
  access" is claimed for members and invitees only. Decision recorded: the root must be able to
  reach the relay to repair a log, and the creator is not necessarily in `state.members`.
- No new Core primitive, op kind, command, wire message, wire atom or quarantine reason. New things,
  said explicitly: one pure module under `apps/lattice_core/lib/treehouse/`, one optional manifest
  field, one telemetry event, and one changed sentence in the server moduledoc.

## The boundary question

Today `LatticeCarrierServer`'s moduledoc says the server "never authors operations or decides their
semantic authority", and Plan 177 D1 says "Transport allowlisting is not semantic membership".
Admission is a static allowlist (`trusted_peers`, `relay_realms`) that an operator types.

This plan makes the relay read semantic state to decide whom it serves. That is a real change and
is not hidden behind the word "transport". What stays true and what changes:

| | Before | After |
|---|---|---|
| Who may open a session | keys the operator typed | keys the held Space log admits, plus the operator's static list |
| What enters the log | any structurally valid signed op from a submit-allowed session | unchanged |
| What is honored | decided by each client's judge | unchanged |
| Relay authors ops | never | never |
| Relay holds participant keys or a capability store | never | never (the admitted set is a cache of a pure function of the log) |

The precedent is `state_reporter` (`Township.CarrierStateReport`: "derives semantic authority from
the carrier's accepted log without changing relay acceptance"). That report is read-only output.
Here the derived state gates sessions, which is a new class of use.

The amended sentence, for the operator to approve or replace before any build PR:

> The relay never authors operations and never decides which operations are honored. A relay
> instance configured for Space-log admission reads the Space log it holds, with the same judge
> clients use, only to decide which keys it will open a session for. A wrong or stale reading can
> deny service to a member or keep serving a removed key; it cannot make any client honor or refuse
> an operation.

The consequence that must be accepted with it: the relay's reading can be stale in the unsafe
direction (it keeps serving a removed key until the removal reaches it). The static manifest has
the same failure today, with a human in the loop instead of a log.

## Design

### 1. The observation (pure, product layer)

New module `Treehouse.TransportAdmission` with `observe(space_log)` returning
`%{submit: MapSet, read: MapSet, basis: atom}` of raw 32-byte public keys. It is built from
existing functions only: `Authority.analyze(Treehouse.Space, log)`, `Reduce.reduce/3` with that
analysis's quarantine (the same pair `Treehouse.ReadModel.observe/2` uses), `Authority.root/1` and
`Space.initialization/1`.

- `submit` (read and submit): every key in `state.members`; every current holder in
  `analysis.holders`; the root.
- `read` (read only): the recipient of each honored `issue_invitation` whose id is not in
  `state.revoked_invitations` and which no honored `admit_member` has consumed. An invitee submits
  nothing before admission: the acceptance travels out of band and the admin authors `admit_member`.
- Quarantined ops contribute nothing. A key cannot admit itself.
- `basis` is `:log` normally and `:bootstrap` when the log is empty, initialization is not
  complete, or the observation cannot be computed. Under `:bootstrap` the only derived key is the
  one the bound replica id commits to (below).

Caps are relay policy, applied after the observation in deterministic order (topological op
order): at most 64 submit keys and 32 read keys per Space. Over the cap, later keys are not
admitted and a telemetry event says so.

### 2. The bootstrap problem

Some keys need access before the log can say so.

- **The creator, at an empty log.** A bounded Space replica id carries its root commitment
  (`Authority.bind_replica/2`, read back with `Authority.replica_commitment/1`). A challenge whose
  public key satisfies `Authority.bind_replica(name, pubkey) == replica` is admitted for submit on
  that instance whatever the log holds. This is self-certifying and needs no manifest edit. It also
  means the root can always reach the relay to repair a log the observation cannot read.
- **The invitee, before joining.** The invitee is admitted read-only on the Space as soon as the
  admin's `issue_invitation` op is in the relay's log. The order is: the admin (already admitted)
  relays the invitation; the relay recomputes; the invitee, holding the offer artifact with the
  route, connects and reads. If the offer arrives first the invitee is refused `unauthenticated`
  and the app shows its existing line ("The relay does not know this phone yet. Ask the admin to
  check relay access."). Nothing is lost, but the redial is not automatic: shell-kit's feed treats
  `unauthenticated` as a terminal refusal (`refusal/1` in `sync/feed.ts`) and respawns an ended
  worker only in `syncNow`, which the mobile session calls on foreground and on Sync now, never on
  the 60 second poll. The same holds for a new member's Thread routes after `admit_member`. Step 4
  decides whether a refused route gets a timed redial; until then the trigger is a person.
- **Threads for an invitee.** Not admitted. Thread history is the sensitive content, and an
  unaccepted invitation should not expose it. Thread access starts at membership. Step 0 checks
  that no existing join flow needs a Thread read before `admit_member`; if one does, see STOP 6.
- **A new Thread.** A Thread instance has no commitment bootstrap, because a bounded Thread's root
  key is not a transport identity (`prepareTreehouseBoundedThreadCreation` refuses the Space root as
  Thread root, and sessions authenticate with the phone's own key). The order is: an admitted Space
  key relays the signed `create_thread` reference to the Space; the relay recomputes; the Thread
  instance then admits the Space's `submit` keys; the creating phone relays the Thread genesis,
  which its Thread key signed, over its own session. Before the reference arrives the Thread
  instance admits no derived key. Creating the Thread instance itself is G-2 and out of scope.

### 3. Sessions are keyed by public key

`WebSocket.peer_key/2` looks up a realm label in `trusted_peers`. Derived peers have no
pre-registered label. For an instance in Space-log mode the lookup falls through, after
`trusted_peers` and the probe realm, to the admission table using the `pubkey` field the challenge
already carries; `Session.verify_challenge/2` then proves possession as it does today. The realm
label of a derived peer is free text, except that it may not equal a static `trusted_peers` realm
or the reserved probe realm. No wire field is added.

`Holder.relay_owned/3` gates submit on `relay_realms`, a set of realm labels in Holder state. A
derived session's submit right is its key's presence in the current `submit` set, checked per
relay request, not once at connect. A read-only session that sends `relay` gets the existing
`read_only` error.

### 4. Binding Threads to their Space, without a catalog

An optional manifest instance field, absent by default:

    "admission": {"mode": "space_log"}                      on a Space instance
    "admission": {"mode": "space_log", "space": "<name>"}   on a Thread instance

`Manifest` refuses a `space` that names no instance, itself, or an instance that is itself bound
to another (a chain). It only stats log files, so the replica checks sit in
`Runtime.preflight_instance/1`, which already restores each log through `Holder.restore_path/1`:
a Space-mode instance whose replica is not a bound `replica:treehouse:space:` id, or a Thread-mode
instance whose replica is not a `replica:treehouse:thread:` id, refuses boot.

A Thread instance admits a derived key only when both hold: the key is in the bound Space's
`submit` set, and the Space's `state.threads` holds a signed reference to this Thread's replica id.
An operator who binds a Thread to the wrong Space therefore admits nobody. A manifest without the
field behaves exactly as today, so existing pilot manifests and their tests do not move.

Decision recorded here: Space membership governs every referenced Thread. The narrower rule
(member and audience of an unrevoked Thread grant) is not taken; it doubles the judged logs per
session and the Group is one readable unit in the product language.

### 5. Recomputation and removal

One `Admission` process per Space instance subscribes to its Holder (`Holder.subscribe/2`, the
plan 132 availability path) and recomputes after each persisted change, coalesced. The result is
written to a public-read ETS table keyed by `{space_instance, pubkey}` with a generation. Sockets
on the Space and its bound Threads register in a `Registry` by key; after a recompute, every
socket whose key left the set is stopped. Each `frontier`, `pull`, `subscribe` and `relay` also
re-checks the table, so a missed stop still closes on the next request.

Recompute runs off the Holder process with a deadline. If it fails or overruns, the previous set is
kept for at most 30 seconds and then replaced by the `:bootstrap` set. Readiness (`Health.ready?/0`)
requires a first observation for every Space-log instance.

### 6. Partition, restart and forks

The relay judges only the log it holds, with the same deterministic judge as every client. For one
set of ops there is one verdict; relay and client can differ only when they hold different ops.

| Situation | Result | Class |
|---|---|---|
| `admit_member` not yet at the relay | new member refused until an admitted peer relays it | liveness |
| `remove_member` not yet at the relay | removed key keeps access until it arrives; it cannot stop an admitted peer delivering it | stale-open, bounded by delivery |
| concurrent admit and remove of one key | `members` is an add-wins `:or_set`: the key stays, on relay and clients alike | same as clients |
| removed key withholds its own copy | irrelevant; any admitted peer delivers the removal | none |
| competing initialization or authority fork in the held log | whatever `Authority.analyze/2` returns; if initialization is not complete, `:bootstrap` | fail closed to root |
| admin floods invitations | capped at 32 read keys; invitees cannot submit | bounded |
| relay restored from an older backup | keys removed since the backup are admitted again until a member relays the removal | stale-open; operator runbook must treat a restore as a membership event |
| lease lapse (plan 149) | the relay follows `analysis.holders`; whether a lapsed holder leaves that map is not verified here and is pinned against Sim in step 1 | follows the judge |

A removed key that is still admitted (rows 2 and 7) can read and can submit structurally valid ops.
Those ops are not honored by any client. That is the existing D1 position, stated again.

### 7. Abuse limits

- Unauthenticated cost is unchanged: one nonce, one ETS lookup, the 5 second authentication deadline.
- At most 4 sockets per key per instance; the per-connection relay bucket stays as is.
- Invitees are read-only and Space-only.
- Recompute is coalesced and deadline-bound; its cost is one `Authority.analyze/2` and one
  `Reduce.reduce/3` over the Space log. The relay does not run the judge today (the readiness
  rehearsal only restores and verifies signatures), so step 1 measures it at 4,000 ops.
- Caps: 64 submit keys, 32 read keys per Space (the product target is 9 to 15 people).

## Steps

Each step is one PR with the named review. Steps 2 to 4 do not start before the operator approves
the amended sentence.

0. **Characterization, no source change.** Tests that pin today's behaviour: a key absent from
   `trusted_peers` is `unauthenticated` on Space and Thread; a `trusted_peers` key outside
   `relay_realms` gets `read_only`. Record whether the Plan 181 and Plan 262 join flows and the
   mobile ceremony read any Thread before `admit_member`. Review: one adversarial.
1. **The observation.** `Treehouse.TransportAdmission.observe/1`, unit and property tests against
   `Lattice.Sim`, exported vectors, and a TypeScript check that the vectors' `submit` set equals the
   key set `projectRoster` shows for the same frames. Timing at 4,000 ops. Review: one adversarial
   plus a second independent review (it defines who is served).
2. **Server, Space only.** Manifest field, `Admission` process and table, key-based lookup in
   `WebSocket.peer_key/2`, per-request submit check, socket eviction, readiness. Off by default.
   Review: one adversarial plus a second independent review.
3. **Threads and failure cases.** Thread binding with the signed-reference check; restart,
   partition, fork, backup-restore and cap scenarios using `test/support/fault_scenario.ex`.
   Review: one adversarial.
4. **Operator surface and copy.** `Manifest.review_bytes/2` and the staging and journal twins
   (`scripts/treehouse_operator_mutation.py` and the BEAM owner) accept and carry the field; one
   packaged test in `release_test.exs`; the moduledoc sentence; the D1 copy line for relay access
   after removal in the mobile strings. The demo admit endpoint refuses to start on any instance in
   Space-log mode. Review: one adversarial plus a second independent review (operator contract).

## Tests

Evidence tier: Core for steps 0 to 3 (unit, property, vectors, loopback real sockets with
`Lattice.Sim` as oracle). Packaged for the one release test in step 4, run by the hosted
`carrier_release` job. No simulator, device, deployment or physical claim.

- Property: for generated Space histories, the relay's admitted sets equal
  `TransportAdmission.observe/1` of the Sim log, in every delivery order.
- A key in no set is `unauthenticated` on the Space and on every bound Thread.
- Creator bootstrap: at an empty bound log the committed key connects and submits; any other key is
  refused; an unbound replica refuses the manifest field.
- Invitee: read on the Space, `read_only` on `relay`, `unauthenticated` on Threads; after
  `admit_member` arrives, submit on the Space and on referenced Threads.
- Revoked or consumed invitation admits nobody as an invitee.
- Removal: after `remove_member` is persisted, the key's open sockets on Space and Threads close,
  and a redial is `unauthenticated`. Concurrent admit and remove keeps the key (add-wins), equal to
  Sim.
- An op from an admitted key with no capability is stored and is quarantined by the pulled log
  exactly as `Sim.quarantined/3` reports. Admission did not make it honored.
- Thread bound to a Space that holds no reference to it admits no derived key.
- Stale and failure paths: recompute failure falls to `:bootstrap` after the bound; restart
  recomputes before readiness; restore from an older log re-admits and the test says so.
- A manifest without the field: the existing `lattice_carrier_server` suite passes unchanged.
- Caps: the 65th member and 33rd invitee are not admitted, deterministically.
- Gates: `mix format --check-formatted`, `mix test`, the TypeScript suites that consume the
  vectors, one exact-tip hosted run per PR.

## STOP conditions

1. The operator has not approved the amended boundary sentence. Do not start step 2.
2. Any step needs a new wire message, wire atom, quarantine reason, Core primitive or a change
   under `apps/lattice_core/lib/lattice/authority.ex`, `authority/`, `canonical.ex` or `carrier/`.
3. Any step needs the catalog, a listed route or retained catalog trust.
4. The observation is not deterministic against `Lattice.Sim`, or the TypeScript roster disagrees
   with it on any vector. Do not paper over it on either side.
5. A design emerges in which a client reads the relay's admission as a fact about membership, or in
   which the relay refuses an op because of who authored it.
6. An existing join flow needs a Thread read before `admit_member`. Report it; the invitee scope is
   an operator decision, not an implementation detail.
7. The staging or journal twins cannot carry the manifest field without changing a reviewed
   journal contract. Report before touching either twin.
8. Recompute at 4,000 ops exceeds the readiness budget. Report the measurement.
9. Removal cannot close open sockets within one recompute. Do not ship admission without eviction.


## Open findings from the design review (2026-11-30)

One read-only review of this draft raised the points below. None is resolved; each must be answered before step 1.

- **P2.** A flood of junk ops into the Space log locks the whole group out, and the plan has no route to read the log off the Holder. Nothing caps the size of the Space log. Recompute is bounded by a deadline and falls back to :bootstrap (root only) after 30 s. Any admitted member, or a removed key during the stale window the plan accepts, can submit structurally valid junk at 12 relays/s x 4 sockets. The plan measures only at 4,000 ops. The only existing off-Holder full-log read, served_snapshot, refuses beyond 4,000 ops or 16 MiB (courier_digest -> :courier_history_budget) and requires courier_open. state_reporter runs reporter.report(state.log) inside the Holder process, which contradicts "recompute runs off the Holder". The plan names neither a new Holder API nor a bound on the Space log.
- **P3.** The plan says it does not depend on the paused catalog-trust work, but step 4 changes the staging and journal twins. This Python owner's journal phases are carrier_pending, activated, ready, catalogued and listed, and it stores signed catalog envelopes. The branch and origin/main differ by about 2,581 lines in carrier operator catalog code (catalog_ceremony, release_catalog, signing_package, initial_provisioning.ex, which calls Manifest.review_bytes).
- **P3.** The step 1 parity check (vector submit set equals the key set projectRoster shows) will disagree by construction. projectRoster adds keys from locally pending remove_member, has no notion of invitees, root-by-commitment or non-admin holders, and the observation ignores attest_member_key_v1 continuity. STOP 4 will fire on correct code.
- **P3.** The boundary amendment is disclosed and gated (STOP 1), so this is an operator decision that blocks steps 2 to 4, not a hidden violation. As written, though, a relay that reads the Space with the judge to gate sessions conflicts with CLAUDE.md's 'decides no semantic authority' and with Plan 177 D1. The CLAUDE.md wording, not only the moduledoc, would also need the amendment.

### Raised on the ledger pull request (2026-11-30)

Review comments on the pull request that added this plan. None is resolved; each must be answered before step 1.

- **P1. A removed moderator stays admitted.** `remove_member` takes a key out of `state.members` but does not end its authority role, so the union of members and current holders keeps a removed moderator in `submit`. Decide whether removal overrides a held role for transport.
- **P1. Removal does not override a static peer.** A removed member whose key is also in `trusted_peers` still authenticates through the static lookup, and still relays if its realm is in `relay_realms`. State what a log removal does to such a key.
- **P2. The caps can drop a current authority holder.** With 64 member keys already in `submit`, a later transfer to a new admin or moderator is truncated out. Reserve capacity for current holders.
- **P2. The parity property ignores the caps.** The test expects relay admission to equal `TransportAdmission.observe/1`, which is uncapped, while the relay applies 64 submit and 32 read keys.
- **P2. The four-socket limit has no step.** The carrier has no per-key connection cap today and no step builds one.
- **P2. Thread preflight is prefix-only.** A legacy unbound replica with the Thread prefix passes the check although the plan says legacy replicas get no derived admission. Require the bounded Thread family.
- **P2. The Thread-to-Space binding is not authenticated.** `create_thread` accepts any nonempty replica string, so an unrelated Space admin can reference a known Thread id. A signed Space reference alone does not prove the Thread belongs to that Space.
- **P2. A Thread binding may name a non-Space instance.** A `space` value naming a legacy replica or another Thread is accepted, leaving the Thread with no valid admission source.
- **P2. Late admission needs a redial decision.** When an invitation or admission reaches the relay after the client first dials, `unauthenticated` stays a terminal refusal until a foreground or manual sync. Decide whether the client redials on a timer, on a hint, or only by hand, and schedule it in a step.
