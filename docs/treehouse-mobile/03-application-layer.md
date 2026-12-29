# 3. Application layer

The UI talks to one object, a `TreehouseSession`, and nothing else. A session is one device
identity in one Group. It exposes **read models** to subscribe to and **commands** that return
typed outcomes. Everything below it is reached through ports.

## Layers

```
screens / components          React Native. No lattice-client imports.
        │  subscribe(readModel)      │  await command()
        ▼                            ▼
TreehouseSession              pure TypeScript, runs under Node in tests
   ├─ projections             held ops + link state + local facts  ->  read models
   ├─ commands                check ability -> author -> save -> nudge sync
   └─ ceremony                invite / join saga
        │
        ▼ ports
KeyCustody · ReplicaStore · LocalStore · RelayLink · Clock · Handoff
        │
        ▼ adapters
expo-secure-store · expo-sqlite · shell-kit feed · camera / share sheet   (memory fakes in tests)
```

Dependency rule: each layer imports only the one below it. Adapters are the only files that
import Expo or React Native modules, so the session and everything above the ports runs in
plain Node. That is what makes the Core evidence tier cheap.

## Ports

| Port | Purpose | Methods (shape, not final names) |
|---|---|---|
| `KeyCustody` | hold the device key and per-Thread root keys | `status()`, `publicKey()`, `create()`, `sign(bytes)`, `createThreadKey(nonce)`, `threadPublicKey(nonce)`, `signThread(nonce, bytes)` |
| `ReplicaStore` | held frames per replica | `open()`, `appendAuthored(replica, frame)`, `mergeSync(replica, frames, ackedIds)`, `profile(replica)`, `replicas()`, `firstSeenMs(replica, id)` |
| `LocalStore` | device-local facts | petnames, drafts, read markers, ceremonies, routes, settings |
| `RelayLink` | sync and availability | thin wrapper over shell-kit `createFeedController`, `syncRoutes`; since row 625 also `withRoute(replica, run)`, one bounded connection offering `advertise` and `relay` only |
| `Clock` | local time | `now()`; used for first-seen times only |
| `Handoff` | move artifacts between phones | `showQr(text)`, `scan()`, `share(text)`, `incomingLinks()` |

`ReplicaStore` and `LocalStore` are separate on purpose (see the three kinds of facts in
[02](02-domain-and-contexts.md)). `ReplicaStore.mergeSync` is the only path by which pulled
frames enter, and it is called only by shell-kit after verification.

## Read models

All read models are plain immutable objects. They are recomputed once per change of their
inputs and cached, never per render. The session exposes `subscribe(selector, listener)` so a
screen re-renders only when its slice changes (in React: `useSyncExternalStore`).

| Read model | Fields | Inputs |
|---|---|---|
| `SessionStatus` | `phase`: `no_key` \| `key_only` \| `joining` \| `member` \| `removed` \| `identity_mismatch` \| `history_invalid` | custody, store, Space view |
| `GroupSummary` | name, member count, my role, thread slots used and total, initialization | Space ops |
| `LinkStatus` | overall state, per-route state, total waiting to send, last successful sync (local time) | feed state |
| `ThreadList` | per thread: title, archived, last message preview and author (with the author's petname, M1b.1), unread count, waiting count, link state, route-not-connected mark (M1b.1) | Space + Thread ops, read markers, petnames, feed state |
| `ThreadTimeline` | ordered `MessageView[]`, archived flag, unread count, `unmarked` ids to mark as shown (M1b.4), thread health (ops, bytes, counted messages, and the rollover limits `ROLLOVER_OPS` 4,000 and `ROLLOVER_BYTES` 8 MiB, M1b.6) | Thread ops, store, feed state, local facts |
| `Drafts` (M1b.2) | per held thread with a saved draft: its `Draft` (text, optional edit target) | LocalStore drafts |
| `MessageView` | id, lineage ref, author contact, text, edited flag, removed (`by_author` \| `by_moderator` \| none), mine, `delivery`, `standing`, first-seen time, arrived-late flag | all three kinds |
| `Roster` | per member: contact, role, is-root, relay access state if known, removal pending | Space ops, contacts |
| `Abilities` | per command: `{allowed: true}` or `{allowed: false, reason}` | judge, custody |
| `InvitationDesk` | outstanding invitations, ceremonies in progress and their step | Space ops, ceremonies |
| `AuditView` | per replica: op count, quarantined ops with reasons, grants and their state, frontier, relay generation, matches-relay | everything, unfiltered |

### Message state: two axes

`delivery` comes from the relay link and applies only to my own messages:

| `delivery` | Derived from | Label |
|---|---|---|
| `saved` | in outbox, not acked, link not live | Saved on this phone |
| `sending` | in outbox, not acked, link live | Sending |
| `on_relay` | acked | On relay |
| `relay_refused` | id in the route's `refused` list | Relay did not accept |
| `stopped` | route `submitStopped` is `unavailable` or `read_only` | Relay is not accepting messages |

`standing` comes from the local judge and applies to every message:

| `standing` | Meaning | Shown |
|---|---|---|
| `honored` | counts in the Group | normal bubble |
| `not_counted` | quarantined (reason from the judge or one of the six application denials) | only mine, greyed, with the reason; other people's appear in Verify only |

`relay_refused` is not durable: shell-kit reports it for the last sync only and clears it on
restart, after which the message shows as `saved` again. If durable refusal matters for the UI,
that is a shell-kit change (open decision O-6). There is no state for "delivered to a person".

### Connection state

Per route, shell-kit gives `idle`, `connecting`, `live`, `reconnecting`, `refused`. The Group
pill reduces them, with the Space route as the anchor:

| Pill | When |
|---|---|
| **Live** | every route `live` |
| **Connecting** | any route `connecting`, none failed |
| **Reconnecting** | any route `reconnecting` |
| **Partly connected** | Space `live`, some Thread route not |
| **Relay refused this phone** | Space route `refused` (wrong relay key or no relay access) |
| **Offline** | the person turned sync off, or the app has no network |

The rows overlap (Space live with a Thread reconnecting, for example), so the pill takes the first
match in this order (M1a.4): Offline (sync off, nothing configured, or every route idle), Relay
refused this phone, Reconnecting, Live, Partly connected, Connecting.

`· N waiting` is appended whenever the outbox has unacked ids. `matchesRelay` means "this
phone holds what the relay advertises". It never means every member has it. Since the M1 closing
round the AuditView also carries `comparisonCurrent`: a retained match is shown as "changed since
the last comparison" while the route is not live or this phone has ops waiting (shell-kit keeps the
last result across a failed sync); a non-match is always shown as such.

### Order, time and unread

- Timeline order is the reducer's canonical order. The app never re-sorts.
- A message that this phone first held after the person last viewed the thread, but that sorts
  above the last message they saw, gets `arrivedLate`. The timeline shows a small "arrived
  later" mark and the thread counts it as unread.
- `LocalStore` keeps read ids, not a viewed time, so M1a.4 decides `arrivedLate` by position: an
  unread message that sorts above some message in the read set.
- Unread is "ids in the timeline not in the read marker". It is not a position. My own messages,
  removed placeholders and not-counted posts are never unread.
- A removed message keeps its place as a placeholder with no text. My own not-counted posts follow
  the counted timeline in the judge's canonical order (M1a.4).
- First-seen time is owned by `ReplicaStore` (`firstSeenMs(replica, id)`), written in the same
  transaction that first retains (or authors) a frame; `LocalStore` does not hold it.
  It labels day separators and message details. It is device-local and absent after a
  reinstall, in which case no time is shown.
- Unread counts move only while the app is in the foreground. Notifications and background
  delivery are beta exclusions.

## Commands

Every command follows one pipeline and returns `{ok: true, ...}` or `{ok: false, reason}`.
Nothing throws for an expected refusal.

```
1. ability check      same snapshot the button used
2. author             lattice-client helper: pick grant, deps = frontier, sign
3. pre-judge          reduce log + candidate; refuse if it would be quarantined
4. save               ReplicaStore.appendAuthored (frame + outbox, one transaction)
5. publish            read models update (message appears as saved / sending)
6. nudge              RelayLink.syncNow() if online; never awaited by the UI
```

| Command | Product | Upstream call | Needs |
|---|---|---|---|
| `postMessage(thread, text)` | Thread | `authorTreehouseCommand` `post` | member grant |
| `editMessage(ref, text)` | Thread | `author_edit` | author of the root post |
| `deleteMessage(ref)` | Thread | `author_tombstone` | author of the root post |
| `removeMessage(ref)` | Thread | `moderator_tombstone` | moderator holder |
| `archiveThread(thread)` | Thread | `archive_thread` | moderator holder |
| `createThread(title)` | Space + new Thread | `prepareTreehouseBoundedThreadCreation` | live root grant on the Space (the Tauri shell requires the root holder, not just any admin); a new Thread key; relay provisioning (gap) |
| `beginInvitation(joinRequest)` | Space | `authorTreehouseIssueInvitation` | admin; relay access for the joiner (gap) |
| `revokeInvitation(id)` | Space | `revoke_invitation` | admin |
| `admit(acceptance)` | Space + Threads | `authorTreehouseAdmitAndGrant` with `threadSigners` | `admit_member` grant; for each bounded Thread in scope, a live, unleased grant of this key there covering the member ops (else `thread_key_unavailable`) |
| `removeMember(key)` | Space + Threads | `authorTreehouseGrantRevocation` once per live grant of the member (held Threads first, the Space last), then `remove_member` | admin holder; each grant revocable by this key (its issuer or the replica's root); relay admission removal (gap) |
| `changeModerator(key)` | Space and every held Thread | `authorTreehouseRoleTransfer`, once per replica (Threads first, the Space last) | current moderator holder of each replica it still has to move |
| `transferAdmin(key)` | Space | `authorTreehouseRoleTransfer` | admin holder |
| `createGroup(name)` | new Space | `prepareTreehouseBoundedSpaceCreation` | relay provisioning (gap) |
| `setPetname`, `saveDraft`, `markRead` | local | none | nothing; local only, no op |
| `goOnline`, `goOffline`, `syncNow` | link | shell-kit | |

Refusal reasons are a closed union per command. They include the judge's quarantine reasons,
the six pinned application denials (`missing or not-causal target`, `quarantined target`,
`wrong target kind or thread`, `wrong author`, `already tombstoned`, `archived thread`), and
app-level reasons (`identity_unavailable`, `no_capability`, `empty_text`, `text_too_long`,
`malformed_text` (a lone UTF-16 surrogate, which lattice-client will not sign), `thread_slots_full`,
`storage_failed`). Each reason has exactly one line of copy in the
strings table; a missing mapping fails typecheck.

Decisions recorded for M1a.5:

- Thread commands take the Thread first, as `postMessage` does: `editMessage(thread, ref, text)`,
  `deleteMessage(thread, ref)`, `removeMessage(thread, ref)`, where `ref` is the timeline's
  `MessageLineage` (`{root, latest}`). Only `ref.root` is trusted. The target is the latest
  edit in the lineage as the held timeline shows it, so a stale `ref.latest` cannot fork the
  lineage. A root the timeline does not show is passed to the judge unchanged, and the judge
  names the denial.
- There is no app-side archive or target check before signing for these commands. The
  pre-judge returns the judge's reason. A moderator remove still counts after an archive.
- Local commands refuse `storage_failed`, or `not_open` before the session opens. Link
  commands add `history_invalid` (held history that failed its check never goes online) and
  `link_failed` (the link threw, as opposed to a route state). `syncNow` while sync is off
  dials nothing and returns the idle state. While sync is on it starts the feed first, as
  foreground does, so a start that failed (the relay was unreachable) is retried by Sync now.
- The archived banner says "Archived. No new messages." because 01 never uses "read", so 04's
  "Read only." is not used.

Decisions recorded in the M1a.4-M1a.5 review fix round:

- `Ability` holds no app list of which commands an archive blocks. After the delegation match and
  the holder check, abilities ask lattice-client's `treehouseCommandOpStatus` about a probe op of
  the command by this key, targeting a probe post of this key's own, and report only
  `application_archived_thread`. The delegation match (audience, ops, roles over
  `liveTreehouseDelegations`) is the filter `memberCapability` applies, as the Tauri shell's
  snapshot composes it; a Core test pins it to `memberCapability` for every key and command at every
  prefix of the four vectors. `postMessage` has no app-side archive check either: the pre-judge
  names "archived thread" after the capability check.
- A message's `delivery` is the least delivered of my ops in its lineage: the root post, the
  winning edit and my deletes (order: relay refused, stopped, saved, sending, on relay). An unsent
  or refused edit or delete of an acknowledged post is not "on relay". `edited` is false on a
  removed placeholder.
- `identity_mismatch` stops signing and transport (02 Invariant 8). With `outbox_other_key`,
  signed commands refuse `identity_mismatch`; with the key missing or locked they refuse
  `identity_unavailable`; `goOnline` and `syncNow` refuse `identity_mismatch` for every reason.
  Custody `unavailable` is `identity_mismatch` (`key_unavailable`) even with nothing held, so a
  locked key is never routed to key creation. The Keychain adapter has no memory fallback (M1
  closing round): a failed read, a stored value that is not a seed, or a write that fails or does
  not read back is `key_unavailable`; a key is created only when the store answers that none exists,
  and an existing entry is never overwritten. A key that the held Space neither admits nor invites,
  with no outbox of another key, stays `key_only`: the outbox keeps every authored id, so a key
  change on a phone that ever authored shows as `outbox_other_key`.
- `removed` and `joining` (M1 closing round): a key with an honored, unrevoked invitation that sorts
  after its last honored `remove_member` in the judge's canonical order is `joining`; otherwise an
  honored removal makes it `removed`. In `removed` every Ability is refused and signed commands
  refuse before signing (`removed` since row 638; `no_capability` before), even while a Thread grant whose revocation has not arrived
  is still live; the Thread screen shows the removal line instead of the composer.
- `LocalStore` is a required session port. A caller with no persistent store passes an explicitly
  in-memory one (the M0 screen does until M1a.7).
- `lastSyncMs` is stamped when every route is live and has compared with the relay, and either a
  route's relay result moved or a `syncNow` just completed.
- `GroupSummary.threadSlots.total` is the contract's 12 Threads per Space; `inviteScopeCap`
  reports `TREEHOUSE_LITE_THREAD_CAP` (3) separately. A Thread with no frames yet is not a Roster
  moderator mismatch.

Moderator authority is held per replica: the Space and each Thread have their own holder. The
UI presents one Group moderator, so `changeModerator` writes one transfer per replica and
`Roster` reports a mismatch if they diverge.

Multi-op commands (`createGroup`, `createThread`, `admit`) are sagas: each saves an intent before the first
signature and is resumable. Upstream already supports retry for creation (the same root and signed command are
reused) and for admit (parts already present are skipped). `removeMember` and `changeModerator` (row 638) save no
intent: they are retry-safe by order instead. Every check is made before the first signature, every frame is
pre-judged against the held frames plus the earlier frames of its replica, and the frames are saved in order
(`saveInOrder`). A retry re-derives what is left from the judged state: a revoked grant is no longer live, a
removal already counted after the last re-invite is not signed again, and a replica the recipient already
moderates is skipped. So a crash between two saves leaves a prefix that the next call completes.

Decisions recorded for M2.5 (row 638):

- `removeMember(key)` refuses before any signature: `no_space`; `self`; `not_a_member` (not in the roster and
  never removed by this key); `is_root` (the Space root); `holds_role` (admin or moderator in the Space or any
  held Thread: hand it on first); `not_holder` or `no_capability` from the Ability; `grant_not_revocable` (a live
  grant of theirs that this key neither issued nor roots: the judge honors a revocation only from the issuer or
  the replica root, so a transferred admin cannot revoke grants it did not issue); `grant_has_dependents` (a live
  grant of theirs is the parent of another key's live grant, for example after they handed a role on; the judge's
  revocation reaches the whole chain, so it would take that key's grant too); `thread_not_available` (a Thread the
  Space references is not held with frames: a grant of theirs there could not be seen, so it would survive). The
  target checks are one pure function, `planRemoval`, which the Roster also runs (`removeRefusal`) so the Person
  screen offers Remove only where it would pass. After signing, the plan is made again on the frames held then,
  in the same synchronous stretch as the pre-judge: a refusal stands (`grant_has_dependents` for a child grant
  merged meanwhile), and a changed plan (a new grant of theirs) is signed again, up to three rounds, then
  `history_changed` with nothing saved. The saves await, so a grant of theirs can also merge between them (review
  round 2): after the last save the plan is made once more (this key's own `remove_member` keeps them plannable)
  and anything it finds is signed and saved in another round, so success means no grant of theirs held on this
  phone is left live; `removal_incomplete` when part was saved and the rest could not be finished (the Person
  screen offers nothing for a pending removal, so finishing it is a follow-up). A grant that merges after the outcome is a later concurrent change. The target checks now run before the Ability, so a key that is not the
  admin holder can be told a target reason (`grant_not_revocable`, say) before `not_holder`; nothing is signed
  either way.
- A revocation is retroactive: every op citing the revoked chain that is not in the revocation's causal past is
  not counted, including posts of theirs already on the relay that this phone had not pulled. It is not a key ban:
  an invitation issued after every removal of that key (each in its causal past) admits them again, with a grant per
  Thread whose `expires_epoch` is derived from the invitation id, so its id is new. An unused invitation that
  has not seen every removal refuses `member_removed` whatever grants they still hold, and is not reused by Invite; so does one
  already admitted while they are removed. Replaying a readmission after its grant was revoked refuses `grant_revoked`. Only a removal of an admitted key counts. A readmission that
  has not seen a later removal still counts only its own grant, and authors nothing (`grant_revoked`). A readmission needs an
  unleased parent in every scoped, unended Thread (`no_capability`), and refuses `grant_expired` where a beacon is
  already past that epoch. The app counts only that grant for it: the admin's delivery, the bounded-Thread parent
  precheck and the joiner's "admitted" ignore a grant held from before the removal. Before saving, the app judges the
  frames committed by then again (PROGRESS, the pre-judge row) and saves nothing if the key was removed again or a grant of the readmission is revoked or lapsed.
- `changeModerator` and `transferAdmin` refuse `self`, `not_a_member`, `already_holds_role` and `no_space`
  (`changeModerator` also `thread_not_available` while a referenced Thread is not held with frames), and
  `not_holder` where this key does not hold the role (or carries no delegation with it) in a replica it would
  have to move. The parent of a transfer is `roleParent`: the delegation of the last honored acquisition of the
  role (genesis, transfer or succeed writing its holder field) in the judge's canonical order, when it names this
  key and is live. Arrival order never changes it, and a plain grant carrying the role is never the parent.
  Review round 2: these checks, and `changeModerator`'s set of replicas to move, are made again on the frames held
  after signing, in the same synchronous stretch as the pre-judge. The judge alone would count a handover to a key
  removed meanwhile (an authority transfer does not need the recipient to be a member) and would leave a Thread
  added meanwhile on the former moderator. A refusal then stands with nothing saved; a changed set is signed again,
  up to three rounds, then `history_changed`. Review round 3: the targets are planned again after the saves too, so
  a Thread merged between a Thread save and the Space save is moved in another round within the same three; once
  part of a handover is saved, a later refusal is `transfer_incomplete` (an app refusal, not a wire atom), never
  `history_changed`. `changeModerator`, `transferAdmin` and `removeMember` run one at a time with every other
  member or pipeline command on the replicas held when they start (`oneAtATime` in `pipeline.ts`, the queue
  `runCommand` uses), so two overlapping handovers cannot both pre-judge against the same history. A Thread adopted
  while one runs is not in its lock set.
- `CommandContext.ability(replica, command)` is the session's current `models.abilities`, the snapshot the button
  used. `runCommand`, `issueInvitation` and `admitAndGrant` refuse `not_holder` before signing when that Ability
  is refused `not_holder`. Only the holder arm gates: the archive rule stays the pre-judge's, so Plan 178's denial
  order stands. Abilities add `transfer_admin` and `change_moderator` (Space) and `change_moderator` (each Thread),
  allowed when the judged holder field names this key and a live delegation of this key carries the role.
- The removed phase: every signed command refuses `removed` (no longer `no_capability`) and every Ability is
  refused `removed`. A post of mine the judge refuses `revoked_capability` while removed shows the removal line.

## Enrollment ceremony

A saved state machine on each phone. Each step is durable before the next artifact is shown.

```mermaid
sequenceDiagram
  participant J as Joiner phone
  participant A as Admin phone
  participant R as Relay
  Note over J: create device key
  J->>A: 1. Join request (QR, 173 chars)
  Note over A: review key check, give a name
  A->>R: issue_invitation (signed op, must reach the relay)
  Note over A,R: relay access for the joiner's key (operator step today)
  A->>J: 2. Offer (QR if one thread, otherwise share / multi-part)
  Note over J: review group, relay and threads, then confirm
  J->>R: pull Space, verify the invitation
  J->>A: 3. Acceptance (QR, 560 chars)
  A->>R: admit_member + one grant per thread
  R->>J: pull: now a member, can post
```

| Side | States |
|---|---|
| Joiner | `key_ready` → `request_shown` → `offer_reviewed` (memory) → `routes_saved` → `invitation_verified` → `acceptance_shown` → `admitted` → `ready` |
| Admin | `request_scanned` → `invitation_saved` → `invitation_on_relay` → `offer_shown` → `acceptance_scanned` → `admission_saved` → `admission_on_relay` |

Failure exits, each with one line of copy: `wrong_recipient`, `revoked`, `stale_scope` (a
thread was added since the invitation; issue a new one), `offer_scope_mismatch`,
`invitation_not_found` (the joiner cannot see the Space yet), `member_removed`,
`grant_revoked`, `grant_expired`, `invalid_acceptance`, plus the artifact errors
(`wrong_product`, `unsupported_artifact_version`, `artifact_too_large`, `secret_field`).

Facts that constrain the UX (measured 2026-11-25 with the real encoders):

- Three hand-offs, alternating direction. It cannot be two without a new signed command by
  which a non-member submits an acceptance; the vocabulary is frozen.
- The offer is about 1,490 chars with one thread, 2,700 with three and 8,150 with twelve
  (encoded with the live demo's route shapes). One dense QR holds about 2,900 bytes. So:
  single QR for one thread, and share sheet or multi-part QR beyond that (open decision O-4).
- The joiner signs the acceptance only after reviewing the invitation in Space frames it
  holds. So the admin's invitation must be on the relay, and the joiner must have relay
  access, before hand-off 3. The admin cannot run the whole ceremony offline. The offline
  bundle path (`treehouse_offline_enrollment`, up to 2 MiB) avoids this with a file hand-off.
- The admin assigns the joiner's transport realm; it travels in the offer as `localRealm`.
- If a Thread in scope is bounded and its key is on another phone, this phone chains the grant from its
  own live, unleased grant there; without one, admission stops with `thread_key_unavailable`.
- `authorTreehouseAdmitAndGrant` admits at the `member` level only.
- Invitation scope is capped at 3 threads (`TREEHOUSE_LITE_THREAD_CAP`) while the contract
  allows 12 per Space. A Group with more than 3 threads cannot invite until that is lifted.

## Lifecycle

| Event | Session does |
|---|---|
| Launch | open custody, open stores, verify held replicas, publish `SessionStatus`, start the feed if sync is on |
| Foreground | start the feed, `syncNow()` |
| Background | stop the feed and close sockets. No background work. |
| Network lost | feed reports `reconnecting`; commands still save locally |
| Verify failure on launch | `history_invalid`; offer export of held frames; never auto-delete |
| Key missing with history present | `identity_mismatch`; never auto-create a key |

### One owner, one lease

`src/native/session_owner.ts` is the only thing that opens, installs, replaces and closes app sessions;
`SessionProvider` renders its snapshot. Each connect gets a numbered lease.

- **What a lease holds.** The builder (`src/composition.tsx`) registers each part as it makes it: `lease.hold` for the
  join ceremony, the demo's own key and Start a group, `lease.open` for every app session, a re-sync included.
- **Ending one** is immediate: the snapshot drops it, and `lease.live` is false. It then closes its parts, and after them
  its sessions. Nothing else closes them, so a superseded connect cannot touch the newer one's.
- **The next connect** builds only once every earlier lease has drained, an open in flight included, so two leases never
  hold one replica file. It does not wait for a builder stuck on something else (a manifest fetch), nor for an admin
  ceremony's step: the next Invite ceremony queues behind that instead.
- **The rule for an operation.** Take the lease at the start, ask `lease.live` after every await, never read "the current
  one" again. A screen that keeps something of its own keys it by the lease number (the join request, for one).
- **Lifecycle** reaches the session the current lease opened last, before Open installs it too, but only once the connect
  has finished, and never behind a problem screen.
- **One session at a time.** Opening another one in the same lease (a replacement offer, a re-sync) lets the last one go.
- **The join ceremony borrows the session.** It asks its port for the lease's one session at each use
  (`JoinerPorts.groupSession`), so after a re-sync it uses the fresh one, and it never closes one: a replacement offer goes
  through `lease.replace`, which closes the old session before the next opens, and leaving a Group through
  `lease.closeSession`. A session that cannot close keeps its place, and nothing opens beside it.

- **The Space route decides joining.** The invitation check, the acceptance and "am I a member" need the Space only, and
  an automatic check waits for that route alone. "Admitted" still needs a post grant in every offered Thread that has
  not ended, and a phone is not let in while the relay refuses one, whatever it holds: the waiting screen names it, with
  Reconnect. That is decided once, by the check that admits: a Thread refused after it reads as for any member.
- **Redial.** `AppSession.redial` dials the same session's routes under another realm.

### As built at M2.1 and M2.2 (row 624)

- **Ceremony location.** `src/session/ceremony/` (types, offer routes, joiner saga, admin saga), inside the
  session as the layer diagram shows; 07's earlier `src/ceremony/` is superseded. The enrollment commands
  are `src/session/commands/enrollment.ts`; the sagas call them through the session.
- **Ports as built.** `Handoff` is text only (`share`, `paste`, `src/ui/handoff.ts`); `showQr` and `scan` come
  with M2.3 and `incomingLinks` later. `KeyCustody` still holds one key: `createThreadKey`, `threadPublicKey`
  and `signThread` are not built (O-11), so a grant in a bounded Thread is always chained from this key's own (row 758).
  The device key is created only by `keychainCustody.create()` from the Trust card.
- **LocalStore as built.** Ceremony records (`ceremonies`, `ceremony`, `saveCeremony`; one per recipient on
  the admin side, one `joiner` record) and the saved Group (`group`, `saveGroup`: Space, routes with product,
  and the realm the admin assigned). Records hold only public artifacts.
- **Read model.** `ReadModels.invitations` is the `InvitationDesk`.
- **Refusals.** `CeremonyRefusal` adds `invalid_route`, `invalid_local_realm` and `thread_not_available` to the
  list above; any other thrown string becomes `quarantined`.
- **Resume rules.** Joiner: no record with a key held is `key_ready`; `routes_saved` rewrites the saved Group
  if missing, opens the group and verifies again; `acceptance_shown` re-shows the saved text. Admin:
  `request_scanned` reuses an invitation already held; `acceptance_scanned` re-runs admit, which skips parts
  already held; the offer is handed out only once the relay acknowledged the invitation.
- **Review round 1 (row 624).** A joiner record at `routes_saved` or later, or a saved Group, is bound to the
  key that confirmed it: with no key, or another key, the launch stage is `key_mismatch` (a problem card with
  Retry), every saga write refuses `identity_mismatch`, and `createKey` refuses before any key is written.
  `createKey` Retry loads a key already in custody (a failed read-back) instead of stranding onboarding. After
  the acceptance, a paste is reviewed only when the held frames say the saved invitation is `revoked` or
  `stale_scope`; confirming it drops the old acceptance. At `admitted`, `checkAdmitted`, `finish` and resume
  check current membership (`SessionStatus` member) rather than trusting the saved step. Enrollment frames are
  judged against the frames held after custody signed, `admissionFacts` counts only honored admits and treats
  pulled frames as on the relay, and the admin saga asks about the invitation id it saved. Lifecycle targets
  the installed app session, else the ceremony's session before Open, and reconciles when the ceremony opens
  one. An unverified Group from a wrong offer is still not replaced in place by another Group's offer,
  because the replica store is per key and epoch, not per Group; since rows 666 and 635 the joiner leaves it
  first (Leaving an unjoined invitation, under As built).
- **Review round 2 (row 624).** Key creation is exclusive per key store (every custody over it), so a second
  overlapping Create key reads the first key and refuses `key_exists` instead of overwriting it. A
  ceremony's session that opens in the background is stopped, also one resume opens during connect (since the
  session owner, below, through `lease.open`). An admin rescan corrects the joiner's realm only at
  `request_scanned`; once the invitation and its offer text are saved a different realm refuses `not_open`,
  so the realm returned is always the offer's. A rescan of a ceremony at `admission_on_relay` starts a fresh
  record (realm and petname kept), so a removed member gets a new invitation. A removal after admission
  (`member_removed`) lets the joiner paste a replacement offer for the same Group at `acceptance_shown` or
  `admitted` (not at `ready`, which launches into the Group).

### As built: joining the saved Group again (row 636)

`src/session/ceremony/rejoin.ts`, offered from the tabs' banner to a removed key whose first join is finished (or whose
Group was saved without one).

- **A second record.** A confirmed offer is saved as `joiner_rejoin` (`routes_saved`, then `acceptance_shown`), bound to
  this key and the saved Space. The finished join stays `ready` and the Group stays readable. Stop deletes the record.
- **Membership wins.** While the held history lists this key as a member the record means nothing, whichever invitation
  admitted it; deleting it is cleanup. So no write here races an admission.
- **Other routes.** `openForRejoin` opens the Group under the confirmed offer's routes, or the saved ones when those
  cannot open. Confirm and Stop ask the provider to connect again when the session dials other routes. The offer's
  routes become the saved Group's only at membership, and only if its invitation was checked over them.
- **Refused at Paste or Confirm:** another Group's offer, an ended Group, and an invitation the held history says is
  dead. One this phone has not heard about yet is refused by the check, and can be stopped or replaced.

### As built at M2.4 (row 624)

- **Commands.** `beginInvitation(joinRequest)` above is built as `AdminCeremony.scanRequest` plus
  `createInvitation`. `revokeInvitation(id)` is `TreehouseSession.revokeInvitation(invitationId)`
  (`src/session/commands/revoke_invitation.ts`) through the command pipeline. `RevokeRefusal` is the signed
  command reasons plus `already_revoked` (the judged Space already counts a revoke of that id; nothing is signed)
  and `no_space`. An admitted invitation is not refused early; the judge decides, and the UI offers no revoke
  for one.
- **Admin saga additions.** Steps run one at a time, so a 2 s relay poll and a tap never interleave, and a
  save only updates a record that still exists. The view is cached for `useSyncExternalStore` and is
  republished when `ReadModels.invitations`, the held Space, this key or the roster changes. `AdminCeremonyView` adds `busy` and `invitationRevoked`
  (the desk's revoked flag for the saved invitation). `name(recipient, petname)` saves the name on the record at
  any step and as the petname (empty clears it); a rescan with a new name saves it too. `revoke(recipient)` signs
  `revoke_invitation` first (durable in the outbox), then deletes the record; with no invitation saved it deletes
  the record and signs nothing; an `already_revoked` answer still deletes it; refused `not_open` once the admit
  is saved or an admit is held for the invitation (a crash before `admission_saved`). A crash between the revoke and the deletion leaves a record whose invitation is revoked: `offer`
  and `waitOnRelay` refuse `revoked` and Cancel clears it. `scanRequest` and `scanAcceptance` keep a refusal
  on the recipient's record once the text decoded; text that never decodes has no record, so the screen keeps
  that refusal. `close()` stops listening to the session.
- **Review fixes (row 624).** `cancel()` signs nothing (PR review round 1 reverted the earlier silent revoke at
  `request_scanned`, which could revoke another admin phone's live invitation): it deletes the record and answers
  `revokeOffered` when a usable invitation is still held for the recipient, which People then lists under
  invitations not yet used with Revoke and its confirmation. `name()` saves
  the petname before the record, and both `name()` and `scanRequest` normalize it as the LocalStore does
  (trimmed, at most 40 code points). The Admit panel offers Paste and Cancel from the saved step (row 669),
  with Revoke while the invitation is unspent, so a damaged acceptance can be replaced also after a relaunch.
  `cancel()` refuses `admission_incomplete` while the admit is held without every open Thread grant, unless this key may no
  longer admit or a repeated Admit refused without adding a grant. Keys travel in routes as base64url (`src/ui/route_param.ts`), since a standard base64 key's `+`,
  `/` and `=` are not safe in a path segment or query.
- **Composition.** `AppSession.routeConfig` is the realm and routes passed to `RelayLink.configure`; the offer's
  routes are taken from it. `Connected.openAdmin(app)` builds the saga over the app session's LocalStore and
  `routeConfig`, and the provider rebuilds `admin` (context) whenever the app session changes. The demo roles
  share one LocalStore, and the saga lists only this Space's records for this key. The People tab lists them to a
  key that can issue an invitation or admit, and a ceremony at `acceptance_scanned` to any key (rows 668, 669);
  Invite shows only to a key that can issue.
- **Ceremony scope (row 624 PR review round 1).** An admin ceremony belongs to the Space and the admin key that
  started it: its record id is `admin:<space>:<admin key>:<recipient>` and the record saves `space` and `admin`.
  The saga reads the scope from the session (the held Space and this key in its roster), lists and acts on only
  that scope's records, and refuses every step `not_open` with no scope; a record without both fields is never
  read. `ReadModels.invitations.ceremonies` is filtered the same way. `InvitationDesk.admittedInvitations` lists
  the invitations the judged Space counts an honored admit for; `AdminCeremonyView.invitationAdmitted` reads it,
  so a spent invitation (admitted on another admin phone, or before a crash saved `admission_saved`) is never
  offered (`offer` refuses `not_open`), never revoked, and shows "Already admitted" with only Cancel, even when
  its review no longer passes. `offer` refuses `invitation_not_found` for an invitation the held Space does not
  know. `AdminCeremonyView.recipientRemoved` (past the admit, not in the roster) replaces Done's "can finish
  joining" with a line saying they cannot. `scanAcceptance(text, expected)` refuses `invalid_acceptance` for
  another person's acceptance without touching their ceremony. `scanRequest` refuses `no_capability` to a key
  without `issue_invitation` in the held Space, so it saves nothing. Each Invite action follows its own ability
  (row 668): Paste join request and Create need `issue_invitation`, Admit `admit_member`, Revoke
  `revoke_invitation` (Cancel without it), and Sync, Share, Copy, Next and Paste acceptance before the Admit step
  need issue or admit, as does the offer text itself. Only the start (no listed ceremony) is replaced by the
  capability line (`inviteCapability`); a ceremony the saga lists for this Space and key in its roster always
  shows, and the screen resets its offer when the saga changes.
  `inviteScreen(...).poll` names what the screen polls (the invitation, the offer or the admission on the relay),
  null once revoked, spent elsewhere, the recipient was removed or this key can neither issue nor admit.

### As built at row 625 (relay loss, demo; Core tier)

- **Port.** `RelayLink.withRoute<T>(replica, run)` opens one authenticated connection to the saved route for
  `replica` with the same connector, realm and relay-key pin as sync, bounds the dial and each request at 30 s,
  and always closes it. `run` gets `RouteCopyConnection`, which is `Pick<RelayConnection, "advertise" | "relay">`
  from shell-kit. It rejects with `routes_not_configured` or `unknown_route_replica` before dialling. The memory
  link throws `not_connected`. The feed link's `stop()` (background, Pause sync, close) also aborts a dial still
  in flight and closes every open `withRoute` connection.
- **Commands.** `TreehouseSession.checkRelayCopy()` and `sendHeldCopyToRelay()`
  (`src/session/commands/send_held_copy.ts`). Both return `Outcome<…, SendCopyRefusal>`. `SendCopyRefusal` is
  `not_open | history_invalid | identity_mismatch | no_space | sync_paused | backgrounded | no_relay_access |
  relay_differs | nothing_to_send | busy | link_failed`. It is kept out of `AnyCommandRefusal`, so `refusalCopy` in
  `src/ui/strings.ts` does not change; its copy lives in `src/demo/copy.ts`.
- **Guards, all before any connection.** `not_open`. `history_invalid` from the opened verdict, then `verifyHeld`
  run again on the current store. `busy` (one check or send at a time; taken before that second check).
  `identity_mismatch`. `no_space`. `sync_paused` (the person's `syncEnabled` setting is off). `backgrounded`
  (the app is in the background: set at once by `background()`, cleared by `foreground()`). A route whose feed
  state is `refused`, or a hello the relay refuses on connect (`carrier hello …` or `unauthenticated`), gives
  `no_relay_access`. Any other connection or transport failure gives `link_failed`. That can follow a partial
  send on an earlier route, so its copy never says nothing was sent.
- **Comparison.** Per held replica that has a route, Space first, the relay's advertised ids are compared with
  the held ids. A route's verdict is `relay_differs` when the relay holds any id this phone lacks, `same` when the
  ids are equal, `relay_empty` when the relay holds nothing and `relay_behind` otherwise. `overall` is
  `relay_differs` if any route differs, `nothing_to_send` if all are `same`, else `can_send`. The check only reads.
- **Send.** The send runs the check again first. `relay_differs` and `nothing_to_send` refuse, and nothing is
  sent on any route. Otherwise every route is dialled again, including one that check found `same`, since the
  relay may have lost it since; per route, the held frames the relay does not advertise (on a fresh advertise on
  that connection; if that advertise now lists an id this phone lacks, the send refuses `relay_differs` and
  sends nothing more) go one `relay` message per frame in `causalOrder`: Kahn's sort over deps inside the set, with
  ties broken by id. That includes frames the local judge quarantines, so ids stay byte-identical. The replies
  are handled like this. `accepted` is counted. An empty report counts as already there. `pending`, `rejected`
  or `quarantined` stops the send with `pending` or `rejected`. A `rate_limited` peer error sleeps 250 ms and
  retries the same frame, up to 40 stalls in a row, as shell-kit does, then stops with `rate_limited`.
  `read_only` and `unavailable` stop the send. `malformed` stops it as `rejected`. A stop ends the run, and
  `stopped.acceptedBeforeStop` counts everything accepted in the run. At the end of each route a fresh advertise
  gives `relayNowHolds`, and `complete` means the relay's ids include every held id. If that last advertise
  fails after the route already stopped, the typed stop and the earlier routes are kept, with `relayNowHolds`
  null and `complete` false. Then `link.syncNow()` runs and its error is ignored. Closing the session, pausing
  sync or backgrounding the app stops a running check or send before its next connection or frame (`not_open`,
  `sync_paused` or `backgrounded`), and the open connection is closed. A socket closed under the run reports
  that reason, not `link_failed`.
- **What it never does.** It signs nothing but the hello, writes nothing to the store and puts nothing in the
  outbox. The trailing `syncNow` is ordinary sync, not part of the send: it may ack this phone's own outbox
  frames that the relay now holds, and pull frames as any sync does (decided under delegation: the brief asks for
  it so Matches relay and the acks refresh). It cannot know whether this phone holds the whole history, so no result or copy says "restore".
- **Decisions (assumed under delegation).** `SessionPorts.sleep` (optional, a real timer by default) is the wait
  between rate-limited retries, so the FakeRelay tests run on a fake clock. The read_only cases (no submit access,
  a used-up demo budget and a full relay) are told apart only by whether anything was accepted in this run, and
  with nothing accepted the copy names all three. Backgrounding is its own refusal, `backgrounded`, because
  `sync_paused`'s copy tells the person to turn sync on, which is wrong after a background.

### As built at row 641 (Start a group on the demo relay; demo composition only; Core tier)

The phone side of the G-2 demo shortcut. It ships in no release build: only the demo's own-key choice in
`src/composition.tsx` builds it, from `src/demo/`.

- **Shape of the group.** One Space and one Thread. This phone's key is the Space root
  (`prepareTreehouseBoundedSpaceCreation`). The Thread cannot share that root: the demo relay allows one slot
  claim per key, and lattice-client refuses a reused root for a bounded Thread. A one-person group also has no
  nominee or witnesses for `prepareTreehouseBoundedThreadCreation`. So a fresh one-shot key T roots a bounded-family
  Thread (`bindTownshipReplica(…#authority:bounded-continuation-v1)`, `authorTownshipGenesis` with every Thread
  command and role moderator, `create_thread` "General", no continuation pin), and T signs one all-ops moderator
  grant (`live: false`) to this phone's key, parented on the genesis delegation. This phone's key then signs the
  Space's `create_thread` reference. T's seed lives in one closure and is zeroed before the frames are returned
  (`src/demo/start_group_frames.ts`).
- **The record.** One `ProvisionRecord` in the LocalStore (`group_config` key `provision` in SQLite, no schema
  change; a loader that reads only key `group` never sees it, and it is never a ceremony record). It holds public
  data only: this key, the origin, the name, two nonces, the signed frames, T's public key, the routes and slot
  numbers. `parseProvision` checks its shape; what a step means is the saga's.
- **The saga** (`src/demo/start_group.ts`, `createDemoStartGroup`). Each step is saved before anything later relies
  on it; a crash before a save repeats that step.
  1. `intent_saved`: needs a key in custody, no saved Group and no join past `key_ready` (else `no_key` or
     `group_exists`); this key's demo admission is ensured.
  2. `frames_saved`: the frames above. A crash before this save claimed nothing, so a new T is fine.
  3. `space_claimed`: `POST {origin}/demo/slots/claim` with the Space genesis (`src/demo/slots.ts`). The reply must
     be the scaffolding's, for this product and replica, with a route URL the session accepts on the demo origin's
     host, a `relay-demo-slot-NN` peer realm and a 32-byte peer key. A re-claim of the same replica by the same
     key is idempotent and free on the relay.
  4. `thread_claimed`: T is admitted by public key (admission takes no signature), then the Thread genesis is
     claimed. A 403 `not_admitted` admits again once and claims once more.
  5. `on_relay`: this key dials both slots under its `demo-key-` realm (one transport realm per RouteConfig), relays
     each log in `causalOrder` (an empty report is a frame already held), then pulls and requires every saved id.
     `read_only`, `unavailable` or `rate_limited` stops here with that refusal; Continue relays again with no
     new claim.
  6. `group_saved`: both logs are written into this key's replica store (the file and epoch `openAppSession`
     opens; verified as a carry-over is, Space first, every id read back), then the joiner's `key_ready` record is
     dropped (custody is the durable fact for that step), then the Group is saved (`localRealm: "mobile-device"`,
     Space and Thread routes). The next connect opens it whole through `ownKey.openGroup`, with sync on or paused.
     A store that cannot keep the frames stops at `on_relay` with `storage_failed`. With a Group saved and no joiner
     record, the joiner saga saves no record (Create key answers `key_exists`), so onboarding never reopens over it.
- **Refusals** (`StartRefusal`): `no_slots` (404, 405, or a non-JSON or over-bound reply below 500), `full`,
  `full_after_space` (the Thread found no slot after the Space was reserved), `rate_limited` (with retry-after),
  `unavailable`, `key_claimed` (409), `read_only`, `unreachable`, `refused` (409 `replica_claimed`, 400, 413, a
  reply that fails its checks), `group_exists`, `no_key`, `key_mismatch`, `other_relay`, `invalid_name` (1 to 60 code
  points after trimming) and `storage_failed` (this phone's replica store, not the relay). Refusals are kept in memory, not in the record.
- **Cancel** deletes the record and is offered only before `space_claimed`, while nothing is on any relay. After
  that the only action is Continue, because demo slots are never given back. The record marks `spaceClaimSent`
  before the Space claim's POST and clears it only on an answer that claimed nothing; a lost reply or a 503
  `unavailable` (which the relay also gives for a claim it committed but could not sync) keeps Cancel away and
  binds the key, and Continue re-claims the same genesis (review round 1). So does any 2xx reply the phone
  refuses (a route on another host, a body that is not the scaffolding's): the relay said yes, so the claim may be
  committed (`maybeClaimed`, review round 3).
- **Resume guards** (review round 1): a record is continued only against its own origin (`other_relay`
  otherwise), and before `on_relay` any saved Group or a join past `key_ready` stops it with `group_exists`, so a
  stale start never claims or relays again. The pull after relaying counts a frame only when it is of this replica,
  its content hash is its id and its author's signature verifies. The start port's view is one object until it
  changes, as `useSyncExternalStore` needs, and T's drawn seed buffer is wiped as soon as it is copied.
- **Review round 2.** `spaceClaimSent` is cleared only by the attempt that set it: a flag found already set (an
  earlier attempt's lost reply) stays until a 200, whatever a later attempt's answer. A `read_only` stop carries
  how many frames the relay took in that run, and the line says so (row 625's "stopped taking more after N items")
  instead of "took nothing". After a finished run the Start route waits on a blank page while the reconnect runs and
  goes to the Threads tab once the launch says group; Choose also leaves for the tabs at the group stage
  (`startRoute`). Decision (assumed under delegation): the record's field names (`spaceSlot`, `spaceClaimSent`, …)
  ship in the release bundle with the SQLite loader's shape check; they are not slot addresses, claim paths or
  copy, so the release fence does not cover them.
- **Launch.** A record past `frames_saved` binds its key, as a saved Group does: with no key in custody the launch
  is `key_mismatch`, never Create key; a record naming another key is `key_mismatch` too
  (`launchStage`'s `startBound` and `startOwnKey`, set only by the demo).
- **Invite in this group.** Admit and grant in a bounded Thread needs its root key, which this phone does not hold.
  A key holding a live, unleased delegation there that covers the member ops passes the gate, and lattice-client's
  `authorTreehouseAdmitAndGrant` chains the member's grant from that delegation. A key without one is refused
  `thread_key_unavailable` before anything is signed. This was a demo-only option until row 758 (D-1025).
- **Decisions (assumed under delegation).** The Thread root is a one-shot key (D1). The tests' one group is built
  through the crash ladder in a lazy shared fixture, so no test depends on declaration order. A relay that forgot
  this key at the dial is admitted again once directly (`requestDemoAdmission`), not through the own key's throttled
  re-admission. A storage failure in the saga is thrown, not mapped to a relay refusal. The hello verifier is
  lattice-client's `verifyEd25519` (`strictCarrierVerifier` exists only in the browser starter).

### Decisions recorded at M1a.7

- **Composition root.** `src/composition.tsx` wires the real adapters and is the only file that
  reaches `src/demo`. `index.ts` stays the entry (`main`): it installs the polyfills and then
  imports `expo-router/entry`, the SDK 58 custom-entry form.
- **Store files.** `LocalStore` setting `replicaStoreEpochs` holds one epoch per public key; the
  replica store for epoch 0 keeps M1a.2's file name, and epoch N > 0 adds the suffix `_r<N>`
  (`replicaStoreName`). A confirmed re-sync records epoch N+1 and opens that file; it never
  touches the failed one.
- **Carry-over.** The M0 snapshot outbox is carried into the epoch-0 store only. A carry-over that
  fails its check blocks the session as `history_invalid` through `SessionPorts.blockedHistory`,
  with reason `carry_over: ...`.
- **Route check and adoption (rows 661, 733).** `openAppSession` refuses, before it opens the store, a route
  set the link would refuse (`validateRoutes`) and a route whose product disagrees with its replica name
  prefix. A Thread whose adopt fails is listed in `AppSession.adoptFailed`, shown as a notice and not
  configured; a Space whose adopt fails rejects the open (`route_adopt_failed`). Both replica stores take a
  Treehouse replica's product from its name, so a stored row that contradicts it is read as the name says.
- **Leaving an unjoined invitation (rows 666, 635, 661).** `JoinerCeremony.discardGroup()` serves a key that
  was never admitted: a record at `routes_saved`, `invitation_verified` or `acceptance_shown` without
  `wasMember`, which `save()` sets from `admitted` on. It opens the saved Group (an open that throws refuses
  `storage_failed`), syncs once, best effort, and refuses `not_open` when the held frames show this key
  `member`, `removed` or `identity_mismatch`, or when the open store holds commands the relay has not
  acknowledged. `AppSession.heldPhase()` judges the key from the held Space frames in the store, so a damaged
  Thread (`history_invalid`) does not hide it. Then it writes, in order: the record with `discardTo` (the first later epoch
  whose store holds no replica), `replicaStoreEpochs`, no saved Group, and the record at `request_shown`. A
  relaunch finishes a record that has `discardTo` before anything opens. No replica row, frame or key is
  deleted or rewritten; the old store file stays and the app has no way back to it. Both fields are in the
  device-local record only, never in a signed op.
- **Lifecycle.** `session.foreground()` and `background()` start and stop the feed and never write
  the person's `syncEnabled` setting. Installing a new session calls the lifecycle `reconcile()`,
  so a session that opened while the app was in the background does not keep its sockets.
- **Export.** `exportSpaceFrames()` returns the D-31 JSON text or `ExportRefusal`
  (`no_space`, `export_failed`); the app hands it to the share sheet (see 04, Group tab).
- **Self-check.** The dev self-check reports `backend: sqlite | none`; no memory fallback exists.

### Decisions recorded at M1b.1

- `ThreadListItem.last.authorPetname` carries the author's petname, so screens only format names:
  "You" for this phone's key, else the petname, else "Key check" and the fingerprint. The
  transport realm is never shown (01), and the demo bootstrap no longer passes realm names.
- `ThreadListItem.routeNotConnected` is 04's quiet mark: some route is live but this thread's
  route is not live (or none is configured). With the link off or every route idle the pill
  already says Offline, so no row is marked.
- The read marker is written by the thread screen: while it is open it marks every id the
  timeline reports as unread, so the Threads tab count clears on open. The unread divider (M1b.4)
  must take the first unread id before that write. (Since M1b.4 it marks `unmarked`, which adds my
  own messages; see below.)

### Decisions recorded at M1b.2

- `ReadModels.drafts` holds the saved draft per held thread. It is its own field, not part of
  `ThreadTimeline`, so saving a draft never rebuilds a timeline. The thread screen's composer
  keeps keystrokes in component state, saves through `saveDraft` after a 400 ms pause and when
  the input loses focus or the screen closes, fills itself from the stored draft once (never over
  typed text), and clears the draft after a post the session accepts. A save that fails is not
  remembered as saved, so it is written again. Edit drafts (`editOf`) are not written yet (M1b.3).
- `SessionStatus.reason` stays `string | null`; for `identity_mismatch` its values are listed as
  `IDENTITY_MISMATCH_REASONS` (`key_unavailable`, `key_missing`, `outbox_other_key`), and the copy
  is keyed by that closed list. The problem card says which in words and no longer prints the code
  (an unknown reason falls back to the phase line). `history_invalid` keeps its reason code.
- Message author names on the thread screen come from the `Roster`'s petnames through the same
  "You", petname, key check rule as M1b.1.

### Decisions recorded at M1b.4

- The read marker holds every id the thread screen has shown, my own messages included (01: "the
  set of message ids this phone has shown"). `ThreadTimeline.unmarked` lists the counted messages
  (placeholders included, my not-counted posts excluded) whose ids are not in the marker, in
  timeline order, and the screen marks exactly those. Without this, a post that arrives after I
  posted while paused has only my own messages below it and would never be `arrivedLate`.
- `arrivedLate` still needs an id in the read marker below it, so my own history held under an
  empty marker (reinstall, re-sync into `_r<N>`, demo role switch) marks nothing arrived later.
- Writing the marker clears `unread`, and with it `arrivedLate`, on the next timeline. So the
  screen holds both from the timeline it saw before that write (`createOpenMarks` in
  `src/ui/thread_view.ts`): the unread divider is taken once, above the first unread id with the
  count on open, and does not move; the arrived-later ids only grow while the screen is open, so a
  post arriving late while it is open is captioned too. Both reset when the screen opens again.

### Decisions recorded at M1b.5

- `ThreadTimeline.postRefusal` says why this key cannot post now (null when it can). It is the
  Abilities reason for `post`; a `no_capability` is refined by `grantRefusal` in
  `projections/abilities.ts`. Since the M1b.5 to M1b.7 review round it reads
  `ReplicaView.delegationStates`, lattice-client's `treehouseDelegationStates` (every delegation the
  judge honors, with its frontier refusal; `liveTreehouseDelegations` is its null-refusal subset,
  and `ReplicaView.live` is derived from it). Over this key's honored grants that carry `post` and its
  roles: `revoked_capability` if any is revoked, else `lease_expired` if any lapsed, else
  `no_capability` (never given, or never honored). `Ability` itself is unchanged; the app filters no
  delegation records of its own. A Core test checks that the bar's reason equals the judge's
  quarantine reason on a post signed before the revoke arrived, and a review-round test covers a
  lapsed lease (root beacon past its epoch) and a forged grant under a revoked parent against posts
  the judge refuses.
- Removed from the group is SessionStatus's phase, not a timeline fact: the screen combines it with
  `postRefusal` in the pure `src/ui/refusal_view.ts` (`cannotPostLine`). An archived thread says so
  first, removed comes next, then the reason's line.
- Copy is a sheet item for every message with text, a not-counted one included; the copying itself
  is UI (`src/ui/clipboard.ts`, expo-clipboard), not a session command.

M1b.6 decisions (archived thread, Thread info):

- `ThreadHealth` gains `messages` (counted and not removed, which equals lattice-client's live posts;
  a Core test compares it with the Sim archive vector) and `opsLimit`/`bytesLimit`, the rollover
  limits from 04. The limits are policy, not protocol (05), and are owned by
  `thread_timeline.ts` (`ROLLOVER_OPS`, `ROLLOVER_BYTES`) so every screen shows the same values.
- What replaces the composer is `threadFooter` in `src/ui/refusal_view.ts`: the archived banner
  when the judge's `archived` flag is set (or `post` is refused as `archived thread`), before
  removal or any grant reason; otherwise M1b.5's line; otherwise the composer.
- Archive is offered when the Abilities answer for `archive_thread` allows it and the thread is not
  archived (`src/ui/thread_info.ts`). The judge still allows a second `archive_thread` once a thread
  is archived (a Core test pins this), so the screen hides the item instead of the judge refusing it.
- There is no successor in M1: the Thread replica has no successor field and rollover needs G-2.

M1b.7 decisions (Group tab, Verify & audit, export):

- `AuditGrant.state` is `usable` | `revoked` | `lapsed` | `not_usable` (was `live` | `not_live`), read
  from `ReplicaView.delegationStates` (lattice-client's `treehouseDelegationStates`): no refusal is
  `usable`, `revoked_capability` is `revoked`, `lease_expired` is `lapsed`, and a delegation the judge
  never honored (absent there: an invalid record, or one introduced only by a refused frame) is
  `not_usable`, whatever its parent's fate. One lattice-client query per replica view serves both the
  audit and `grantRefusal`; neither builds its own `authoritySecurity` any more.
- `LinkStatus.syncEnabled` carries the person's sync setting. The Pause sync switch reads it, because the
  Offline pill is also shown for an idle or unconfigured link.
- The relay address is owned by `AppSession.relayAddresses` (`relayOrigins` over the configured route URLs:
  each `scheme://host:port` once). It is configuration known where the routes are configured, not a protocol
  fact, so the `RelayLink` port and `LinkStatus` do not carry it.
- Export writes a file: `exportSpaceFrames()` is unchanged; the app writes its D-31 text to
  `Paths.document/<suggested name>` with expo-file-system (`src/native/export_file.ts`) and shares the file URL.
  If the write fails, the text itself is shared as before, so the export offer never disappears. Writing
  replaces an earlier export of the same name; held frames are never touched.
- The Safety card's demo line comes from `src/demo` through the composition root (`Bootstrap.demo.safetyNote`),
  so it stays out of a release bundle.

## Testing by tier

| Tier | Runs | Proves |
|---|---|---|
| **Core** | Node, memory adapters, fake relay or the live demo relay | session logic, read models, ceremony, every refusal reason |
| **Simulator** | iOS Simulator or Android Emulator, real SecureStore and SQLite | adapters, lifecycle, navigation, keyboard |
| **Physical** | real phones over `wss://` | camera, Keychain or Keystore behaviour, radio loss, two-device ceremony |

Each acceptance check compares against `Lattice.Sim` where a Sim scenario exists; the app is
never its own oracle.
