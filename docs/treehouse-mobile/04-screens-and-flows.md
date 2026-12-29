# 4. Screens and flows

Each screen lists what it reads, what it can do, and its empty, offline and refused states.
Read models and commands are defined in [03](03-application-layer.md). Words come from
[01](01-ubiquitous-language.md). Layout and feel are left to iteration; the content and state
coverage here are the part to hold fixed.

## Navigation map

```
Launch
 ├─ no key ─────────────► Welcome ─► Trust card ─► Start a group | Join a group
 ├─ joining ────────────► Join ceremony (resumes at the saved step)
 ├─ problem ────────────► Problem screen (identity mismatch | history invalid | removed)
 └─ member ─────────────► Tabs
        ├─ Threads ─► Thread ─► Message details ─► Verify (this message)
        │              └─ Thread info (health, archive, continue in new thread)
        ├─ People ──► Person ─► (admin) Remove | Make moderator | Transfer admin
        │              └─ Invite ceremony (resumes at the saved step)
        └─ Group ───► Relay ─► Verify & audit ─► Export
```

One Group per install in v1 (open decision O-2). Three tabs. Everything deeper is a pushed
screen or a sheet.

## Design principles

1. **Show what is true on this phone.** State labels describe this device and its relay link.
2. **Controls match abilities.** A control the person can never use is hidden. One they cannot
   use right now is disabled with the reason one tap away.
3. **Calm by default, detail on request.** Protocol terms live in Verify. The main surfaces
   use the plain words.
4. **Irreversible actions say so before, not after.** Delete, remove, archive and admin
   transfer each get one confirmation naming what cannot be undone.
5. **Nothing blocks on the network.** Every authoring action completes locally at once.
6. **No surprise loss.** The app never deletes held history or replaces a key on its own.

## Onboarding

**Welcome.** One sentence on what a Group is, then Continue.

**Trust card.** Shown once here and always available under Group. The approved hosting
sentence, then three plain points: your key lives on this phone only; there is no account and
no recovery if the phone is lost; messages are text only.

**Choose.** "Join a group" is primary. "Start a group" is shown only where the relay can
provision one (see [05](05-capability-matrix.md)); otherwise it explains that a relay operator
sets up new groups for now.

Row 641 (demo builds only, the demo's "This phone's key" choice on a demo relay with slots): Choose offers
"Start a group" first, with the disclosure under it, and "Join a group" second. While a start is saved, only
"Continue" is offered and Join is hidden. A release build has no start port and shows the explanation as before.

**Start a group** (demo only). The disclosure, shown before Start: "This group lives on a public demo relay.
Anyone can read it by letting a key onto the relay, and the relay's operator can read everything and can hold
messages back. Demo slots are never given back: this group keeps two of the relay's few slots. It has one
thread." Then the group name (1 to 60 characters), Start, and once anything is saved, the name, one progress
line for the saved step, and Continue. Cancel appears only before the group is reserved on the relay, and a
Cancel that deletes the record goes back to Choose. Back (always shown, disabled while a step runs) goes to Choose
and keeps whatever is saved. When the group is saved the app reconnects on its current relay address and opens it
at Group > Threads with "General"; if that reconnect ends on a key problem the problem card shows, and if it fails
otherwise the page shows the error with Retry. New thread is not offered anywhere (05).

| State | Shown |
|---|---|
| No slots on this relay (`no_slots`) | "This relay does not offer new groups." |
| Pool full (`full`) | "The demo relay has no room for another group right now." Cancel or Continue. |
| Space reserved, Thread found no slot (`full_after_space`) | "Your group is reserved, but the relay has no room for its first thread yet. Try again later." Continue only. |
| Rate limited | "The demo relay is busy. Try again in N minutes." |
| This key already claimed (`key_claimed`) | "This key already started a group on this relay. Demo slots are never given back." |
| Relay stopped taking frames (`read_only`) | The row 625 read_only line. Continue relays again without a new claim. |
| Unreachable | "Could not reach the demo relay. Your progress is saved." |
| A Group or a join already on this phone (`group_exists`) | "This phone already has a group or is joining one." |
| This phone could not keep the group's history (`storage_failed`) | "This phone could not save the group's history. Your progress is saved. Try again." Continue only. |
| Started on another demo relay (`other_relay`) | "This group was started on another demo relay. Reconnect to that relay to continue." |
| Space claim sent, no plain answer (lost reply, 503 unavailable) | The refusal line, Continue only: the relay may already hold the claim. |

| State | Shown |
|---|---|
| Key creation fails | "This phone could not create a secure key." Retry. No fallback to an insecure key. |
| Returning with a key but no group | Straight to Choose. |

## Join ceremony (joiner)

| Step | Screen | Reads | Actions |
|---|---|---|---|
| 1 | **Show your join request** | own key check, QR | Share as text instead |
| 2 | **Scan the offer** | camera | Paste instead |
| 3 | **Review** | Group id check, relay address and reader sentence, thread list | Confirm, Cancel |
| 4 | **Checking** | link state while the Space is pulled and the invitation verified | Retry |
| 5 | **Show your acceptance** | QR | Share as text instead |
| 6 | **Waiting to be admitted** | link state; a Thread the relay refuses, by its check | Sync now; Reconnect while a Thread is refused |
| 7 | **You're in** | Group name | Open |

- Closing the app at any step resumes at that step. Step 3 holds the offer in memory only, so
  a restart there returns to step 2.
- Step 4 refusals: relay refused this phone ("The relay does not know this phone yet. Ask the
  admin to check relay access."), invitation not found, wrong recipient ("This offer was made
  for a different phone."), revoked, stale scope.
- Step 6 has no timeout. It says what it waits for and who acts next.
- Steps 4 to 6, for a phone that was never admitted: "Leave this invitation" (last, secondary) asks once
  ("This phone stops showing this group and you can join another. Your key stays on this phone and nothing is
  erased."), then returns to step 1 with the same key. With unsent posts it refuses and says so.

**Joining again after a removal** (row 636). The tabs' banner offers "Join again" to a removed key (then "Continue
joining again"). The screen shows this phone's join request with Paste, then steps 3 to 6 above, with "Stop joining
again" and "Back to the group". The Group stays readable; once the phone is a member the screen returns to it.

## Invite ceremony (admin)

Entry: People → Invite. Hidden unless `abilities.replicas[<Space replica>].issue_invitation.allowed`. A saved
ceremony of this Space and key (still in the roster) resumes with each action on its own ability (`issue_invitation`, `admit_member`, `revoke_invitation`).

| Step | Screen | Actions |
|---|---|---|
| 1 | **Scan their join request** | Paste instead |
| 2 | **Is this them?** key check to compare aloud, name field (petname) | Create invitation, Cancel |
| 3 | **Show the offer** QR or Share | Next |
| 4 | **Scan their acceptance** | Paste instead |
| 5 | **Admit** summary: name, level (member) | Admit |
| 6 | **Done** with the admission's delivery state | Close |

- After step 2 the invitation is a signed op. Cancelling later offers "Revoke invitation", or Cancel to a key that
  cannot revoke. Step 5 always offers Cancel (it signs nothing), beside Paste and Revoke. While the admission is
  only partly saved (a thread grant is missing) and Admit can still finish it, Cancel says to tap Admit again.
- People shows **Invitations in progress** with each ceremony's step and Resume or Revoke, to a key that can issue
  or admit, and a ceremony at step 5 to any key.
- If the Group has more than 3 threads, step 2 is refused with the reason (invitation scope
  limit) rather than failing at signing.
- The admin needs the relay between steps 2 and 3: the joiner can only verify an invitation
  the relay already holds. Step 3 waits on "Invitation on relay" and says so if the phone is
  offline. Steps 4 and 5 work offline; step 6 then shows "Saved on this phone" until the relay
  has the admission, and the joiner cannot finish until it does.
- If this phone lacks the key for a Thread in scope, step 5 is refused with the reason and
  names the phone that created the Thread as the one that must admit.

## Threads tab

**Reads** `GroupSummary`, `LinkStatus`, `ThreadList`, `Abilities`.

- Header: Group name and the connection pill. Tapping the pill opens Relay.
- Rows: title, last message preview with the author's name, unread count, a small
  waiting-to-send mark when the outbox for that thread is not empty.
- Archived threads sit in a collapsed section at the bottom.
- **New thread** appears only if `create_thread` is allowed and a slot is free.

| State | Shown |
|---|---|
| No threads | "No threads yet." plus New thread if allowed |
| Offline | list from the phone, pill says Offline, everything still opens |
| Slots full | New thread disabled: "This group has used all 12 threads." |
| Thread route not connected | a quiet mark on that row; the thread still opens |

M1b.1 as built: the Group name and the pill are the tab's own header (it grows with dynamic
type); the pill opens the Group tab, where the Relay section lives, until a Relay screen exists.
Each row says its states in words (for example "2 unread", "1 waiting to send", "Not connected"),
and the screen reader hears the whole row. Archived threads sit behind a collapsed "Archived
threads (N)" toggle row in the same list, after the active rows and heading the archived
rows while open (review fix; it was a footer below them). The pill shows from the first
render, before a Space is pulled, so Relay details are always one tap away. New thread and the slots-full line are not shown in M1:
creating a thread needs G-2 and per-Thread keys, so `create_thread` is never allowed yet.
Authors are named "You", by petname, or by key check; never by realm.

## Thread screen

**Reads** `ThreadTimeline`, `Abilities`, draft. **Commands** post, edit, delete, remove (as
moderator), save draft, mark read.

- Bottom-anchored list in canonical order. Consecutive messages from one author are grouped.
  Day separators use first-seen time where it exists.
- My messages show a delivery mark: clock for saved or sending, single check for on relay,
  warning for relay did not accept. No second check exists.
- "Arrived later" is a small caption on messages that sorted above already-read ones.
- An unread divider sits above the first unread id on open.
- Edited messages show "edited". Removed messages leave a placeholder: "Message deleted" or
  "Removed by moderator".
- The composer saves its draft on every pause. Send is enabled when text is non-empty and
  `post` is allowed.

Long-press sheet (items appear only when allowed):

| Item | For | Confirmation |
|---|---|---|
| Copy | any | none |
| Edit | my honored message, thread not archived | none; composer enters edit mode |
| Delete | my honored message, thread not archived | "Delete this message for the group? This can't be undone. Copies already synced stay in the group's signed history." |
| Remove as moderator | others' messages, if moderator | same sentence, "Remove" |
| Details | any | opens Message details |

| State | Shown |
|---|---|
| Empty thread | "No messages yet." |
| Archived | banner "Archived. No new messages." with a link to the successor if one exists; composer replaced by the banner |
| Cannot post (no grant, lapsed, removed) | composer replaced by one line with the reason and who can fix it |
| My message not counted | greyed bubble, reason line, "Copy text" so it can be re-sent |
| Relay did not accept | warning mark; details give the relay's reason; "Try again" runs sync |
| Thread near rollover threshold | moderator sees a one-line prompt to continue in a new thread |
| Concurrent edit lost | the winning text is shown; no error, since both edits are valid history |

M1b.2 as built: an inverted, virtualized list (newest at the bottom) of bubbles in canonical
order. The author's name heads each run of consecutive messages from one key. A day separator
("Today", "Yesterday", else a short local date) goes before a message whose first-seen day differs
from the current one along canonical order; a message with no first-seen time stays in the current
day, so a day can appear twice. Each of my messages shows its mark as a glyph and words: ◷ "Saved
on this phone" or "Sending", ✓ "On relay", ⚠ "Relay did not accept", and ⚠ "Relay is not
accepting messages" for a stopped submit route. Each bubble carries one accessibility label that
says author, text and every state (seen top to bottom in the simulator's accessibility tree;
VoiceOver itself not run); the mark's own text node is hidden from screen readers. The composer sits on the keyboard (offset from the real stack header
height and the home-indicator inset). The long-press sheet, unread divider, cannot-post bar and
archived banner come with M1b.3 to M1b.6; until then a one-line notice replaces the composer.

M1b.3 as built: a long-press on a bubble opens the sheet only when it has an item; the items come
from the `Abilities` read model (`author_edit`, `author_tombstone`, `moderator_tombstone`, which
already carry the archive rule) and the message's own facts (mine, counted, not removed), in
`src/ui/message_sheet.ts`. A removed or not-counted message offers nothing; a moderator's own
message offers Delete, not Remove. The sheet and its confirmation are one RN `Modal` whose content
switches, so the stack header is covered and iOS never presents a second modal mid-dismiss. The
sheet holds a message id and is re-read from the timeline, so it closes when the message is
removed elsewhere or the thread is archived. Edit puts the message's text in the composer under an
"Editing message" bar with Cancel and Save; the saved draft is flushed first and comes back
unchanged after Save or Cancel, and edit keystrokes are never saved as a draft. The bubble declares
the sheet as its accessibility action ("Message actions", `activate` on iOS, `longpress` on
Android) with a hint, and the backdrop is hidden from screen readers; VoiceOver itself was not run.
Not yet in the sheet at M1b.3: Copy (added at M1b.5)
and Details (added at row 702, partial: see Message details). At the largest text size the confirmation sentence scrolls inside the card.

M1b.4 as built: on open, a divider with its count ("3 unread", read out as "3 unread from here")
sits above the first unread id, after that message's day separator, and ends an author run. It
stays where it was while the screen is open, although the screen marks what it shows at once; it
is gone on the next open. A message the timeline calls arrived later carries "↑ Arrived later" as
its own caption, in words, and the bubble's screen-reader label says it too; the caption stays
while the screen is open. The Threads tab counts an arrived-later message as unread like any
other. The list does not scroll to the divider: with more unread than fit, the divider can sit
above the first screen.

M1b.5 as built: when this key cannot post, a bar replaces the composer with one line that gives the
reason and who can fix it: "The admin took back posting in this thread from you. Only the admin can
give it back." for a revoked grant, a renew line for a lapsed one, "You were not given posting in this
thread. Ask the admin." for none, the removed line when the group removed this key, and the
archived line until M1b.6's banner. A message of mine the judge does not count is a dashed,
muted bubble (not reduced opacity, so its text keeps its contrast in both themes) with "Not
counted", the judge's reason, and a "Copy text" button beside it; Copy text is also a named
accessibility action on the bubble, whose label includes the reason. The long-press sheet now
offers Copy first for every message with text (Copy only on a not-counted message, or once the
thread no longer takes changes from this key), so no bubble is selectable; the screen reader hears
"Copied". Details was added at row 702: it is offered for every message, removed and not counted included,
and opens the partial Message details screen.

M1b.6 as built: in an archived thread a banner, "Archived. No new messages.", replaces the composer for
every key, the moderator included, and comes before any reason about this key (removed, revoked); it
appears while the screen is open as soon as the archive arrives. There is no successor link: rollover
needs G-2 and the Thread replica records no successor, so nothing in M1 names one. The thread screen's
header has an "Info" button (screen-reader name "Thread info") that pushes Thread info: the title, the
"Archived. No new messages." line when archived, Messages (counted, not removed), Signed entries against
4,000 and Size against 8 MB (8 MiB, shown as MB), and a note that a thread near either limit is continued
in a new thread, which this app can't do yet. Archive thread is shown only to a key whose Abilities allow
`archive_thread` and only while the thread is not archived (the judge would honor a second archive; 01 has
no unarchive). It confirms first: "Archive this thread for the group? No one can post, edit or delete
messages in it again. This can't be undone. Its messages stay in the thread." Continue in a new thread and
the near-threshold prompt are not shown (G-2). The screen scrolls, so accessibility sizes do not clip. The
Info label is capped at 1.5x text size so it does not push the title out of the header.

**Message details.** Author name and key check, first-seen time labelled as "first on this
phone", delivery, standing, edit history count, and "Verify" which opens the op in Verify.

*As built (row 702): partial.* The screen ships without the Verify action (here and in the navigation at the
top), without delivery, and with an edited flag (Yes or No) rather than an edit-history count; all three are
deferred to row 715, which also covers dependency ids and the remover's identity. It shows the author's name
and key check, the message id, counted or not counted with the judge's reason, edited, who removed it by role
only, and one sentence on why the post is where it is. There are no timestamps of any kind, so the
"first on this phone" time is not shown either: posts are ordered by the group's shared rule, not by time. A
post the thread captions "Arrived later" says it was unread and sorted above a post this phone had already
marked (the positional rule over the read marker, not an arrival time and not a claim that the post was on
screen). A post of mine the group does not count says it is listed after the counted posts. The screen takes the
replica, the message id and that merged flag as route parameters, and keeps the flag only when the projection
flags the post or the open thread screen on that replica still holds its caption, so a route flag alone never
claims a late arrival. Core tests cover the view logic; the route file is not render-tested.

**Thread info.** Title, message and op counts, size against the rollover thresholds (4,000
ops, 8 MiB), Archive (moderator), Continue in a new thread (moderator and admin abilities).

## People tab

**Reads** `Roster`, `InvitationDesk`, `Abilities`.

- Rows: identicon, petname (or key check if none), role pill (Admin, Moderator), "you".
- Tap a person: set the name you gave, compare key check, see "Started this group" if root.
- Actions on a person, each shown only to the key that can sign it (as built in row 638, `src/ui/person_view.ts`):
  Remove from group (admin holder; only where the command's own target checks pass, read from the Roster's
  `removeRefusal`: not for me, the person who started the group, someone holding admin or moderator in the Space or
  a held Thread, a member whose grant this key can't revoke or who passed access on, or while a referenced Thread
  is not on this phone), Make moderator (wherever some replica's moderator is not yet theirs and this key may hand
  on every such one, so a Group whose Space moved before a Thread can be repaired; not while a referenced Thread is
  missing), Transfer admin (the admin holder). Nothing is offered in the removed phase, for a key not in the
  roster, or for a member whose removal is pending. Each opens a confirmation (`ConfirmDialog`); a refusal is shown in words.
- Invite button and Invitations in progress as described above.

| Action | Confirmation copy |
|---|---|
| Remove from group | "Remove {name} from the group? Their posts already on this phone keep counting. Any this phone has not received yet, and any they make later, stop counting for everyone. This can't be undone: what stops counting stays uncounted. To let them back in, an admin has to send them a new invitation. They keep everything already on their phone, and the relay may still let their key connect." |
| Make moderator | "Make {name} the moderator of the group and of every thread on this phone? You stop being moderator. This can't be undone by you: only {name} can hand it back." |
| Transfer admin | "Make {name} the admin? You stop being admin and can no longer invite or remove people. This can't be undone by you: only {name} can hand it back." |

Row 638 replaced the earlier removal copy: relay admission is unchanged by a removal (05 G-1(c)), so the app never
says the person stops receiving messages.

| State | Shown |
|---|---|
| Only me | "Just you so far." plus Invite |
| Removal not yet reconciled | "Removing…" on the row. Derived in the app: `Roster.removalPending` is a `remove_member` this phone authored that the relay has not acknowledged yet. |
| I was removed | The problem card over the readable tabs (`SessionBanner`), not a separate screen: "You've been removed from this group. What's on this phone stays readable." Export available. A command that still reaches the session refuses with "You were removed from this group, so this phone signs nothing in it." My posts not counted for a revoked posting while I am removed say "Not counted. Your posting was taken back, and you are no longer in the group." |
| Admin's phone is lost | No recovery action exists. Group states this under Safety. |

## Group tab

**Reads** `GroupSummary`, `LinkStatus`, `AuditView`.

- **Relay.** The hosting sentence, relay address, connection per thread, waiting count, Sync
  now, and a "Pause sync" switch (the person-facing form of the M0 offline toggle).
- **Safety.** What is and is not protected, in plain lines: readable by the relay operator;
  no recovery if this phone is lost; text only. For losing the admin's phone it uses the
  contract's wording and nothing stronger: the group does not survive that today, and handing
  admin to someone else beforehand is the only handoff. In dev builds using demo identities it
  adds that the demo keys are public, so anyone can post as them. In demo builds it also adds the demo
  relay line (row 632): anyone can join the demo relay with any key and get a copy of the demo
  group, its operator can read everything on it and can withhold or drop any of it, and getting onto
  the relay is not getting into a group.
- **Demo bar, "This phone's key" (row 632, demo builds only: a dev build, or a build made with
  `EXPO_PUBLIC_TREEHOUSE_DEMO=1`, like the rest of the demo bar).** A third demo choice beside the two
  public demo identities. It runs the same onboarding and join ceremony as a release build; the
  device key asks the demo relay to let it connect when it is created, and the bar shows one status
  line: not asked yet, the Group's relay is not the demo relay (nothing is asked), asking, can connect for about N more hours (not the same as being in a group), reconnecting
  after the relay restarted, not taking more from this key (reading still works, new posts stay on
  this phone), the key's time on the relay is up, no demo access on this relay (the key connects
  only if the operator listed it), the relay already lists this key, the relay turned the key away
  (nothing more is sent until Reconnect), full, too many phones connecting, could not reach the
  relay, or a later answer means the key must connect another way (the app redials by itself; reading and
  sending stop until Reconnect only if that redial fails). The join screen shows the line and Reconnect when the
  join is stopped, and always "Use a public demo identity" (row 675). While the key can connect, the line also states
  the share left in the relay's last admit answer. A choice that connected is kept across a relaunch on the same demo
  origin, this phone's key only once a join is past its key or a Group is saved (row 645). An admitted key is never
  called joined, invited or a member. Leaving this choice from onboarding, before there is a join record, needs a
  relaunch, since onboarding has no demo bar.
- **Relay, "Demo: the relay lost its copy" (row 625, demo builds only; Core tier, never seen on a simulator).**
  A demo-labelled section inside the Relay card, below Sync now. Its component and every word of it live in
  `src/demo`, so a release bundle holds none of it. One button, "Check the relay's copy", gives one line per
  route: "Group: the relay has 0 of this phone's 9", "General: the relay has 2 of this phone's 14". When the
  relay holds something this phone does not, the line adds how many, and the section says: "The relay holds
  items this phone does not have, so this phone does not send its copy. Sync now first. If they still differ,
  compare in Verify & audit." When everything matches it says the relay already holds everything this phone holds. Otherwise one
  action appears, "Send this phone's copy to the relay", behind a confirmation: "This sends what this phone
  holds and has checked for this group (N items) back to the relay at <address>, so others can get it again.
  Nothing new is signed. It can only send what this phone has: anything that reached the relay but never
  reached this phone is not in it. The relay's operator can read everything this phone sends and can withhold
  it." The last sentence is the Plan 177 D1 rule. The confirm button is "Send copy". The result is "Sent N. The
  relay now lists everything this phone held when the copy started. Its operator can still withhold any of
  it." (row 681: the relay's advertise is checked against the ids held at the start, and an advertised id
  is not a promise to serve it) or a stop line:
  - `read_only`, nothing accepted: "The relay took nothing from this phone. This phone's key may not be listed
    for sending, its share may be used up, or the relay may be full. Its operator can say which." (One relay
    reason covers all three.)
  - `read_only` after some were accepted: "The relay stopped taking more after N items. It may be full, or this
    key's share may be used up. What it took stays." (The phone cannot tell those two apart.)
  - `unavailable`: "The relay could not save what was sent. Try again later."
  - `rate_limited`: "The relay is busy. Try again in a minute."
  - `pending` or `rejected`: the relay would not take one item, sending stopped, what it took stays.
  A refusal before any connection is one line each (sync paused, no relay access, no group held, history
  check failed, key mismatch, already running). Leaving the app stops a running check or send and says some
  items may already have been sent and to check again. A connection failure says some items may already have been
  sent and to check again. The word "restore" is never used: the phone cannot know whether it holds the whole
  history. No line in this section points to Re-sync, which against an emptied relay opens an empty group.
- **My key.** Key check, where it is stored, and that it cannot be moved to another phone.
- **Verify & audit.** Per replica: op count, frontier, relay generation, matches-relay (a retained
  match reads "changed since the last comparison" while the route is not live or ops wait), every
  grant with its state (usable, revoked, lapsed), and every op that is not counted with its
  reason. Read-only. This is where protocol words are allowed.
- **Export.** Save the held Space frames to a file (the existing D-31 export shape). As built
  (M1b.7) the app writes the file into its own documents directory under lattice-client's suggested
  name, says "Saved as {name}", and opens the share sheet on the file so iOS offers "Save to Files".
  If the write fails it shares the D-31 text instead (the M1a.7 behaviour). A refusal names
  `no_space` or `export_failed` with one line of copy.

As built at M1b.7: Verify & audit is a pushed screen from the Relay card. Grant states are worded
usable, revoked, lapsed or "not usable" (a grant neither live nor revoked nor lapsed); facts with
no relay result yet say "Not compared yet". The Pause sync switch follows the person's setting, not
the pill. Safety lists: readable by the relay operator; no recovery if this phone is lost; the
lost-admin line in Plan 178's terms; text only; Delete and Remove leave synced copies in the signed
history; and, in dev builds, the demo-keys line. My key says whether the key is in the Keychain or
is a test key the build loaded, and that it cannot be moved to another phone.

## Problem screens

| `SessionStatus` | Says | Offers |
|---|---|---|
| `identity_mismatch` | by reason (M1b.2): `outbox_other_key` "The key on this phone doesn't match the saved group."; `key_unavailable` "This phone's key can't be opened right now. Unlock the phone and open Treehouse again."; `key_missing` "This phone holds a saved group but not the key that goes with it." | Export, contact admin. Never "reset". |
| `history_invalid` | "Saved group data failed its check." with the reason code | Export, re-sync from relay into a fresh store after confirmation |
| `removed` | as above | Export |

As built at M1a.7, the re-sync confirmation says that posts in the failed store that never
reached the relay are not sent and are not in the saved file, and a failed carry-over of the
earlier version's data is shown as `history_invalid` with reason `carry_over: ...`; that data
stays on the phone untouched.

## Accessibility and platform notes

- Every state mark has a text label for screen readers; colour is never the only signal.
- Identicon colour is paired with the petname or key check everywhere.
- Dynamic type, dark mode and reduced motion are honoured from M1, not retrofitted.
- Android back gesture closes sheets before screens; ceremonies ask before discarding.
- QR screens raise brightness and keep the screen awake while shown.
