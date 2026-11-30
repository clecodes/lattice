# M2 exit run on two simulators against a local relay (row 624)

2026-11-30, about 19:35 to 20:07 UTC. Tier: **Simulator**. Exit criterion (06): "a fresh install with its own key
joins a Group on a local relay through the app alone and posts".

## Setup

- Branch `claude/624-mobile-m2-people-admin` at `0a97642aa` (equal to origin when the run started). The existing
  dev build (`Treehouse.app` in DerivedData; no native module added since it was built).
- **Joiner**: iPhone 17, iOS 26.5 (C6AA2B68). Fresh install: `simctl uninstall`, `simctl keychain reset` (a
  Keychain seed survives an uninstall), `simctl install`. Metro on port 8652 from this worktree,
  `EXPO_PUBLIC_TREEHOUSE_DEMO=0 expo start --clear` (no `CI`).
- **Admin**: iPhone 17 Pro, iOS 26.5 (0CD290A4), the existing install. Metro on port 8653,
  `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=http://127.0.0.1:4177 expo start --clear`. The admin is the loopback demo's
  **demo-founder** role (seed served by the loopback server), not a key this phone created. The Group tab showed
  key check `1P5mcuVS2A` (the founder key in the loopback manifest) and the relay routes `ws://127.0.0.1:54091`
  and `:54092`, which `lsof` showed held by this run's BEAM relay.
- **Relay**: `npm run ceremony:relay -- 4177 --join-request '<the joiner's request>' --watch`, started after the
  joiner showed its join request. The relay's manifest is fixed at start (G-1), so the script wrote the joiner's
  key and default realm (`m-334daa265713`) into it: this is the scaffolding that stands in for G-1, not something
  the app did.
- Every launch, tap, text entry, paste and screenshot went through the T3 device tools (`agent-device`).
  Artifacts moved between simulators by `agent-device clipboard read` on one device and `agent-device clipboard
  write` on the other; the app's Paste then raised iOS's "Allow Paste" alert, pressed through `agent-device`.
- Device trouble: once, early on the joiner, `agent-device` commands answered "Daemon request timed out" (load
  average about 720); after `device_close` failed ("Could not communicate with device support"), `device_open`
  again and `open` (no relaunch) recovered the session. No other workaround was used.

## Beats

| # | Beat | Side | File |
|---|---|---|---|
| 1 | Welcome on a fresh install | joiner | `m2_exit_01_joiner_welcome_fresh_install.png` |
| 2 | Trust card | joiner | `m2_exit_02_joiner_trust_card.png` |
| 3 | Key created (key check `LfRFJqis5R`), Choose | joiner | `m2_exit_03_joiner_key_ready_choose.png` |
| 4 | Join a group: the join request shown, Copy | joiner | `m2_exit_04_joiner_join_request.png` |
| 5 | Admin on the local relay (Group tab, routes, Live) | admin | `m2_exit_05_admin_group_tab_local_relay.png` |
| 6 | People before (You, demo-neighbor, Invite) | admin | `m2_exit_06_admin_people_before.png` |
| 7 | Invite: Paste their join request | admin | `m2_exit_07_admin_invite_paste_request.png` |
| 8 | Is this them? key check `LfRFJqis5R` (matches beat 3), name "Robin" | admin | `m2_exit_08_admin_is_this_them_petname.png` |
| 9 | Create invitation, Show the offer (relay watch: invitations 1) | admin | `m2_exit_09_admin_show_offer.png` |
| 10 | Offer pasted, Review (group check, hosting sentence) | joiner | `m2_exit_10_joiner_review_offer.png` |
| 11 | Confirm, checked, Show your acceptance | joiner | `m2_exit_11_joiner_show_acceptance.png` |
| 12 | **Relaunch mid-ceremony** (`open --relaunch`): resumed at Show your acceptance (the screenshot is after the relaunch); the acceptance text read from the accessibility tree before and after, and the copied text, have one sha256 (`m2_exit_run_notes.txt`) | joiner | `m2_exit_12_joiner_relaunched_resumed_at_acceptance.png` |
| 13 | People: Invitations in progress, Robin, "Waiting for their acceptance", Resume, Revoke | admin | `m2_exit_13_admin_people_invitation_in_progress.png` |
| 14 | Resume, Next, Paste their acceptance | admin | `m2_exit_14_admin_paste_acceptance.png` |
| 15 | Acceptance pasted, Admit panel naming Robin | admin | `m2_exit_15_admin_admit_panel.png` |
| 16 | Admit; Done reads "On relay. Their phone can now finish joining." (relay watch: admits 1, grants 1). That it first read "Saved on this phone…" with Close disabled is from the accessibility tree only, no still | admin | `m2_exit_16_admin_done.png` |
| 17 | You're in (that no action was taken on the joiner between beats 12 and 17 is the operator's account; a still cannot show it) | joiner | `m2_exit_17_joiner_youre_in.png` |
| 18 | Open, General, post `m2x-1 …`, "On relay" (relay watch printed the post) | joiner | `m2_exit_18_joiner_posted.png` |
| 19 | People roster: Robin as a member, no invitation in progress | admin | `m2_exit_19_admin_people_roster_robin.png` |
| 20 | The joiner's post under "1 unread", named Robin | admin | `m2_exit_20_admin_sees_joiner_post.png` |
| 21 | Person screen: Robin, key check `LfRFJqis5R`, Name you gave | admin | `m2_exit_21_admin_person_robin.png` |
| 22 | Second join request (`test/support/join_request.mts`, a throwaway key, key check `0sNpCnJQeB`) pasted, named "Sam", invitation created; People shows it in progress | admin | `m2_exit_22_admin_people_second_invitation_in_progress.png` |
| 23 | Revoke from People: confirmation "Revoke the invitation for Sam? Their offer stops working." | admin | `m2_exit_23_admin_revoke_confirm.png` |
| 24 | After Revoke: Sam's row gone (relay watch: space revokes 1) | admin | `m2_exit_24_admin_people_after_revoke.png` |
| 25 | Joiner's People: the admin by key check with Admin, Moderator, Started this group; You; no Invite | joiner | `m2_exit_25_joiner_people_tab.png` |

Text evidence:

- `m2_exit_observer.txt`: `test/support/m2_exit_observe.mts`, a read-only pull of the relay's Space and Thread
  frames over its own carrier connection (as demo-founder, handshake only), judged by lattice-client's
  `observeTreehouse`. It imports no app code and nothing from `test/support`. It records, honored and with 0 not
  counted: exactly one `issue_invitation` and one `admit_member` for the joiner's key; members
  `["demo-neighbor","joiner"]`; one Thread grant to the joiner (ops `post`, `author_edit`, `author_tombstone`);
  one `revoke_invitation`, revoking the invitation issued to key `0sNpCnJQeB` (Sam), none of the joiner's; the
  joiner's one post `m2x-1 first post from the fresh install after joining`.
- `m2_exit_run_notes.txt`: the acceptance hashes for beat 12, the fresh-install `simctl` commands and the relay
  route ownership seen with `lsof` (operator's notes written after the run from scratchpad files and command output).
- `m2_exit_relay_watch.txt`: the relay script's `--watch` lines. Not independent: it uses `test/support`'s
  ceremony harness.

**Shared judge.** The phones and the observer all use lattice-client's judge (`observeTreehouse`), so the observer
checks the app's sync, store, sagas and screens against what the relay holds, not the judge. No `Lattice.Sim`
comparison ran.

## Findings

- **First tap on Create invitation only dismisses the keyboard** (seen twice, for Robin and for Sam): with the
  name field focused, the first press of Create invitation closed the keyboard and did nothing else; a second
  press created the invitation. Cause, from the source: the Invite screen renders inside `Page`
  (`src/ui/OnboardingParts.tsx`), whose `ScrollView` sets no `keyboardShouldPersistTaps` (React Native's default
  `"never"`), so a tap outside the focused field first dismisses the keyboard; the Person screen's Save and the
  onboarding pages share `Page` too (not seen there). Not fixed here (a layout prop with no meaningful Core test);
  listed in Known gaps.
- The joiner's People row for the admin shows a key check, not a name, because the joiner gave no name (expected).

## Not run

- QR (M2.3); Share sheets (Copy only); the Person screen's Save or Clear; Cancel at Is this them?
- The admin was the demo-founder role on a demo-enabled dev build, not an admin who onboarded through the app.
- The relay admitted the joiner because its key was written into the manifest at start (G-1 scaffolding); the
  public demo relay (M2.0) was not used.
- A relaunch on the admin side mid-ceremony; a joiner relaunch at any step other than Show your acceptance.
- A revoke of an invitation whose offer a phone had already pasted (the revoked invitation's key had no phone).
- `Lattice.Sim` comparison; VoiceOver; dark mode; large text; Android.
- Physical devices.
