# Plan 834: Admin ceremony races, and an admission and a removal made at the same time

Written 2026-12-31 against `origin/main` @ `9e79e004`. Ledger row 834, which depends on rows 636
and 668. The row is marked "design first, second review required". This file is the design. It
contains no code.

## Status

DESIGN. Nothing is built. Slices 1 and 2 need no operator decision. Slice 3 changes a judge rule
and waits for D-1048. Slice 4 waits for D-1050.

## Terms

- The *judge* is the deterministic code every replica runs to decide which signed ops count.
  BEAM (`Treehouse.Space` on top of `Lattice.Authority`) is the reference. The TypeScript twin in
  `clients/lattice-client` must agree with it.
- An op's *past* is the set of its causal ancestors (`deps`, closed transitively). Two ops are
  *concurrent* when neither is in the other's past.
- A *saga* is the admin ceremony state machine in
  `clients/treehouse-mobile/src/session/ceremony/admin_saga.ts`. Its *record* is the saved
  `CeremonyRecord` in the `LocalStore`.
- Below, `mobile/` means `clients/treehouse-mobile/src/`, `client/` means
  `clients/lattice-client/src/`, and `core/` means `apps/lattice_core/lib/`.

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
| A3 | "an admin whose key leaves the roster no longer sees their saved ceremonies" | Not a race. Slice 2, decision D-1049 |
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

Two items from the last local review of PR #401 are not on the list above because the final commit
fixed them. On current `main`, `waitOnRelay` syncs before it decides (`mobile/session/ceremony/admin_saga.ts:513-516`),
and `offer()` no longer awaits between its last check and its return when nothing is dead
(`admin_saga.ts:545-556`). The same holds for two items from the last review of PR #400: Cancel
compares grant ids, not counts (`admin_saga.ts:584-589`), and the saga listens for losing
`admit_member` (`admin_saga.ts:252-255`). None of these is reopened here.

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
- **Saga steps.** Steps of one saga run one at a time (`admin_saga.ts:301-336`). Two sagas can share
  one `LocalStore`, because the demo roles share it, and a new saga waits only for the old saga's
  drain (`ports.after`). Sync merges are not saga steps. They land whenever the replica queue
  reaches them.

So every race below has the same shape. A decision is made from a read. An await follows (custody
signing, the relay, or a queued write). Then a write lands that the decision no longer supports.

### The rule

**Every write that depends on a fact decides against the current value, inside the queued write
that commits it. A decision made earlier is only a hint. When the current value no longer supports
the write, the write is dropped and the step refuses. It never writes a different value instead.**

Two places carry the rule, one per store:

1. **`LocalStore.updateCeremony(id, (current) => next | undefined)`** replaces `saveCeremony` for
   the saga. The updater runs inside the queued write against the committed record. `undefined`
   means "no write". The saga's `write`/`save`/`release` (`admin_saga.ts:267-355`) become updaters.
   `save` keeps its current guards (record exists; realm unchanged), and they now run against the
   committed record, not a cached copy.
2. **`ReplicaStore.appendAuthoredBatch(frames, guard)`** appends frames for several replicas in one
   queued write. On SQLite that is one transaction. `guard(held)` runs inside the write on the held
   frames of every replica involved. If it returns a refusal, nothing is written. `appendAuthored`
   becomes the one-frame case. The batch is atomic across replicas on SQLite, and in memory too,
   because both stores have one queue and one commit point.

What each ceremony record may be, given what the held Space says, is decided by one pure function in
the saga:

3. **`fate(rec, models)`** returns `spent` (an honored admit of `rec.invitationId` is held),
   `dead(reason)` (revoked and not admitted, or the review answers `stale_scope` or
   `member_removed`), `usable`, or `unknown` (the Space does not know the invitation). It replaces
   the scattered `unusable()`, `deadNow()` and `revokedHere()` checks in `waitOnRelay`, `offer`
   and `admit` (`admin_saga.ts:503-516`, `539-555`, `590-597`). It also feeds the view's flags.
   Precedence is fixed: `spent` beats `dead`. That matches the judge, which honors an admit
   concurrent with a revoke (`core/test/treehouse/invitation_test.exs:94`), and the existing
   `deadInvitation` (`admin_saga.ts:358-359`).

The fail-closed reading: a step that loses its race refuses with the reason the current value gives
(`not_open`, `revoked`, `member_removed` and so on), and the screen re-reads the view. No step
infers a fact from the absence of a write.

### The cases

**B1 (A5). A paste and a Cancel from two sagas on one store.**
- *Now:* saga B's `scanAcceptance` reads the record (`admin_saga.ts:563`) while saga A's Cancel
  deletion (`admin_saga.ts:633`) is still queued. B's `save` builds `{...base, step:
  "acceptance_scanned"}` from the stale cached copy (`admin_saga.ts:291-294`). That write queues
  behind the deletion and brings the record back.
- *Reproducer:* one `LocalStore` whose backend `putCeremony` blocks on a test gate; saga A at
  `offer_shown`; A calls `cancel`, then B calls `scanAcceptance` before the gate opens; open the gate.
  Today the record exists at `acceptance_scanned`. It should be absent, and B should refuse
  `not_open`.
- *Rule:* `save` is an `updateCeremony` updater, and a missing current record means no write.

**B2 (R1). A release crosses a sync that brings this invitation's admit.**
- *Now:* `release` (`admin_saga.ts:352-355`) decides from `deadNow` and writes the record back to
  `request_scanned` without its `invitationId`. If a `mergeSync` brings an honored admit of that
  invitation (from the same admin key on another device) during the write, the write still lands.
  The ceremony forgets an invitation that has been used.
- *Reproducer:* admin phone at `invitation_on_relay`; a second phone with the same key adds a Thread
  and admits from its older view; phone one's `offer()` sees `stale_scope` and starts `release`;
  the test blocks `putCeremony`, runs `mergeSync` with the other phone's frames, then opens the gate.
  Today the record is at `request_scanned` with no invitation. It should keep the invitation and
  read as spent.
- *Rule:* the release updater runs `fate` against the replica store's *current* frames inside the
  ceremony write. The `LocalStore` queue and the replica queue are separate, so this alone leaves a
  gap. The release therefore also keeps the dropped id on the record (`released: string[]`, newest
  last). `pastAdmit`/`blocked` (`admin_saga.ts:165-181`) and `fate` read the record's current *and*
  released ids, so an admit that lands after the release still shows the ceremony as spent. Nothing
  durable is lost even when the race is lost. `released` is a new optional field on the stored
  record. An older build ignores it (no format break), and a newer build reading an older record
  sees no field.

**B3 (A6, R3). The admission's frames are checked, then appended one at a time.**
- *Now:* `admitAndGrant` checks `judgeNow` and `admissionNow` on the held frames
  (`enrollment.ts:324-328`), then saves the admit and each grant in turn (`enrollment.ts:329`,
  `199-206`). A `mergeSync` can land between the check and the first append, or between two appends.
  It might bring a removal, a revoke, or a Thread end. A crash between appends leaves the admit
  without some grants. That is the "partly saved" state rows 669 and 670 had to handle.
- *Reproducer:* hold the replica store's queue after the admit frame's write, merge a
  `remove_member` of the recipient, then release. Today the grants are saved after the removal. They
  should not be saved at all, and the step should refuse `member_removed`.
- *Rule:* `admitAndGrant` calls `appendAuthoredBatch([admit, ...grants], guard)`. `guard` is
  `judgeNow` plus `admissionNow` run on the held frames inside the write. One transaction means one
  outcome: all the frames, or none. Partly saved admissions can still come from older builds and
  from a relay that acknowledges only some frames, so `partlyAdmitted` and `admitStuck` stay as they
  are.

**B4 (R2, R4). A revoke or removal arrives while the offer step is saved, or while the offer is on
screen.**
- *Now:* in `offer()`, `unusable()` returns `revoked` before `deadNow` runs (`admin_saga.ts:539-544`,
  `550-552`). The record stays at `offer_shown`. The revoked panel (`mobile/ui/invite_view.ts:130`)
  offers only Cancel. On screen, `invite.tsx` keeps the offer text keyed by saga and invitation id
  (`mobile/app/invite.tsx:41-52`). A removal or a Thread added after the offer is fetched changes
  neither key. `pollOf` (`invite_view.ts:100-103`) stops polling once an offer is held. So Copy and
  Share keep handing out a dead offer until the screen is reopened.
- *Reproducer (R4):* record at `invitation_on_relay`; block `putCeremony` during the
  `offer_shown` save; merge a `revoke_invitation`; open the gate. Today the record stays at
  `offer_shown` with `revoked`. It should return to `request_scanned`, keep the id in `released`, and
  refuse `revoked`.
- *Reproducer (R2):* render the route with an offer held; merge a `remove_member` of the recipient.
  Today Share is enabled and shows the old text. It should drop the text and show the released state.
- *Rule:* `offer()` asks `fate` once before and once after its save. `dead` releases whatever the
  reason. The view gets one flag, `offerable: boolean`, which is `fate(rec) === "usable"` at
  `invitation_on_relay` or later. `invite.tsx` shows a held offer only while `offerable` is true.
  `pollOf` resumes polling when it turns false, so the released record is seen without a reopen.

**B5 (A1). The "tap Admit again" line outlives the last missing Thread.**
- *Now:* `refusalOf` hides `admission_incomplete` once `partlyAdmitted` stops holding
  (`admin_saga.ts:196-200`). Ending a Thread (row 805) changes neither the Space's Thread refs nor
  the grant states the saga subscribes to (`admin_saga.ts:236-249`). So nothing republishes until
  some unrelated change.
- *Reproducer:* a partly saved admission missing a grant only in Thread T; Cancel refused
  `admission_incomplete`; merge T's end. Today `state()` still shows the refusal. It should be null.
- *Rule:* the grants subscription's selector also emits each held Thread's ended flag. Ending a
  Thread then republishes the view.

**B6 (A2). A revoke lands just after an admit.**
- *Now:* `revokeInvitation` refuses `already_admitted` early (`mobile/session/commands/revoke_invitation.ts:34`).
  The pipeline runs `refuseEarly` only on the frames read before signing (`pipeline.ts:115`). After
  signing it pre-judges on the frames held then (`pipeline.ts:145-151`). The judge honors a
  `revoke_invitation` whose target was admitted, so that check passes. An admit merged while custody
  signed is then followed by a revoke. The joiner's review checks `revoked` before `admitted`
  (`client/treehouse_enrollment.ts:342` before `:346-349`), so a person who was admitted is told
  their invitation was revoked.
- *Reproducer:* custody `sign` blocks on a gate; start Revoke; merge an honored admit of the same
  invitation; open the gate. Today the revoke is saved. It should be refused `already_admitted`, with
  nothing saved.
- *Rule:* the pipeline runs `refuseEarly` again inside `appendAuthoredBatch`'s guard, on the held
  frames. Two devices can still revoke and admit truly concurrently. The judge honors both, as it
  should (`invitation_test.exs:94`), so the review must agree with the judge: the review checks for
  an honored admit first, and `revoked` applies only to an invitation not admitted. This is a
  `client/` change, so it reaches the desktop shell too.
- *Rejected:* a judge rule that quarantines a revoke whose target's admit is in its past. It would
  close only the sequential case, and the app-side guard already closes that on one device. Keeping
  the judge change in this row to the one rule in (c) is worth more.

## (c) An admission and a removal made at the same time on two phones

### Who can make the two ops concurrently

`admit_member` and `remove_member` both write `admin_actions`, which is `authority: :admin`
(`core/treehouse/space.ex:54-61`, `88-97`). Under ADR 0003, two admin ops by *different* keys are
never both honored and concurrent. The later holder's ops have the transfer in their past. The
earlier holder's ops either precede the transfer, and so are in the later holder's past, or are
concurrent with it, and so are `stale_holder`. Concurrent honored admin ops therefore come from
**one admin key used on two devices**, which is the "another admin phone" of the reviews (the phone
and the desktop shell, or two phones), or from Sim tests that author twice from one state (as
`invitation_test.exs:94` does).

A removal concurrent with a transfer of the admin role away from its author is already
`stale_holder` (ADR 0003). This design does not change that case. It is listed under "Limits".

### Today's behaviour

- `members` is an add-wins OR-set (`space.ex:54`; `client/crdt/reducers.ts:31`). A removal removes
  only the add tags in its past.
- The judge checks an `admit_member` against its own past only: the target invitation, the
  recipient, the level, the scope, no revoke in its past, and the acceptance signature
  (`space.ex:720-736`; `client/treehouse.ts:445-451`). It never looks at removals. There is no
  `member_removed` check in `core/`.
- D-1045 is enforced only at authoring time, in TypeScript. `reviewTreehouseInvitation` refuses
  `member_removed` (`client/treehouse_enrollment.ts:349-353`), and `authorTreehouseAdmitAndGrant`
  throws `grant_revoked` when `removalUnseen` (`treehouse_enrollment.ts:487-488`). A phone that has not yet pulled the removal passes both.
- Posting is judged per Thread, from grants. A Thread replica never reads the Space. A removal
  revokes the member's live grants that the remover holds (`mobile/session/commands/remove_member.ts`,
  header comment) and then signs `remove_member`.

So when device 1 signs removal R of X while device 2, which has not seen R, signs admission A2 of X,
every replica that holds both converges, by construction, to X **in** `members`. Whether X can post
depends on the Thread grants (table below). The judge breaks D-1045 in this case. It also breaks it
in the sequential stale case: an admin who has pulled R can still author an admit from an invitation
issued before R, using another client or a build without the authoring check, and the judge honors
it.

### The rule

**A removal wins over any admission of the same key that it did not see, unless the admission's
invitation saw the removal.** Formally, for an individually honored `admit_member` A of recipient X
citing invitation I:

> A loses with reason `application_admission_removed` iff there is a *counted* removal R of X with
> `A ∉ past(R)` and `R ∉ past(I)`.
>
> R is *counted* iff it is an individually honored `remove_member` of X whose past holds an
> individually honored `admit_member` of X. This is the same "had an admission to remove" test as
> `readmission()` in `client/treehouse_enrollment.ts:421-449`.

The cases this covers:

| Relation | Today | With the rule |
|----------|-------|---------------|
| A in past(R): an ordinary removal of that admission | removed | removed (no conflict) |
| R in past(I): a readmission per D-1045 | member | member (no conflict) |
| A and R concurrent | member (add wins) | **A loses**, so X is not a member |
| R in past(A), R not in past(I): a stale invitation used after the removal | member | **A loses** |

**Where it lives.** In `Treehouse.Space.command_conflicts/3` (`space.ex:660-661`), which today
delegates entirely to `Treehouse.MemberContinuity.command_conflicts/3`. Its TypeScript twin is
`commandConflicts` for `Treehouse.Space` (`client/policy.ts:92`). Nothing changes in
`Lattice.Authority`, `Lattice.Replica` or the Township code (rule 10). The conflict phase gets
`ancestors`. The TypeScript side must pass `ancCache` through as well, since today it passes only
`byId` and `verdicts`.

**How it composes with member continuity.** Space's callback runs two passes in a fixed order:

1. Admission conflicts, on the individual verdicts.
2. `MemberContinuity` conflicts, on the individual verdicts with step 1's losers applied, so an
   `attest_member_key_v1` that cites a losing admission (`old_admission` or a voucher's `admission`,
   `core/treehouse/member_continuity.ex:181-182`) is judged as if that admission were quarantined.
   Today continuity's causal check (`member_continuity.ex:203-207`) uses individual verdicts and would
   still honor it, so step 2 adds one seed: an attest citing a step 1 loser loses with
   `application_continuity_quarantined_admission`.

The result is the union. The op kinds don't overlap, so no op gets two reasons. `Authority` already
filters out any loser that was not individually honored.

**Counting a removal uses individual verdicts, not final ones.** This keeps the rule to one pass
with no fixpoint. The review (`reviewTreehouseInvitation`) must count removals the same way. It
reads final verdicts, so it treats an admit as individually honored when it is honored *or* its
final reason is `application_admission_removed`. That reason is only ever given to an individually
honored op, so no new API is needed. BEAM and TypeScript each get one helper for "counted removals
of X", used by the judge and by the review.

**What else changes once A loses.** Quarantined ops stay in the log and leave the reduction. So the
`members` add and the `membership_events` append of A disappear from state on every replica. No
Space op of X's depends on A, because members cannot author Space ops. Thread ops X authored are
judged by their Thread's grants, which the rule does not touch. The table shows what follows.

### What each replica converges to

Verdicts are recomputed from the whole log on every read (plan 158). So once a replica holds both
ops, the delivery order does not matter. The states that matter are the intermediate ones, which a
phone shows while it holds only one op.

| A replica holds | X in `members` | Admin saga on that replica | X's phone, if it holds this |
|-----------------|----------------|----------------------------|-----------------------------|
| R only | no | an unused invitation for X reviews `member_removed`; `fate` gives `dead` and the ceremony is released (D-1045) | removed; "Join again" (row 636) |
| A2 only | yes (provisional) | the ceremony goes on to `admission_saved` | member; a rejoin record ends (D-1047 exception) |
| both, any order | **no**: A2 is `application_admission_removed` | `blocked` gives `removed` (record past the admit) or `fate` gives `dead` (at `acceptance_scanned`) | removed again; "Join again" reappears |

The relay is a carrier and holds no verdicts, so the relay's delivery order adds no further cases.
A BEAM peer reaches the same verdict as a phone (slice 3's parity test).

### The Thread side, by grant identity

The rule settles the Space. Whether X can post is a separate question, settled per Thread by the
grants:

| Case | Device 2 authors | Thread state once both are held | X can post? |
|------|------------------|---------------------------------|-------------|
| Spare invitation I2 issued before R; device 2 still sees grant G1 live | A2 only. `authorTreehouseAdmitAndGrant` skips a usable member grant | G1 revoked by R's sweep | no |
| Both devices admit I1. Device 1 then removes; device 2 never saw device 1's admit | A2 plus grant G2. Same key, same parent delegation, same terms, so the same delegation id as G1 (`treehouse_enrollment.ts:499-500`: "Re-authoring the same grant yields the same delegation id") | revoked under that id | no |
| Readmission I3 (issued after an earlier removal R0); epoch-derived grant | A3 plus G3. The epoch comes from I3's id, so both devices produce one id (`treehouse_enrollment.ts:450-456`) | revoked if R revoked G3 | no |
| Device 2's grant has a different parent (the admin key holds several unleased delegations in T and the two devices pick different ones; the parent is the first match in held order, `treehouse_enrollment.ts:510-511`, and the code notes "Two parents can give one readmission two grants") | A2 plus G2′ with a new id | **G2′ live**: R's sweep never saw it | **yes** (R5) |

The last row is R5: "a Thread grant that was never revoked still counts for posting". The judge
rule cannot close it, because a Thread never reads the Space. The fix is a follow-through on
admin phones (slice 4, D-1050): after each sync, an admin phone that holds a counted removal of X,
and can revoke a live member grant of X in a held Thread (it issued that grant or roots the
replica, as `remove_member.ts` requires), signs that revocation. Posts X made under G2′ before the
revocation follow the existing revoke rule. This design does not change that rule.

### Asymmetry with a concurrent revoke

A concurrent `revoke_invitation` does **not** beat an admission
(`invitation_test.exs:94`, "concurrent revocation does not rewrite admission's causal verdict"),
and this design keeps that. A revoke is about an invitation: "don't use this one". An honored admit
means it has already been used, and the admin can still remove the member. A removal is about the
member: D-1045 says an invitation that did not see it "must not undo" it. Failing closed here costs
at worst one more invitation. Failing open lets a removed person back in. B6 makes the review agree
with the judge for the revoke case.

### Limits (not changed here)

- A removal concurrent with a transfer of the admin role away from its author is `stale_holder`
  under ADR 0003. X then stays in `members`, while the Thread revocations, which are delegation
  revokes and not admin ops, still count. X is a member who cannot post. People and Threads show
  that today. See question D-1051.
- A losing admission's ceremony on the device that authored it shows `removed`. The admin has to
  issue a new invitation (D-1045) to bring X back.

## (d) Test plan

Test names are the `test("…")` / `test "…"` strings. Every new test must be seen failing without
its fix. The PR must say so.

### Mobile core (`clients/treehouse-mobile/test/core/`, `npm run test:core`)

New `ceremony_races.test.mts`, using a `LocalStore` backend and a replica store whose writes block
on test gates:
- "a paste queued behind another saga's Cancel does not bring the record back" (B1)
- "a release that crosses a merged admit of the same invitation leaves the ceremony spent" (B2)
- "a released invitation admitted later still shows its ceremony as spent after a relaunch" (B2, `released`)
- "an admission is saved whole or not at all when a removal merges during the save" (B3)
- "a crash inside the admission batch leaves no admit without its grants" (B3, the SQLite fake rolls back)
- "a revoke merged while offer_shown is saved releases the ceremony to Create" (B4, R4)
- "ending the last Thread missing a grant clears the tap-Admit-again line" (B5)

Extend existing files:
- `invite_screen.test.mts`: "a held offer is dropped and polling resumes once the recipient is removed" (B4, R2); "a held offer is dropped when a Thread is added" (B4)
- `enrollment_commands.test.mts`: "a revoke whose invitation is admitted while custody signs is refused and nothing is saved" (B6)
- `admin_scope.test.mts`: the A3 and A4 cases in slice 2 ("a saved ceremony stays listed with Cancel after its admin key leaves the roster", "a pasted acceptance with a bad signature does not replace the saved one")
- `rejoin.test.mts`: "a rejoin that ended on a losing admission offers Join again once the removal arrives" (c, the D-1047 interplay)

### lattice-client (`clients/lattice-client`, its `npm test` scripts and `npm run conformance`)

- Review: "an admitted invitation with a concurrent revoke reviews as admitted" (B6); "an invitation whose admit lost to a removal reviews member_removed" (c)
- Conformance: new Sim-generated vectors from `mix lattice.export_vectors` for the four rows of the rule table and the continuity seed. Never written by hand.

### BEAM (`apps/lattice_core/test/treehouse/`, `~/.asdf/shims/mix test`)

`invitation_test.exs`:
- "an admission concurrent with a removal of the same key loses in every delivery order"
- "an invitation issued before a removal cannot admit after it"
- "an invitation issued after the removal readmits"
- "a removal of an admission it saw is an ordinary removal"
- "a removal with no admission in its past does not count"
- "concurrent revocation does not rewrite admission's causal verdict" stays unchanged, as the asymmetry's guard

`member_continuity_test.exs` (or the existing continuity file):
- "an attestation citing an admission that lost to a removal loses"

New `admission_removal_property_test.exs` (StreamData):
- "property: verdicts and members are the same under every delivery order". It generates
  histories from one admin key on two devices: issue, admit, remove, readmit, with random causal
  views. It delivers them in every order and asserts equal quarantine reasons and `members`.
- "property: no member is admitted by an invitation that did not see a counted removal of them".
  This is D-1045 as an invariant over the generated histories.

New `admission_removal_parity_test.exs`, modelled on `lifecycle_quarantine_parity_test.exs`:
- "TypeScript judge agrees with BEAM on admission and removal histories". It writes the generated
  histories to a file, runs the TypeScript peer under Node, and compares verdict, reason and
  `members` per op. This is the differential test.

Plan 767's nightly differential generator ([767-differential-judge-check.md](767-differential-judge-check.md))
should add `remove_member`/`admit_member` interleavings to its generator. That is noted for row 771,
not built here.

### Desktop shell

`clients/treehouse-tauri-shell` uses the same review helper. Run its typecheck and tests after
slices 2 and 3.

## (e) PR slicing, in order

1. **Saving under races (mobile only, no format change beyond one optional field).**
   `LocalStore.updateCeremony`, `ReplicaStore.appendAuthoredBatch` (memory and SQLite), `fate`,
   `released`, `offerable`, the Thread-ended selector, and the pipeline's late `refuseEarly`.
   Closes B1 to B6 except the review half of B6. Updates `docs/treehouse-mobile/03-application-layer.md`
   ("One owner, one lease" neighbourhood) and `PROGRESS.md`. Gate: mobile typecheck, core suite,
   progress check.
2. **Review agrees with the judge, plus the two non-race items (lattice-client and mobile).**
   The review checks an honored admit before `revoked` (B6). The saga verifies a pasted acceptance's
   signature against the held invitation before replacing a saved one (A4); lattice-client already
   verifies it in `authorTreehouseAdmitAndGrant`, so the check is exported, not re-implemented. A3
   as D-1049 decides. Rebuilds tracked `dist`. Gate: lattice-client tests and conformance, desktop
   shell typecheck and tests, mobile core.
3. **The admission/removal rule (BEAM, then TypeScript, in one PR).** `Treehouse.Space.command_conflicts/3`
   with the two-pass composition, the TypeScript twin, the shared counted-removals helper in both
   runtimes, the review's counting, Sim vectors, the property and parity tests, tracked `dist`, and
   updates to [docs/threat_model_current.md](../docs/threat_model_current.md) (row G3) and
   `docs/treehouse-mobile/03-application-layer.md`. Gate: `~/.asdf/shims/mix verify`,
   `MIX_ENV=test mix compile --warnings-as-errors`, lattice-client conformance, desktop shell, mobile
   core. Waits for D-1048. Needs a second review, as the row says.
4. **Removal follow-through for unseen grants (mobile).** It waits for D-1050. Gate: mobile core,
   with a test where a grant with a different parent survives a removal and is then revoked by the
   sweep.

Slices 1 and 2 can be reviewed in parallel. Slice 3 rebases on slice 2, because both touch
`treehouse_enrollment.ts`.

## (f) Open questions for the operator

- **D-1048. Adopt "removal beats an admission it did not see" as a judge rule?** It changes
  verdicts on existing logs that hold the pattern: the admission becomes quarantined, and the person
  shows as removed. The alternative is to keep the judge as it is and enforce D-1045 only at
  authoring time. That leaves the concurrent case and the stale case open to another client.
  *Recommended: adopt.*
- **D-1049. What does an admin whose key leaves the roster see of their saved ceremonies (A3)?**
  *Recommended:* records whose `admin` is this key and whose `space` is the held Space stay listed
  with Cancel only. Nothing is signed, and the other steps refuse `not_open`.
- **D-1050. Should admin phones revoke, after each sync, a live member grant of a key that a counted
  removal names (R5, slice 4)?** That means signing without a tap, on behalf of a removal already
  made. *Recommended: yes, limited to grants this key may revoke, with each revocation listed in the
  audit view.* The alternative is to show "can still post in T" on People with a Revoke button.
- **D-1051. A removal concurrent with a transfer of the admin role away is lost (`stale_holder`,
  ADR 0003).** Should People offer to remove the person again when the held history shows a removal
  that is `stale_holder`? *Recommended: yes, as a later row. This design does not cover it.*

## Second review

Run on 2026-12-31 with Codex `gpt-6.2-sol`, high effort, as an adversarial review of this file
against the code at `9e79e004`. Findings and how each was handled are listed below.

_(filled in after the review)_
