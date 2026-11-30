# Simulator pass 2: own-key join over demo admission (row 632) and relay loss (row 625)

2026-11-30, from about 22:41 UTC. Tier: **Simulator** at most, and only where a file below shows the beat. Branch
`claude/644-simulator-pass` (from `origin/claude/demo-stack-3` at `6ce4fdd1a`). Everything ran against a local relay on
this Mac; the public demo relay was not contacted.

## Setup

- **Relay**: one process for both beats, `test/support/loopback_demo_server.mts 4187 --demo-admission --allow-wipe
  --allow-restart` (tsx run directly, stdin from a FIFO), origin `http://127.0.0.1:4187`, relay routes
  `ws://127.0.0.1:62805` (Space) and `:62806` (Thread). `--allow-restart` and the `ADMIT_FORWARDED` lines are added in
  this branch (test support only): a `restart` line restarts the relay on the same manifest, ports, keys and logs
  (demo admissions are forgotten), and every forwarded `POST /demo/admit` prints its time and status (never the key).
  Its output is `sim2_relay_log.txt`.
- **Metro**: one Metro for both simulators, port 8671, from this worktree, `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=
  http://127.0.0.1:4187 expo start --clear --port 8671`, no `CI`. Both phones ran the existing dev build (demo build).
- **Joiner, own key**: iPhone 17, iOS 26.5 (C6AA2B68). Fresh install: `simctl uninstall`, `simctl keychain reset`,
  `simctl install` (`sim2_a_fresh_install_commands.txt`, exit 0 each; container birth times in
  `sim2_a_fresh_install_containers.txt`: both born 22:42:50Z, data container held only SplashBoard files). The first
  launch opened as the default demo role ("Started this group", key check `ZSNNbXNdm3`), because the demo role is not
  persisted; the demo bar's "This phone's key" was then chosen, which started onboarding at Welcome (still a01).
- **Admin**: iPhone 17 Pro, iOS 26.5 (0CD290A4), the existing install, relaunched, as the loopback demo's
  **demo-founder** role (key check `ZSNNbXNdm3`, seed served by the loopback server). Scaffolding: not an admin who
  onboarded in the app.
- Every launch, tap, text entry, paste and screenshot went through the T3 device tools (`agent-device`); text moved
  between simulators with `agent-device clipboard read` and `clipboard write`, and each Paste raised iOS's Allow
  Paste alert, pressed through `agent-device`. Exceptions: `simctl` for uninstall, keychain reset, install and
  container paths, and one `simctl pbpaste` read on the joiner used to check the clipboard (no write). That input
  went this way is the operator's account; the run log (`sim2_run_log.txt`) lists the steps with times, but it was
  begun at 22:43:46Z, after the relay start (the observer's trial pull at 22:41:49Z is not committed).
- Each still `sim2_<beat>.png` (402x874, points) has a `sim2_<beat>.txt` beside it: the accessibility tree read with
  `agent-device snapshot` right after the still, headed with the device id and time. The device in that header is
  the operator's labelling (the agent-device binary used is bound to one simulator); the stills themselves tell the
  phones apart by key check (`2DV7dZShsu` joiner, `ZSNNbXNdm3` admin).
- **Observer**: `clients/treehouse-mobile/test/support/sim2_observe.mts`, modelled on `m2_exit_observe.mts`. It
  imports no app code and nothing from `test/support`; it signs only the carrier handshake as demo-founder (seed
  fetched from the loopback server, never printed), pulls both routes, prints every frame id in full (sorted) with
  a sha256 of the sorted list, the pulled bytes, and what lattice-client's `observeTreehouse` honors. **The phones
  and the observer share lattice-client's judge**, so the observer checks the app's sync, store, sagas and screens
  against what the relay holds, not the judge. No `Lattice.Sim` comparison ran.

## Beat A: own-key join over demo admission (row 632)

| # | Beat | Side | File |
|---|---|---|---|
| A1 | Welcome after choosing "This phone's key" on the fresh install | joiner | `sim2_a01_joiner_welcome_own_key.png` |
| A2 | Trust card | joiner | `sim2_a02_joiner_trust_card.png` |
| A3 | Key created, key check `2DV7dZShsu`; the relay log shows the first `ADMIT_FORWARDED status 200` at 22:44:09.177Z, the second the key was created | joiner | `sim2_a03_joiner_key_ready_choose.png`, `sim2_relay_log.txt` |
| A4 | Join request shown (copied: `sim2_a_join_request.txt`) | joiner | `sim2_a04_joiner_join_request.png` |
| A5 | Admin on the local relay (Group tab, routes `:62805`, `:62806`, Live) | admin | `sim2_a05_admin_group_tab_local_relay.png` |
| A6 | People before: You and demo-neighbor (`Key check ZDojPTuFqV`), Invite | admin | `sim2_a06_admin_people_before.png` |
| A7 | Invite: Paste their join request | admin | `sim2_a07_admin_invite_paste_request.png` |
| A8 | Is this them? key check `2DV7dZShsu`, name "Robin" typed, keyboard up | admin | `sim2_a08_admin_is_this_them_keyboard_up.png` |
| A9 | **Create invitation acted on the first tap**: one coordinate press with the keyboard up (still A8); the next tree is "Putting the invitation on the relay" | admin | `sim2_a09_admin_after_one_tap_create_invitation.png` |
| A10 | Show the offer (copied: `sim2_a_offer.txt`) | admin | `sim2_a10_admin_show_offer.png` |
| A11 | Offer pasted: Review with group check `QAqMsotIFK`, both relay routes, the hosting sentence | joiner | `sim2_a11_joiner_review_offer.png` |
| A12 | Confirm, Show your acceptance (copied: `sim2_a_acceptance.txt`) | joiner | `sim2_a12_joiner_show_acceptance.png` |
| A13 | Acceptance pasted, Admit panel naming Robin | admin | `sim2_a13_admin_admit_panel.png` |
| A14 | Done: "On relay. Their phone can now finish joining." | admin | `sim2_a14_admin_done.png` |
| A15 | You're in (the stale "Copied" line again, as in the M2 exit run) | joiner | `sim2_a15_joiner_youre_in.png` |
| A16 | **Admission status line** in the demo bar: "This phone's key can connect to the demo relay for about 24 more hours. That is not the same as being in a group: you still need an invitation to post." and the demo relay line (who can read, who can withhold) | joiner | `sim2_a16_joiner_group_tab_own_key_status.png` |
| A17 | **Hosting copy** on the Relay card: "The relay keeps a readable copy of this group. Its operator can read it …"; summary "3 members · 1 of 12 threads · You are a member" | joiner | `sim2_a17_joiner_group_tab_hosting_copy.png` |
| A18 | Post `sim2-a1 first post from this phone's own key`, "On relay" | joiner | `sim2_a18_joiner_posted.png` |
| A19 | People roster with Robin | admin | `sim2_a19_admin_people_roster_robin.png` |
| A20 | Person screen: Robin, key check `2DV7dZShsu` (reached by a mis-aimed tap meant for the Threads tab) | admin | `sim2_a20_admin_person_robin.png` |
| A21 | Threads row: "Robin: sim2-a1 … 1 unread" | admin | `sim2_a21_admin_threads_row_joiner_post.png` |
| A22 | The joiner's post in General, named Robin | admin | `sim2_a22_admin_sees_joiner_post.png` |
| A23 | Relay restarted (`RELAY_RESTARTED` 22:51:20.988Z); **one** re-admit, `ADMIT_FORWARDED status 200` at 22:51:22.471Z, and no other admit in the log; the demo bar again reads "can connect … about 24 more hours", Live. The "restarted … Reconnecting" line was never on screen when a still was taken (the re-admit took 1.5 s) | joiner | `sim2_a23_joiner_after_relay_restart_readmitted.png`, `sim2_relay_log.txt` |
| A24 | Second post `sim2-a2 second post after the relay restarted`, both posts "On relay" | joiner | `sim2_a24_joiner_second_post_after_restart.png` |
| A25 | Admin sees both posts named Robin | admin | `sim2_a25_admin_sees_second_post.png` |

Observer (independent pull, shared judge): `sim2_observer_a1_after_join_post.txt` (22:51:03Z, after A18): one
`issue_invitation` and one `admit_member` for the joiner's key `2DV7dZSh…`, members `["joiner","demo-neighbor"]`, one
Thread grant to the joiner, one post by the joiner, 0 not counted. `sim2_observer_a2_after_restart_post.txt` (after
A24): Space unchanged (7 frames, same id hash), Thread 6 frames, posts `sim2-a1` and `sim2-a2` by the joiner, 0 not
counted. That the joiner dialled under its derived `demo-key-…` realm is not shown by any file here (the relay log
does not print realms); that admission came from the phone rests on the `ADMIT_FORWARDED` times matching A3 and A23.

**Budget.** No line on screen showed a byte budget: the admitted line names only the time left
(`src/demo/copy.ts`; the budget appears only in the `read_only` line, which never showed). The relay's 32 KiB share
was not reached: the observer's pulls total about 10 KB for both routes after A24.

## Findings (Beat A)

- The keyboard-tap fix (`keyboardShouldPersistTaps="handled"` on `Page`) is on this branch and Create invitation
  acted on the first tap with the keyboard up (A8, A9). One observation, one screen.
- You're in keeps a stale "Copied" line (A15), as before. Cosmetic; not fixed.
- Ref presses often did not act and coordinate presses did (agent-device; not an app finding).
