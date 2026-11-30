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
  `sim2_a_fresh_install_containers.txt`: both born 22:42:50Z, data container held only SplashBoard files). **The
  operator's account, with no still:** the first launch opened as the default demo role ("Started this group", key
  check `ZSNNbXNdm3`), because the demo role is not persisted, and the demo bar's "This phone's key" was then tapped
  (one run-log line, 22:43:48Z). The first still, a01, is already Welcome, with no demo bar and no key check. The
  choice itself is corroborated later: a16 shows "This phone's key" selected with key check `2DV7dZShsu`.
- **Admin**: iPhone 17 Pro, iOS 26.5 (0CD290A4), the existing install, relaunched, as the loopback demo's
  **demo-founder** role (key check `ZSNNbXNdm3`, seed served by the loopback server). Scaffolding: not an admin who
  onboarded in the app.
- Every launch, tap, text entry, paste and screenshot went through the T3 device tools (`agent-device`); text moved
  between simulators with `agent-device clipboard read` and `clipboard write`, and each Paste raised iOS's Allow
  Paste alert, pressed through `agent-device`. Exceptions: `simctl` for uninstall, keychain reset, install and
  container paths, and one `simctl pbpaste` read on the joiner used to check the clipboard (no write). That input
  went this way is the operator's account; the run log (`sim2_run_log.txt`) lists the steps with times, but it was
  begun late: its "relay started" line is stamped 22:43:46Z, after the fresh install (22:42:50Z) that the relay start
  preceded (the observer's trial pull at 22:41:49Z is not committed). The run log is the operator's own notes, not
  tool output: where a beat rests on it alone, the row says so. It lists `sim2_a22` twice (22:51:02Z and 22:51:14Z):
  the still was captured twice and the second file kept.
- **Relay log lines**: `ADMIT_FORWARDED` comes from test-support code added in this branch with no test of its own
  (nothing under `clients/treehouse-mobile` references `ADMIT_FORWARDED`, `logAdmits`, `--allow-restart` or
  `RELAY_RESTARTED` outside the support files). It prints only after a forward completes, and never the key. So the
  admit counts below are counts of logged lines, not of admits the relay received: a path that skipped the line
  would go unseen. The stdin `restart` branch is likewise untested.
- Each still `sim2_<beat>.png` (402x874, points) has a `sim2_<beat>.txt` beside it: the accessibility tree read with
  `agent-device snapshot` right after the still, headed with the device id and time. The device in that header is
  the operator's labelling (the agent-device binary used is bound to one simulator); the stills themselves tell the
  phones apart by key check (`2DV7dZShsu` joiner, `ZSNNbXNdm3` admin).
- **Observer**: `clients/treehouse-mobile/test/support/sim2_observe.mts`, modelled on `m2_exit_observe.mts`. It
  imports no app code and nothing from `test/support`; it signs only the carrier handshake as demo-founder (seed
  fetched from the loopback server, never printed), pulls both routes, prints every frame id in full (sorted) with
  a sha256 of the sorted list, the pulled bytes (the JSON size of the pulled frames, not what the relay meters
  against the demo share), and what lattice-client's `observeTreehouse` honors. **Hash separator**: the committed
  outputs were made while the script joined the ids with a literal backslash-n (`"\\n"` in the source), not a
  newline, despite its label; every printed hash in those files is the backslash-n hash, and the label inside them is
  wrong. `sim2_observer_hashes.txt` recomputes both hashes for every list from the committed `  id` lines (e.g. the
  Space list: backslash-n `67517c7b…`, newline `902b456a…`). The script now joins with a newline, but that fix was not
  rerun against a relay, and the outputs were not regenerated. Identity below rests on the full id lists and their
  diff; the hashes only repeat it. **The phones
  and the observer share lattice-client's judge**, so the observer checks the app's sync, store, sagas and screens
  against what the relay holds, not the judge. No `Lattice.Sim` comparison ran.

## Beat A: own-key join over demo admission (row 632)

| # | Beat | Side | File |
|---|---|---|---|
| A1 | Welcome after choosing "This phone's key" on the fresh install | joiner | `sim2_a01_joiner_welcome_own_key.png` |
| A2 | Trust card | joiner | `sim2_a02_joiner_trust_card.png` |
| A3 | Key created, key check `2DV7dZShsu`; the relay log shows the first logged `ADMIT_FORWARDED status 200` line at 22:44:09.177Z, the second the key was created (untested logging, see Setup) | joiner | `sim2_a03_joiner_key_ready_choose.png`, `sim2_relay_log.txt` |
| A4 | Join request shown (copied: `sim2_a_join_request.txt`) | joiner | `sim2_a04_joiner_join_request.png` |
| A5 | Admin on the local relay (Group tab, routes `:62805`, `:62806`, Live) | admin | `sim2_a05_admin_group_tab_local_relay.png` |
| A6 | People before: You and demo-neighbor (`Key check ZDojPTuFqV`), Invite | admin | `sim2_a06_admin_people_before.png` |
| A7 | Invite: Paste their join request | admin | `sim2_a07_admin_invite_paste_request.png` |
| A8 | Is this them? key check `2DV7dZShsu`, name "Robin" typed, keyboard up | admin | `sim2_a08_admin_is_this_them_keyboard_up.png` |
| A9 | **After Create invitation, the next step**: the tree is "Putting the invitation on the relay", keyboard still partly on screen. The stills (A8 22:46:00Z, A9 22:46:09Z) are equally consistent with one press or two in those nine seconds; that it took exactly one synthetic coordinate press is the operator's account (`sim2_run_log.txt`). So the first-tap problem did not recur in one operator-observed run; the files do not show it fixed | admin | `sim2_a09_admin_after_one_tap_create_invitation.png` |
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
| A23 | Relay restarted (`RELAY_RESTARTED` 22:51:20.988Z); **one** logged re-admit line, `ADMIT_FORWARDED status 200` at 22:51:22.471Z, and no other admit line before the wipe (the third line, 22:55:09.957Z, is beat B's, B4); the demo bar again reads "can connect … about 24 more hours", Live. The "restarted … Reconnecting" line was never on screen when a still was taken (the re-admit took 1.5 s) | joiner | `sim2_a23_joiner_after_relay_restart_readmitted.png`, `sim2_relay_log.txt` |
| A24 | Second post `sim2-a2 second post after the relay restarted`, both posts "On relay" | joiner | `sim2_a24_joiner_second_post_after_restart.png` |
| A25 | Admin sees both posts named Robin | admin | `sim2_a25_admin_sees_second_post.png` |

Observer (independent pull, shared judge): `sim2_observer_a1_after_join_post.txt` (22:51:03Z, after A18): one
`issue_invitation` and one `admit_member` for the joiner's key `2DV7dZSh…`, members `["joiner","demo-neighbor"]`, one
Thread grant to the joiner, one post by the joiner, 0 not counted. `sim2_observer_a2_after_restart_post.txt` (after
A24): Space unchanged (7 frames, same id hash), Thread 6 frames, posts `sim2-a1` and `sim2-a2` by the joiner, 0 not
counted.

**Member counts**: the phones say "3 members" (a17, b04) and the admin said "2 members" before the join (a05), while
every observer output prints members `["joiner","demo-neighbor"]`. From the source, not from any still: the app counts
the Space root, admin, moderator and members together (`src/session/projections/group_summary.ts`,
`groupMemberKeys`), while the judge's `members` set is filled only by `admit_member`
(`clients/lattice-client/src/treehouse.ts`), so the founder, the Space's genesis admin, is counted by the app and not
listed by the judge. 2 + joiner = 3, and the judge's two plus the founder = 3.

That the joiner dialled under its derived `demo-key-…` realm is not shown by any file here (the relay log
does not print realms); that admission came from the phone rests on the logged `ADMIT_FORWARDED` times matching A3
and A23.

**Budget.** No line on screen showed a byte budget: the admitted line names only the time left
(`src/demo/copy.ts`; the budget appears only in the `read_only` line, which never showed). The relay's 32 KiB share
was not reached: the observer's pulls total about 10 KB for both routes after A24.

## Findings (Beat A)

- The keyboard-tap fix (`keyboardShouldPersistTaps="handled"` on `Page`, commit `fd5247e18`) is on this branch, and
  the first-tap problem on Create invitation did not recur in one operator-observed run (one synthetic coordinate
  press, by the run log; A8 and A9 cannot show a press count). One observation, one screen; not closed.
- You're in keeps a stale "Copied" line (A15), as before. Cosmetic; not fixed.
- Ref presses often did not act and coordinate presses did (agent-device; not an app finding).

## Beat B: relay loss (row 625)

Who sent and who pulled: the **member phone that sent its copy is the own-key joiner** (C6AA2B68, key check
`2DV7dZShsu`); the **other simulator (0CD290A4) got a fresh install** (uninstall, keychain reset, install; not
Re-sync) and opened as the demo-founder role, whose seed the loopback server serves, so it is the same key that
authored the admin's post, on a phone that held nothing. The admin app on 0CD290A4 was closed (`agent-device close`)
before the wipe (the operator's account and the run log; no still shows it), so only the joiner could have put
anything back on the relay. The joiner's copy (about 10 KB by the observer's pulled JSON size, 5242 + 5119 bytes,
not what the relay metered) fitted the demo key's 32 KiB share; `read_only` did not occur.

**Scope of the relay loss**: the wipe emptied the logs but kept the relay's address and keys: the same
`ws://127.0.0.1:62805` and `:62806` appear in a17, b04 and b11, and the phone reconnected against the relay public
keys pinned in the offer (`sim2_a_offer.txt`). A relay with a new identity was not covered: **R16 stays open**. R13
(routes from a catalog, relay replacement) was not touched and **stays open**.

**Substitution**: the brief asks for "the relay comparison says the relay holds less" before Check. That was shown by
the Relay card's Check lines (B5); Verify & audit's "Matches relay" was not opened after the wipe. The relay log's
`RELAY_WIPED` and `RELAY_RESTARTED` lines carry a time prefix added in this branch.

| # | Beat | Side | File |
|---|---|---|---|
| B1 | Admin post `sim2-b1 admin post before the relay loss`, "On relay" | admin | `sim2_b01_admin_posted.png` |
| B2 | Joiner shows both of its posts "On relay" and the admin's post | joiner | `sim2_b02_joiner_sees_admin_post.png` |
| B3 | Baseline Check before the wipe: "Group: the relay has 7 of this phone's 7", "General: the relay has 7 of this phone's 7", "The relay already holds everything this phone holds. Nothing to send." | joiner | `sim2_b03_joiner_check_before_wipe.png` |
| B4 | After the wipe (`RELAY_WIPED` 22:55:09.865Z; one logged re-admit line 22:55:09.957Z) the Relay card reads Live, both routes Connected, "Nothing waiting to send". That the posts still read "On relay" is expected from the source (Known gaps, stale marks), not seen in this run: no still of the thread screen was taken after the wipe | joiner | `sim2_b04_joiner_relay_card_after_wipe.png`, `sim2_relay_log.txt` |
| B5 | **The relay holds less**: Check gives "Group: the relay has 0 of this phone's 7", "General: the relay has 0 of this phone's 7" and offers "Send this phone's copy to the relay" | joiner | `sim2_b05_joiner_check_after_wipe_relay_holds_less.png` |
| B6 | Confirmation: "This sends what this phone holds and has checked for this group (14 items) back to the relay at ws://127.0.0.1:62805, ws://127.0.0.1:62806 … The relay's operator can read everything this phone sends and can withhold it." | joiner | `sim2_b06_joiner_send_confirmation.png` |
| B7 | **Result line**: "Sent 14. The relay now holds everything this phone holds." | joiner | `sim2_b07_joiner_send_result.png` |
| B8 | **Refusal**: a second Check gives 7 of 7 on both routes and "The relay already holds everything this phone holds. Nothing to send." (no Send button) | joiner | `sim2_b08_joiner_second_check_nothing_to_send.png` |
| B9 | Fresh install on 0CD290A4 (`sim2_b_fresh_install_commands.txt`, `sim2_b_fresh_install_containers.txt`: containers born 22:56:53Z, the data container held only its metadata plist): Threads row "You: sim2-b1 … 2 unread" | other | `sim2_b09_fresh_install_threads_tab.png` |
| B10 | **Full history on the fresh install**: `sim2-a1` and `sim2-a2` by key check `2DV7dZShsu` (the petname Robin lived only in the old install) and `sim2-b1` by You, "On relay" | other | `sim2_b10_fresh_install_thread_full_history.png` |
| B11 | Check on the fresh install: 7 of 7 on both routes, nothing to send | other | `sim2_b11_fresh_install_check_holds_same.png` |

Observer (independent pull, shared judge), frame ids in full and a sha256 of each sorted list:

Hashes are given as printed (backslash-n join) / newline join, both from `sim2_observer_hashes.txt`:

| File | When | Space | Thread |
|---|---|---|---|
| `sim2_observer_b1_before_wipe.txt` | 22:54:57Z, before the wipe | 7 frames, `67517c7b…` / `902b456a…` | 7 frames, `2c5aa2fe…` / `2a3f8f01…`, posts a1, a2, b1 |
| `sim2_observer_b2_after_wipe.txt` | 22:55:10Z, after the wipe | 0 (empty list hash `e3b0c442…` either way) | 0 |
| `sim2_observer_b2b_before_check.txt` | 22:55:38.266Z, phone redialled and re-admitted; before Check by the operator's account (the run log's Check press carries the same second, 22:55:38Z) | 0 | 0 |
| `sim2_observer_b3_after_reseed.txt` | 22:56:42Z, after Send and the second Check | 7 frames, `67517c7b…` / `902b456a…` | 7 frames, `2c5aa2fe…` / `2a3f8f01…` |
| `sim2_observer_b4_after_fresh_install.txt` | 22:58:04Z, after the fresh install pulled | 7 frames, `67517c7b…` / `902b456a…` | 7 frames, `2c5aa2fe…` / `2a3f8f01…` |

The id lists before the wipe, after the reseed and after the fresh install are identical (a `diff` of the id lines
and hashes printed nothing), the judge honors the same members (`["joiner","demo-neighbor"]`) and posts, and 0 are
not counted. B2b shows that the phone's ordinary sync after redialling had put nothing back by 22:55:38.266Z; that this
was before Check rests on the operator's account, but the substance does not need it: still b05 shows "the relay has
0 of this phone's 7" on both routes.

## What was not run

- The public demo relay (deliberately; local relay only). `Lattice.Sim` comparison. Physical devices, Android,
  VoiceOver, dark mode, large text.
- A byte-budget line on screen: none exists while admitted, and `read_only` never occurred.
- The "The demo relay restarted … Reconnecting." line: the re-admit after each restart took under 2 s and no still
  caught it.
- Re-sync into a fresh store (the fresh install was used instead); the joiner sending from a stale copy; a send
  stopped part way; the Verify & audit "Matches relay" comparison after the wipe (only the Relay card's check ran).
- A thread-screen still on the joiner after the wipe (B4 is the Relay card only), so the stale "On relay" marks
  after the wipe are known from the source and Known gaps, not shown here.
- The admin was the demo-founder role, not an admin who onboarded in the app; the fresh install in beat B is that
  same public role.
- The full Core suite. `loopback_demo.test.mts` 4/4 alone and `tsc --noEmit` 0 for the test-support change were the
  operator's account at the time (no output committed). A later rerun at `8ae9d12a4` is committed as
  `sim2_core_rerun.txt` (4/4, tsc exit 0), but those four tests do not exercise `ADMIT_FORWARDED`, the admit logging,
  `--allow-restart` or the stdin `restart` branch: no test covers them.
- The observer's newline hash fix against a relay (the hashes were recomputed offline only).
- A relay with a new identity (R16) or replaced routes (R13): both stay open.

## Findings

- No app bug found in either beat.
- The first-tap problem on Create invitation did not recur in one operator-observed run (A8, A9; the press count is
  the operator's account). Not closed.
- You're in keeps a stale "Copied" line (A15). Cosmetic; already listed.
- The admitted status line shows time left but no budget; a person cannot see how much of the 32 KiB share is used
  until `read_only`. Copy decision, not a bug; listed for row 632's follow-up.
