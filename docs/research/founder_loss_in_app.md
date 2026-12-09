# Founder loss in the app: engine reach, client reach, and the smallest honest slice

Plan 701, design spike. Written 2026-12-08 at `origin/main` `f22b3a17`. Evidence tiers that ran: **Core**
(ExUnit, Node). No Simulator, no device. Nothing here changes product code or copy; the Safety card still says
"If the admin's phone is lost, the group does not survive that today."

Terms follow `docs/treehouse-mobile/01-ubiquitous-language.md`, which bans "founder" as a role. "Founder loss" and
"the founder" below are the plan-177 gate name (AF-2) and the Sim realm name for the **key that started the group**:
the replica root, the Space's genesis author, a permanent fact about history. "Admin" is the Space role `admin`. "Witnesses", "nominee", "threshold" and
"lease" are the bounded-continuation profile's words (plans 149, 179, and the R04 continuation work). The legacy
`after: {:dormant_ticks, n}` succession is **not** used anywhere below: its tick is author-asserted and untrusted
(ADR 0004, `docs/research/succession_tick_provenance.md`), so it cannot detect that anyone is gone.

## 1. What the engine can do today

Every row below was run green in this session with
`MIX_ENV=test mix test --trace apps/lattice_core/test/lattice2/{delegation_lease,lease_lapse,witnessed_beacon}_test.exs apps/lattice_core/test/treehouse/{continuation_product_integration,bounded_continuation_lifecycle,bounded_continuation}_test.exs`
(78 tests, 0 failures; each cited name appears as passed in the `--trace` output; the default excluded tags
`:pr221_open`, `:replacement_demo`, `:deep_property`, `:r321_open` hide none of the cited tests).

### 1.1 The sequence that ends with a new admin

Fixture of record: `Treehouse.ContinuationProductIntegrationTest`, "continued Space admin commands retain all
effects and refusals across runtimes". Its order, with who signs what:

1. **Genesis and `create_space`** by the founder (the root). The founder's genesis delegation holds `admin`.
2. **One root-signed pin**: a second genesis op by the root, with an empty non-live delegation and a policy map
   holding **both** `__continuation__` (profile: role `admin`, one `nominee`, `witnesses`, `threshold`,
   `max_lease_epochs`) and `__beacon__` (mode `witnessed`, the same witness list, `threshold`, `max_epoch_step`).
   Without `__beacon__` every witnessed beacon is refused `:unauthorized_beacon`, so after loss no new epoch can be
   made (a root beacon signed before loss and delivered later still counts, probe C) ("absent policy refuses witness beacons until a valid root ancestor adds it", `witnessed_beacon_test`).
   Only the resolved root can introduce a beacon policy ("only the resolved legacy root can introduce a beacon
   policy"). `__beacon__` is needed for **post-loss clock advancement**, not for a **first handoff**: in the
   TypeScript judge (probe scenario C, section 4, not a BEAM test), a pin with `__continuation__` only plus the
   root's epoch-0 beacon lets the nominee continue on basis epoch 0 with a lease to 6, and the nominee's invitation
   is honored; only the later witnessed beacons are refused, so after loss no new beacon can be made and a lease
   can lapse only by a root beacon signed before the loss and delivered later (probe C).
3. **Root beacon, epoch 0** (`Sim.beacon/3`): the basis for any later continuation epoch in the fixture. It is not
   the only way to get one: with the combined pin and no root beacon at all, the witnesses can author the initial
   epoch-0 beacon and the handoff completes on it (probe scenario D, TypeScript judge only).
4. **Optional leased transfer** `founder -> holder` of `admin` with `expires_epoch: 6`. The fixture does this so a
   lease exists to lapse; the handoff itself does not need it (1.3).
5. **Founder loss**: the founder's realm, log and capabilities are deleted from the Sim.
6. **Witnessed beacon, epoch 1** (`Sim.beacon(sim, "w1", 1, witnesses: ["w1","w2"])`): authored by a witness, signed
   by `threshold` witnesses over the claim `{replica, epoch, author, deps}`; `deps` is the author's frontier.
7. **Continuation**: the nominee authors `{:succeed, :admin, delegation, {:continuation_v1, certificate}}` with a
   non-live, leased delegation within the profile's lease window (tested points: with `max_lease_epochs: 7`, basis epoch 0
honors a lease to epoch 6 and refuses 7, "V04 lease window is inclusive and basis must be exact"; basis epoch 1 honors a
lease to 7, as in the product fixture; the exact formula is not derived here). The certificate holds
   `threshold` witness signatures over a claim that binds profile id, predecessor holder and holder-epoch op id,
   successor, delegation id, author, deps, epoch and epoch basis.
8. **Effect**: `Authority.holder_epoch(Space, log, :admin).op_id == acquisition id`; the predecessor's later command
   is quarantined `:not_holder`; the nominee's commands are honored under the new delegation.

How many witnesses: the fixture uses 3 witnesses, threshold 2, nominee distinct from all witnesses and from the
root (`max_lease_epochs: 7`, `max_epoch_step: 1`). The helper `authorTreehouseContinuationPin` refuses a nominee
equal to the root, a witness equal to the root, and a witness equal to the nominee (see section 2).

What each replica must have seen: the pin and a valid epoch beacon (the claim's `epochBasis`), the predecessor
holder-epoch op, and the author's current frontier (the claim binds it).

### 1.2 Quarantine reasons on the way (all tested)

| Reason | Appears when | Test |
|---|---|---|
| `:unauthorized_beacon` | a witness subset below threshold; a beacon by a non-root without policy; a step above `max_epoch_step` | `witnessed_beacon_test`: "founder loss permits predelegated admission, surviving issuer revocation and witnessed lease lapse" (subset of 1 witness); "initial and descendant step bounds, monotonicity, and the fixed safe horizon" (epoch 10 and 20 refused). Above the fixed horizon the same test shows `:malformed_term` |
| `:stale_beacon` | an epoch not strictly above the causal ancestry's maximum | `lease_lapse_test`: "V3 - a non-monotonic root beacon quarantines :stale_beacon" |
| `:invalid_continuation_certificate` | a freshly signed but altered claim (other pin id, empty deps), one witness only, a surplus unpinned witness, a duplicated signature; consent replayed for another frontier | "V05 freshly signed altered claim and bad surplus witness cannot authorize"; "V09 ..."; `continuation_product_integration_test` |
| `:unauthorized_continuation` | a continuation by someone who is neither the holder nor the pinned nominee; the old nominee after a root-authored replacement pin | "V09 ..."; "V02 absent, concurrent and invalid replacement pins never retroactively authorize" |
| `:continuation_not_configured` | a continuation attempted before any pin exists (stays refused after a pin arrives later) | "V02 ..." |
| `:continuation_scope_exceeded` | wider ops, extra roles, a live or parented delegation, an unleased delegation (all from the holder), or a lease past the window | "V03 wider ops, extra roles, live, parent and unleased delegation refuse"; "V04 lease window is inclusive and basis must be exact" |
| `:invalid_continuation_epoch` | empty or mismatched epoch basis | "V04 lease window is inclusive and basis must be exact" |
| `:stale_continuation` | a second attempt on a predecessor already consumed (holder and nominee racing) | "V06 independent holder and nominee attempts consume exactly one predecessor" |
| `:not_holder` | the old holder's command after a continuation | `continuation_product_integration_test` |
| `:lease_expired` | a command under a delegation whose `expires_epoch` is **strictly below** the epoch of a valid beacon the command is not causally before; a beacon at exactly `expires_epoch` leaves the lease usable | same test; `lease_lapse_test` "V1 - op causally before the lapsing beacon stays valid; concurrent op lapses" (moduledoc: "a valid beacon past the lease"); probe A and B: lease to 7, a command after beacon 7 is honored, after beacon 8 it is `lease_expired` |

### 1.3 Facts that change the design

- **The handoff does not need a leased transfer.** "V04 lease window is inclusive and basis must be exact" has the
  nominee continue the root's own genesis admin, which is unleased (and probe scenario B, section 4, does the same
  through lattice-client). "V09 ..." and "V06 independent holder and nominee attempts consume exactly one
  predecessor" run over an **unleased** `Sim.transfer`: there the holder's continuation is honored and, in V06, one
  of the holder's and the nominee's racing attempts wins. So an unleased predecessor can be continued; a nominee
  succeeding over an unleased **transfer** (as opposed to the genesis grant) is shown only as one possible winner in
  V06, not by a dedicated test. The lease matters for something else: lapsing grants (1.4).
- **Witnesses can install the nominee while the predecessor is alive.** "V09 ..." honors a continuation by the
  living holder with witnesses `w1,w3`, and the product fixture accepts the nominee at epoch 1 while the
  predecessor's lease runs to epoch 6. The judge checks the continuation's own expiry bound and the predecessor
  by op id, not whether the predecessor's lease has lapsed. The holder changes at once: the fixture refuses the
  predecessor's later command as `:not_holder`. (It does not test a concurrent command; do not claim both admins
  keep authority.)
- **Pin and policy are changeable only by a live root.** "V02 ..." shows a continuation attempted before a pin exists
  is `:continuation_not_configured` and stays refused after a pin arrives, and that a **root-authored replacement pin**
  (new nominee, `max_lease_epochs: 3`) is honored while the old nominee becomes `:unauthorized_continuation`.
  "policy selection is causal and invalid later values do not erase a valid policy" shows the same for the beacon
  policy (a root-authored replacement witness set takes over; a malformed or non-root replacement does not).
  Both are root-authored, so once the root is gone neither can change: that last step is an inference from who may
  author them (`witnessed_beacon_test` "only the resolved legacy root can introduce a beacon policy"), not a test of
  a dead root.
- **Two renewals without the founder.** `bounded_continuation_lifecycle_test` "V07 replica #{index} survives two
  renewals without any founder record": witness beacons advance epochs 1 to 14, the holder renews at epochs 5 and
  10, old and intermediate member grants return `:lease_expired`, the current generation is honored.
- **After loss, surviving authority still works.** "V08 surviving Space authority permits a new independent child,
  enrollment and moderator continuation" and "V07 surviving issuer can admit and revoke a new finite member;
  membership alone does not revoke". These are the generic bounded fixture, not Treehouse: V08 links a child with
  a synthetic `:manage` command, the child has its own independent root, pin and moderator continuation, and members
  are enrolled by `:inbox` ops and a direct `Sim.grant`. They do not show Treehouse `admit_member` or
  `remove_member` after a handoff.

### 1.4 What a lease is for, and what it is not

Plan 177's qualifier stands: a founder-issued, unleased delegation can never be revoked once the founder is gone
(a revoke is honored only from the issuer or the root), and its only exit is a witnessed epoch past an
`expires_epoch` set **at issue time**. `witnessed_beacon_test` "founder loss permits predelegated admission,
surviving issuer revocation and witnessed lease lapse" proves the narrowed clause: after the clerk (the
issuer) is deleted, `resident` signs two revokes; revoking `resident`'s own child grant is honored, while revoking
the grant the lost clerk issued to `resident` is `:unauthorized_revoke`; and a leased grant lapses by a 2-of-N
witnessed beacon.
"Can never be revoked" means **directly**. A grant is also unusable once any delegation on its parent chain is
revoked (`revokedAsOf` walks `delegationChainIds` through `parentId`, `capability.ts:107-135`, read from code, not
run): for a chain `M -> N -> P` with `N` lost and `M` alive, `M` revoking `M -> N` makes `P`'s grant unusable. And
a surviving issuer can still revoke what it issued itself (the `resident` revoke above), so for example a second
admin's chained General grants remain revocable by that admin after the starting key is lost (inferred, not run).
What is out of reach is a grant whose issuer is lost and whose every ancestor was issued by a lost key, such as
the starting key's own direct grants.
This is the legacy witnessed-recovery role fixture (`:succeed` with `witnesses`), not the bounded continuation, and
it is **not** dormancy detection.

## 2. What the TypeScript client can and cannot author and judge

Read from `clients/lattice-client/src`; the plan's TS commands (`npm run continuation:codec`,
`npm run continuation:authoring`, `npx tsx test/treehouse_bounded.ts`) all passed in this session.

| Step | BEAM function | TS authoring | TS judging | Keys |
|---|---|---|---|---|
| Space genesis and `create_space` | `Sim.create_replica`, `Sim.command` | `prepareTreehouseBoundedSpaceCreation` (`treehouse_bounded.ts:55`); empty policy map | `analyzeAuthority` (`authority.ts:263`) | root identity key |
| Pin with `__continuation__` only | `Sim.append` `{:genesis, empty, policies}` | `authorTreehouseContinuationPin` (`:204`); refuses a second pin (`continuation_already_pinned`) | `treehouseContinuationPin` (`:181`), `resolveContinuationPinsFromFrames` | root identity key |
| Pin with `__continuation__` **and** `__beacon__` (the founder-loss pin) | same | **No Space helper.** Raw `authorCarrierOp` only: the Thread helper does it inline (`treehouse_bounded.ts:127-141`) and `test/support/export_member_continuity_semantics.ts:60` does it for a Space | policy read by private `normalizeBeaconPolicy` in `analyzeAuthority` | root identity key |
| Root beacon, epoch 0 | `Sim.beacon/3` | raw `authorCarrierOp` with body `("beacon", int)` (`test/continuation_authoring.ts:52`); no helper | private `collectBeacons` (`authority.ts:1795`) | root identity key |
| Leased transfer to a holder | `Sim.transfer expires_epoch:` | `authorCarrierDelegation({expiresEpoch})` plus a raw op; `authorTreehouseRoleTransfer` (`treehouse.ts:185`) only copies the **parent's** lease, and the Space genesis is unleased | `analyzeAuthority` | current holder identity key |
| Witnessed beacon | `Sim.beacon/4` | `createWitnessedBeaconClaim` and `canonicalBytesForWitnessedBeaconClaim` (`codec.ts:275,285`). The op body builder exists only inside a test (`test/township_authoring.ts:1021`, `beaconClaimBody`): **missing in `src`** | private `verifyBeaconCertificate`, `collectBeacons` | witness keys (threshold of them), none of which the author's phone holds |
| Continuation (review, then signed op) | `Sim.continue_role` | `reviewContinuationFromFrames` then `assembleContinuationFromFrames` (`continuation_authoring.ts:94,51`); witness signatures are caller-supplied over `canonicalBytesForContinuationClaim`. **Nothing collects them** | `deriveContinuationReview`, `verifyContinuationCertificate`, `analyzeAuthority` | nominee identity key plus threshold witness keys |
| New admin's first act (admit, invite, remove) | `Sim.command` | `authorTreehouseCommand` | `treehouseCommandOpStatus` | nominee identity key |
| Revoke a grant by a surviving issuer | `Sim.revoke` | `authorTreehouseGrantRevocation` | `analyzeAuthority` | issuer identity key |

No step needs a Thread key. The app's own Thread is rooted by a one-shot key `T` that is zeroed after it signs
the genesis, the title and one moderator grant (`src/demo/start_group_frames.ts:18-22`). No step needs a key the
app does not hold **except the other members' witness signatures**, and the app has no way to ask for them:
`grep -rn witness clients/treehouse-mobile/src` finds only that comment, and `src` has no beacon, lease or
succession code.

**The app's grant lookup cannot see a continuation grant (a blocker, run in the probe).** After an honored
continuation, with the nominee's lease fresh, the probe asks the app's own lookups for `issue_invitation` from the
nominee's frames: `memberCapability` returns null, mobile `abilityOf(viewReplica(...))` returns `no_capability`,
`grantRefusal` returns null, and the continuation delegation is absent from `view.delegationStates` altogether
(scenarios A to D). The cause, read from code: `honoredDelegations` (`clients/lattice-client/src/treehouse_enrollment.ts:274-287`,
behind `memberCapability`, `liveTreehouseDelegations` and `treehouseDelegationStates`) keeps only records with
`validation.valid`, and the continuation's root-less delegation is recorded `{valid: false, reason:
"succession_candidate"}` (`authority.ts:1535-1540`), which the command judge accepts once an honored succession
introducing it is visible (`capability.ts:51-60`). So the judge honors the nominee's commands, as the probe shows,
only because the probe passes the continuation grant id as `capId` directly. `authorTreehouseIssueInvitation`,
called by the probe as the nominee with a fresh lease, throws `no_capability` (run); mobile `admitAndGrant` makes
the same `memberCapability` check first (`enrollment.ts:221`, read from code, not run). After beacon 8 the
continuation grant is still absent from `delegationStates`, so `grantRefusal` stays null rather than reporting
`lease_expired` (run). Fixing that is a `lattice-client/src` change, out of this spike's scope.

The ability projection's `validBeacons: []` (`src/session/projections/abilities.ts:74`) is **not** a lease-lapse
gap, contrary to the plan's "Current state" note: it is passed only to the application-policy probe that checks
`application_archived_thread`. Lease lapse is already applied earlier, in `view.live`, through
`treehouseDelegationStates` and `delegationFrontierRefusal`. The probe shows it on a selectable grant: after
beacon 7, the lost holder's epoch-6 admin lease is in `delegationStates` with refusal `lease_expired`, so
`abilityOf` returns `no_capability` and `grantRefusal` returns `lease_expired`.

Distinct from this, `authorTreehouseWitnessedSuccession` (`treehouse.ts:202`) is the legacy witnessed role proof
and its own comment says it does not create the bounded profile. It is not used here.

## 3. Where the app would have to change

**(a) Can a group be created with witnesses and a pin, given "Start a group" makes a one-person group?** Not at
creation: a one-person group has no nominee and no witnesses, and `prepareTreehouseBoundedSpaceCreation` writes an
empty policy map (`start_group_frames.ts:18-22`). The smallest creation flow is **promotion**: while the founder is
alive, once enough distinct keys exist, the founder authors the one combined pin and a root beacon at epoch 0. How
many keys is a policy choice: `normalizeContinuationProfile` (`continuation.ts:221`) accepts one witness with
threshold 1, and the helpers require the nominee and every witness to differ from the root and from each other, so the
technical minimum is three keys (root, nominee, one witness), reachable when the third member joins. With one
witness, that witness's signature is the whole 1-of-1 certificate, so that one witness **together with the nominee**
can install the nominee; the witness cannot author the continuation itself while someone else holds the role (3d).
So the fixtures' five (root, nominee, three witnesses, threshold 2) is the shape this document designs around, not a
limit of the engine. This is allowed by plan 177's wording. Its "creation-time decision with
no later repair" sentence (line 170) is about leasing founder-issued grants at issue time, not about witnesses;
plan 179 states the pin is root-authored and a live root may add one, and `authorTreehouseContinuationPin` is
written to run on a ready Space. What is irreversible is only what happens **after loss**: while the root lives it may replace the pin (V02) and the
beacon policy ("policy selection is causal ..."), so witnesses and nominee can be changed by the starting key; once it
is gone it can sign no new replacement. Loss stops new signatures only, not what a replica may still learn: a reviewer
reproduced, in scratch histories and not in the committed probe, that a root-signed replacement pin withheld and
delivered after loss is honored (the original nominee's review then returns `unauthorized_continuation`), and that a
withheld starter-signed revoke delivered after loss makes the next General post return `revoked_capability`. (Plan 177 AF-2 cites ADR 0004 for "no post-genesis witness rotation" outside the root, and no
key rotation or recovery exists.) **Every unleased grant whose issuer and every ancestor issuer are lost can only be removed by lapse, which needs a lease**; a grant with a surviving issuer, or under an ancestor a survivor can revoke, stays revocable (1.4).

Which grants those are matters. Admitting a member issues **no Space delegation at all**: `authorTreehouseAdmitAndGrant`
(`treehouse_enrollment.ts:396`) writes an `admit_member` command on the Space and one member delegation per Thread in
the invitation's scope, nothing else (read from code; probe scenario E asserts that each admission makes the
recipient a judged Space member and leaves the Space's full delegation set unchanged, and that the admitted member
holds a live General grant). A member's lasting access is
therefore its **Thread** grants. A Space `remove_member` takes the member off the roster and leaves those grants
usable, and a Space beacon cannot lapse them (below). The input of `authorTreehouseAdmitAndGrant` has no lease field
today; making members removable after founder loss would mean leasing the Thread grants it authors **and** a beacon
policy on each such Thread, which the app's General does not have and cannot get (its root key `T` is zeroed after
genesis). Whether and how is a build question, not answered here.

A Space lease or beacon does not give a promoted Space admin control over existing **Thread** access, and the two
must not be conflated (read from code and inferred, not run). Beacons are collected from the analyzed history's own
visible ops (`collectBeacons`, `authority.ts:1795`), and each replica is analyzed over its own history, so a beacon
lapses only its own replica's leases; a Thread such as General has its own history and no witnessed beacon policy, so advancing the
Space's epoch past a Thread grant's `expires_epoch` leaves that Thread grant usable. Member Thread grants are
authored on the Thread with no lease at all (`treehouse_enrollment.ts:438`). And a Space `remove_member` removes the
member from the roster without touching any grant: the BEAM shows the same within one replica
(`bounded_continuation_lifecycle_test` "V07 ... membership alone does not revoke": the removed observer's post is
still honored until a revoke). So "removable after loss" for Thread posting needs either Thread-level beacons and
leases (the Thread's `__beacon__` policy alone governs lapse; a Thread continuation pin governs only moderator
succession, and a reviewer reproduced, in a scratch history and not in the committed probe, a Thread with only
`__beacon__` where witnesses advance to epoch 1 and a post under an epoch-0 lease is refused `lease_expired`), or a revoke by a surviving issuer of the Thread grant or of an ancestor on its chain
(1.4); for grants issued directly by the starting key, that issuer is gone.

**(b) Who authors beacons, and what if nobody does?** Any single witness authors a witnessed beacon, with
`threshold` witnesses signing its claim (witnesses `w1` authors and `w1,w2` sign in every fixture). If nobody
does: no new epochs are witnessed, and a lease lapses only if a beacon signed earlier (for example a root beacon
signed before loss and held back) is delivered later (probe C); otherwise revocation-by-lapse is unavailable. Liveness of the current admin
is unaffected; a continuation can still be made against the last epoch basis. Plan 177 names the cost of the
other direction: a beacon emitter, here any threshold of witnesses, can lapse every expiring delegation on the
Space whose `expires_epoch` is below the fixed witnessed-beacon horizon (`@witnessed_beacon_horizon`,
9_007_199_254_740_991, `authority.ex:88`; a witnessed beacon above it is `:malformed_term`). A lease lapses only at a
strictly higher epoch, so a grant leased to the horizon itself cannot be lapsed by witnesses (inferred from the
strict-below rule and the horizon check, read from code, not run). The BEAM also accepts leases above the witnessed
ceiling (`delegation_lease_test.exs:68` validates a lease at `Canonical.max_integer()`, read from code, not run), so a
lease such as 9_007_199_254_740_992 is likewise beyond witnessed lapse. The per-beacon step bound is not a rate limit (nothing stops a quorum from chaining beacons), so the witness set is
a standing power over every leased grant whose `expires_epoch` is below the horizon; grants leased at or above it are
out of a witnessed beacon's reach. That is not a safe harbor: a valid root beacon at such an epoch in the reviewed
ancestry makes continuation review return `invalid_continuation_epoch` (`bounded_continuation_test.exs:16-40`, read
from code, not run), and a root that is still alive can sign one. Epochs are logical, not time; there is no clock.

**(c) What would a member see between the admin's last action and the new admin's first?** The engine gives no
signal that the admin is gone: epochs advance only when a witness acts, and continuation is allowed at any time
(1.3), and the older design records give no absence signal to build on: the legacy succession tick is author-asserted
and untrusted (ADR 0004; plan 177 AF-2). So the screens would be driven by human events, not detection. Proposed, screen by screen, none built:
1. Group home: unchanged until a member opens a "Request a new admin" card (a Safety-card sibling) showing the
   pinned nominee's petname and "2 of 3 witnesses must agree".
2. Witness view (on three phones): the exact claim in words (who, replacing whom, valid until epoch N), with
   Approve; the signature is over the real claim bytes.
3. Nominee view: "Waiting for approvals" then "You are the admin" once the continuation op is honored.
4. Everyone else: Roster shows the new admin only after their own judge honors the continuation; until then they
   see the old admin (the probe prints exactly that, section 4). What happens to a command the old admin authors
   concurrently with the continuation is **untested** (the fixture only checks the predecessor's command *after* the
   continuation: `:not_holder`). Two racing continuations resolve as one winner and `:stale_continuation` for the
   other (V06).
The existing Thread is a separate matter. On ordinary Start a group frames, General's judged `moderator` holder is
the one-shot root `T` itself, whose key is zeroed; the starting phone holds an all-ops moderator grant from `T`, but
its `archive_thread` under that grant is refused `not_holder` (probe E, one command by one key on fresh demo
frames). From that we infer, not run, that no other key's holder-gated moderator command succeeds there either,
since the holder's key is zeroed, and the app's Thread carries **no pin** to continue the role. What existing members
retain is their own General grants: an admitted member's post under its live General member grant is honored
(probe E, with the admin alive; those grants are unleased and the loss revokes nothing, so the same is inferred
after loss). What a Space-admin handoff gives is Space authority (the judge honors the nominee's Space commands,
section 4); Treehouse admission and removal after a handoff are not run (blocker iv stops the app first, and the
BEAM V08 is the generic fixture, 1.3). Unless Threads are created with `prepareTreehouseBoundedThreadCreation`
(nominee, witnesses and pin), "the group survives" can at most mean "the Space roster and existing members' posting
survive".

The existing Thread also bears on **enrollment**, and the answer depends on `chainedThreadGrants`. Every
invitation's signed scope is every honored Thread, **archived Threads included** (`authorScopedInvitation` and the
`authorTreehouseIssueInvitation` doc comment, `treehouse_enrollment.ts:347-376`), so it always includes the
app-created bounded General Thread. Mobile `admitAndGrant` (`src/session/commands/enrollment.ts:232-240`) refuses
`thread_key_unavailable`, before signing the Space admission, for a bounded Thread in scope unless the recipient
already holds a covering grant there, or `chainedThreadGrants` is set and the admin's own key holds a live
delegation there covering the member ops to chain from.
- **With `chainedThreadGrants`** (set only by the demo's own-key composition, `src/composition.tsx:224`): an admin who
  holds a live General grant covering the member ops (the predicate checks that covering Thread grant, not Space
  admission, `enrollment.ts:232-237`, read from code; admission as a member is how a key normally gets one), and the
  fresh member's grant chains from it (a non-live member grant may parent a non-live child, `delegationAttenuates`,
  `authority.ts:1948-1961`). Probe scenario E runs this with the admin key alive: a member admitted by the admin,
  then made admin by an **ordinary transfer**, admits a fresh member, one chained General grant, honored. For a
  continuation admin after loss this is inferred, not run, and it still stops earlier at blocker (iv): the mobile
  `memberCapability` check for `admit_member` finds no continuation grant. A nominee that holds no live covering
  General grant has nothing to chain from, so for a recipient that needs a new General grant it would be refused
  `thread_key_unavailable` (read from code, not run); the probe's A to D identities were never admitted.
- **Without `chainedThreadGrants`** (the default, as in release): when the recipient needs a **new** General
  grant, the refusal applies to **every** admin, the starting key included, not to a promoted one in particular. A
  recipient that already holds a live General grant is admitted without the flag: probe scenario E's third case
  writes the missing Space admission and returns no new grant. Probe scenario E shows the refusal for the second admin, and
  the mobile Core test "bounded Thread: chained grant with chainedThreadGrants, thread_key_unavailable without it"
  (`test/core/enrollment_commands.test.mts`, run green in review round 2) shows it for the Space root. A new Thread created
  with its own pin does not lift it: General stays in every invitation's scope even once archived.

**(d) What does a hostile relay or hostile witness gain?**
- Hostile relay: can withhold or delay frames and signatures, so it can stall a handoff; it cannot forge a witness
  signature or an op (claims bind the exact author and frontier, "V05 freshly signed altered claim and bad surplus
  witness cannot authorize"). The client helper and the judge differ on staleness (read from code, not run): any
  frame the nominee learns after review, even an unrelated invitation, changes the snapshot
  `assembleContinuationFromFrames` re-derives at the current frontier and, when the claim or profile bytes differ,
  returns `stale_verified_state` (`continuation_authoring.ts:60-69`); the helper returns a failed re-derivation before
  that comparison, so other reasons can come back instead (a reviewer saw `continuation_scope_exceeded`), so a relay that releases withheld frames can force a re-review and re-signing
  through the helper; the judge instead checks an already-signed continuation against its own declared deps and
  ancestry (`continuationExpectedClaim` with `ancestors(op.id)`, `authority.ts:586`), so frames that arrive after it
  was signed do not by themselves invalidate it. It can read everything (plan 177 D1).
- A single hostile witness below threshold gains nothing: a one-witness certificate is
  `:invalid_continuation_certificate` ("V09 ...") and a one-witness beacon is `:unauthorized_beacon`.
- A hostile quorum, **together with the pinned nominee**, can install the nominee as admin at any time, even while
  the admin is alive (1.3). The quorum alone cannot: at the judge, a continuation authored by anyone other than the
  holder or the pinned nominee is `:unauthorized_continuation` ("V09 ..."; table 1.2). The client helper refuses
  earlier: `assembleContinuationFromFrames` with a witness as signer returns `wrong_signer` (probe scenarios A to D),
  but a hostile witness could bypass a helper, so the judge is the evidence.
  A quorum alone can advance the epoch and lapse every leased Space grant whose `expires_epoch` is below the fixed
  witnessed-beacon horizon (3b); Thread grants are out of its reach (3a). Neither can add operations beyond the
  predecessor's grant ("V09 threshold loss stalls, hostile quorum cannot add operations"; "V03 wider ops ...") or
  name a different successor.
- A hostile nominee gains nothing alone (needs `threshold` witnesses). The profile carries no operation list: after
  succession the nominee holds whatever subset of the **predecessor's** ops its own leased delegation names. "V03
  ..." refuses `[:manage, :post]` over a predecessor holding `[:manage]`; probe scenario B takes `issue_invitation`
  alone from a predecessor whose genesis grant holds nine operations (`create_space`, the five admin commands,
  `attest_member_key_v1`, `catalog_bootstrap_v1`, `replace_catalog_v1`), and the nominee's `create_thread` citing
  that grant is `operation_not_granted` on every living identity.
- Quorum loss is a stall, not a takeover: below threshold remaining witnesses make no progress, and there is no
  repair (no key rotation or recovery exists, and none may be assumed).

**(e) What may the Safety card say afterwards?** Constraint: plan 177 line 66, "Copy must follow evidence, not precede
it", and the mobile `AGENTS.md` rule to record only the evidence tier that ran.
- At **Core** (what has run): nothing about the app. The only claim the evidence supports is a judge-level one:
  "In tests, a group set up with witnesses and a successor in advance can name a new admin without the original
  admin's key." That is engine evidence; it must not appear as an app promise, and it must not say "if your phone
  is lost the group survives" because the app cannot yet set the group up that way.
- A **Simulator** run of the handoff alone is not enough. Plan 177's stop condition (line 229) forbids any doc or
  copy claiming founder-loss safety before **AF-2 and AF-3 both pass**. AF-2 is the whole of "the founder's device is
  destroyed; the group can still admit a member, revoke a delegation and advance the beacon" (with its
  narrowed-revoke qualifier), and AF-3 is member device loss, whose design contract is adopted and whose Core founder-present and founder-absent re-admission implementation (R19b) is closed, while its packaged evidence (R20) remains open (`plans/roadmaps/treehouse-unified-2026-09-06.md:107`, read from the file, not run). A run that shows the
  nominee as admin after restart while a post-loss admission still refuses (blockers iv and v) meets neither, so
  no survival sentence is proposed here at any tier. Once both gates pass, the card may say what was exercised, at
  the tier that ran and no wider, and must still keep: no recovery for anyone's key, the relay operator can read
  and withhold, the existing Thread's moderator is not covered unless it was created with a pin, and a removed
  member's Thread grants stay usable unless they were leased under a Thread beacon policy or revoked by a surviving
  issuer, directly or through an ancestor on the grant's chain (3a, 1.4).
- Until then, **the current sentence stays**.

## 4. Prototype: `clients/treehouse-mobile/test/support/founder_loss_probe.mts`

Core tier, Node only, no relay, no network, disposable keys never printed. Run from `clients/treehouse-mobile`:
`./node_modules/.bin/tsx --preserve-symlinks test/support/founder_loss_probe.mts [A|B|C|D|E]` (the package's own
`tsx`; a global one is not assumed). Scenarios A to D use six identities: the key that started the
group, a holder, the nominee and three witnesses (threshold 2; the plan's "five-member" wording is read as the five
non-starting keys). Each identity holds its own frame set; "sync" is the union of the identities still alive, which
is all a delivery-only relay could do. Judging is `observeTreehouse`, `reviewContinuationFromFrames` and
`assembleContinuationFromFrames`, the lattice-client judge the app uses. It is **not** `Lattice.Sim`; the BEAM
side is the section 1 tests. It proves the TypeScript client can author and judge the handoff from primitives,
not that the app can. In A to D no identity was admitted with `admit_member`, so what they print is the judged
`admin` field of the Space state, not the app's Roster projection (`projectRoster` reads that same field plus the
member keys). Scenario E is separate: no loss and no continuation, the demo's Start a group frames and the mobile
session's own `issueInvitation` and `admitAndGrant` over a memory store (the Core test harness), to test Thread
enrollment by an admin who is not the starting key (3c).

What the probe asserts, so it cannot pass vacuously: each identity's seed is fresh random bytes held only by its
signer, so nothing the probe retains can re-derive a lost key; a lost identity's frame set is removed (not emptied),
its seed is zeroed and its signer replaced by one that throws, and it is absent from every later roster and sync.
The zeroing is checked through the sign function captured **before** loss: after loss it must not produce a
signature that verifies under the lost public key (a throwing replacement alone would not show this). Every "honored" check
requires the op to be held by the viewer, placed in the judge's order and unquarantined, on every living identity;
the new admin's invitation must also appear in each living identity's judged `invitations`. Witnesses are named
`w1`..`w3` in public-key order, so the printed beacon author and signers are the keys that actually signed. The
lease-boundary step also requires the epoch-7 beacon to be honored by every living identity and to be a causal
ancestor of the at-bound command. Each of these was checked against a mutation, each run on a temporary copy that
made the probe fail at the named assertion. In review round 1: a no-op `lose` (the loss step), an undelivered first
invitation (the first-act step, `absent`), beacons run one epoch past the lease before the at-bound command (the
boundary step, `lease_expired`), and the final beacon skipped (the lapse step, honored instead of `lease_expired`).
In review round 2: the at-bound command authored after beacon 6 with beacon 7 delivered afterwards (the boundary
step, "beacon 7 is not an ancestor of the at-bound command"; before this round that mutation still printed
`PROBE_OK`). In review round 3 the lapse step also requires the honored epoch-8 beacon to be a causal ancestor of
the late command (a concurrent command lapses too), and four new mutations each printed `PROBE_FAIL` at the named
step: `seed.fill(0)` removed (A, loss step, "pre-loss signer still signs under the lost key"); B's continuation
grant widened to the genesis grant's nine operations (B, "expected operation_not_granted, got null"); the late
command authored on the frontier before beacon 8 (A, lapse step, "beacon 8 is not an ancestor of the late
command"); and E's first admission keeping the General grant but dropping its Space writes (E, "the admission did
not make the second key a judged Space member").

The nominee's commands below are honored by the **judge** with the continuation grant id passed as `capId`
directly. The app's own lookups (`memberCapability`, `abilityOf`, `grantRefusal`) find no grant for the nominee in
every scenario; the probe asserts that and prints it (section 2).

Results of the five runs (each printed `PROBE_OK` in review round 3):

- **A (the plan's required shape).** Combined pin (`__continuation__` plus `__beacon__`), root beacon 0, leased
  transfer `starter -> holder` (`expires_epoch 6`), holder's command honored; then the starter's and the holder's
  state and keys were both destroyed. Every living identity still names the **holder** as admin (nothing in the
  judge says the admin is gone). A witnessed epoch-1 beacon (author `w1`, signed by `w1`,`w2`) is honored. The
  nominee reviews, two witnesses sign the claim, an assembly signed by `w1` is refused `wrong_signer`, the nominee
  assembles the continuation. Every living identity then names the nominee and honors the nominee's first
  invitation. With the nominee's lease to 7, a command after witnessed beacon 7 is honored and one after beacon 8
  (an honored beacon in its causal past) is `lease_expired`; after beacon 7 the lost holder's epoch-6 lease is reported `lease_expired` by the app's
  `grantRefusal`. No step failed; the handoff did not need the holder.
- **B (the app's actual group shape: the starting key is the admin, no transfer).** Same result with the starter
  destroyed, and the nominee's continuation grant names `issue_invitation` only (the honored continuation frame
  carries exactly that scope, out of the genesis grant's nine operations); a `create_thread` citing it is
  `operation_not_granted` everywhere. Confirms section 1.3: the lease and the transfer are not needed to hand off.
- **C (helper pin, no beacon policy).** With the pin written by `authorTreehouseContinuationPin` (continuation
  only), the post-loss witnessed beacon is refused `unauthorized_beacon`, but the **first handoff still works**:
  the nominee continues on the root's epoch-0 beacon with a lease to 6 and its invitation is honored. What the
  missing `__beacon__` costs is **new** clock advancement after the root is gone: no witness can move the epoch.
  It does not stop a lease lapsing: a root beacon at epoch 7, signed before loss and held back, delivered after the
  handoff is honored by every living identity, and the nominee's next invitation (with that beacon in its causal
  past) is `lease_expired`.
- **D (combined pin, no root beacon).** The witnesses author the initial epoch-0 beacon; the nominee continues on
  basis 0 with a lease to 6 and its invitation is honored. The root beacon is not required.
- **E (Thread enrollment by a second admin; no loss).** On the demo frames, General's judged moderator is the
  zeroed root `T`, and the starting key's `archive_thread` under its grant from `T` is `not_holder`. The starting
  key admits a member with `chainedThreadGrants` (that member is then in the judged Space `members`, holds one live
  General member grant parented on the starting key's grant from `T`, with operations `post`, `author_edit`,
  `author_tombstone`, and its post is honored, and the Space's full delegation set is unchanged by the admission),
  hands it admin by an ordinary `transfer_admin`, and that second admin admits a fresh member through the mobile
  session: with `chainedThreadGrants` the fresh key becomes a judged member and gets one General grant whose parent
  is the second admin's General grant and whose operations equal it (`post`, `author_edit`, `author_tombstone`);
  without it `admitAndGrant` returns `thread_key_unavailable` having signed nothing after the invitation, and the
  fresh key is not a member; without it but with the fresh key already holding a live General grant, the admission
  is written and no new grant is issued. No admission changed the Space delegation set.

Not exercised by the probe: concurrent holder and nominee attempts (BEAM V06), a hostile quorum, witness
unavailability below threshold (BEAM V09), the existing Thread's moderator after any loss (E checks it only on
fresh demo frames), Thread enrollment by a **continuation**
admin or after any loss (E uses an ordinary transfer with the starting key alive), an admission by the nominee (in
the app it stops first at the grant lookup, section 2; whether it would then pass General for a recipient needing a
new General grant depends on `chainedThreadGrants` and on the nominee holding a live covering General grant, 3c), relay behavior, any UI, any real key
custody (the mobile app holds one identity key in SecureStore, never run on a device).

## 5. Recommendation: build the creation-time half only

**What the evidence says.** The engine handoff works with no leased transfer: a pin, an epoch-0 beacon (the
root's, or the witnesses' own) and a nominee plus a witness quorum are enough (sections 1.3 and 4). A first handoff
does not even need the beacon policy; witnessed clock advancement after loss does, so without it a lease can lapse
after loss only by a beacon the root signed before the loss (probe C). The TypeScript judge already accepts the handoff and the nominee's commands, and the client can author it from
primitives. The gap to the app is not engine work, but it is wider than one helper:
(i) the beacon policy has no Space helper, so the combined pin needs raw authoring;
(ii) a creation-time flow that picks a nominee and witnesses;
(iii) a channel to collect witness signatures and beacons, which the app has no precedent for;
(iv) the app's grant lookup (`honoredDelegations` in `lattice-client`, behind `memberCapability` and the mobile
abilities) cannot select a continuation grant, so the promoted admin's app could author nothing even though the
judge would honor it (section 2);
(v) the app-created bounded General Thread is in every invitation's scope, archived or not (3c). When the recipient
needs a **new** General grant and `chainedThreadGrants` is unavailable (the default, as in release), mobile
`admitAndGrant` refuses `thread_key_unavailable` for every admin, starting key included, so this is a general
enrollment gap that a handoff inherits rather than one it causes; a recipient that already holds a live General
grant is admitted with no new grant (probe E). Where the flag is set (the demo's Start a group composition), a new
admin can issue new General grants only if its own key holds a live covering General grant (usually from earlier admission; probe E, ordinary transfer; inferred for a
continuation admin, behind iv). And neither Space leases nor Space beacons reach Thread grants, which are the only
grants a member holds (3a).

**Why only the creation-time half.** The pin and the beacon policy are root-authored and the root is the thing that
gets lost, so they are the one part that cannot be done after the loss (V02; "only the resolved legacy root can
introduce a beacon policy"). Without the beacon policy a group can still hand off once, but after loss no new beacon
can be witnessed, so leases lapse only by beacons the root pre-signed (probe C); it belongs in the creation-time pin. The exercise half (collecting witness signatures, a
beacon cadence, the review screens in 3c, and blockers iv and v) can be designed and built later against groups
that already carry a pin. Building it first would leave every existing group without the one thing it cannot add
afterwards. Do not claim survival when the creation half ships: the card stays as it is (3e), and with blocker iv
open a promoted admin could not yet act in the app at all; with iv fixed, its admissions of recipients needing a new
General grant would still pass only under `chainedThreadGrants` and only if its key holds a live covering General grant (v).

**Slices.**
1. `lattice-client`: a Space helper that authors the combined `__continuation__` plus `__beacon__` pin (refuses the
   same nominee and witness collisions as `authorTreehouseContinuationPin`), with a vector the BEAM `F.pin` fixture
   reproduces byte for byte. Authority-adjacent, two parity runtimes: **two independent reviews** and the full
   conformance gate. An epoch-0 root beacon helper may ride along; it is convenient, not required (probe D).
2. App promotion flow: when a group has enough admitted members, the starting key chooses a nominee and three
   witnesses and signs the one pin (and, optionally, the epoch-0 beacon). Shows "Succession set up for N people",
   with the hostile-quorum sentence from 3d next to it (a witness quorum with the nominee can replace the admin at
   any time; a quorum alone can lapse leased Space grants below the protocol horizon). The nominee should be an
   admitted member, so it holds the General member grant that chained enrollment needs (3c). Evidence needed: Core, then one Simulator run. Single review,
   plus a copy review against section 3e.
3. Decision, not a build: whether member admission leases grants (`authorTreehouseAdmitAndGrant` has no lease input).
   Admission issues no Space grant (probe E), so there is no member Space grant to lease; a member's access is its
   Thread grants, which live in each Thread's own history, which a Space `remove_member` does not revoke, and which
   a Space beacon cannot lapse (3a). Making them removable after loss needs leased Thread grants **and** a Thread
   beacon policy, which only a Thread's live root can author, so the app's existing General (root `T`
   zeroed) can never have one; for General the only exit is a revoke by a surviving issuer, of the grant itself or of an
   ancestor on its chain. Leasing also needs a renewal ceremony. An unleased grant cannot be revoked directly once
   its issuer is gone (plan 177 qualifier); it is permanently out of reach only when no surviving key issued any
   delegation on its chain (1.4).
4. Later, separately (the exercise half): continuation-grant selection in `lattice-client`'s grant lookup (iv,
   authority-adjacent, two reviews); Thread enrollment after a handoff (v: General stays in every invitation's
   scope even when archived, so new pinned Threads do not lift it; the options are `chainedThreadGrants` with a
   nominee already holding a covering General grant, as probe E shows for an ordinary transfer, or another route for the new admin to
   grant General access, both build questions); witness-signature collection channel; beacon cadence;
   the Thread moderator (the app's Thread has no pin and its key `T` is zeroed); and moving a group to a new relay
   address (plan 177 AF-1, a different question). A Thread pin is itself creation-time: it is authored by the
   Thread's root, and the app zeroes `T` right after genesis, so "later" here means new Threads created with a pin,
   never pinning an existing General.

**Open risks to carry, not decide here.** A witness quorum is a standing power over the admin even when nobody is
lost; a group of 9 to 15 people choosing 3 witnesses is a social decision the app would be encoding. Epochs are
logical: nothing detects absence, so "the admin is gone" is always a human judgment. The nominee, witnesses and
threshold can be changed only by the starting key while it still exists; after its loss no new change can be signed.
Changes it signed before the loss and that were withheld can still be delivered and judged afterwards.
