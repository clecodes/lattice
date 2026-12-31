# Plan 834: Admin ceremony races, and an admission and a removal made at the same time

Written 2026-12-31 against `origin/main` @ `9e79e004`. Ledger row 834, which depends on rows 636
and 668. The row is marked "design first, second review required". This file is the design. It
contains no code. A second review by Codex (Sol 6.2, high effort) is recorded at the end, with how
each finding was handled.

## Status

DESIGN. Nothing is built. The operator approved all five recommendations on 2026-12-31 (D-1048 to
D-1052, below), so every slice may start. D-1051 is row 839; this design does not cover it.

## Terms

- The *judge* is the deterministic code every replica runs to decide which signed ops count.
  BEAM (`Treehouse.Space` on top of `Lattice.Authority`) is the reference. The TypeScript twin in
  `clients/lattice-client` must agree with it.
- An op's *past* is the set of its causal ancestors (`deps`, closed transitively). Two ops are
  *concurrent* when neither is in the other's past.
- An op's *individual verdict* is the one the judge gives from its causal past alone. Its *final
  verdict* also includes the full-DAG conflict phase (plan 158).
- A *saga* is the admin ceremony state machine in
  `clients/treehouse-mobile/src/session/ceremony/admin_saga.ts`. Its *record* is the saved
  `CeremonyRecord` in the `LocalStore`.
- Below, `mobile/` means `clients/treehouse-mobile/src/`, `client/` means
  `clients/lattice-client/src/`, `core/` means `apps/lattice_core/lib/`, and `core-test/` means
  `apps/lattice_core/test/`.

## Decisions this design rests on

- **D-1045** (approved 2026-12-26) is the readmission rule: "The same key may return, but only when
  an admin admits it with an invitation issued after the removal … An older invitation must not undo
  a removal." The row brief named D-1047 here. D-1047 is a different rule, "One refused Thread keeps
  a joiner waiting". Its exception, approved 2026-12-29, says joining again ends once the Space lists
  the key, so it matters in (c) for what a phone shows while a losing admission is still held.
  Both are in [decisions-2026-10-17-backlog-run.html](decisions-2026-10-17-backlog-run.html).
- **ADR 0003** ([docs/adr/0003-stale-holder-quarantine.md](../docs/adr/0003-stale-holder-quarantine.md)):
  an authoritative op concurrent with a holder change that moves the role away from its author is
  quarantined as `stale_holder`.
- **Plan 158**: `command_conflicts/3` is the only judge phase that may compare concurrent ops. It
  runs once over the full DAG after every op's individual verdict is final. It may only turn an
  individually honored op into a loser (`core/lattice/authority.ex:835-866`).

## (a) Inventory

Every follow-up the two PR bodies list, quoted. Neither PR has inline review comments or
conversation comments on GitHub; the lists come from local Codex review rounds, which the PR bodies
summarise. Each item gets a home in this plan or a named row.

### From [PR #400](https://github.com/clecodes/lattice/pull/400) (rows 668 and 669)

| Id | Quoted from the PR body | Home |
|----|-------------------------|------|
| A1 | "A partly saved admission's message can stay on screen after the last thread still missing a grant ends, until the next change." | (b) B5 |
| A2 | "Also on `main`: a revoke landing just after an admit" | (b) B6 |
| A3 | "an admin whose key leaves the roster no longer sees their saved ceremonies" | Not a race. Slice 2b, decision D-1049 |
| A4 | "a pasted acceptance that fails its check replaces a good one" | Not a race. Slice 2 |
| A5 | "a paste at the same moment as Cancel" | (b) B1 |
| A6 | "an admission's frames are appended one at a time" | (b) B3 |

### From [PR #401](https://github.com/clecodes/lattice/pull/401) (row 636, admin side)

| Id | Quoted from the PR body | Home |
|----|-------------------------|------|
| R1 | "freeing a saved ceremony can cross with another admin phone's admission arriving during that write, and the ceremony is then forgotten although its invitation was used." | (b) B2 |
| R2 | "an offer already on screen stays until the screen is reopened" | (b) B4 |
| R3 | "the check before saving and the append are not one atomic write" | (b) B3 |
| R4 | "a revoke arriving while the offer step is saved leaves the ceremony to be cancelled by hand" | (b) B4 |
| R5 | "a Thread grant that was never revoked still counts for posting" | (c), slice 4 |
| L1 | Known limit: "How an admission and a removal made at the same time on different phones combine is unchanged. It is a question for the shared rules, not for this change." | (c) |
| L2 | Known limit: "A readmitted member's Thread grant is leased, so it cannot parent another member's unleased grant, and a readmission needs an unleased parent in every scoped Thread that has not ended." | Out. It is the accepted cost in D-1045. No change. |

Some items from the last local reviews are not on the lists above because the final commits fixed
them, and none is reopened here. On the waiting path (`invitation_saved`), `waitOnRelay` syncs before
it decides whether the invitation is dead (`mobile/session/ceremony/admin_saga.ts:513-516`). `offer()`
no longer awaits between its last check and its return when nothing is dead (`admin_saga.ts:545-556`).
Cancel compares grant ids, not counts (`admin_saga.ts:584-589`). The saga republishes when the
ability to admit changes (`admin_saga.ts:252-255`).

## (b) An action that arrives while another is being saved

### How saving works today

- **Ceremony records.** `LocalStore.saveCeremony` (`mobile/local/local_store.ts:268-277`) runs in the
  store's single write queue (`local_store.ts:200-215`). The value it writes is computed by the
  caller *before* the call, from a cached `ceremony()` read. The queue orders writes but does not
  check them against what is current.
- **Frames.** `ReplicaStore.appendAuthored` and `mergeSync` share one queue
  (`mobile/session/memory/replica_store.ts:114-132`). On a device, `SqliteReplicaStore.write`
  (`mobile/native/sqlite_replica_store.ts:285-306`) runs each one in one SQLite transaction. Each
  write covers one replica. A multi-frame command saves frame by frame
  (`mobile/session/commands/enrollment.ts:199-206`, and `saveInOrder` in
  `mobile/session/commands/pipeline.ts`), so a `mergeSync` can land between two of its frames.
- **Two stores, two queues.** The `LocalStore` queue and the `ReplicaStore` queue are independent.
  A ceremony decision read from the Space frames can be overtaken by a `mergeSync` before the
  ceremony write commits.
- **Saga steps.** Steps of one saga run one at a time (`admin_saga.ts:301-336`). Two sagas can share
  one `LocalStore`, because the demo roles share it, and a new saga waits only for its designated
  predecessor's drain (`ports.after`). Sync merges are not saga steps.

So every race below has the same shape. A decision is made from a read. An await follows (custody
signing, the relay, or a queued write). Then a write lands that the decision no longer supports.

### The rule

**Every write that depends on a fact decides against the current value of that fact, inside the
critical section that commits it. A decision made earlier is only a hint. When the current value no
longer supports the write, the write is dropped and the step refuses with the reason the current
value gives. It never writes a different value instead, and no step infers a fact from the absence
of a write.**

Four mechanisms carry the rule:

1. **Record generation and compare-and-set.** Each ceremony record gains `gen`, a random id set when
   a fresh record is written (`scanRequest`'s fresh branch, `admin_saga.ts:435-450`) and kept by
   every later save. `LocalStore.updateCeremony(id, (current) => next | undefined)` replaces
   `saveCeremony` for the saga. The updater runs inside the queued write against the committed
   record, and returns `undefined` to mean "no write". Every saga write passes what it read: the
   expected `gen`, step and invitation id. That covers `save`, `release`, `name`, Cancel's delete
   and Revoke's delete. A mismatch means no write and the refusal `not_open`. The updater
   distinguishes "nothing to change" (ok) from "the record moved on" (refuse), so a step never
   reports success for a write it did not make. `gen` is a new optional field. A record without one
   (written by an older build) is matched on step and invitation id only.
2. **Ceremony decisions are taken with the replica queue held.** `ReplicaStore.exclusive(fn)` runs
   `fn(held)` inside the replica store's queue without writing a replica. `held` is a read-only
   snapshot of every held replica's frames. A saga write whose decision reads Space or Thread facts
   (`release`, Cancel's `partlyAdmitted` check, the `admission_saved` save, `offer()`'s
   `offer_shown` save) runs as `exclusive(held => decide(held) then updateCeremony(...))`. No
   `mergeSync` can commit between the decision and the ceremony commit. There is no deadlock: the
   `LocalStore` queue never waits on the replica queue. The cost is that a sync merge waits for one
   small local write.
3. **`ReplicaStore.appendAuthoredBatch(frames, guard)`** appends frames for several replicas in one
   queued write: one transaction on SQLite, one commit in memory. `guard(held)` runs inside the write
   on the snapshot of *every* held replica, not only those with candidate frames. It returns either
   a refusal (nothing written) or the final list of frames to write. All frame, outbox and
   first-seen updates are staged, then committed, and observers are notified only after the commit.
   `appendAuthored` becomes the one-frame case. An empty batch still runs its guard (B3).
4. **`fate(rec, held)`** is one pure function in the saga. It returns `spent` (an honored admit of
   the record's invitation, or of one of its `released` ids, is held), `dead(reason)` (revoked and
   not admitted, or the review answers `stale_scope` or `member_removed`), `usable`, or `unknown`
   (the Space does not know the invitation). Its inputs are the judged Space from `held`: the
   invitation desk, the review (`invitationProblem`) and the member set. It replaces the scattered
   `unusable()`, `deadNow()` and `revokedHere()` checks in `waitOnRelay`, `offer` and `admit`
   (`admin_saga.ts:503-516`, `539-555`, `590-597`), and it feeds the view's flags. Precedence is
   fixed: `spent` beats `dead`. That matches the judge, which honors an admit concurrent with a
   revoke (`core-test/treehouse/invitation_test.exs:94`), and the existing `deadInvitation`
   (`admin_saga.ts:358-359`). The saga republishes on any change to the held Space's frames, not only
   on the desk, so a review that turns `stale_scope` or `member_removed` is seen.

### The cases

**B1 (A5). A paste and a Cancel from two sagas on one store, or a stale step against a replacement
record.**
- *Now:* saga B's `scanAcceptance` reads the record (`admin_saga.ts:563`) while saga A's Cancel
  deletion (`admin_saga.ts:633`) is still queued. B's `save` builds `{...base, step:
  "acceptance_scanned"}` from the stale cached copy (`admin_saga.ts:291-294`). That write queues
  behind the deletion and brings the record back. In the same way, if another saga recreates the
  record for the same recipient and realm, an old paste can put invitation I1's acceptance on I2's
  record, and an old Cancel or Revoke can delete the replacement.
- *Reproducer:* one `LocalStore` whose backend `putCeremony` blocks on a test gate; saga A at
  `offer_shown`; A calls `cancel`, then B calls `scanAcceptance` before the gate opens; open the gate.
  Today the record exists at `acceptance_scanned`. It should be absent, and B should refuse
  `not_open`. A second variant has saga C recreate the record (new `gen`) before B's write commits.
  B must still refuse.
- *Rule:* mechanism 1. Every write carries the `gen`, step and invitation id it read.

**B2 (R1). A release crosses a sync that brings this invitation's admit.**
- *Now:* `release` (`admin_saga.ts:352-355`) decides from `deadNow` and writes the record back to
  `request_scanned` without its `invitationId`, offer or acceptance. If a `mergeSync` brings an
  honored admit of that invitation during the write, the write still lands. The ceremony forgets an
  invitation that has been used. Cancel has the same gap. A partial admit can merge after
  `partlyAdmitted` is checked (`admin_saga.ts:623`) and before the deletion, and the deletion takes
  the saved acceptance with it (the row 669 protection).
- *Reproducer:* admin phone at `invitation_on_relay`; a second device with the same key adds a Thread
  and admits from its older view; phone one's `offer()` sees `stale_scope` and starts `release`;
  the test queues a `mergeSync` with the other device's frames while `putCeremony` is blocked, then
  opens the gate. Today the record is at `request_scanned` with no invitation. It should stay at its
  step with the invitation and read as spent.
- *Rule:* mechanism 2 closes the local window. The decision and the commit see the same frames.
  A real concurrent admit can still arrive *after* a release commits: the other device admitted
  from an older view, for example concurrently with the Thread add that made the invitation stale
  here. So the release keeps what it drops on the record (`released`: a list, newest last, of
  `{ invitationId, acceptance? }`), and the record says which invitation owns its facts:
  - While no released id is spent, the record's current `invitationId` (if any) owns the step.
  - When `fate` finds a released id I1 spent, a reconcile step (run by the saga on Space change,
    under mechanism 2) makes I1 the owner again. It sets `invitationId` to I1. The step depends on what is held. If
    the admit and a grant in every scoped Thread that has not ended are held, the step is
    `admission_saved`, or `admission_on_relay` once they are on the relay. If the admit is held but a
    grant is missing, the step is `acceptance_scanned` with the kept acceptance, so Admit can finish
    it and row 669's Cancel protection applies. If no acceptance was kept (the other device pasted
    it), the record goes to `admission_saved` with the facts held. `blocked` then shows
    `grant_stale`, and People shows the missing grant (slice 4). A replacement I2 issued meanwhile is left outstanding.
    The view sets `revokeOffered`, so People offers Revoke with its confirmation (Cancel never signs).
  - `blocked` and `pastAdmit` (`admin_saga.ts:165-181`) read the owner's facts.

  An older build ignores `released`. A newer build reading an older record sees no field.

**B3 (A6, R3). The admission's frames are checked, then appended one at a time.**
- *Now:* `admitAndGrant` checks `judgeNow` and `admissionNow` on the held frames
  (`enrollment.ts:324-328`), then saves the admit and each grant in turn (`enrollment.ts:329`,
  `199-206`). A `mergeSync` can land between the check and the first append, or between two appends.
  It might bring a removal, a revoke or a Thread end. A crash between appends leaves the admit
  without some grants, the "partly saved" state rows 669 and 670 had to handle. When nothing is left
  to author (`enrollment.ts:323`), the late checks are skipped entirely.
- *Reproducer:* both queue orders at batch entry. (i) A `mergeSync` carrying a `remove_member` of the
  recipient is queued *before* the batch. Then the batch must refuse `member_removed` and write
  nothing. (ii) The merge is queued *after* the batch. Then the batch commits whole, and the merge
  lands afterwards. A third test fails the SQLite transaction mid-batch, reopens the store, and
  finds no frame and no outbox entry of the batch.
- *Rule:* mechanism 3. `admitAndGrant` calls `appendAuthoredBatch([admit, ...grants], guard)`, also
  when the list is empty. `guard` is the whole late check on the snapshot of the Space and every
  scoped Thread: the Group-ended check, `judgeNow` and `admissionNow`. A grant for a Thread that ended
  after signing is dropped from the list inside the guard, as row 805 drops it today
  (`enrollment.ts:319-321`), because an ended Thread needs no grant. The rest is judged and written
  together. Partly saved admissions can still come from older builds and from a relay that
  acknowledges only some frames, so `partlyAdmitted` and `admitStuck` stay.

**B4 (R2, R4). A revoke or removal arrives while the offer step is saved, or while the offer is on
screen.**
- *Now (R4):* in `offer()`, `unusable()` returns `revoked` before `deadNow` runs
  (`admin_saga.ts:539-544`, `550-552`). The record stays at `offer_shown`. The revoked panel
  (`mobile/ui/invite_view.ts:130`) offers only Cancel, and `pollOf` stops for it, so the record is
  never released.
- *Now (R2):* `invite.tsx` keeps the offer text keyed by saga and invitation id
  (`mobile/app/invite.tsx:41-52`). A removal or a Thread added after the offer was fetched changes
  neither key, and the offer panel stays up: the revoked panel already hides Share and Copy, but a
  removal or a scope change does not reach that panel. `pollOf` (`invite_view.ts:100-103`) stops
  polling once an offer is held. Copy and Share use the captured string. So the screen keeps handing
  out a dead offer until it is reopened.
- *Reproducer (R4):* record at `invitation_on_relay`; block `putCeremony` during the `offer_shown`
  save; queue a merge of `revoke_invitation`; open the gate. Today the record stays at
  `offer_shown`. It should return to `request_scanned`, keep the id in `released`, and refuse
  `revoked`.
- *Reproducer (R2):* in a live route harness (real saga and subscriptions, not the stubbed one in
  `invite_screen.test.mts`), hold an offer, then merge a `remove_member` of the recipient. Today Share
  is enabled and shares the old text. It should hide the text, leave the Paste step (`next` reset),
  and show the released state. A Share tap that was already in flight when the merge landed must
  share nothing.
- *Rule:* `offer()` asks `fate` under mechanism 2, before and after its save. `dead` releases, for
  any reason, revoked included. The view gets one flag, `offerable`, which is `fate(rec) ===
  "usable"` at `invitation_on_relay` or later. `invite.tsx` shows a held offer only while
  `offerable` is true, and resets `next` when it turns false. Copy and Share call `admin.offer()`
  again and use only that fresh result, so a stale handler shares nothing. When `fate` is `dead`, the
  saga releases on its own (a reconcile step on Space change), so the screen needs no poll to see
  it.

**B5 (A1). The "tap Admit again" line outlives the last missing Thread.**
- *Now:* `refusalOf` hides `admission_incomplete` once `partlyAdmitted` stops holding
  (`admin_saga.ts:196-200`). Ending a Thread (row 805) changes neither the Space's Thread refs nor
  the grant ids and states the saga subscribes to (`admin_saga.ts:236-249`). The audit model has no
  ended flag (`mobile/session/projections/audit_view.ts:22`). So nothing republishes until some
  unrelated change.
- *Reproducer:* a partly saved admission missing a grant only in Thread T; Cancel refused
  `admission_incomplete`; merge T's end. Today `state()` still shows the refusal. It should be null.
- *Rule:* the saga subscribes to each held Thread's ended state, taken from the judged Thread
  projection (`endedRefusal` in `mobile/session/projections/replica_view.ts`, the same source
  `admissionFacts` uses through `threadEnded`). Ending a Thread then republishes the view.

**B6 (A2). A revoke lands just after an admit.**
- *Now:* `revokeInvitation` refuses `already_admitted` early (`mobile/session/commands/revoke_invitation.ts:34`).
  The pipeline runs `refuseEarly` only on the frames read before signing (`pipeline.ts:115`). After
  signing, it pre-judges on the frames held then (`pipeline.ts:143-151`). The judge honors a
  `revoke_invitation` whose target was admitted, so that check passes. An admit merged while custody
  signed is then followed by a revoke. The joiner's review checks `revoked` before `admitted`
  (`client/treehouse_enrollment.ts:342` before `:346-349`), so a person who was admitted is told
  their invitation was revoked.
- *Reproducer:* custody `sign` blocks on a gate; start Revoke; merge an honored admit of the same
  invitation; open the gate. Today the revoke is saved. It should be refused `already_admitted`, with
  nothing saved.
- *Rule:* the pipeline's whole step 3 (the ended checks, `refuseEarly` and the pre-judge) moves into
  `appendAuthoredBatch`'s guard. Two devices can still revoke and admit truly concurrently. The judge
  honors both, as it should (`invitation_test.exs:94`), so the review must agree with the judge. The
  review skips the `revoked` refusal when an honored admit of that invitation is held, and keeps
  every other check (scope, offer scope, removal). It does not return "admitted" early. This is a
  `client/` change, so it reaches the desktop shell too.
- *Rejected:* a judge rule that quarantines a revoke whose target's admit is in its past. It would
  close only the sequential case, and the guard already closes that on one device. Keeping this
  row's judge change to the one rule in (c) is worth more.

## (c) An admission and a removal made at the same time on two phones

### Who can make the two ops concurrently

`admit_member` and `remove_member` both write `admin_actions`, which is `authority: :admin`
(`core/treehouse/space.ex:54-61`, `88-97`). Under ADR 0003, in a bounded-continuation Space (a
replica id carrying `#authority:bounded-continuation-v1`, the one the app creates), two honored admin
ops by different keys are never concurrent. The later holder's ops have the transfer in their past.
The earlier holder's ops either precede the transfer, and so are in the later holder's past, or are
concurrent with it, and so are `stale_holder`. Concurrent honored admin ops there come from **one
admin signing key used from two places**: the "another admin phone" of the reviews, the phone and the
desktop shell, or Sim tests that author twice from one state (as `invitation_test.exs:94` does).

The app creates bounded Spaces (`mobile/demo/start_group_frames.ts:26`). The second review says
the claim does not hold for *legacy* Spaces (`Lattice.Authority.Continuation.family/1` returns
`:legacy`, `core/lattice/authority/continuation.ex:15-27`). Its scenario: transfer validation checks
the holder at the op's deps and the latest acquisition (`core/lattice/authority.ex:1587-1595`,
`client/authority.ts:975-985`), so when both are the same key, a transfer from an older acquisition
can pass. A removes X, then transfers to itself; a separate A→B transfer that saw neither is
honored; and B admits X concurrently with the honored removal. This design has not reproduced it. **The rule below does not depend on who authored the ops**, so it covers that case
too. Slice 3 adds a legacy test of it in both judges.

A removal concurrent with a transfer of the admin role away from its author is already
`stale_holder` (ADR 0003). This design does not change that case. It is listed under "Limits".

### Today's behaviour

- `members` is an add-wins OR-set (`space.ex:54`; `client/crdt/reducers.ts:31`). A removal removes
  only the add tags in its past.
- The judge checks an `admit_member` against its own past only: the target invitation, the
  recipient, the level, the scope, no revoke in its past, and the acceptance signature
  (`space.ex:720-736`; `client/treehouse.ts:445-457`). It never looks at removals. There is no
  `member_removed` check in `core/`.
- D-1045 is enforced only at authoring time, in TypeScript. `reviewTreehouseInvitation` refuses
  `member_removed` (`client/treehouse_enrollment.ts:349-353`), and `authorTreehouseAdmitAndGrant`
  throws `grant_revoked` when `removalUnseen` (`treehouse_enrollment.ts:487-488`). A phone that has
  not yet pulled the removal passes both.
- Posting is judged per Thread, from grants. A Thread replica never reads the Space. A removal
  revokes the member's live grants that the remover holds (`mobile/session/commands/remove_member.ts`,
  header comment) and then signs `remove_member`.

So when device 1 signs removal R of X while device 2, which has not seen R, signs admission A2 of X,
and both ops are honored, every replica that holds both converges, by construction, to X **in**
`members`. Whether X can post depends on the Thread grants (table below). The judge breaks D-1045 in
this case. It also breaks it in the sequential stale case: an admin who has pulled R can still author
an admit from an invitation issued before R, using another client or a build without the authoring
check, and the judge honors it.

### The rule

**A removal wins over any admission of the same key that it did not see, unless the admission's
invitation saw the removal.** For an individually honored `admit_member` A of recipient X citing
invitation I:

> A loses with reason `application_admission_removed` iff there is an *effective* removal R of X with
> `A ∉ past(R)` and `R ∉ past(I)`.
>
> R is *effective* iff it is an individually honored `remove_member` of X, and X is a member in R's
> own causal view: some individually honored `admit_member` of X is in `past(R)` and is not already
> in the past of another individually honored `remove_member` of X that is itself in `past(R)`.

"Effective" is narrower than today's TypeScript `readmission()` helper
(`client/treehouse_enrollment.ts:421-449`), which counts any removal with an honored admit in its
past. The narrowing matters. Take A0, then R0, then a fork: one branch issues a fresh invitation I4
and admits X with A4; the other signs R1, a second removal while X is already absent. R1 removed
nothing in its own view. Under the old counting, R1 would veto A4. Under "effective" it does not.
The review helper changes to the same definition, so the review and the judge agree.

The cases this covers:

| Relation | Today | With the rule |
|----------|-------|---------------|
| A in past(R): an ordinary removal of that admission | removed | removed (no conflict) |
| R in past(I): a readmission per D-1045 | member | member (no conflict) |
| A and R concurrent | member (add wins) | **A loses**, so X is not a member |
| R in past(A), R not in past(I): a stale invitation used after the removal | member | **A loses** |
| R removed nothing in its view (X already absent) | no effect | no effect, and it vetoes nothing |

**Individual verdicts, not final ones.** Both "honored" tests above use individual verdicts, so the
rule is one pass with no fixpoint. One consequence: a removal whose only support is an admission
that itself loses (A2 loses to R0; R1 saw A2 and removed X) is still effective, and can make a later
concurrent admission lose as well. That is deliberate. R1 is a real decision to remove X, made
concurrently with that admission. The worst cost is one more invitation. D-1048 asks the operator to
confirm this reading: a removal is durable intent, bounded by "X was a member in its own view".

**Where it lives.** In `Treehouse.Space.command_conflicts/3` (`space.ex:660-661`), which today
delegates entirely to `Treehouse.MemberContinuity.command_conflicts/3`. Its TypeScript twin is the
`Treehouse.Space` branch of `commandConflicts` (`client/policy.ts:85-95`). That branch receives
`ancCache` today but drops it. The new code resolves ancestry through the same resolver as
`materialize` (`ancestors(id, byId, ancCache)`, `client/materialize.ts:151-152`), bounded to the
judged id set `included`. It does not read the lazy cache directly. Nothing changes in
`Lattice.Authority`, `Lattice.Replica` or the Township code (rule 10). BEAM and TypeScript each get
one helper, "effective removals of X" (BEAM in `Treehouse.Space`, TypeScript in `client/treehouse.ts`
and exported). The judge, the invitation review, and the mobile projections below all call it.

**The review reads final verdicts.** It treats an admit as individually honored when it is honored
*or* its final reason is `application_admission_removed`. Only an individually honored op can get
that reason, so no new API is needed.

**What else changes once A loses.** Quarantined ops stay in the log and leave the reduction. So A's
`members` add and its `membership_events` append disappear from state on every replica. Ops that
merely *follow* A causally keep their own verdicts. For example, an admin may have handed X a role
after A. Role validity does not read membership, so that op keeps its verdict. The roster
(`mobile/session/projections/group_summary.ts:64`) lists the root and role holders separately from
`members`, and keeps doing so. Thread ops X authored are judged by their Thread's grants, which the
rule does not touch. The table shows what follows.

### Member continuity: slice 3b, after the rule

`attest_member_key_v1` (row R11's key continuity) reads admissions in two ways
(`core/treehouse/member_continuity.ex:181-247`): it cites admission ids directly (`old_admission`,
each voucher's `admission`), and its eligibility looks for any active admission tag of the old key.
Both read individual verdicts in the causal phase, so neither can see an admission conflict loser.
Implementing "as if that admission were quarantined" correctly touches eligibility, the candidate
index used for collisions, reason precedence and parent propagation. A one-line seed would be wrong.
So the composition is its own slice, 3b:

1. Space's `command_conflicts/3` computes admission losers first.
2. It then calls the continuity pass with those losers applied to the verdicts it reads, and the
   continuity pass changes in four places:
   - *Eligibility* is recomputed in the conflict pass for each attest candidate, without the losing
     admissions. An attest that fails it loses with `application_continuity_quarantined_admission`.
   - *Candidate index:* attests that lose in this way are removed from the candidate set before the
     collision check, so they cause no collision loser.
   - *Reason precedence:* this new reason comes before `application_continuity_stale_voucher` and
     `application_continuity_conflicting_target`.
   - *Parent propagation* treats them as denied wrappers, as it treats existing seeds.
3. The result is the union. Admit and attest are different op kinds, so no op gets two reasons.

Until 3b lands, slice 3's rule could leave an attestation honored that rests on a losing admission.
Neither the phone nor the desktop shell authors attestations today. lattice-client has the
authoring and judging code (`client/treehouse_member_continuity.ts`), but no app calls the
authoring.
D-1052 asks whether 3 may land before 3b.

### What each replica converges to

Verdicts are recomputed from the whole log on every read (plan 158). So once a replica holds both
ops, the delivery order does not matter. The states that matter are the intermediate ones, which a
phone shows while it holds only one op.

| A replica holds | X in `members` | Admin saga on that replica | X's phone, if it holds this |
|-----------------|----------------|----------------------------|-----------------------------|
| R only | no | an unused invitation for X reviews `member_removed`; `fate` gives `dead` and the ceremony is released (D-1045) | removed; "Join again" (row 636) |
| A2 only | yes (provisional) | the ceremony goes on to `admission_saved` | member; a rejoin record ends (D-1047 exception) |
| both, any order | **no**: A2 is `application_admission_removed` | `blocked` gives `removed` (record past the admit) or `fate` gives `dead` (at `acceptance_scanned`) | removed again; "Join again" reappears |

The relay is a carrier and holds no verdicts. Where a BEAM carrier server sends an authority report,
`materialize` compares it with its own verdicts (`client/materialize.ts:238-250`). That matters for
rollout (below), not for convergence.

Two mobile projections must follow the rule, or the last row will not show as described:
- `projectSessionStatus` (`mobile/session/projections/session_status.ts:61-70`) decides "removed" vs
  "joining" by canonical position after the last honored removal. With a concurrent removal, an
  unused invitation can still put X in `joining`. It switches to the effective-removals helper: X is
  joining only while some unused, honored, unrevoked invitation of X has every effective removal of
  X in its past.
- `ceremonyRefusal` (`mobile/session/outcomes.ts:254-258`) maps unknown reasons to `quarantined`.
  `application_admission_removed` maps to `member_removed`, which is what the saga and the joiner
  already handle.

### The Thread side, by grant identity

The rule settles the Space. Whether X can post is a separate question, settled per Thread by the
grants. A grant is a delegation, introduced by a frame. The *delegation id* is derived from the
delegation's terms: issuer, parent, audience, ops and lease (`authorCarrierDelegation`, `client/codec.ts:558`). The *frame id*
also covers the frame's deps, so two frames can introduce one delegation id. A revoke names a
delegation id (`core/lattice/authority.ex:2084`).

| Case | Device 2 authors | Thread state once both are held | X can post? |
|------|------------------|---------------------------------|-------------|
| Spare invitation I2 issued before R; device 2 still sees grant G1 live | A2 only. `authorTreehouseAdmitAndGrant` skips a usable member grant | G1 revoked by R's sweep | no |
| Both devices admit I1. Device 1 then removes; device 2 never saw device 1's admit; same parent delegation | A2, plus a grant frame whose delegation terms equal G1's, so the same delegation id (`treehouse_enrollment.ts:499-500`) | revoked under that delegation id | no |
| Readmission I3 (issued after an earlier removal R0), both devices pick the same parent | A3 plus G3. The lease is derived from I3's id (`treehouse_enrollment.ts:450-456`). With equal issuer and parent, the delegation id is equal | revoked if R revoked G3 | no |
| Device 2 picks a different parent, issuer or invitation: the admin key holds several unleased delegations in T and the parent is the first match in held order (`treehouse_enrollment.ts:510-511`; the code notes "Two parents can give one readmission two grants") | A2 plus G2′ with a different delegation id | **G2′ live**, because R's sweep never saw it | **yes** (R5) |

The last row is R5: "a Thread grant that was never revoked still counts for posting". The judge
rule cannot close it, because a Thread never reads the Space. What X posts under G2′ counts or not
by the existing revoke rule, which works in causal order, not wall-clock time.

**Slice 4 (D-1050): show and revoke a grant that outlived a removal.** People shows "can still post
in T" for a key that is not in `members` but holds a live member grant in a held Thread, with a
Revoke action (with confirmation). Revoke reuses `planRemoval`'s checks
(`planRemoval`, `remove_member.ts:107`): this key may revoke that grant (it issued it, or it roots the replica),
and no other user's live delegation descends from it. It runs through `appendAuthoredBatch`, whose
guard re-checks, on the frames held then, that the key is still not in `members` and that the grant
is not a grant of a surviving admission. A surviving admission's grant is a readmission grant whose
lease matches that admission's invitation, or any grant once the key is back in `members`. Nothing
is signed without a tap.
- *Rejected: an automatic sweep after each sync.* After a valid readmission, an earlier removal
  still exists, so a sweep keyed on "a counted removal names X" would revoke the new grants. Tying
  a grant to the membership it served cannot be done reliably for grants authored before this row
  (first-admission grants carry no invitation link). Signing without a tap would also be a first for
  the app.

### Asymmetry with a concurrent revoke

A concurrent `revoke_invitation` does **not** beat an admission
(`invitation_test.exs:94`, "concurrent revocation does not rewrite admission's causal verdict"),
and this design keeps that. A revoke is about an invitation: "don't use this one". An honored admit
means it has already been used, and the admin can still remove the member. A removal is about the
member: D-1045 says an invitation that did not see it "must not undo" it. Failing closed here costs
at worst one more invitation. Failing open lets a removed person back in. B6 makes the review agree
with the judge for the revoke case.

### Rollout of slice 3

Slice 3 changes verdicts on signed history that already exists, wherever the pattern occurs. It
changes no signed format.
- **Readers that disagree.** Until every reader has the rule, an upgraded reader shows X as
  removed, while an older one shows X as a member. Older mobile and desktop builds keep their old
  verdicts. The relay stores and forwards frames and judges nothing for the phone.
- **No hard failure on Treehouse paths.** `materialize` throws `CarrierAuthorityReportDivergenceError`
  only when its caller passes a carrier authority report (`client/materialize.ts:238-250`). No
  Treehouse caller does: neither `clients/treehouse-mobile` nor `clients/treehouse-tauri-shell`
  passes one. The only caller is the frozen Township shell (`clients/township-tauri-shell/src/township_sync.ts`).
  A Treehouse product that adds such a report later must ship with the rule.
- **Order.** BEAM and the clients' tracked `dist` ship in one PR, and the app builds follow. Logs
  without the pattern are unaffected. D-1052 asks the operator to accept the display window.

### Limits (not changed here)

- A removal concurrent with a transfer of the admin role away from its author is `stale_holder`
  under ADR 0003. X then stays in `members`, while the Thread revocations, which are delegation
  revokes and not admin ops, still count. X is a member who cannot post. People and Threads show
  that today. See question D-1051.
- A losing admission's ceremony on the device that authored it shows `removed`. The admin has to
  issue a new invitation (D-1045) to bring X back.

## (d) Test plan

Test names are the `test("…")` / `test "…"` strings. Every new test must be seen failing without
its fix. The PR must say so. Regression tests for rows 669, 670 and 671 stay green unchanged.

### Mobile core (`clients/treehouse-mobile/test/core/`, `npm run test:core`)

Shared replica-store contract (`test/core/replica_store_contract.mts`, run against the memory store
and the Node SQLite backend in `test/support/node_sqlite.ts`):
- "a batch append writes every frame and outbox entry or none, and notifies only after commit"
- "a failed batch transaction leaves nothing after reopen"
- "exclusive runs with no merge committing inside it"

New `ceremony_races.test.mts` (saga recovery; gated `LocalStore` backend and replica queue):
- "a paste queued behind another saga's Cancel does not bring the record back" (B1)
- "a stale paste refuses when the record was recreated with a new generation" (B1)
- "a release that a merged admit of the same invitation reaches first keeps the ceremony spent" (B2)
- "an admit of a released invitation arriving after the replacement is saved makes the released invitation the owner again, across a relaunch" (B2)
- "a partial admit merged during Cancel keeps the acceptance and refuses admission_incomplete" (B2, row 669)
- "an admission merged before the batch refuses member_removed and writes nothing" (B3, order i)
- "a removal merged after the batch leaves the admission whole" (B3, order ii)
- "a grant for a Thread that ended after signing is dropped inside the batch" (B3, row 805)
- "a revoke merged while offer_shown is saved releases the ceremony to Create" (B4, R4)
- "ending the last Thread missing a grant clears the tap-Admit-again line" (B5)

A live Invite route harness (real saga and subscriptions), added beside `invite_screen.test.mts`:
- "a held offer is hidden, Next is reset and the released state shows once the recipient is removed" (B4, R2)
- "a held offer is hidden when a Thread is added" (B4)
- "a Share tap already in flight when the offer died shares nothing" (B4)

Extend existing files:
- `enrollment_commands.test.mts`: "a revoke whose invitation is admitted while custody signs is refused and nothing is saved" (B6)
- `admin_scope.test.mts`: "a pasted acceptance with a bad signature does not replace the saved one and keeps its retry state" (A4); for slice 2b, "a saved ceremony stays listed with Cancel only after its admin key leaves the roster" (A3)
- `rejoin.test.mts`: "a rejoin that ended on a losing admission offers Join again once the removal arrives" (c, the D-1047 interplay)
- A session-status test: "a key with an unused invitation that did not see a concurrent removal shows removed, not joining" (c)

### Existing tests that slice 3 touches

- `invitation_test.exs:74` ("… removal drops observed membership") removes after both admits are in
  its past. That is an ordinary removal, so it stays green unchanged. So does row G3 of the threat
  model, which quotes it.
- `Treehouse.ReadmissionVectors` (`core-test/support/treehouse_readmission_vectors.ex`) readmits
  through an invitation issued after the removal. Its outcome is unchanged. It is regenerated, and
  the TypeScript side re-run.
- `member_continuity_conflict_test.exs` builds vouchers with concurrent removals (lines 187, 244).
  Its expectations stay the same under slice 3. Slice 3b re-checks them under the new composition.
- Every other `remove_member` user in `core-test/` and `clients/*/test` is re-run; none
  of them authors an admission concurrent with or after a removal it did not see. Slice 3 must
  confirm this, and list in its PR any expectation that changes.

### lattice-client (`clients/lattice-client`: its test scripts and `npm run conformance`)

- Review: "an admitted invitation with a concurrent revoke is not refused revoked, and keeps its scope check" (B6); "an invitation whose admit lost to a removal reviews member_removed" (c); "a second removal while the key was absent does not make a later invitation unusable" (c)
- Conformance: new Sim-generated vectors from `mix lattice.export_vectors` for each row of the rule
  table, the "removal of a losing admission" case, the legacy self-transfer case, and (slice 3b) the
  continuity cases. Never written by hand.

### BEAM (`core-test/treehouse/`, `~/.asdf/shims/mix test`)

`invitation_test.exs`:
- "an admission concurrent with an effective removal of the same key loses in every delivery order"
- "an invitation issued before a removal cannot admit after it"
- "an invitation issued after the removal readmits"
- "a removal of an admission it saw is an ordinary removal"
- "a removal while the key is already absent vetoes no later admission"
- "a removal supported only by a losing admission still wins over a concurrent admission"
- "in a legacy Space, an admission by a holder from a concurrent transfer branch loses to the honored removal"
- "concurrent revocation does not rewrite admission's causal verdict" stays unchanged, as the asymmetry's guard

Continuity tests (slice 3b), in the existing member continuity test file:
- "an attestation citing an admission that lost to a removal loses"
- "an attestation whose only active admission tag lost is ineligible"
- "an attestation that lost for its admission causes no collision loser"
- "a child of an attestation that lost for its admission is invalid"

New `admission_removal_property_test.exs` (StreamData):
- "property: verdicts and members are the same under every delivery order". Histories of up to six
  ops (issue, admit, remove, readmit, from one admin key used from two places with random causal
  views) are delivered in every order. Larger histories use seeded random deliveries.
- "property: every surviving membership tag of a key comes from an admission whose invitation saw
  every effective removal it did not precede". This is D-1045 over the surviving tags. It is not
  about honored admissions in history, because `A ∈ past(R)` correctly leaves a historical honored
  admission.

New `admission_removal_parity_test.exs`, modelled on `lifecycle_quarantine_parity_test.exs`:
- "TypeScript judge agrees with BEAM on admission and removal histories". It writes the generated
  histories to a file, runs the TypeScript peer under Node, and compares verdict, reason and
  `members` per op. This is the differential test.

Plan 767's nightly differential generator ([767-differential-judge-check.md](767-differential-judge-check.md))
should add `remove_member`/`admit_member` interleavings. That is noted for row 771, not built here.

### Desktop shell

`clients/treehouse-tauri-shell` uses the same review helper. Run its typecheck and tests after
slices 2 and 3.

## (e) PR slicing, in order

The slices are stacked: each starts from the one before it.

1. **Saving under races (mobile).** Mechanisms 1 to 4 (`gen`, `updateCeremony`, `exclusive`,
   `appendAuthoredBatch` in memory and SQLite, `fate`), `released` and reconciliation, `offerable`
   and the route changes, the Thread-ended subscription, and the pipeline's whole step 3 inside the
   guard. Closes B1 to B5 and the app half of B6. Two optional record fields, no signed format
   change. Updates `docs/treehouse-mobile/03-application-layer.md` and `PROGRESS.md`. Gate: mobile
   typecheck, core suite, progress check.
2. **The review agrees with the judge, and a bad paste keeps the good acceptance (lattice-client and
   mobile).** B6's review half, plus an integration test with slice 1's guard. A4: the saga verifies
   a pasted acceptance's signature against the invitation on the record, inside the
   `updateCeremony` updater. A failed paste keeps the saved acceptance and its `admitStuck` state.
   lattice-client already verifies the signature in `authorTreehouseAdmitAndGrant`, so the check is
   exported, not re-implemented. Rebuilds tracked `dist`. Gate: lattice-client tests and
   conformance, desktop shell typecheck and tests, mobile core.
   - **2b (after D-1049).** A3: an identity-scoped path lists and deletes this key's records for the
     held Space when the key has left the roster. `run` refuses every other step, as now.
3. **The admission/removal rule (BEAM and TypeScript in one PR).** `Treehouse.Space.command_conflicts/3`,
   the TypeScript twin, the effective-removals helper in both runtimes, the review's counting, the
   session-status and refusal mappings, Sim vectors, the property and parity tests, tracked `dist`,
   and updates to [docs/threat_model_current.md](../docs/threat_model_current.md) (row G3) and
   `docs/treehouse-mobile/03-application-layer.md`. Gate: `~/.asdf/shims/mix verify`,
   `MIX_ENV=test ~/.asdf/shims/mix compile --warnings-as-errors`, lattice-client conformance,
   desktop shell, mobile core. Waits for D-1048 and D-1052. Needs a second review, as the row says.
   Deploy per "Rollout of slice 3".
   - **3b.** The member continuity composition. Same gates.
4. **Grants that outlived a removal (mobile, after D-1050).** The People line and its Revoke action.
   Gate: mobile core, with a test where a grant with a different parent survives a removal and is
   revoked from People, and a test where a readmission's grant is not offered for revocation.

## (f) Operator questions

All five were approved as recommended on 2026-12-31.

- **D-1048 (approved 2026-12-31 as recommended). Adopt "an effective removal beats an admission it did not see, unless the admission's
  invitation saw the removal" as a judge rule?** It changes verdicts on existing logs that hold the
  pattern: the admission becomes quarantined, and the person shows as removed. It also settles that a
  removal is durable intent, bounded by "the key was a member in the removal's own view", including
  a removal whose only support is an admission that itself loses. The alternative is to keep the
  judge as it is and enforce D-1045 only at authoring time. That leaves the concurrent and stale
  cases open to any other client. *Recommended: adopt.*
- **D-1049 (approved 2026-12-31 as recommended). What does an admin whose key leaves the roster see of their saved ceremonies (A3)?**
  *Recommended:* records whose `admin` is this key and whose `space` is the held Space stay listed
  with Cancel only. Nothing is signed, and the other steps refuse `not_open`.
- **D-1050 (approved 2026-12-31 as recommended). How is a Thread grant that outlived a removal handled (R5)?** *Recommended:* People shows
  "can still post in T" with a Revoke action that asks first, limited to grants this key may revoke
  that have no other user's delegation under them (slice 4). An automatic sweep is rejected: it
  could revoke a valid readmission's grants, and the app never signs without a tap.
- **D-1051 (approved 2026-12-31 as recommended). A removal concurrent with a transfer of the admin role away is lost (`stale_holder`,
  ADR 0003).** Should People offer to remove the person again when the held history shows a removal
  that is `stale_holder`? *Recommended: yes, as a later row. This design does not cover it.*
- **D-1052 (approved 2026-12-31 as recommended). Slice 3's rollout window, and the order of 3 and 3b.** Until every reader updates, an
  older build shows a person as a member whom an upgraded one shows as removed. No Treehouse path
  hard-fails, because none passes a carrier authority report. May slice 3 land before 3b? Until 3b
  lands, an attestation resting on a losing admission could stay honored. *Recommended: yes to both.
  Neither app authors attestations today.*

## Second review

Run on 2026-12-31 with `codex exec -m gpt-6.2-sol -c model_reasoning_effort=high`, read-only,
against this file at `b56ca966` (the first draft). The first attempt was refused by the model's
content filter, because the prompt asked it to "break" the design. It was rerun as a correctness
review with the same scope. Verdict: CHANGES, 13 findings (8 P1, 4 P2, 1 P3). All 13 were accepted
and are addressed above. None was rejected.

| # | Sev | Finding (short) | Handling |
|---|-----|-----------------|----------|
| 1 | P1 | B1's updater still lets a stale step overwrite or delete a *replacement* record | Fixed: record generation `gen`, compare-and-set on gen, step and invitation id for every write, deletes and `name` included (mechanism 1) |
| 2 | P1 | `released` keeps evidence but leaves the cross-store race and invitation ownership open; Cancel's row 669 check has the same gap | Fixed: decisions run under `ReplicaStore.exclusive` (mechanism 2); ownership and reconcile rules for a released invitation that is spent later; tests for both, across relaunch |
| 3 | P1 | The batch guard must read the Space and every Thread, run on an empty batch, and include the whole pre-judge; row 805's ended Threads; notify after commit | Fixed in mechanism 3, B3 and B6 |
| 4 | P2 | `offerable` gaps: revoked panel stops polling, `next` stays, Copy/Share use a captured string, `fate`'s inputs unclear; B5 has no ended flag in the audit model | Fixed: the saga reconciles a dead offer itself, `next` resets, Copy/Share re-fetch, `fate`'s inputs named; ended state taken from the judged Thread projection |
| 5 | P2 | Pin B6's review change (skip only `revoked`), A3's identity-scoped delete, A4 binding to the record's invitation | Fixed in B6, slice 2 and slice 2b |
| 6 | P1 | "Only one key on two devices" is false for legacy Spaces (self-transfer path) | Fixed: the claim is scoped to bounded-continuation Spaces; the rule does not depend on authorship; a legacy test is added |
| 7 | P1 | Counting any removal with an admit in its past lets a no-op removal veto a later admission; losing admissions widen it | Fixed: "effective" removal (the key was a member in its own view). The losing-admission case is kept deliberately, justified, and put to the operator in D-1048 |
| 8 | P1 | One seed cannot make continuity act "as if quarantined" (eligibility, index, precedence, parents) | Fixed: specified all four, moved to slice 3b, ordering question D-1052 |
| 9 | P2 | `ancCache` contract; `projectSessionStatus` and the refusal mapping would contradict the convergence table; roster ≠ `members` | Fixed: resolver contract, session-status and `ceremonyRefusal` changes, roster note |
| 10 | P1 | An automatic sweep can revoke a valid readmission's grants; frame vs delegation id; epoch alone guarantees nothing | Fixed: sweep rejected in favour of a People Revoke action with in-guard re-checks (D-1050 changed); table rewritten in delegation-id terms |
| 11 | P2 | Tests miss the real boundaries (batch-entry order, SQLite rollback, live route harness, bounded permutations, D-1045 over surviving tags) | Fixed in (d) |
| 12 | P2 | Slice dependencies; A3 needs D-1049; rollout of changed verdicts and the authority-report divergence | Fixed: stacked slices, slice 2b, "Rollout of slice 3", D-1052 |
| 13 | P3 | Citation and claim corrections (`waitOnRelay` path, `:252-255` is the admit ability, B4 revoked panel already hides Share, test path, `treehouse.ts:457`, descendants of a losing admit) | Fixed in (a), B4, (c) |

After the review, three statements were checked against the code and corrected. No Treehouse caller
passes a carrier authority report, so the rollout has no hard failure. Neither app authors
attestations. The legacy-Space scenario is the review's, and is now credited to it. The B2
reconcile also keeps the released acceptance, so a partial admit can be finished.

These fixes were not reviewed again. Slice 3 gets its own second review, as the row requires.
