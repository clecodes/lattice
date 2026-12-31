# Treehouse Mobile: progress

The monitoring document for Plan 296. It records what is built and what evidence exists.
Design lives in the numbered docs beside it.

## How to update this file

Update it **in the same commit** as any change under `clients/treehouse-mobile/` or
`docs/treehouse-mobile/`. `scripts/check_treehouse_mobile_progress.sh` fails otherwise.

1. Add one entry at the top of the **Log**: date, commit subject, what changed, what was run
   and its result, and the evidence tier. A commit cannot name its own hash, so entries are
   keyed by date and subject.
2. Update the **Status board** row for the slice you touched.
3. Update **Known gaps** and **Next up** if they changed.
4. Report failures and skipped checks as plainly as passes. "Not run" is a valid result.

Evidence tiers: **Core** (Node, memory adapters), **Simulator** (iOS Simulator or Android
Emulator with real native modules), **Physical** (real phones). A row claims the highest tier
that actually ran, nothing higher.

Status values: `todo`, `doing`, `done`, `blocked (reason)`.

## Snapshot

| | |
|---|---|
| As of | 2026-12-01 |
| Milestone | M1 closing review fixes landed at Core (custody no longer falls back to memory; re-sync, recovery Export, removed phase, audit relay comparison and grant matching corrected). M1b.1 to M1b.7 done at Simulator against a loopback relay with a Node second participant: Threads tab, thread screen, edit and delete, arrived-later and unread (M1b.1 to M1b.4); refusal states with Copy text back (M1b.5), archived thread and Thread info (M1b.6), and the Group tab with Relay, Safety, My key, Export to a file and Verify & audit (M1b.7). M1a complete (M1a.8 CI job written; its first hosted run, 45828628753, failed at `npm ci` with ERESOLVE, fixed on 2026-11-30 by pinning react-dom to Expo SDK 58's 19.3.0; the hosted rerun is not recorded in this file). M1 exit check run at Simulator tier on 2026-11-30 against the public demo relay, with its Sim comparison open, so not passed against the written exit criterion ("results equal to Sim", 06): phone as demo-founder, the branch's browser starter as demo-neighbor, an offline period by Pause sync, edit and delete from the phone, all equal to a lattice-client `observeTreehouse` pull of the relay; phone, browser and observer share that materializer, so the judge, order and winning text were not checked independently; browser-side edit not exercised. M1 is NOT done overall. Remaining: a green hosted `Treehouse mobile core` run; the named-tests audit across 03 was not redone; the read marker still marks the whole timeline on open |
| Highest evidence tier reached | Simulator |
| Works today | M1 exit (2026-11-30): with the demo origin unset the dev build ran against the public demo relay `wss://lattice-demo-wss.fly.dev` as demo-founder and conversed with the browser starter (demo-neighbor) both ways and through a Pause sync period; the phone's edit and delete reached the browser; all equal to a lattice-client pull of the relay that shares its materializer with the app (`docs/treehouse-mobile/evidence/m1_exit_comparison.txt`). Earlier runs, on the iPhone 17 Pro simulator (iOS 26.5) with the dev build pointed at a loopback relay (`EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=http://127.0.0.1:4100`): the app launches into the tabs; Threads lists the thread and pushes `thread/[replica]` (a colon-bearing replica id survives as a route param); a post goes "On relay" and the relay's own ids grow; backgrounding closes the app's relay sockets and foregrounding reopens them and posts again; after force-quit and relaunch both posts are present and still on the relay; self-check passes (custody, sqlite row round-trip, crypto); the `SqliteReplicaStore` check passes 6/6 on expo-sqlite. Since M1b.5 to M1b.7 (durable screenshots in `docs/treehouse-mobile/evidence/`): after the admin revokes this key's post grant (second participant `--revoke founder`), a post signed while paused shows Not counted with the judge's reason and Copy text, and the composer is replaced by the reason naming the admin (`m1b5_cannot_post_bar.png`); the long-press sheet's Copy puts the text on the clipboard (`m1b5_sheet_copy.png`); a moderator archive from Thread info or from the other side replaces the composer with "Archived. No new messages." for both roles, with no manual sync (`m1b6_founder_archived_banner.png`, `m1b6_neighbor_live_banner.png`), and the Threads tab moves it under Archived threads; the Group tab shows summary, Relay (hosting sentence, address, per-route connection, Sync now, Pause sync switch), Safety, My key and Export; Verify & audit lists the revoked grant and the not-counted op with `revoked_capability` (`m1b7_audit_revoked_not_counted.png`); Export writes `Documents/treehouse-space-<id>.frames.json` and opens the share sheet; ops authored by the other side while the app was backgrounded arrived on foreground with no relaunch (scratchpad screenshot only); a tampered Thread frame gives history_invalid with Export and Re-sync, and re-sync comes back Live in `_r1` with the old store untouched (`m1b7_history_invalid_recovery.png`); the demo bar's role switcher works (the role resets to the first demo role on relaunch; its label read "Founder" then and reads "Started this group" since the closing round, not seen on a device). Since M1b.1 to M1b.4 (durable screenshots in `docs/treehouse-mobile/evidence/`): a second participant's post raises a row's unread count with no manual sync and opening the thread clears it; three posts made with sync paused show "Saved on this phone", survive a force-relaunch with the draft, and go "On relay" on resume; edit shows "edited" with the draft kept, delete shows the placeholder, a moderator Remove shows its placeholder; a post from the other participant while this phone was paused sorts above this phone's later posts with "Arrived later", is counted on the Threads row and sits under an "N unread" divider; screens show names as You, petname or key check, never the realm; dark mode and large or accessibility text sizes were checked on the Threads tab and the thread screen, with the exceptions listed under Known gaps ("Not seen on a device"). After the review round, a 14-message backlog plus three new posts opened under a "3 unread" divider with no false "Arrived later" caption and the row cleared on return (`docs/treehouse-mobile/evidence/m1b_review_divider_no_false_caption.png`). The history_invalid notice after a tampered frame, Export and re-sync into a fresh `_r1` store have a durable screenshot from the M1b.7 rerun (`docs/treehouse-mobile/evidence/m1b7_history_invalid_recovery.png`); the stage 1 screenshots of the same are gone. Core: carry-over of the M0 snapshot outbox (a failed carry-over is history_invalid), the M1a.7 review fixes (not yet on a device), gated merges only through the session, lifecycle binding, `useReadModel` over `useSyncExternalStore`, the read models against Sim vectors and the judge, the command pipeline, the demo fence (release bundle holds no demo strings) |
| Does not work today | The People tab, the admin's Invite screens, revoke and the Person screen (row 624) ran on a simulator only in the M2 exit run of 2026-11-30, as the demo-founder role; Person Save and Clear never ran on a device; people management (remove, make moderator, transfer admin) is built at Core only (row 638) and was never seen on a simulator or device; Continue in a new thread, rollover and the successor link are absent (G-2); Message details is partial (no Verify, delivery or edit-history count, row 715); Copy gives no visible acknowledgement (screen reader only); the lapsed-grant and removed-from-group refusal lines and the `lapsed`/`not_usable` audit states have no fixture and ran in Core only; the demo role is not persisted across launches; the custody fix (no memory fallback, `key_unavailable` instead of a new key) is Core only, since dev builds use demo keys and no release build ran on a device; VoiceOver itself never ran (only the accessibility tree was read); carry-over never ran on a device; building the judged view costs about 5 s at 4,000 ops in Node (quadratic, Hermes not measured); a phone's own key on the public demo relay (G-1: the phone side is Core only against a local demo-admission relay, row 632); the CI job has no green hosted run yet (its first run failed at `npm ci`); lint is not configured |

## Status board

| Slice | Status | Tier | Evidence |
|---|---|---|---|
| M0 scaffold, typecheck, Hermes bundle | done | Core | `tsc --noEmit` clean; `expo export --platform ios` bundled 708 modules (2026-11-25). Release export rechecked at M1a.7 close (exit 0) |
| M0 live relay gate | done | Core | `npm test` against `lattice-demo-wss.fly.dev` passed with `MemoryKeyStore` and `MemoryMobileStorage` (2026-11-25), as `test/m0_wss_gate.mts`. Since M1a.0 that script is `test:smoke` (`test/smoke/demo_relay.mts`); M1a.7 rewrote it onto the app session. Rerun read-only on 2026-11-30 (no `DEMO_WSS_WRITE`): PASS against `https://lattice-demo-wss.fly.dev` (Space "Canopy Demo Space", 2 members; "#General", 1 post; the offline post survived a relaunch as saved and was not relayed). The `DEMO_WSS_WRITE=1` branch has never run |
| M0.1 simulator boot with real SecureStore and SQLite | done | Simulator (scratchpad only: these files live in the clearable session scratchpad, still present on 2026-11-25, and predate the M1a.7 review fix round) | iPhone 17 Pro, iOS 26.5: self-check custody, storage `sqlite` (row round-trip), crypto pass (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1a7s3_10_selfcheck.png`); post, force-quit and relaunch on a loopback relay (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1a7s3_05_posted_on_relay.png`, `/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1a7s3_09_relaunch_thread_posts_on_relay.png`). The earlier `m01_*` screenshots no longer exist |
| M0.2 trust-card copy | done | Simulator (scratchpad only: these files live in the clearable session scratchpad, still present on 2026-11-25, and predate the M1a.7 review fix round) | approved hosting sentence from 01 in `src/ui/strings.ts`; `demo_fence.test.mts` and `strings.test.mts` assert it. Seen on the Group tab with the loopback origin and the demo-keys notice (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1a7s3_03_group_tab.png`) |
| M0.3 device-key identity against the relay | done | Core (the device key dialled the local relay on the simulator in M2.1, admitted) | refused Space route gives `no_relay_access` and 04's copy against the local relay (`demo_fence.test.mts`). Since M2.1 the join ceremony dials with the device key: a key the relay does not admit stops at Checking with `relay_refused` and 04's "The relay does not know this phone yet" line (`ceremony_refusals.test.mts`, Core); the refused case was not seen on a device |
| M1a.0 test harness and fixtures | done | Core | 4 named tests pass in the Core suite (127/127 at M1a.7 close; 198/198 on 2026-11-30). Needs `MIX_ENV=test mix compile` for the local relay tests. Smoke script rerun read-only on 2026-11-30: pass |
| M1a.1 ports, session and post tracer | done | Simulator (scratchpad only: these files live in the clearable session scratchpad, still present on 2026-11-25, and predate the M1a.7 review fix round) | 9 named tests in the Core suite. Post and relaunch now ran through the app on a loopback relay (`m1a7s3_05_posted_on_relay.png`, `m1a7s3_09_relaunch_thread_posts_on_relay.png`) |
| M1a.2 SQLite replica store | done (carry-over Core only; the closing round's malformed-row fix Core only) | Simulator (contract and relaunch screenshots scratchpad only and pre-fix; the recovery rerun is durable) | wired into the app at M1a.7; contract 6/6 on expo-sqlite (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1a7s3_11_replica_store_check.png`); posts survive force-quit and relaunch (`m1a7s3_09_relaunch_thread_posts_on_relay.png`). Verify-on-open, gated merge and carry-over: Core (`app_session.test.mts`). Since M1b.7, history_invalid after a tampered Thread frame, Export from the problem card and re-sync into `_r1` (old store's frame sha256 unchanged) ran on the simulator (`docs/treehouse-mobile/evidence/m1b7_history_invalid_recovery.png`). The M1a.2 RED-control screenshot no longer exists |
| M1a.3 local store | done | Core | `local_store.test.mts` (memory and node:sqlite), including the `replicaStoreEpochs` setting across a reopen. `openExpoLocalStore` runs in the app since M1a.7 and a sync-off setting survived a relaunch in stage 1, but that screenshot no longer exists |
| M1a.4 read models | done (Threads and thread screen on screen since M1b.1 to M1b.4, Group tab and audit since M1b.7; People still a placeholder; 150 ms budget met by the projection only) | Core | 11 named tests plus more in the Core suite; Sim vectors and real-signed judge authoring as references; 4,000-op projection about 9 ms, a whole replica change about 4.7 s (150 ms budget unmet there). The tab screens print status, group, link, threads, roster and the timeline (seen in `m1a7s3_01` to `_04`), launch evidence only, not checked against a reference on device |
| M1a.5 command pipeline | done | Core | 9 named tests plus extra checks in the Core suite. On the simulator post ran at M1a.7 (`m1a7s3_05`, `_07`); since M1b.3 edit, delete and moderator remove ran through the session's command path (`docs/treehouse-mobile/evidence/m1b3_edited_draft_kept.png`, `docs/treehouse-mobile/evidence/m1b3_deleted_placeholder.png`); tier stays Core because the pipeline's refusal paths ran only in Core |
| M1a.6 demo bootstrap fenced | done | Core | `demo_fence.test.mts` (refused and admitted against the local relay); release `expo export --platform ios` at M1a.7 close holds 0 `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 `DEMO_KEYS_PUBLIC`, 0 dev-check strings, 0 `demo-endpoints.json`; rechecked at M1b.7 close (exit 0; 0 `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 "Their keys are public", 0 "Run Self-check", 0 `demo-endpoints.json`); since the M1 closing round the grep also counts the self-check module's literals, `treehouse_selfcheck_throwaway_v1`, `treehouse_selfcheck_v1.db` and the RFC 8032 test seed `9d61b19d…7f60` (each was 1 before the `__DEV__` require, 0 after), plus "Run replica store check" and "Neighbor" (0). The demo bar's role switcher was used on the simulator in M1b.5 to M1b.7; the role is not persisted across launches. Rechecked at row 624 after the fence expression changed (`EXPO_PUBLIC_TREEHOUSE_DEMO !== "0" && (...)`): release `expo export --platform ios` without the flag, exit 0; 0 `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 "anyone can post as", 0 `demo-endpoints.json`; the onboarding copy is present. A manual count, not a test |
| M1a.7 navigation and lifecycle | done | Simulator (scratchpad only: these files live in the clearable session scratchpad, still present on 2026-11-25, and predate the M1a.7 review fix round) | Core 127/127, `tsc` 0. iPhone 17 Pro, iOS 26.5, loopback relay: tabs (`m1a7s3_01_threads_tab.png`, `_02_people_tab.png`, `_03_group_tab.png`), pushed thread (`_04_thread_pushed.png`), post on relay (`_05`), background closes the app's relay sockets and foreground reopens them and a new post reaches the relay (`_06`, `_07`, socket counts in `m1a7s3_evidence.txt`), force-quit relaunch (`_08`, `_09`), dev checks (`_10`, `_11`), all under `/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`. Deviations: disconnect shown by `lsof` on the app process, not a relay log (the fixture logs no connections); foreground pull of ops authored elsewhere not run; lint not run (no ESLint config) |
| M1a.8 CI job | doing (no green hosted run yet) | - | `treehouse_mobile` job in `flagship.yml`; actionlint adds no findings. First hosted run 45828628753 (2026-11-26) passed the BEAM build and failed at the mobile `npm ci` with ERESOLVE (react-dom 19.3.1 wanted react ^19.3.1; the app pins 19.3.0). Fixed 2026-11-30 by adding `react-dom` 19.3.0 as a direct dependency (the version Expo SDK 58's `bundledNativeModules.json` names); react stays 19.3.0. Locally on macOS in the job's order: fresh `npm ci` in lattice-client, shell-kit and mobile exit 0 with no legacy flags, client build 0, typecheck 0, Core 198/198, PROGRESS check ok. The hosted rerun at this commit is not recorded here |
| M1b.1 Threads tab | done (VoiceOver not run; accessibility tree only) | Simulator (device runs predate the M1b.1 to M1b.4 review-round fixes; only the unread divider was rerun after them, see Known gaps "Not seen on a device") | `threads_tab.test.mts` (9 plus 1 review test; RED 9/9). iPhone 17 Pro, iOS 26.5, loopback relay, second participant `test/support/second_participant.mts` as neighbor: row went to unread with no manual sync (`docs/treehouse-mobile/evidence/m1b1_unread_raised.png`), opening the thread cleared it (`docs/treehouse-mobile/evidence/m1b1_unread_cleared.png`); pause sync then resume delivered as "1 unread". The collapsed "▸ Archived threads (1)" toggle was seen on the simulator in M1b.6 (expanded rows not seen); the link pill before a Space is pulled, waiting-to-send and "Not connected" marks: Core only. Unread badge not seen at accessibility sizes |
| M1b.2 Thread screen | done (some parts Core only; the removed-phase footer fix of the closing round Core only) (VoiceOver not run; accessibility tree only) | Simulator (device runs predate the M1b.1 to M1b.4 review-round fixes; only the unread divider was rerun after them, see Known gaps "Not seen on a device") | `thread_screen.test.mts` (8; RED 8/8). Three posts saved while paused, force-relaunch kept them and the draft (`docs/treehouse-mobile/evidence/m1b2_relaunch_saved_draft.png`), resume took relay ids 4 to 7 and all marks "On relay" (`docs/treehouse-mobile/evidence/m1b2_resumed_on_relay.png`); keyboard offset fixed on device; a posted draft did not come back after relaunch. identity_mismatch branch, failed-save retry (including the review fix: a pause-save that fails is retried by the next flush), input lock while posting, the hidden mark text and the per-replica Composer key: Core only |
| M1b.3 Edit and delete | done (Copy restored in M1b.5; the second-device check for edit and delete was NOT independent in M1b.3; the M1 exit check on 2026-11-30 checked a phone edit and delete independently against the public relay and the browser starter) (VoiceOver not run; accessibility tree only) | Simulator (device runs predate the M1b.1 to M1b.4 review-round fixes; only the unread divider was rerun after them, see Known gaps "Not seen on a device") (author's phone only) | `message_sheet.test.mts` (6; RED 6/6). Edit kept the draft (`docs/treehouse-mobile/evidence/m1b3_edited_draft_kept.png`), delete showed the placeholder (`docs/treehouse-mobile/evidence/m1b3_deleted_placeholder.png`); during the device run `second_participant.mts --show` printed edited, then deleted, then removed (relay ops 4, 5, 6, 8), but that `--show` ran the app's own `projectThreadTimeline`, so it is not an independent cross-device check and no such check is claimed; the relay op counts show only that the frames were accepted. After review `--show` prints lattice-client's `observeTreehouse` posts instead (rerun once on a plain backlog, not on an edit). Edit and tombstone outcomes are Core-tested in `edit_message`, `delete_message` and `remove_message`. Copy and Details left out; moderator sheet close is now blocked while a delete or remove runs (Core only) |
| M1b.4 Arrived later, unread | done (the read marker marks the whole timeline on open, Known gaps) (VoiceOver not run; accessibility tree only) | Simulator (device runs predate the M1b.1 to M1b.4 review-round fixes; only the unread divider was rerun after them, see Known gaps "Not seen on a device") | `arrived_later.test.mts` (6; RED 5/6, the sixth is a guard), partition and heal judged by `judgeTreehouseFrames`. Late post counted on the row (`docs/treehouse-mobile/evidence/m1b4_counted.png`) and shown under "1 unread" with "Arrived later" between this phone's posts (`docs/treehouse-mobile/evidence/m1b4_divider_caption.png`). Late post while the thread is open: Core only. Caption not seen at accessibility-extra-large |
| M1b.5 Refusal states | done (some parts Core only) (VoiceOver not run; accessibility tree only) | Simulator (the device run predates the M1b.5 to M1b.7 review round, which moved the cannot-post reason onto `treehouseDelegationStates`; no simulator rerun) | `refusal_states.test.mts` (6; RED 11/12 with the updated `message_sheet`, plus a second RED from the simulator's doubled full stop), judge reasons checked against lattice-client `observeTreehouse`. Revoke while paused: the paused post is Not counted with the reason and Copy text, the composer is replaced by the admin line (`docs/treehouse-mobile/evidence/m1b5_cannot_post_bar.png`); sheet Copy (`docs/treehouse-mobile/evidence/m1b5_sheet_copy.png`); clipboard read back through agent-device. One dev-build rebuild for `expo-clipboard`. Core only: lapsed-grant, removed-from-group, never-granted and key-unavailable lines; VoiceOver's Copy action |
| M1b.6 Archived thread | done (some parts Core only; accessibility partly outstanding: dark mode and large type seen for the banner and info screen only) (VoiceOver not run; accessibility tree only) | Simulator (the Archive hint changed after the device run) | `archived_thread.test.mts` (5; RED 5/5) against the Sim `treehouse_thread_archive` vector and `observeTreehouse`. Founder archived from Thread info; the banner replaced the composer (`docs/treehouse-mobile/evidence/m1b6_founder_archived_banner.png`); a later neighbor post was held as `application_archived_thread`; as neighbor, a remote archive turned the composer into the banner with no manual sync (`docs/treehouse-mobile/evidence/m1b6_neighbor_live_banner.png`). Core only: the confirmation closing on a remote archive, moderator Remove after archive; the 1.5x Info cap was not re-seen on a device |
| M1b.7 Group tab | done (some parts Core only; accessibility partly outstanding: the audit screen never seen in dark mode or at large text; the closing round's audit and custody fixes Core only) (VoiceOver not run; accessibility tree only) | Simulator (foreground pull screenshot scratchpad only; the audit grant-state screenshot predates the review round that moved grant states onto `treehouseDelegationStates`; the closing-round audit screenshot is on the final source) | `group_tab.test.mts` (5 plus 1 review test; RED 5/5, review RED 1/1); since the review round a grant's usability is checked by a signed post the judge honors, and lapsed and never-honored grants have a Core fixture. Audit listed the revoked grant and the not-counted op with `revoked_capability`, and `--show founder` printed the same independently (`docs/treehouse-mobile/evidence/m1b7_audit_revoked_not_counted.png`); Export wrote a 5-frame file; foreground pull of ops authored while backgrounded (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1b7_02_foreground_pull.png`, scratchpad only); recovery rerun (`docs/treehouse-mobile/evidence/m1b7_history_invalid_recovery.png`); closing round: Verify & audit after a post on the final source (`docs/treehouse-mobile/evidence/m1_close_audit.png`). Not seen on a device: audit screen in dark mode or at large text, the final Safety wording, `lapsed`/`not_usable` states |
| M1 exit check (public demo relay, browser starter) | done, Sim comparison open (the exit criterion's "results equal to Sim" is not met; browser-side edit and delete not exercised; offline period by Pause sync, not a network cut; reference is lattice-client `observeTreehouse`, which the phone and the browser also use, so only the app's sync, store, outbox and timeline wrapper were checked independently) | Simulator | 2026-11-30, iPhone 17 Pro iOS 26.5 dev build (Metro `--clear`, no `CI`, demo origin unset = public relay) as demo-founder; `clients/lattice-browser-starter` from this branch under Vite as demo-neighbor, dialling `wss://lattice-demo-wss.fly.dev` directly. Phone to browser and browser to phone with no manual sync (operator's account; stills cannot show it); phone paused, both posted, resume converged with "Arrived later" on the phone; phone edit and delete reached the browser. `test/support/m1_exit_observe.mts` pulled the relay's Space and Thread frames at five beats and its order, authors, text, edit and tombstone matched both screens, 0 not counted; ids matched the browser's 10-character prefixes, the phone shows no ids on the thread screen (matched by unique marker text), and the phone's Verify & audit showed Thread 10 ops with frontier `BoUXAA9hs9uJ…` (the observer's tombstone op id prefix), Matches relay Yes, every entry counts (`m1_exit_11_phone_audit.png`), and Space 5 ops, Matches relay Yes, every entry counts (`m1_exit_12_phone_audit_space.png`, taken after the run on the same app session). No screenshot shows the browser's relay address (its banner reads "Plaintext Loopback Relay"); that it dialled the public relay is inferred from matching ids and generations (`docs/treehouse-mobile/evidence/m1_exit_comparison.txt`, `m1_exit_10_browser_snapshot.yml`, `m1_exit_*.png`; there is no `m1_exit_06` or `m1_exit_09`) |
| M2.0 public demo relay access for device keys | done (the own-key choice on a simulator against a local demo-admission relay, 2026-11-30, and against the public demo relay, 2026-12-31 (row 644); never on a device) | Simulator | Row 644 on the public relay (`docs/treehouse-mobile/evidence/sim644r_record.md`): fresh install, own key `a3wYkwYDaB`, in-app ceremony with the demo-founder admin, post counted by the observer, 0 not counted. Simulator pass 2 beat A (`docs/treehouse-mobile/evidence/sim2_record.md`): fresh install, "This phone's key", onboarding, join through the in-app ceremony with the demo-founder admin, post, one logged re-admit line after a relay restart (untested logging), second post, observer 0 not counted. Core: `demo_admission.test.mts` 14/14 (pure; review round 1 adds terminal refusals, ensure backoff, the loopback alias, the realm choice and `admitFor`; round 2 adds bounded replies, the retry-after cap and the honest status lines), `demo_own_key.test.mts` 4/4 (local `scripts/demo_relay_node.exs` relay: refused until admitted; a fresh key joins through the ceremony, dials `demo-key-…` while the saved Group keeps `j-00`, posts, judged by an observer; one re-admit after a relay restart; `read_only` after the 32 KiB budget with no admit loop), `loopback_demo.test.mts` 4/4, `npm run demo:own-key` (Log); rows 674, 734, 732 (2026-12-25, Core only) tighten its reply, host and download bounds |
| Row 641 Start a group on the demo testbed (demo builds only) | done (Core) (never seen on a simulator, a device or the hosted relay; release `expo export` not run) | Core (local `scripts/demo_relay_node.exs` with demo admission and slots) | `demo_start_group_unit.test.mts` 13/13 (fake relay and connector: reply checks, status mapping, frames and no secret in the record, read_only then Continue, Cancel window, SQLite round-trip, Choose and launch facts, the Start route after the reconnect, the Group opened whole with sync paused, Trust revisited after a finished start), `demo_start_group.test.mts` 8/8 (crash at every step before and after its save, one group and two claims; land, post, join, observer; full pool, full_after_space, no slots; manifest key refused; claimant re-admits), `enrollment_commands.test.mts` chained grant both ways, `demo_fence.test.mts` slot literals and copy fenced, `npm run demo:start-group` (Log) |
| Row 625 relay-loss beat (AF-1 demo of the mechanism) | done at Simulator (2026-11-30, simulator pass 2 beat B: two simulators, local relay, the own-key member sent its copy, a fresh install pulled everything; the relay comparison was shown by the card's Check lines, Verify & audit's Matches relay was not opened after the wipe; the wipe kept the same routes and relay key, so R16 (a relay with a new identity) stays open; hosted CI not recorded) | Simulator | `docs/treehouse-mobile/evidence/sim2_record.md` beat B: Check "the relay has 0 of this phone's 7" on both routes, "Sent 14. The relay now holds everything this phone holds.", a second Check says nothing to send, a fresh install of the other simulator shows all three posts; the observer's frame ids before the wipe and after the reseed are identical (shared judge, not `Lattice.Sim`). Core: `relay_reseed.test.mts` (review round 1: every route rechecked before its result, backgrounding stops a send and the feed link's stop closes the copy socket, a failed last advertise keeps the typed stop) and `npm run demo:relay-loss` (RELAY_LOSS_DEMO OK) |
| M2.1 Onboarding (joiner side) | done (Keychain key-creation failure not induced; the key-unavailable card is typechecked only, its launch stage Core; admin-side screens are M2.4) | Simulator | `onboarding.test.mts` 3/3, `keychain_custody.test.mts` 5/5. iPhone 17 Pro, iOS 26.5, dev build with `EXPO_PUBLIC_TREEHOUSE_DEMO=0`: Welcome, Trust card, Create key, Choose, Join (`docs/treehouse-mobile/evidence/m2_1_welcome.png`, `m2_1_trust_card.png`, `m2_1_choose.png`). The install was not fresh (reinstall refused, see Log), but it held no device key, so onboarding ran from Welcome. Since the M2 exit run (2026-11-30) the same screens ran on a fresh install (`simctl uninstall`, Keychain reset, install) on C6AA2B68 (`docs/treehouse-mobile/evidence/m2_exit_01` to `_04`) |
| M2.2 Ceremony saga (both sides) | done (admin side Core only: no admin screens until M2.4; review rounds 1 and 2 fixes Core only; leaving a wrong unverified Group is built at Core, rows 666 and 635) | Core for the sagas; Simulator for the joiner screens | `ceremony_saga.test.mts` 5/5, `ceremony_crash.test.mts` 31/31 (14 joiner, 14 admin, offer_reviewed), `ceremony_refusals.test.mts` 10/10 (review round 1 adds a replacement offer after a revoke and a removal after admitted; round 2 a realm rescan and re-enrollment after a removal), `enrollment_commands.test.mts` 6/6, `joiner_guards.test.mts` 4/4, `offer_routes.test.mts` 4/4, `invitation_desk.test.mts` 1/1, all against the local BEAM relay with the relay log judged by `observeTreehouse` over an independent pull. Simulator: the joiner pasted the offer from `npm run ceremony:admin`, confirmed, verified, showed the acceptance, was relaunched at Show acceptance and resumed there, was admitted, opened the group and posted; the CLI saw the post in the relay log (`m2_2_review_offer.png`, `m2_2_show_acceptance.png`, `m2_2_relaunched_at_acceptance.png`, `m2_2_youre_in.png`, `m2_2_post_on_relay.png`, `m2_2_relaunch_after_join.png`) |
| M2.3 QR | todo | - | |
| M2.4 People tab, invite screens, revoke | doing (M2 exit run on two simulators ran its beats on 2026-11-30 with scaffolding: the admin was the demo-founder role and the joiner key reached the relay manifest through the relay script, so "through the app alone" was not met as written; open: QR is M2.3, Person Save and Clear not run on a device; the first-tap problem on Create invitation did not recur in simulator pass 2 (Known gaps)) | Simulator | M2 exit run (`docs/treehouse-mobile/evidence/m2_exit_record.md`, `m2_exit_01` to `m2_exit_25`, `m2_exit_observer.txt`): fresh joiner install on C6AA2B68, admin on 0CD290A4, local relay; People roster with the petname, an invitation in progress, Revoke of an unused invitation, Person screen, joiner relaunch at Show your acceptance (operator's account; the committed before, after and copied acceptance files are byte-identical, but no still shows the relaunch); observer (no app imports, shared judge) counts one `issue_invitation`, one `admit_member`, one Thread grant and the post for the joiner, and one `revoke_invitation` of the other key's invitation, 0 not counted. Earlier, Core: PR review round 1 (ceremony scope, spent invitations, Cancel signs nothing) and round 2 (stuck admitted ceremonies end or restart, stale Done copy, Invite screen guards): `admin_scope.test.mts` 11/11 (scripted session), see Log. `revoke_invitation.test.mts` 4/4, `invite_screen.test.mts` 7/7 (the Admit panel after a refusal now also offers Revoke), `people_tab.test.mts` 5/5, `admin_app_ceremony.test.mts` 1/1 (Core twin of the exit run over the loopback relay), `loopback_demo.test.mts` 3/3, `app_session.test.mts` 13/13, `ceremony_saga.test.mts` 6/6, `ceremony_crash.test.mts` 32/32 alone plus 3 new revoke and step-gap cases; the screens' Simulator evidence is the M2 exit run above (Person Save and Clear typecheck only) |
| M2.5 Member management | doing (row 638: commands, Person actions with confirmations, removed-phase refusal and removal line, petnames read model, all at Core; nothing in this row was seen on a simulator, so the Simulator gate of 06 is not met) | Core | `people_commands.test.mts` 22/22, `person_screen.test.mts` 5/5 (with the petnames read model; review round 1 added the missing-Thread, grants-during-signing, roleParent-order and Person-action cases; round 2 a grant between the saves, `removal_incomplete`, a recipient removed and a Thread added while custody signs), `people_vectors.test.mts` 3/3 (Sim `treehouse_space_roles` and `treehouse_space_membership` at the two frontiers Sim publishes per vector, plus the causal past of the removal, whose expected members are replayed from Sim's full-frontier events, and the pre-sign holder gate against a really signed candidate), `started_group_people.test.mts` 2/2, `people_two_phones.test.mts` 5/5 (local BEAM relay, two admitted phones, observer pull judged by `observeTreehouse`); `npm run demo:people` prints PEOPLE_DEMO OK |
| Row 805 ended log is read-only | done (Core; screens not rendered; no simulator or device run) | Core | `ended_log.test.mts` 11/11 |
| M3 polish and first phones | todo | - | |
| M4 Android | todo | - | |

## Known gaps

| Gap | Effect | Tracked in |
|---|---|---|
| Row 732: the capped demo download has not run on a phone | that React Native delivers progress as the body arrives and that abort stops the native download are read from its source, not observed; admit and claim replies on a runtime without a body stream are still buffered before the size check | row 732 |
| G-1 relay admits only manifest realms | option (b) is built as demo scaffolding (server row 621, phone row 632; Core, and on a simulator against a local demo-admission relay in simulator pass 2): on a demo-admission relay a self-made key admits itself and joins; a relay without admission still refuses it, and (c), relay access derived from the Space log, is open. Re-admission matches shell-kit's refusal text (`unauthenticated`), not a typed reason; `read_only` cannot say which bound was hit | 05 |
| Row 638: a referenced Thread this phone never holds | removeMember and changeModerator refuse `thread_not_available` while any Thread the Space references is not held with frames, and the Person screen hides Remove and Make moderator; if that Thread can never be pulled (no route, relay lost it), the block is permanent and "Sync and try again" does not help | row 638 follow-up |
| Row 625: stale "On relay" marks after a relay loss | `acked` never shrinks, so after a relay wipe this phone's posts still read "On relay" until the relay holds them again; fixing it means changing shell-kit's ack semantics | row 625 follow-up |
| Row 625: Re-sync against an emptied relay | Re-sync opens a fresh store that verifies as empty and saves its pointer, so the person sees an empty group while the old store stays on disk untouched; the relay-loss copy never points to Re-sync | row 625 follow-up |
| Row 625: read_only is ambiguous | the phone cannot tell "no submit access" from "demo budget used up" or a demo ceiling; with nothing accepted in this run the line names the possibilities (review round 1). A log at the relay's general entry or byte cap answers `log_full` instead (row 803) | row 625 follow-up (typed reasons for the demo refusals) |
| Row 625: own-key demo budget | under "This phone's key" the 32 KiB budget per admitted key stops a larger reseed part way (`read_only` after some accepted); honest, but not a full reseed | row 625 |
| Row 625: a stale copy reseeds a smaller set | a phone that missed ops sends what it holds and cannot know it is not the whole history; the copy says so and never claims completeness | Plan 177 AF-1 |
| Row 758: someone who admitted others can't be removed | a newcomer's General grant is chained from the admin who admitted them, so removing that admin later is refused `grant_has_dependents`; and an admin whose own General access is missing or leased is refused `thread_key_unavailable` for a recipient that needs a new grant | row 814 |
| Mobile custody holds one key | cannot create bounded Threads; a new member's grant in one is always chained from the admin's own live, unleased grant there (rows 641 and 758) | M1a.1, O-11 |
| Row 641: the demo start group's Thread has no living root | T signs once and is gone, so the founder's Thread grant can never be revoked and the Thread can never be pinned, rolled over or given a successor; New thread and rollover are not offered (05) | 05 G-2, O-11 |
| Row 641: the founder dials its own slots in the admitted class | under its `demo-key-` realm (one transport realm per RouteConfig), so its own group's root gets the 32 KiB per-row budget, the 24 h row and `read_only`; a per-route transport realm would fix it | row 641 follow-up |
| Row 641: a Space slot can be spent for good | if the pool fills between the two claims the Space stays reserved with no Thread (`full_after_space`); slots are never given back; the operator reset is removing `<dir>/slots` | row 623, row 641 |
| Row 641: BEAM reader not run on the chained grant | Elixir `Authority.analyze` has not judged root, founder and member over an unpinned bounded Thread; the TypeScript judge and the slot smoke (root to member) agree | row 641 follow-up |
| Row 641: screens not rendered | Choose's Start, the Start screen and the reconnect into the Group ran only as typed code and pure views; no simulator run | row 641 follow-up |
| Row 805: ops already in the outbox | an op signed before the tombstone arrived is still sent and judged as before; a tombstone landing between the last check and the queued store write is not seen | row 805 |
| Row 805: screens not rendered | the thread footer, Group banner and Invite line ran only as typed code and pure helpers | row 805 |
| G-2 no self-service replica provisioning | no Start a group, New thread or rollover | 05 |
| Simulator evidence lives in a clearable scratchpad | the session scratchpad was emptied once between M1a.7 stages, losing every `m01_*`, `m1a2_*`, `m1a5_*` and `m1a7s1_*` screenshot; the M0 and M1a rows cite only `m1a7s3_*` files, which can be lost the same way; M1b rows cite durable copies in `docs/treehouse-mobile/evidence/` | M3 |
| Carry-over never ran on a device | the loopback keys have no M0 snapshot; `carryOverLegacyProfiles` is Core only | M3 |
| Review fixes not run on a device | the M1a.7 fix round (lifecycle reconcile, blocking carry-over, re-sync order, adoption notice, export guard, removed placeholder) is Core only; the stage 3 screenshots predate it. The M1 closing round's fixes (custody, re-sync pointer order, malformed-row Export, removed-phase footer and abilities, post-signing pre-judge, in-batch dedupe, re-invite phase, stale confirmation, stale re-sync alert, audit comparison and grant matching, demo label, self-check fence) are Core only, apart from what the closing simulator run lists in the Log | M1b |
| A failed carry-over left behind by re-sync | after a confirmed re-sync the fresh store skips the M0 snapshot, so unsent M0 posts that failed their check stay only in the untouched M0 file | 04 |
| ReplicaDb handles never closed | `openAppSession` opens one expo-sqlite handle per store and `close()`/`resync()` do not close it; repeated role switches or re-syncs leak handles | M1b |
| Leaving an unjoined invitation (rows 666, 635, 661): the plain case ran at Simulator (row 837), the rest is Core only | the button, the dialog and the return to the same join request were seen on 2026-12-29 (`evidence/sim837_record.md`); no physical phone. A key the admin admitted whose phone has saved neither the admission nor a removal can still leave (no relay, or sync paused); a new invitation is then refused `already_admitted`, and pasting the first offer again is the way back. Unsent posts in rows a damaged store cannot read are not counted, and membership is not judged from a Space with an unreadable row or from a store that cannot open (also one that fails only this time). A key ever admitted in the held Space is refused, also once invited again; but where that Space cannot be judged, a removed member whose record predates `wasMember` and was taken back by a replacement offer could leave. Old store files are never reclaimed. A valid manifest naming a different Space than the held one still reaches `history_invalid` (Re-sync recovers) | rows 666, 635 |
| Dev detail line after re-sync | the demo bar's "store N" keeps the old epoch until relaunch (dev only) | M1b |
| Carry-over re-verifies on every launch | idempotent, but re-verifies the whole store on top of the session's own verify-on-open; cost not measured | M1b |
| Unsent posts in a failed store | re-sync opens a fresh store; unsent posts in the failed one are neither re-sent nor exported (D-31 covers the Space only). The confirmation copy says so | 04 |
| Disconnect evidence is `lsof`, not a relay log | the loopback fixture has no connection log | M1a.8 |
| Require-cycle warning toast at launch | lattice-client require cycles (treehouse.js and treehouse_member_continuity.js; carrier.js and authority.js) show "Open debugger to view warnings" in dev | lattice-client |
| Lint not configured | AGENTS.md asks for lint; there is no ESLint config or script, and `expo lint` would install one. Not run | M3 |
| `loopback_demo` connect-timeout flake | "carrier connect timeout" once just after a machine restart, then passed repeatedly | M1a.8 |
| Judged view cost grows quadratically; 150 ms budget unmet end to end | `replica_view.ts` builds one decode and judge per replica change from lattice-client's decode plus two materializes: 48+49 ms at 500 ops, 153+143 ms at 1,000, 522+525 ms at 2,000, about 2.5+2.5 s at 4,000 in Node, run synchronously by the session on every frame that arrives. The 4,000-op test asserts 150 ms on the projection only (about 9 ms) and a measured 15 s ceiling on a whole replica change (about 4.7 s). Needs a lattice-client change (incremental judged view); not measured on Hermes | M1a.4 budget test, lattice-client |
| Gated merge re-verifies every held replica | signatures are cached, but each merge re-hashes and re-materializes all held frames; not measured | M1b |
| Hermes has no WebCrypto (SHA-256 only) | `src/polyfills_crypto.ts` installs SHA-256 only for `crypto.subtle.digest`; `lattice-client/src/treehouse_offline_enrollment.ts:28` calls only `crypto.subtle.digest("SHA-256")`, which it serves. No ceremony path needs more: the online text ceremony never reaches that file, Ed25519 is Noble, and the artifact codecs (`btoa`, `atob`, `TextDecoder` with `fatal`) ran on Hermes in the M2.1 simulator run. `createWebCryptoCarrierVerifier` in lattice-mobile-core would fail on Hermes and must not be used | M2 |
| Ability and the pipeline decide separately | narrowed in row 638: the pipeline (and `issueInvitation`, `admitAndGrant`) now reads the session's Ability through `CommandContext.ability` and refuses `not_holder` before signing, and a Core test checks over a transferred fixture that this gate refuses exactly where a really signed candidate would be quarantined `not_holder` or `stale_holder`, for every key and holder-gated command. Still separate: `abilities.ts` repeats `memberCapability`'s filter and probes `treehouseCommandOpStatus` with a synthetic op, the archive arm is still learned only from the pre-judge after signing (Plan 178's denial order), and the Ability snapshot can be a tick stale (the post-sign pre-judge still decides, and nothing is saved on a refusal). Needed upstream: one query, for example `treehouseCommandAbility(product, judgedView or frames, key, command)`, called by both. Not invented in the app | lattice-client |
| 4,000-op ceiling headroom | the whole-change ceiling (15 s) is about 3x the 4.7 s measured on this Mac; the Core suite has not yet run on Linux (the first hosted job stopped at `npm ci`) | M1a.8 |
| Pipeline signs before the pre-judge | since row 638 a former role holder is refused `not_holder` before signing (the Ability's holder arm); a command on an archived Thread is still signed, then refused by the pre-judge and discarded; with a biometric Keychain this would prompt for a signature that is thrown away. Since the closing round the pre-judge reads the frames held after signing, but a store write already queued behind the judge can still land before `appendAuthored` (the residual window is the store's write queue, not the signing time) | M1b, lattice-client |
| Winning edit id grouped in the app | `thread_timeline.ts` groups honored edit effects by root to ask lattice-client's `lww` for the winning edit id, because `causalListEntries` returns the winning value but not its op id; it also reruns `causalListEntries` without deletes for placeholder positions and labels a placeholder by scanning honored tombstones (a moderator tombstone wins the label when both are honored and concurrent; both facts are true, and the rule is the same on every phone). Neon's closing review raised the drift risk again; needs a lattice-client query returning, per post, the winning edit op id and the tombstones | lattice-client |
| Read model limits | `relay_refused` lasts for the last sync only (O-6); removal-pending and relay access are known only for this phone's own key; audit grant states `lapsed` and `not_usable` and the lapsed-grant refusal line are Core only (fixture since the review round); the removed-from-group refusal line is read from SessionStatus in a pure ui helper, not the timeline; "joining" is inferred from an honored, unrevoked invitation; `lastSyncMs` is a session stamp; a key the held Space neither admits nor invites, with no other key's outbox, is `key_only` | M1b, M2 |
| `CI=1 expo start` does not watch files | a stale bundle is served after edits (it bit M1a.7 stage 3); restart Metro without `CI` or with `--clear` | - |
| M1a.8 job has no green hosted run | the first hosted run failed at `npm ci` (ERESOLVE, fixed 2026-11-30); typecheck and the Core suite have not yet run on Linux at the time of writing; the Core tests need Node 22.13+ for `node:sqlite` | M1a.8 |
| Doc 06's M1a.3 row says "first-seen times" | stale; 03 names `ReplicaStore.firstSeenMs` as owner and LocalStore holds none | 06 |
| Local relay fixture borrows a Tauri shell script | `test/support/local_relay.ts` runs `clients/treehouse-tauri-shell/test/support/treehouse_enrollment_fixture.exs` by path to create empty logs | M1a.8 |
| `test:smoke` write branch never run | the read-only path passed against the public demo relay on 2026-11-30; the `DEMO_WSS_WRITE=1` branch is typechecked only. The M1 exit check wrote to the public thread through the app instead and did not run it | M1a.0 |
| Plan 180 orders iOS after E1 | plan index does not yet say 296 is a parallel track | O-7 |
| Navigator header clips at accessibility sizes | Threads draws its own header; People, Group and the pushed thread screen still use the navigator header, which clipped "Threads" before M1b.1. At accessibility-extra-large the "Group" title clips (M1b.7) and the thread screen's Info label crowded the title (M1b.6; capped at 1.5x, not re-seen); People not checked | M3 |
| "Today" can go stale across midnight | day separators are computed when the timeline changes | M1b |
| Unread divider not scrolled to, taken once per open | the list does not scroll to the divider, so with more unread than one screen it can sit out of view; it is not retaken after background and foreground while the screen stays open | M1b |
| Second participant is a Node script | `test/support/second_participant.mts` posts, revokes the neighbor's post grant (`--revoke`, M1b.5) and archives a thread (`--archive`, M1b.6) (and with `--show` prints lattice-client's `observeTreehouse` posts since the review round; during the M1b.3 device run it printed the app's own `projectThreadTimeline`, so that run is not an independent check) over the loopback relay. The M1 exit check (2026-11-30) used the browser starter against the public relay instead | M1b |
| Read marker marks the whole timeline on open | the thread screen marks every counted id, including rows the virtualized list never put on screen, so a backlog longer than one screen loses its unread cue (01 says "ids this phone has shown"; Codex review). Marking only viewable rows was tried in the review round and withdrawn: the positional "Arrived later" rule then captioned older backlog rows that were simply not yet scrolled to (`docs/treehouse-mobile/evidence/m1b_review_viewport_marking_withdrawn.png`). Needs, together: an arrival-based "Arrived later" rule in `thread_timeline.ts`, viewport marking, and scrolling to the divider; not attempted in M1b.5 | M1b |
| VoiceOver never run | M1b.1 to M1b.4 read the accessibility tree only; Android not run | M3 |
| Cleanup stopped the relay fixture by pattern | M1b.2 ran `pkill -f pilot_node.exs`, which would also stop another session's fixture; later runs should stop the loopback server's own child | M1a.8 |
| Not seen on a device | M1b.5 to M1b.7: the lapsed, removed-from-group, never-granted and key-unavailable refusal lines; the archive confirmation closing on a remote archive, moderator Remove after archive, the 1.5x Info label cap, the confirmation and Archive button in dark mode or large type; the audit screen in dark mode or at large text, the final Safety wording (edited after the device run), the saved-line reset on role switch; file-URL share on Android. Earlier review-round fixes: the archived section's expanded rows, the pill before a Space is pulled, failed pause-save retry, per-replica Composer key, sheet close blocked while busy, "You" without "(you)" on People (seen once in the accessibility tree); waiting-to-send and "Not connected" row marks, and the unread badge at accessibility sizes (M1b.1); identity_mismatch branch, failed-save retry, input lock while posting (M1b.2); a late post arriving while the thread is open and the caption at accessibility-extra-large (M1b.4) | M1b |
| Key-unavailable card not seen on a device | closed in code at M2.1: a build without the demo routes a key store that does not answer to `src/app/problem.tsx` (04's line, Retry reruns connect, never a new key). only `launchStage` is tested (`onboarding.test.mts`); `problem.tsx` and `retry()` are typechecked only; the simulator Keychain could not be made to fail, and connect still does not rerun on foreground by itself | M3 |
| Android SecureStore can answer null for a key it cannot decrypt | `expo-secure-store`'s Android module (`SecureStoreModule.kt`) returns null and removes the entry when a value cannot be decrypted (after a reinstall or backup restore), so the app would create a new key there. iOS answers null only for errSecItemNotFound. Android is M4 | M4 |
| Re-sync reopens a leftover fresh store | since the closing round the re-sync pointer is saved only after the fresh store opens with verified history; a fresh `_r{n}` file left by a failed attempt is reopened, not replaced (nothing is deleted), so a damaged leftover keeps re-sync failing | 04 |
| Removed versus re-invited uses the judge's order (ceremony state now routes the launch) | since M2.1 the saved joiner ceremony step decides the launch stage and the join screen, but `SessionStatus` still infers `joining` from the Space; `session_status.ts` calls a key joining when an honored, unrevoked invitation sorts after its last honored removal in the judge's canonical order (an app display rule over the judge's order, not a protocol fact); a saved ceremony state replaces it in M2 | M2 |
| Message details is partial | Details is in the sheet (row 702) and opens a screen without the Verify action, delivery, an edit-history count, dependency ids or the remover's identity; the route file is not render-tested | row 715 |
| Copy has no visible acknowledgement | only the screen reader hears "Copied" | M3 |
| Demo role not persisted across launches | the app comes back as the first demo role (labelled "Started this group" since the closing round, "Founder" before) after a relaunch (dev only) | M1b |
| Expo patch versions behind SDK 58.1 | `npx expo install --check` (2026-11-30, after the ERESOLVE fix) asks for expo ~58.1.0, expo-file-system ~58.0.15 and expo-router ~58.0.33; react and react-dom are not flagged. Not changed in the CI fix, because moving expo needs a dev-build rebuild and a simulator rerun | M1b |
| Audit relay comparison is a last-result flag | a Core test syncs against the local BEAM relay and checks Matches relay Yes and the frontier against the relay's ids. Since rows 658 and 659, Yes needs a comparison completed on the current feed subscription over as many frames as are held; a No is never softened. Yes still means at the last completed comparison: a change on the relay before the next hint or poll is not seen. The Tauri panel still reads the retained `matchesRelay` | M1b, lattice-shell-kit |
| Review-round strings not seen on a device | the Archive hint, the copy-failed line and the export write-failed line changed after the simulator runs; the Android export (text as `message`) never ran | M3 |
| Judge allows `archive_thread` after an archive | a Core test pins it; Thread info hides Archive on `timeline.archived` instead | lattice-client |
| No successor link or rollover | the Thread replica records no successor; Continue in a new thread and the near-threshold prompt need G-2 | 05 |
| Browser starter never offers Edit | `clients/lattice-browser-starter/src/components/TreehouseApp.vue` shows Edit only when `p.author === identity?.realm`, but `observeTreehouse` gives the author's public key, so the button never appears; the M1 exit check could not exercise an edit or delete made in the browser and seen on the phone | lattice-browser-starter |
| M1 exit offline period was Pause sync | the phone's Pause sync switch stood in for going offline; the browser stayed online, and no network cut or airplane mode ran | M3 |
| Public demo thread now holds M1 exit ops | six ops (four posts `m1x-1` to `m1x-4`, one edit of `m1x-3`, one tombstone of `m1x-1`; Thread 4 to 10 ops) stay in the public Thread's signed history; the relay already held one post before | - |
| Admin invitation needs a synced Space | closed in code at M2.4: Invite shows only once `issue_invitation` is allowed (after the first pull) and the Invite screen syncs before Create invitation; typecheck and Core twin only, not seen on a device | M2.4 |
| M2 exit not run on simulators | closed in part on 2026-11-30 (third attempt): the run went through its beats at Simulator tier, with scaffolding, so the exit criterion "through the app alone" was not met as written (`docs/treehouse-mobile/evidence/m2_exit_record.md`). Still open: the admin side was the demo-founder role, not an admin who onboarded in the app; the joiner key reached the relay manifest through the relay script (G-1); QR (M2.3) and `Lattice.Sim` comparison did not run. The M2.1 and M2.2 screenshots still predate review rounds 1 and 2, but the M2 exit run covers the same joiner screens on the current tip | M2.4 |
| First tap on Create invitation only dismisses the keyboard | open; did not recur in one operator-observed run in simulator pass 2 (2026-11-30): with `keyboardShouldPersistTaps="handled"` on `Page` (commit `fd5247e18`), one synthetic coordinate press on Create invitation with the keyboard up led to the next step (`sim2_a08` keyboard up 22:46:00Z, `sim2_a09` next step 22:46:09Z); the stills are equally consistent with two presses, so the press count is the operator's account (run log) only; one observation, Person and onboarding pages not rechecked | M3.1 |
| Shared LocalStore across demo roles | closed in code in PR review round 1: admin ceremony records are keyed `admin:<space>:<admin>:<recipient>` and the saga reads only the held Space's and key's records, so two admins on one install no longer share them (`admin_scope.test.mts`, Core); not seen on a device | M2.4 |
| Another person's acceptance advances their ceremony | closed in code in PR review round 1: `scanAcceptance(text, expected)` refuses `invalid_acceptance` on A's Invite screen and never touches B's ceremony (`admin_scope.test.mts`, Core); not seen on a device | M2.4 |
| Unused invitations show a key check, not the name given | the People tab's "Invitations not yet used" rows name the recipient by key check, because no read model exposes a petname for a key that is not a member (row 638's `petnames` read model covers roster keys and timeline authors only, not invitees) | M2 |
| Revoke rides the pipeline | revoke still signs before the pre-judge for an archive-type refusal; a former admin is refused `not_holder` before signing since row 638 | M1b |
| Ceremony crash file flakes under heavy load | at load averages of about 300 the full Core run timed out cases in `ceremony_crash.test.mts` (60 s drive deadline, 600 s parent) on the base and on this branch alike; run alone it passed 32/32 | M1a.8 |
| Joining session lifecycle is Core only | closed in code in review rounds 1 and 2: background and foreground reach the ceremony's session before Open, and one opened while backgrounded (on Confirm, or by resume during connect) is stopped. The `SessionProvider` call site is typechecked only; the helpers are Core-tested; not seen on a device | M3 |
| Admitted invitation gone stale needs re-enrollment proof | round 2 of the PR review made an admitted ceremony whose recipient was removed, or whose invitation no longer reviews (a thread added, a grant gone), stop polling, offer Cancel and restart on a fresh scan of their join request. For the removed case the re-enrollment path is Core-proven (`ceremony_refusals`); for a member whose invitation went stale, whether a second invitation and admit for a key already in `members` is honored end to end was not tested, so Done says only that their phone cannot finish with this invitation | row 624 PR review round 2, follow-up |
| Joining again (row 636) ran once at Simulator (row 837) | removal, a new offer under another address of the same relay, a relaunch midway, and a post after readmission, with a scripted Node admin (`evidence/sim837_record.md`). Not run: a physical phone, a second relay, a refused Thread, Stop, unsent posts. `composition.tsx`'s wiring still has no automated test. A removed phone whose re-synced store has not pulled the Space yet is offered nothing until it has. An offer whose Thread route the relay refuses still ends the rejoin once the Space lists the key; the Threads list then marks that Thread. A relay that refuses the offer's Space route keeps the session on it until Stop or a new offer. Checked routes are kept whichever invitation then admits the key. A session on a confirmed offer's routes sends what waits in the outbox there. A reconnect while a check turns sync on can leave sync shown on with no feed until the next foreground (the join screen too). An offer that is confirmed and never checked can leave an empty Thread row on this phone. A record whose shape a newer build changed stops the local store from opening, as any ceremony record does | row 636 |
| A readmitted key holds a leased Thread grant | since readmit, an invitation issued after the removal admits the same key again (Core). The new grant carries a far-future `expires_epoch`, so it cannot parent an unleased member grant (a readmitted person who becomes admin needs another one to admit others), a beacon past that epoch lapses it. A readmission an older build finished on an older grant now waits: Remove again, then invite again. The removed phone's own screens are unchanged and no device, Simulator or live relay ran this. | row 636, readmit follow-ups |
| Row 638: relay admission is unchanged by a removal | the relay still lets a removed key connect, pull and relay frames; the judge does not count them. The confirmation says the relay may still let their key connect | 05 G-1(c) |
| Row 638: a removal uncounts posts not yet received | the revocation is retroactive: every post of the removed key that the admin's phone had not pulled, including ones already on the relay, stops counting for everyone, so other members can see counted messages turn Not counted; posts already on the admin's phone keep counting. The confirmation says both (review round 2); `people_two_phones.test.mts` pins the offline case | lattice-client |
| Row 638: after Transfer admin, no one can remove members admitted earlier | the judge honors a revocation only from the grant's issuer or the replica root, so the new admin's `removeMember` refuses `grant_not_revocable` and the root, no longer admin holder, refuses `not_holder` (both before signing, Core-pinned). Since review round 1 the Person screen hides Remove there (the Roster's `removeRefusal` is `grant_not_revocable`); removing such a member still needs an upstream change | lattice-client, row 638 follow-up |
| Row 638: a grant merged after a removal returns is not caught | removeMember revokes every grant of the member held when it reports success (review round 2 re-plans after the saves), but a grant another phone of the root issues concurrently and that merges later stays live for a key no longer in `members`, and the Roster no longer lists that key, so Remove is not offered for it. Needs a Roster read of non-members holding a live grant, or an upstream rule. The same read would let the Person screen finish a removal refused `removal_incomplete` (part saved; nothing is offered for a pending removal) | row 638 follow-up |
| Row 638: a handover's saves can straddle a removal | changeModerator and transferAdmin re-check the recipient after signing (review round 2), but changeModerator saves the Threads and then the Space, and a removal of the recipient merged between those saves still lets the rest save. A saved transfer can't be taken back and stopping midway would leave a moderator mismatch, so it is left as is: the outcome equals a removal that merges just after the handover returns, which any concurrent change can do | row 638 follow-up |
| Row 638: a former role holder with a passed-on grant cannot be removed | when another key's live grant descends from the member's (they handed a role on), a revocation would take that grant too; `removeMember` refuses `grant_has_dependents`. Needs a re-parenting or re-grant step first | row 638 follow-up |
| Row 638: no Sim vector for a Thread revocation then a late post | the observer and the phones share lattice-client's materializer for that leg; a new vector needs `apps/` | row 638 follow-up |
| Row 638: a started group's Thread moderator cannot move | in a row 641 started group the one-shot root T holds the Thread moderator and the founder holds only a delegation, so `changeModerator` refuses `not_holder` and Make moderator is hidden (Transfer admin works) | 05 G-2, O-11 |
| Row 638: Person actions not rendered | the Person screen's buttons and confirmations ran only as typed code and the pure `personActions`; never seen on a simulator or device | row 638 follow-up |
| Crash matrix lengthens the Core suite | `ceremony_crash.test.mts` takes about 2 min 20 s here (31 relay-backed cases); the Core suite went from about 1 min 17 s to about 2 min 56 s. Not split into its own script yet | M1a.8 |
| Thread before Space not tested in the saga | shell-kit's feed pulls the Space route first while no Space is held, so the order cannot be inverted from the app; no saga test forces a Thread to answer first | M2.3 |
| Artifact sizes differ from 03 | measured with loopback routes: join request 173, offer 1,163 to 1,177, acceptance 524 characters (03 says about 1,490 and 560 with the demo's route shapes) | 03 |
| Simulator install was not fresh | `agent-device reinstall` was refused with DEVICE_IN_USE (the device session is claimed under another workspace path); the M2.1 run used the existing install, which held no device key, so it started at Welcome. A Keychain seed survives an iOS reinstall anyway. Closed for the M2 exit run: C6AA2B68 was uninstalled, its Keychain reset with `simctl keychain reset`, and the app installed with `simctl` (operator's account), then onboarding ran from Welcome; the file backing it is `docs/treehouse-mobile/evidence/m2_exit_fresh_install_containers.txt` (the only Treehouse containers on C6AA2B68 were born at 14:34, before the 14:36 Welcome still) | M3 |
| Audit "generation" is a hint counter | the relay generation shown is shell-kit's latest hint seen, not an op count (seen as 4 beside 5 ops with Matches relay Yes) | M1b |

## Next up

Row 641: run Start a group on a simulator against a local relay with slots (`scripts/demo_relay_node.exs
--slots-dir`), then a join from a second simulator; then on the hosted testbed once its slot pool is deployed
(not done here: the public relay's pool is not deployed and was not contacted). Before release-checking, rerun the
release `expo export` fence for the slot literals and start copy (not run in row 641).

Row 625: the relay-loss beat ran on two simulators against a local relay (simulator pass 2, beat B); left: Re-sync
after a reseed, a reseed stopped part way (`read_only`), and R16 (a relay with a new identity).

Row 632 (M2.0): the own-key choice ran on a simulator against a local demo-admission relay (simulator pass 2, beat A);
left: the same against the public relay, and a `read_only` (budget used up) seen on a device.

Follow the build order in [07-implementation-plan.md](07-implementation-plan.md). M2 next: the M2 exit ran on two simulators on 2026-11-30 (Log; `docs/treehouse-mobile/evidence/m2_exit_record.md`); left: M2.3 QR for the three artifacts, M2.5 member management on a simulator (built at Core in row 638), and an admin who onboarded through the app rather than the demo-founder role. After simulator pass 2, C6AA2B68 holds a joined Group under this phone's own key (key check `2DV7dZShsu`) whose local relay is stopped, and 0CD290A4 is a fresh install that opened as the demo-founder role of that stopped relay. What remains for M1, plainly:

1. M1a.8: get the `treehouse_mobile` job green on Linux. The `npm ci` ERESOLVE is fixed (react-dom
   pinned to 19.3.0 on 2026-11-30); confirm the hosted typecheck, Core suite and PROGRESS steps.
2. M1 exit check: run at Simulator tier on 2026-11-30 (Log); not passed against 06's "results equal to
   Sim" until a `Lattice.Sim` comparison of the same frames runs (the observer, phone and browser share
   lattice-client's materializer). Also open: an edit or delete made in the browser and seen on the
   phone (the starter's Edit gate is wrong, Known gaps), and a real network cut instead of Pause sync.
3. Re-audit M1's done criteria: every read model and command 03 covers for M1 has its named tests,
   compared with a Sim vector where one exists (not redone at M1b.7 or in the closing round).
4. The deferred trio, together: viewport read-marking, an arrival-based "Arrived later" rule using
   `ReplicaStore.firstSeenMs`, and scrolling to the divider (not attempted; the read marker still
   marks the whole timeline on open).
5. Operator: confirm or reject the lattice-client scope exception (`treehouseDelegationStates`, 07
   Non-goals).
6. Ask for lattice-client changes: an incremental judged view (and measure `replica_view` on Hermes),
   and one per-command ability query shared by `abilities.ts` and the pipeline (Known gaps, "Ability
   and the pipeline decide separately").
7. M2: People tab, invitations and member management, testable against the local relay.

## Log

Newest first.

### 2026-12-31 · docs(mobile): row 644 rerun on current main, own-key post on the public demo relay

- Simulator tier, `origin/main` at `e926cafa`, two iOS 26.5 Simulators, the row 837 Debug build (no native change
  since), Metro with the demo origin unset. A fresh-install key (`a3wYkwYDaB`) chose "This phone's key", onboarded,
  joined through the in-app ceremony with the demo-founder role as admin (scaffolding), got demo admission and posted
  on `https://lattice-demo-wss.fly.dev`: "✓ On relay" on the phone, and the observer (`m1_exit_observe.mts`, the
  app's judge) counts the post with 0 not counted on both routes (Space 9 to 11 frames, Thread 5 to 7).
- Evidence: `evidence/sim644r_record.md`, 21 stills with accessibility trees, run log, observer before and after.
- Not run: a physical phone, a `Lattice.Sim` comparison, an in-app onboarded admin. The invitation carries no petname
  (the name fill was refused by the driver and not retried). The unlanded 2026-12-11 run (`claude/644-public-relay-sim`)
  is superseded and not merged.
- Status board: M2.0 now claims Simulator for the public relay. Row 624 notes that both exit halves have run at
  Simulator tier with scaffolding; the operator accepted the exit as met, so row 624 is done at Simulator.

### 2026-12-31 · fix(deps): ws, js-yaml and minimatch advisories in the mobile lock

- `ws` moves to 7.5.16 and 8.23.4, and `js-yaml` to 4.3.3, inside their current ranges (GHSA-rx28-c24h-x234,
  GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, GHSA-2xrw-5p2q-h55j).
- `package.json` overrides `minimatch` to `^11.0.8` for `@expo/fingerprint` only, which fixes GHSA-g3hv-75wg-m249 and
  GHSA-c859-jr93-m5j4 that no 10.x release fixes. The two accept entries are removed. The fingerprint package uses only
  `new Minimatch()`, `match`, `negate` and `pattern`, all kept in 11, and the project's fingerprint hash is the same
  under 10.2.6 and 11.0.31. The app sets no fingerprint `runtimeVersion`.
- `npm audit --omit=dev` finds nothing; typecheck and `test:core` (806 tests) pass.

### 2026-12-29 · fix(mobile): four small screen faults from the Simulator run (row 838)

- A ceremony notice such as "Copied" shows only at the step it was set for, on the join, rejoin and invite screens
  (`src/ui/useNotice.ts`), so it is gone from "You're in".
- "Join again" comes after the card that says the phone was removed.
- Every text field has an accessible label. The group name was reported; the demo relay address, the name given on
  Invite and the name on a person's screen had the same fault.
- The chosen demo identity is marked as selected for a screen reader, not by colour only.
- `test/core/screen_details.test.mts` covers these, and fails without each fix; the wiring of the three
  screens to `useNotice` is checked by text only. The full Core suite and `npm run typecheck` pass.
- One review round: a slow copy can no longer replace a newer step's notice (changed after the Simulator check). Known, as
  before: the clipboard helper announces "Copied" by itself, so a slow copy is still heard after the step has moved on.
- Evidence tier: Simulator (iPhone 17, iOS 26.5, local relay, scripted admin) for "Copied" on the join screen and for
  the banner; Core for the rest. Not run: VoiceOver, a physical phone.

### 2026-12-29 · docs(mobile): record the session work on a Simulator (row 837)

- Seen on an iPhone 17 Simulator (iOS 26.5) at `fd702ce9`, local servers only: joining, an offer with a refused Thread,
  leaving an invitation, removal, joining again under another address of the same relay (also across a relaunch), and the
  demo choice kept across a relaunch. The table, the scaffolding and what did not run are in `evidence/sim837_record.md`.
- `test/support/rejoin_admin.mts` is the scripted admin used. No app code changed.
- Not run: a physical phone, a second relay, a rejoin with a refused Thread, the share-left line, the row 743 screen.
- Small things seen and not fixed are row 838. Evidence tier: Simulator. `npm run typecheck` exit 0.

### 2026-12-29 · feat(mobile): ask for an app update over a record this version cannot read (row 743)

- With a Group saved and the join record another key's, at a step this version does not know, the join screen says to
  update the app and offers nothing else. Before, it showed this phone's join request, which could not be used.
  Nothing is deleted. Without a saved Group, joining works as before and replaces that record.
- Demo builds only: the demo bar stays on this screen, and a leftover demo start for the other key shows the key problem
  card instead.
- Tests: two in `join_unknown_step.test.mts`.
- Evidence tier: Core. Not run: a Simulator or a device. The screen itself is not rendered in a test.

### 2026-12-29 · feat(mobile): join the saved group again after a removal (session step 8, row 636)

- A removed member whose join was finished gets "Join again" over the readable Group: send the join request, paste the
  new offer, Confirm, send the acceptance, wait. The confirmed offer is its own saved record; the finished join is not
  taken back, and membership in the held history ends the rejoin whichever invitation admitted the key.
- An offer with other routes connects under them. They replace the saved ones only once the key is a member and the
  invitation was checked over them; Stop goes back to the saved ones.
- Review round 1: an offer whose routes did not open is not checked over the saved ones; closing waits for a write
  under way; membership is asked again when the clean-up runs and after signing; an unreadable offer is no step.
- Review round 2: the acceptance is signed only while the offer's Space route answers; a record that does not match its
  offer is no step; a phone that has not pulled the Space cannot paste; Stop follows the finished join's routes.
- Review round 3: only a completed Space sync counts as an answer; the saved acceptance must be this offer's; the
  finished join and the Group take the routes each on its own. These three fixes had no further review.
- Tests: `rejoin.test.mts` (the app's session owner and `openSavedGroup` over a local relay: post counted after the
  rejoin, a crash at each write, other routes, routes that cannot open, a Group without a join record),
  `rejoin_screen.test.mts`, `session_owner.test.mts`.
- Evidence tier: Core. Not run: a Simulator or a device. `composition.tsx`'s wiring has no test.

### 2026-12-28 · feat(mobile): keep the demo choice across relaunches, and show the share left (session step 6, row 645)

- Demo builds: a choice whose connect succeeded is restored at the next launch on the same demo origin. This phone's key
  is restored only once a join is past its key or a Group is saved, since onboarding has no demo bar; a key problem,
  or a key that is gone, restores the first public identity.
- While a key is admitted, its status line states the share left in the relay's last admit answer. It is a snapshot, and
  absent when the relay named none.
- Evidence tier: Core. Not run: a Simulator or a device. The composition's own wiring has no test.

### 2026-12-28 · feat(mobile): name a refused Thread while joining, and redial a late demo answer (session step 5, rows 675, 645)

- While a phone waits to be admitted, the join screen names each Thread whose route the relay refuses and offers
  Reconnect. The phone is still not let in until every offered Thread that has not ended has its grant.
- A connect that failed from the join screen shows its error and a button to connect again, in a release build too; one
  that ended on a key problem goes to the problem card.
- Demo own key: a late `key_in_use` or `no_demo_access` redials the same session under the offer's realm, then checks the
  invitation again once the Space route is live. The join screen shows the key's status, Reconnect when the join is
  stopped, and a way back to a public demo identity. The kept demo choice and the share left (row 645) are step 6.
- A public demo role that cannot connect lands on the tabs, whose demo bar can correct the address.
- Evidence tier: Core. Not run: a Simulator or a device. The provider's and the composition's own wiring has no test.
  Known, as before: the check waits for every route's sync, so a Thread that connects and stalls delays it; a wrong Thread
  route saved with an invitation needs a new invitation to correct; stopping sync does not wait for a write under way.
  A Thread that begins to refuse while its open subscription stays live is seen only once that subscription ends.

### 2026-12-28 · fix(treehouse): read the initialized check from the normalized dependency list

- Row 793: `verify_held.ts` compares the normalized dependency list when it decides whether a
  Space is initialized, so a repeated entry no longer makes it disagree with the judges.
- Ran: `verify_held.test.mts` fails without the change and passes with it; `tsc --noEmit` clean.
  Mobile core suite: 711 of 711 in two of four runs. The other two failed only "after a relay
  restart the phone re-admits once and syncs again", on a machine at load 40.
- Not run: a simulator or a device. Tier: Core.

### 2026-12-28 · fix(deps): update node-forge to 1.5.0 in treehouse-mobile (GHSA-4f24-j528-49r3)

- The dependency audit began reporting GHSA-4f24-j528-49r3 (low: a certificate's encoding can be changed without
  invalidating its signature) for `node-forge` 1.4.4, which `expo`'s CLI pulls in through
  `@expo/code-signing-certificates`. Only the `node-forge` entry in `package-lock.json` moves, to 1.5.0. No app
  code, native module or `package.json` changes.
- Ran: `npm ci` (exit 0), `npm ls node-forge` (1.5.0 at both paths), `npm audit` (no `node-forge`; the three
  moderate `minimatch` findings remain, already accepted). Tier: Core (lockfile only); no simulator or device run.

### 2026-12-28 · refactor(mobile): the join ceremony borrows the lease's session (session step 4)

- The ceremony no longer keeps or closes a session. It asks for the lease's one session at each use, so a step after a re-sync
  runs on the fresh session instead of the closed one. The lease gets `replace` (close, then open) and `closeSession` (a left
  Group), and opens, replacements and closes in one lease take turns. Design: 03, One owner, one lease.
- Review round 1: a ceremony whose lease ended writes nothing more, so leaving an unjoined Group cannot finish on a session
  that is gone. A replica file whose close failed keeps its handle, so the next close tries it again instead of reporting
  success. Round 2: leaving a Group closes its session first; one that cannot close leaves the discard to be pressed again. A
  close or replacement still waiting its turn when its lease ends does nothing. Round 3 found only test gaps, now closed.
- Tests: the lease closes before it opens, keeps a session that cannot close, and opens nothing when it ended meanwhile; the
  ceremony follows a re-synced session and closes neither. The phone harnesses now own their sessions, as the app does.
- Run: `npm run typecheck` clean; the Core suite, 721 of 721 passed. Not run: Simulator. Tier: Core.

### 2026-12-28 · fix(mobile): a replaced re-sync, a stalled key read and a background resume (session step 3 review)

- A re-sync that finishes in the same turn as a reconnect installs nothing. Closing the demo's own key settles an open still
  waiting on the key store or the admission, so a reconnect never waits on either. The app going to the background or coming
  back reaches a session only once its connect has finished, and never one behind a problem screen, as before the owner. A
  replaced session is let go once closed, and one behind a problem screen is closed. The error line of a failed connect
  goes when the app comes back and connects again.
- Tests: one case each for the first three, all failing before the fixes; the error line has none. Two tests that matched the
  provider's source text now check the owner instead. Known, as before: a finished demo Start leaves its replica handle open;
  a provider that is mounted anew while the old one is still opening does not wait for it. The core suite result is in
  the pull request. Not run: a Simulator or a device. Evidence tier: Core.

### 2026-12-28 · refactor(mobile): one owner opens and closes every session (session step 3)

- New `src/native/session_owner.ts`: each connect gets a lease that holds what it creates and is the only thing that
  closes it (03, One owner, one lease). `SessionProvider` renders its snapshot; `composition.tsx` registers what it makes.
- Fixed by it: a superseded Reconnect could close the newer join ceremony; Open could install a session after a reconnect;
  an unmount during Join left its session open; a connect could open a replica file that an earlier connect was still
  opening; the join screen could show the request made under the previous key.
- `closeJoiner`, `openSessionTarget` and `watchCeremonySession` are gone; their cases moved to `session_owner.test.mts`
  (10 tests). The provider, the composition and the join screen have no render test.
- Ran: typecheck clean; `session_owner` and `lifecycle` 17 of 17. The core suite result is in the pull request. Not run: a
  Simulator or a device. Evidence tier: Core.

### 2026-12-27 · test(mobile): shared-close let a rejected open reach its assertions

- The test for a database opener that throws now watches the open it starts, so a rejected open fails on the opener
  count instead of ending the test early. No source change.
- `app_session.test.mts` 38 of 38, `npm run typecheck` clean, `npm run export:fence` ok.
- Tier: Core (Node). Simulator and device not run.

### 2026-12-27 · fix(mobile): shared-close keep every held open closed, and open the replica file once

- After `AppSession.close()` a held `session.open` also rejects with `session_closed`. An app session calls its
  database opener once. Its session and its sync setting use the `LocalStore` the open started with.
- `app_session.test.mts`: one test rewritten and two added. Before the change 35 pass, 3 fail; then 38 pass.
- `npm run typecheck` clean. `npm run test:core` 710 of 710. An earlier run of this change was 709 of 710: a relay
  restart test in `demo_own_key.test.mts` failed, and that file alone then passed 4 of 4.
  `MIX_ENV=test mix compile --warnings-as-errors` exit 0. `npm run export:fence` not run.
- Tier: Core (Node). Simulator and device not run.

### 2026-12-27 · fix(mobile): shared-close hold the file before the drain starts, and keep a closed session closed

- The shared close is recorded before its drain starts, against the `LocalStore` the session was opened with.
  After `AppSession.close()`, `session.open()` refuses with `session_closed`.
- Four tests in `app_session.test.mts`. Before the fix three failed (33 pass, 3 fail); the fourth, which holds the
  replica handle's close, failed when the store close was not awaited. Then 36 pass.
- `npm run typecheck` clean. `npm run test:core` 707 of 708: the one failure was the local relay of another test
  answering `unavailable` while starting; that file alone then passed 36 of 36.
  `MIX_ENV=test mix compile --warnings-as-errors` exit 0. `npm run export:fence` not run.
- Tier: Core (Node). Simulator and device not run.

### 2026-12-26 · fix(mobile): shared-close one close drain per app session, and the next open waits for it

- Calls to `AppSession.close()` share one close (session, then replica store) until it fails; a failed one can be
  run again. `openAppSession` of a replica file whose close has started opens it only once that close has settled.
  Only `app_session.ts` changed in the source.
- Three tests in `app_session.test.mts`, all three failing before the fix (29 pass, 3 fail), then 32 pass.
  `npm run typecheck` clean, `npm run test:core` 704 of 704, `npm run export:fence` ok,
  `MIX_ENV=test mix compile --warnings-as-errors` exit 0. Covered: closing one app session, and an open that
  follows a started close.
- Tier: Core (Node). Simulator and device not run.

### 2026-12-28 · fix(mobile): row 669 judge a repeated Admit by the grants it added

- Whether a repeated Admit got further is judged by grant ids, not their number, and the line naming Admit goes when
  this key loses `admit_member`. It can stay after the last thread still missing a grant ends, until the next change.
- Two cases added to `admin_scope.test.mts`, both failing before the fix. The core suite result is in the pull request. Not run: a
  Simulator or a device. Evidence tier: Core.

### 2026-12-28 · fix(mobile): row 669 keep a partly saved admission until Admit finishes it

- Cancel at the saved Admit step now refuses `admission_incomplete` while the admit is held and a thread grant is
  missing: it would have deleted the acceptance Admit needs. The line says to tap Admit again. Cancel still works when
  this key may no longer admit, when a repeated Admit refused without adding a grant (for any reason, so nobody is
  left with neither button working), and when every grant is held. That is kept in memory, so after a relaunch
  Admit has to be tried once more first.
- Ran: `admin_scope.test.mts` 23 of 23 (the new test failed before the fix), `npm run typecheck` clean. The core
  suite result is in the pull request. Not run: a Simulator or a device. Evidence tier: Core.

### 2026-12-27 · test(mobile): row 668 check the invite route under every ability combination

- The route test now renders the start, the name step, the offer and the saved admit step under all eight
  combinations of the three abilities and compares the ids with `inviteScreen` for the same abilities.
- The test loads its stubs with `module.register`, so the file no longer needs `registerHooks` (Node 22.15).
- Failing first: with each of the three ability reads in `invite.tsx` broken in turn, the route test fails. The
  file failed to load on Node 22.12.0 before; it passes 14 of 14 on 22.12.0, 22.15.1 and 22.23.1.
- No production change. Not run: any Simulator or device run. Tier: Core.

### 2026-12-26 · fix(mobile): row 668 take the offer text away with its actions

- The offer text already on screen now goes when the key can neither issue nor admit (`inviteScreen(...).artifact`).
  `InviteContext` requires all three abilities, so a caller cannot leave one out and be treated as allowed.
- A new test loads `invite.tsx` over stubs for React and the native modules and reads the element tree, so the
  route cannot go back to replacing a saved ceremony with the capability page unnoticed. This replaces the
  "typecheck only" note below for that route; `people.tsx` still has no render test.
- A saved ceremony here means one the saga lists: this Space, and this key while it is in the roster.
- Failing first: two view tests. The route test fails with the earlier `issue_invitation` guard, or the earlier
  offer-text condition, put back.
- After the change: the whole Core suite passes 711 of 711, the typecheck is clean and the export fence is ok. Not
  run: any Simulator or device run, or CI on its Node version. Tier: Core.

### 2026-12-26 · fix(mobile): row 668 gate invite actions on their own abilities

- Each Invite action now follows the ability it signs with: Paste join request and Create need
  `issue_invitation`, Admit `admit_member`, Revoke `revoke_invitation` (Cancel without it). A saved ceremony is
  never replaced by the capability line, and the saved admit step keeps Paste and Cancel on any key, also in
  People. No saga, session or stored format changed.
- Failing first: four tests (the poll test over the saga, the per-ability action table, `inviteCapability` and the
  People listing). After the change the five files (invite screen, People tab, admin scope, ended log, ceremony
  refusals) pass, 69 of 69, the typecheck is clean, the whole Core suite passes 708 of 708 and the export fence
  is ok.
- Not run: any Simulator or device run. The wiring in `invite.tsx` has no render harness (typecheck only). Tier: Core.

### 2026-12-26 · fix(mobile): row 669 keep the saved admit step's actions without a refusal

- The Admit panel now takes its actions from the saved step: Admit, Paste acceptance, Revoke while the invitation
  is unspent, and Cancel. Before, Paste and Revoke or Cancel showed only while a refusal was in memory, so a
  relaunch left Admit alone. No saga, session or stored format changed.
- Failing first: six tests (the step map, the paste refusals, two new view tests, the Cancel test over the saga and
  the relaunch test over the local BEAM relay). After the change the five files run (invite screen, People tab,
  admin scope, ended log, ceremony refusals) pass, 66 of 66, and the typecheck is clean.
- Not run for this commit: the whole Core suite, the export fence, any Simulator or device run. Tier: Core.

### 2026-12-28 · fix(mobile): decide a saved invitation is dead after the sync, not before (readmit)

- Waiting for the relay now syncs first and then decides, so a sync that makes the invitation usable again no longer
  loses the ceremony. Reopening an offer waits on nothing between its last check and handing the text out.
- One case added to `admin_scope.test.mts` for the sync order, failing before the fix; the offer order has no test of its own. The core suite result is in the pull request.
  Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-27 · fix(mobile): free a dead saved invitation when it is offered, not only at Admit (readmit)

- Reopening an offer whose unused invitation can admit no one (its recipient was removed, or a thread was added)
  frees the ceremony, so Create is offered again. Waiting for the relay does so too,
  also when the relay cannot be reached. A spent invitation keeps its record.
- `admin_scope.test.mts` covers each. `test:core` 713 of 713, typecheck clean. An offer already on screen stays there
  until the screen is reopened, as before. Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-27 · fix(mobile): free a saved invitation its recipient was removed after (readmit)

- A saved ceremony no longer offers an unused invitation older than its recipient's removal (`member_removed`). Waiting for
  the relay or Admit frees it, so Create issues a new one. A spent invitation keeps its record.
- The check before saving also refuses when a grant the first admission already holds in another Thread was revoked.
- Tests: one in `admin_scope.test.mts`, one case in `readmission_grants.test.mts`, both failing before the fix.
  `test:core` 713 of 713, typecheck clean. Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-27 · fix(treehouse): check every admission again before saving, and refuse an invitation older than a removal (readmit)

- An unused invitation that has not seen every counted removal of its recipient refuses `member_removed` in the review,
  whatever grants they still hold. Invite then issues a new one instead of reusing it (phone and desktop shell).
- The check right before saving now runs for first admissions too: a removal, or a revoke of a grant about to be saved,
  that merged while signing saves nothing. The `member_removed` text now reads the same for admin and joiner.
- Tests: three added in `readmission_grants.test.mts`, and `treehouse_readmission.ts`. The three and that script failed before the fix.
  Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-27 · fix(treehouse): keep a readmission a readmission when a later removal arrives (readmit)

- Only a `remove_member` with an admission to remove counts. An invitation that saw one stays a readmission; if it has
  not seen them all the review says `removalUnseen` and `authorTreehouseAdmitAndGrant` refuses `grant_revoked`.
- So removing a never-admitted key no longer changes its first admission, and a removal concurrent with a readmission
  no longer lets an older grant stand in (`treehouse_readmission.ts`, `readmission_grants.test.mts`). Tier: Core.
- The pre-save check reads committed frames (the residual in the pre-judge row above). Removing again and inviting
  again recovers a readmission that holds no grant of its own (`readmission_grants.test.mts`).

### 2026-12-27 · fix(treehouse): count only a readmission's own grant (readmit)

- A readmission review now carries `readmissionEpoch` (lattice-client, dist rebuilt). The app reports delivery, runs the
  bounded-Thread parent precheck and lets the joiner in only from a live grant with it; a first admission is unchanged.
- Right before saving, a readmission is judged again on the held frames and saves nothing if the key was removed again
  or one of its grants is revoked or lapsed (`readmission_grants.test.mts`). The Remove confirmation and 04 now say an
  admin has to send a new invitation.
- Not done: the desktop shell does not read the field. Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-27 · docs(treehouse): say which refusal an earlier admitted invitation gets (readmit)

- 03 now says an unused earlier invitation refuses `grant_revoked`, and one already admitted refuses `member_removed`
  while its recipient is removed. Docs only.

### 2026-12-27 · fix(treehouse): refuse a readmission when any of its grants is revoked (readmit)

- A readmission now refuses `grant_revoked` when any grant carrying its epoch is revoked, including where another one
  under the same invitation is still usable (`treehouse_readmission.ts` covers it). Tier: Core.

### 2026-12-26 · feat(treehouse): admit a removed member again with a new grant (readmit)

- `authorTreehouseAdmitAndGrant` (lattice-client, dist rebuilt): when every honored `remove_member` of the recipient is
  in the invitation's causal past, each Thread grant carries `expires_epoch` derived from the invitation id, so its id
  is not the revoked one and a retry reproduces it. No signed format or judge change. The mobile app code is unchanged.
- Tests: `Treehouse.ReadmissionVectors` (BEAM) and `test/treehouse_readmission.ts`; the pinned `grant_revoked` case in
  `people_commands.test.mts` now readmits, posts and removes again; `admin_app_ceremony.test.mts` readmits over the
  loopback relay.
- Not run: a device, a Simulator or the live relay. Tier: Core.

### 2026-12-28 · fix(mobile): starting a demo group closes the replica file it wrote

- `holdInReplicaStore` opened the founder's replica file to keep the started logs and never closed it, so the app opened the
  same file a second time beside it. It now closes the file, also when the frames are refused. Demo builds only.
- A replica file whose close failed keeps its handle, so the next close tries it again instead of reporting success; the start
  tries twice and logs a close that still fails.
- One test in `demo_start_group_unit.test.mts`, failing before the fix. The core suite result is in the pull request. Not run: a
  Simulator or a device. Evidence tier: Core.

### 2026-12-25 · perf(shell-kit): an idle route sync reads the relay id list once

- `syncRoute` read the relay's whole id list three times and pulled once even with nothing new. It now reuses the
  opening list, skips the pull when every listed id is held, and reads a closing list only after it sent a frame or
  retained one. No wire change and no change to `carrier.ts`.
- A match on a caught-up route is now judged on the opening list, read by that same sync. An op the relay gains after
  that list waits for the next hint or poll.
- Bytes for one route sync on a model relay (read and relay requests, not the Elixir server, no handshake or TLS):
  nothing new 92,206 to 23,053 at 500 ops, 184,206 to 46,053 at 1,000, 2,676,235 to 184,845 at 4,000; one unsent op
  about 2x at 500 and 1,000 and 7x at 4,000; one incoming op about 1.3x, 1.3x and 1.07x.
- Ran: tauri-shell `test/sync.ts` and `test/feed.ts` (the new caught-up case fails on the previous `sync.ts`), full
  tauri-shell `npm test`, mobile Core, both typechecks and the shell-kit boundary check. Tier: Core; no simulator run.

### 2026-12-25 · fix(treehouse): publish route state as it changes and keep one feed per route (rows 658, 659, 662)

- Review of the entries below. A reconfigure now publishes its cleared state at once, not when the old sync ends;
  overlapping reconfigures run one after another, so one feed per route survives, and a stop meanwhile starts nothing.
  A subscription that closes ends its comparison where the close is first seen, and every completed route sync is
  published when it settles, matching or not. A sync of an older route set no longer writes its failure into the new one.
- Changed premise in `relay_status.test.mts`: a completed Space sync stamps the last sync time even if the Thread then
  fails or finishes late. Those tests now advance the clock at the Thread step and check it stamps nothing.
- Ran: `relay_status.test.mts` (26 of 26; 12 fail on the previous `feed.ts`); seven single mutations of `feed.ts`
  each fail at least one test. The Core suite three times: 639 of 640, then 640 of 640, then 642 of 642 with the last two tests. The
  one failure was `demo_own_key` (three admit POSTs where two are allowed); it did not recur, and ten runs of that file,
  five on each `feed.ts`, logged one POST each, so its cause is not established. `tsc --noEmit`; shell-kit typecheck and
  boundary check; Tauri shell and browser starter typecheck and tests. Tier: Core. Not run: Simulator, device; the
  production `createFeedRelayLink` over a real socket.
- Not covered: the state shown after going offline.

### 2026-12-25 · fix(treehouse): publish each relay outcome and keep the last failure (rows 658, 659, 662)

- Review of the entries below. A failed or unmatched route sync now reaches the screen at once, not when the other
  routes of a Sync now finish, and the Thread sync that follows a Space pull publishes its success. A reconfigure
  drops the old route state before anything can publish it, so it no longer moves the last sync time. A failed route
  still reads "Connected, last sync failed" after sync is paused and resumed or the routes are saved again, until a
  sync of it completes; the session holds that, so a relaunched app starts without it. A stopped shell-kit snapshot
  now lists the refusals that its counts use.
- Ran: `relay_status.test.mts` (the seven new tests failed before the change; 19 of 19 after), the Core suite (635 of
  635), `tsc --noEmit`; shell-kit typecheck and boundary check; Tauri shell and browser starter typecheck and tests.
  Tier: Core. Not run: Simulator, device; the production `createFeedRelayLink` over a real socket.

### 2026-12-25 · test(treehouse-mobile): cover the comparison reset on a new subscription (row 658)

- Test only; no source change. Review found that removing the comparison reset at subscribe left the Core suite green.
  A test now records a comparison while the Thread is reconnecting (the fake feed link can hold a connect) and checks
  that the new subscription starts without it, and that a route that is not live does not stamp. A second test checks
  that a state with no new comparison leaves the last sync time where it was.
- Ran: nine single-line mutations of the comparison and stamp guards against `relay_status.test.mts`, each failing at
  least one test; the Core suite (628 of 628); `tsc --noEmit`. Shell-kit, Tauri shell and browser starter: not run,
  their files are unchanged. Tier: Core.

### 2026-12-24 · fix(treehouse): report a stopped link as idle after an in-flight sync (rows 658, 659)

- Review of the two entries below. Going to the background or offline during a Sync now left the screen showing a live,
  compared link: the sync resolved with the stopped controller's retained state and the session applied it. A stopped
  shell-kit controller now reports idle with no comparison, and the session reads the link's current state after a sync,
  so a sync begun before a restart cannot replace the new link's state either.
- Correction to the entry below: its pause and resume test did not guard the module-wide comparison number (it passed
  with a per-controller one). It now asserts the number and fails under that change. A new test covers a Thread whose
  sync ends in the Space pre-sync.
- Ran: `relay_status.test.mts` (the three stop and restart tests failed before the change), the Core suite (626 of 626),
  `tsc --noEmit`; shell-kit typecheck and boundary check; Tauri shell and browser starter typecheck and tests. Tier: Core.
  Not run: Simulator, device; the production `createFeedRelayLink` over a real socket with a stop during a sync.

### 2026-12-24 · fix(treehouse-mobile): show a failed sync on the Relay card (row 662)

- A route whose subscription is up but whose last sync failed now reads "Connected, last sync failed" on the Relay
  card instead of "Connected", until a sync completes. The pills on this and other screens still say Live.
- Ran: `relay_status.test.mts` (the row words failed before the change), the Core suite, `tsc --noEmit`. Tier: Core.
  Not run: Simulator, device; the words have not been seen on screen.

### 2026-12-24 · fix(treehouse): record what each relay comparison covered (rows 658, 659)

- Matches relay could read Yes before the first sync of a reconnected subscription, and after frames were pulled
  without a completed comparison; the last sync time moved on a failed Sync now. shell-kit now records each completed
  comparison (`comparison`: a new number and the frame count) for the current subscription and marks a failed sync.
  The audit says Yes only over as many frames as are held, and the session stamps only on a new comparison. The check
  that read route messages for "Sync failed" is gone, so a match with no comparison is never current. `matchesRelay`
  and `message` keep their meaning for the Tauri shell and the browser starter.
- Ran: `relay_status.test.mts` (five of its six tests failed before the change; the pause and resume one guards it),
  the Core suite, `tsc --noEmit`; shell-kit typecheck and boundary check; Tauri shell and browser starter typecheck
  and tests. Tier: Core. Not run: Simulator, device.

### 2026-12-24 · test(treehouse-mobile): carry a legacy unsent post through the retried connect (row 662)

- The retried connect after a failed first store open now starts from an M0 snapshot with an unsent post: the post is
  carried into the Thread, waits to be sent, and the snapshot is unchanged. The test name already said "carries over";
  it passed no snapshot. Coverage only, no product change; it passed at once.
- Ran: that test alone in `app_session.test.mts`. Tier: Core. Not run: Simulator, device.

### 2026-12-25 · test(803): the full-log line is asserted by its difference

- Tests only: the Send copy and Start a group cases check that the full-log line differs from the `read_only` one.
- Covered by the full Core run on the finished branch (620 of 620). Tier: Core. Not run: Simulator, device.

### 2026-12-25 · fix(787): name a step refused for its size

- When authoring refuses a step as `op_too_large`, the app says it is too large; nothing is signed or sent.
- Covered by `command_denials.test.mts` and `strings.test.mts`, in the full Core run on the finished branch (620 of 620).
  Tier: Core. Not run: Simulator, device.

### 2026-12-24 · docs(803): record the Core run for the full-log change

- The Core suite on the finished branch: 619 tests, 584 pass, 35 fail, each with `carrier peer error: unavailable`
  from the local relay while the machine's load average was above 100. The three files that failed (`app_session`,
  `join_discard`, `people_two_phones`) pass when run alone (63 of 63). `tsc --noEmit` clean. Tier: Core. Not run:
  Simulator, device.

### 2026-12-24 · feat(803): a full log has its own reason on the client

- `log_full` stops submission like `read_only` (shell-kit), shows My posts as stopped, and gives Send copy and Start a
  group their own line: "The relay's log is full. What it already took stays." This phone's key state is unchanged.
  The server does not send it yet in this commit.
- Ran: the new cases failed first (3 of 3), then passed; `tsc --noEmit`; shell-kit `typecheck` and `check`. The
  real-relay cases of `relay_reseed` are left to the full Core run. Tier: Core. Not run: Simulator, device.

### 2026-12-24 · test(803): record what a client does with a relay refusal it does not know

- A characterization before the relay starts saying `log_full`: with an unknown reason the route fails, one relay call
  is made per sync, nothing is acked, the outbox is kept and the pulled frames are kept. It passed before any source
  change.
- Ran: that test in `thread_timeline.test.mts`. Tier: Core. Not run: Simulator, device.

### 2026-12-24 · ci(treehouse-mobile): scan the release bundle for demo literals (row 692)

- Added `npm run export:fence`: `expo export` for iOS with a cleared Metro cache, then
  `test/support/export_fence.mts` over `_expo/static/js`. It fails on a demo or self-check literal,
  on a missing bundle and when the known app string is absent. The `Treehouse mobile core` job runs
  it with both demo variables empty.
- Ran: the fence on the clean bundle (ok); the same with `EXPO_PUBLIC_TREEHOUSE_DEMO=1` (failed,
  naming four demo literals). The self-check literals sit behind `__DEV__`, so that control does not
  reach them; a `--dev --no-bytecode` export showed all nine literals. The scanner tests use fixtures.
- Review follow-up (2026-12-25): the fence requires the iOS bundle that `metadata.json` names, with the
  known app string in that bundle, and each run exports into a directory of its own, removed afterwards.
  Tests run `npm run export:fence` as written, with a stub `expo`. The named bundle must also lie
  under the iOS output directory once its path is resolved.
  A bundle reached through a link fails too.
- Proves the iOS JavaScript bundle only: not Android, a device or the Simulator. The hosted step has
  not run. Tier: Core.

### 2026-12-25 · perf(treehouse-mobile): give up the JS thread while verifying held history

- With the polyfilled SHA-256 the app uses on Hermes, every await in `verifyHeld` was a microtask, so checking the
  whole history on open was one JS task. It now waits on a 0 ms timer once about 16 ms have passed. Verdicts are the
  same.
- Other work can now run during a check, so a pull merge re-checks after it: a close (also with a reopen) writes
  nothing, and frames saved meanwhile (a post, another merge) are checked together with the pulled ones before the
  write. Merges run one at a time until each write settles, so two of them are always checked together. A post
  still being saved when the check ends is not part of it (the old code had a similar window). Each
  save during a check repeats the check. A merge still commits when the app goes to the background, as before.
- Node 22 user CPU, Hermes hash shape, cold check: longest block about 560 ms to 20 ms at 300 posts and about
  3.3 s to 80 ms at 2,000. Total CPU about the same. The warm check (pull) is mostly unchanged, and the judge after
  the frames is still one block. New `test/core/verify_yield.test.mts`. `tsc --noEmit` clean; `npm test` 615/621 on a loaded Mac: the six in
  `ceremony_saga.test.mts` failed in setup (local relay `unavailable`) and pass 6/6 alone. Core only: not run on Hermes or a device,
  so the timer delay per yield there, and so the total open time, is unmeasured.

### 2026-12-25 · fix(treehouse-mobile): a phone takes demo downloads uncompressed (row 732)

- On React Native the reader sends `Accept-Encoding: identity` and `Cache-Control: no-cache`, and refuses a 2xx reply
  still encoded at its headers, because Android counts progress on compressed bytes. A browser gets no header, and the
  URL is left as written (the demo servers send `no-store`). Ran: `demo_fetch_bounds.test.mts` with a fake
  XMLHttpRequest. Tier: Core. Not run: Simulator, any Android device.

### 2026-12-25 · fix(treehouse-mobile): demo downloads are taken as bytes, not text (row 732)

- The XMLHttpRequest reader takes an arraybuffer: the cap counts received bytes and the finished body is decoded
  strictly, where text mode can leave bytes out. It sends no request header (a query keeps caches out), so a browser
  does not preflight it. Ran: `npm run test:core`, `tsc --noEmit`, fake XMLHttpRequest only. Tier: Core. Not run:
  Simulator, device.

### 2026-12-25 · fix(treehouse-mobile): cap demo manifest and seed downloads while receiving (row 732)

- Where XMLHttpRequest exists, these two downloads go through it and abort at the first progress event past the cap
  (received UTF-8 bytes too, because Android reports a `loaded` that does not grow). Ran: `demo_admission.test.mts`,
  `demo_fetch_bounds.test.mts` with a fake XMLHttpRequest, `tsc --noEmit`. Tier: Core. Not run: Simulator, device.

### 2026-12-25 · fix(treehouse-mobile): stricter demo route host check (row 734)

- `routesOnOrigin` names no host for an authority holding `@` or a backslash, so the manifest check no longer needs its
  own copy of that rule. Ran: `demo_admission.test.mts`, `demo_fetch_bounds.test.mts`, `tsc --noEmit`. Tier: Core. Not run: Simulator, device.

### 2026-12-25 · fix(treehouse-mobile): tighten demo admission limits (row 674)

- Admit and claim replies are bounded in UTF-8 bytes. A 429 hold now counts from the reply. A caller that joins a
  lookup which found no key looks once more. Ran: `demo_admission.test.mts`, `demo_fetch_bounds.test.mts`, `tsc --noEmit`. Tier: Core. Not run: Simulator, device.

### 2026-12-23 · fix(treehouse-mobile): never turn a paused sync on to leave a Group (rows 666, 635, 733)

- Second review round. A discard no longer pulls while sync is paused: pausing it again afterwards could fail, or be cut
  short by a crash. It is then judged on the held frames alone. This replaces the restore of the entry below.
- The unsent-posts line also clears on Paste, Try again and Cancel. A Treehouse replica row whose stored product no build
  writes is read by its name; it made the whole store unreadable.
- Ran: `join_discard.test.mts`, `replica_store.test.mts`, `tsc --noEmit`, the Core suite. Tier: Core. Not run:
  Simulator, device.

### 2026-12-23 · fix(treehouse-mobile): judge a discard at its write, and stop offering a refused one (rows 666, 635)

- The two reviews found that an admission arriving while the fresh store opened was missed, that Leave stayed on offer
  to a key the held Space already showed admitted or removed, and that a refused discard turned a paused sync back on.
  Membership and unsent posts are now judged before the pull, after it and next to the first write; the button follows
  the held frames as they arrive; a paused sync is paused again.
- An open confirmation closes when leaving stops being possible, and the unsent-posts line gives way to a refusal that
  says the invitation is dead.
- Ran: `join_discard.test.mts` 28/28 (each of the first three fails with its fix taken out), `tsc --noEmit`. The
  confirmation closing is typecheck only. Tier: Core. Not run: Simulator, device.

### 2026-12-23 · fix(treehouse-mobile): once a member, never offered a fresh start (rows 666, 635)

- `heldPhase()` also reads the honored admissions and removals: a key admitted and removed before this phone saved either
  refuses the discard, also after a new invitation, where it read as joining and the discard went through.
- Ran: `join_discard.test.mts` with two new cases (the re-invited one fails without this change; both fail
  without the saga's `removed` check), `tsc --noEmit`, the Core suite. Tier: Core. Not run: Simulator, device.

### 2026-12-23 · fix(treehouse-mobile): judge a discard from the held frames when history fails (rows 661, 666, 635)

- A damaged Thread row made the session `history_invalid`, which hid that the held Space showed this key a
  member, and Leave succeeded. `AppSession.heldPhase()` now judges the key from the store's frames. A saved
  Group whose open throws refuses `storage_failed` with nothing written, where it went on to discard.
- Tests: the damaged-Thread case failed first. New cases cover the failed open, an offer under review while a
  discard is unfinished, and another key's unsent entry; the admitted, ready and removed panels are now given
  `canDiscard`. Ran: Core suite (594/594); `tsc --noEmit` clean. Tier: Core. Not run: Simulator, device.

### 2026-12-23 · test(treehouse-mobile): press an unfinished discard again (rows 666, 635)

- One new `join_discard.test.mts` case presses Leave again after a failed write; the relaunch case is renamed
  to what it does. No app code changed.
- Ran: `join_discard.test.mts` (19/19), `tsc --noEmit` clean. The Core suite was not rerun for this commit
  (589/589 was the commit before). Tier: Core.

### 2026-12-23 · feat(treehouse-mobile): leave an unjoined invitation from the join screen (rows 666, 635, 661)

- A joiner that was never admitted can leave the saved Group (button, then a confirm) and join another in an
  empty replica store with the same device key. `discardGroup()`, `freshStoreEpoch`, `AppSession.unsentCount`,
  and two device-local record fields, `wasMember` and `discardTo`. No signed format or schema change; no
  replica row, frame or key is deleted or rewritten.
- Ran: new `join_discard.test.mts` (18 cases over node:sqlite and two local relays, with a crash before and
  after each of the four writes); it failed first on the missing exports. Core suite (589/589); `tsc --noEmit`
  clean. Tier: Core. Not run: Simulator, device, expo-sqlite, the dialog.

### 2026-12-23 · fix(treehouse-mobile): take a replica's product from its name (row 733)

- Both replica stores read a Treehouse replica product from its name prefix on open, and refuse an adopt
  that contradicts it, the first one included. No SQL write changes a stored row.
- Ran: two new `replica_store.test.mts` cases failed first, then passed; the Core suite (571/571);
  `tsc --noEmit` clean. Tier: Core. Not run: expo-sqlite on a Simulator or device.

### 2026-12-23 · fix(treehouse-mobile): check the route set before adopting (row 661)

- `openAppSession` now refuses, before it opens the replica store, a route set that fails the set check or
  whose product disagrees with its replica name prefix. A route whose adopt failed has no row and is not
  configured or listed; a Space that cannot be adopted rejects the open with `route_adopt_failed`.
- Ran: the new `app_session.test.mts` cases failed first (4 of 29), then passed; the Core suite with
  `--test-force-exit` reported 567 of 567, a flag later found to cut files short (the next entry's full run
  includes this change); `tsc --noEmit` clean. Tier: Core. Not run: Simulator, device.

### 2026-12-23 · fix(treehouse-mobile): an ended Thread never blocks an admit (row 805 review)

From the first review round of row 805 (Codex Sol and Neon). `authorTreehouseAdmitAndGrant` takes an optional `isEnded`,
asked while planning and again before each grant is signed: an ended Thread needs no key or grant from the admin and
nothing is signed for it. `signAcceptance` asks whether the Group ended again after custody answers and after it signs. In an
ended Group the People tab lists every open invitation with Revoke, which replaces the known limit in the entry below.
The browser starter's Treehouse buttons check again before signing, and keep the typed text when a save is refused.

Ran: `tsc --noEmit`, `npm test`, lattice-client conformance and treehouse, browser starter test and typecheck. Tier: Core.
Not run: any smoke script, Simulator or device.

### 2026-12-23 · fix(treehouse-mobile): ending a log never stops taking access away (row 805)

The judge goes on honoring what an ended log held when it ended, so the two entries below went too far: they skipped
ended Threads when removing a member or moving the moderator, and refused both in an ended Group. Removing a member,
revoking an invitation, changing the moderator and handing on admin now work in ended logs exactly as in live ones and
cover every held Thread. Writing, inviting, accepting and admitting stay refused. Coordinator decision D-1029.
Merged with rows 757 and 758: the bounded-Thread key check needs no special case for an ended Thread any more.

Known limit: the Invite screen shows only that the group ended, so an open invitation there can be revoked by the session
but not from the screen. An invitation alone gives no access; an admin still has to admit.

Ran: `tsc --noEmit`, `npm test` and `ended_log.test.mts` (11 tests, five rewritten for this rule and one new; one was
dropped with the pre-judge rule it tested). Tier: Core. Not run: any smoke script, Simulator or device.

### 2026-12-23 · test(treehouse-mobile): cover every ended-log guard (row 805)

From the review of row 805: two guards could be removed with the suite still green. Each guard in the mobile diff was
then removed one at a time and `ended_log.test.mts` run; the survivors got a test (an ended bounded Thread with no key
policy, a Group ending while the grants of a saved admit or the rest of a removal are signed, the shared pre-judge,
two copy and button cases). After that one removal still passes: the per-frame check in the enrollment save, which no
session call reaches (the grant filter just above it asks first); it is kept as the save-time check. The two copy pins now use the exported constant or are dropped, and the constants moved below
`HOSTING_SENTENCE`. The browser starter's `logEnded` now takes the replica from its caller. Ran: `tsc --noEmit`
(exit 0) and `npm test` here, and in the browser starter `npm test`, its typecheck and `vite build`. Not run: any
smoke script, Simulator or device. Tier: Core.

### 2026-12-23 · feat(treehouse-mobile): read-only ended log, and say which (row 805)

A verified tombstone by a log root (lattice-client `replicaTombstoned`, the BEAM rule) now stops this app from signing
or saving into that log. The command pipeline, the role-transfer and removal pre-judge and the enrollment save ask
about the frames held just before saving; post, issue, admit and accept also refuse before custody signs. Abilities
refuse `thread ended` or `group ended`. An ended Group refuses every Group action while its live Threads stay writable;
an ended Thread is skipped by moderator change, removal, admit grants and the joined checks. History, sync, export and
other logs are unchanged. The thread footer, the Group banner and the Invite screen say which one ended. One commit holds
both the session and the copy steps: the copy maps are typed per refusal, so they could not be split.
Known limits (see Known gaps): read from lattice-client and not exercised by a test, an ended Thread where this key
holds no grant to author from still stops the whole admit; screens are checked only through their pure helpers.
Ran: `tsc --noEmit` (exit 0), `npm test` in clients/treehouse-mobile (568 of 568 pass, 7 of them new in
`ended_log.test.mts`, which failed before the change). Not run: any smoke script, Simulator or device. Tier: Core.

### 2026-12-23 · feat(treehouse): an admin passes on its own General access (row 758)

Every build now does what only the demo's own-key composition did: when an admin admits someone who needs a new grant in
a bounded Thread, the grant is chained from the admin's own live grant there. The `chainedThreadGrants` option is gone
from the session, `AppSessionDeps`, the composition root and the tests. The admin's own grant must also be unleased,
as `lattice-client` already requires of a parent (row 757); without one the admission is refused
`thread_key_unavailable` before anything is signed. The desktop shell follows the same rule where it lacks the
Thread's root key. The refusal line no longer says the phone that created the thread is needed. Operator decision
D-1025. No judge, codec or signed format changed.

Known limit: a person who admitted others can't be removed (`grant_has_dependents`), since that would end the others'
access too (known gaps, row 814).

Ran: typecheck 0; Core 566/566 (the test of the refusal without the option is gone; unleased, leased and missing own
grants are now three cases of one test); founder-loss probe E `PROBE_OK`; desktop shell `npm test` 0, with the same three
cases and one where the device holds the root key but cannot sign with it, which still refuses (review round 1). A bounded
Thread this phone does not hold yet now refuses `thread_not_available`, whose line says to sync (review round 2). Tier: Core. Not run: Simulator, device.

### 2026-12-23 · fix(treehouse): select honored continuation grants (row 757)

A promoted admin (the nominee of a witnessed continuation) can now act in the app session. `lattice-client`'s grant
lookup offers a continuation grant once an honored succession introduces it, which is the judge's own rule, and for a
role-gated command only to the role's current holder; no judge, codec, signed format or mobile product source changed.
Added `test/core/continued_admin.test.mts` (5 tests, one running `transferAdmin` from the continuation grant, judged by
the TypeScript judge) and flipped the founder-loss probe's three expectations.

Row 758 is only tested, not resolved: without `chainedThreadGrants` (release) no admin can grant new General access,
and the continued admin is refused `thread_key_unavailable` before any signature. With the flag, an admitted nominee
admits and a never-admitted one is refused.

Failed before the fix: the first 4 new tests (`no_capability`), the combined-pin test and the BEAM-anchored
checkpoints; the hand-on test and the `displaced` checkpoint failed before the holder condition. After: mobile
typecheck 0, Core 566/566, probe scenarios A to E `PROBE_OK`. Tier: Core. No Simulator or device; the
app still cannot create a pin or run a continuation in product UI.

### 2026-12-22 · test: stop a leaked client and read all of a failed start (row 742 review)

From the reviews of row 742. `spawnDemoRelayNode` reported a failed start on the child process `exit` event, which can
come before the last of its output; it now waits for `close`, so the occupied-port test always sees the reason. Test
support only. Ran: `tsc --noEmit` (exit 0), `demo_relay_ports` and `demo_start_group` (11 of 11 pass). Not run: the rest of
`test:core` after this change, any smoke script, simulator or device. Tier: Core.

### 2026-12-22 · test(treehouse-mobile): the local relay binds its own ports (row 742)

The hosted Core suite failed once on PR #329 because the harness chose a free admission port, released it, and something
else took it before the relay bound it (`eaddrinuse`). `startLocalRelay` now boots the relay on port 0 for the Space, the
Thread and the admission endpoint and uses the ports the relay reports; a restart names those same ports, because the
routes must not move. New `demo_relay_ports.test.mts`: a relay boots while every port the harness releases is taken at
once (fails with `eaddrinuse` on the old helper), a restart keeps the reported ports, and an occupied fixed port still
fails the start. A restart can still lose its port to another process; the existing five attempts are unchanged. Test
support only: no app or relay code changed. Ran: `tsc --noEmit` (exit 0), `npm run test:core` (561 of 561 pass). Not run:
any smoke script, simulator or device. Tier: Core.

### 2026-12-22 · docs(treehouse-mobile): the Simulator scenario names the steward (row 763 Part D review)

The scenario in 07 still told the reader to expect the retired Founder identity, which the loopback demo no longer
serves. It now names the steward (Demo admin). Docs only: no mobile code changed and the scenario was not rerun.

### 2026-12-22 · fix(treehouse-mobile): remove the founder seed fallback (row 763 Part D)

The demo host was redeployed on 2026-12-22: it serves `/demo-seed/steward` and answers 404 for `/demo-seed/founder`
(reported by the operator thread, not checked from here). `loadDemoIdentity` now asks only for the role it was given. A
steward seed that is not served fails with `demo_seed_fetch_failed:steward:404` (or `:invalid_json` for an app-shell
reply), and `/demo-seed/founder` is never requested. The fallback test became that test; it failed before the change
(missing rejection). The other seed-bound tests name the steward, because `founder` is no longer a role `fetchDemoSeed`
accepts. The README and 05 now describe the deploy as done. Ran: `tsc --noEmit` (exit 0), `npm run test:core` (558 of 558
pass). Not run: any smoke or observer script, any simulator or device. Tier: Core.

### 2026-12-22 · fix(lattice-client): only commands write state, in every Treehouse projection

The thread timeline takes its post effects from lattice-client `fieldEffects`, the selector `materialize` and
`observeTreehouse` use, instead of the raw effects of every honored op. Only a command contributes to posts, edits and
placeholders, as on the BEAM. Nothing changes for the ops the carrier decoder produces. The rule is tested in lattice-client
(`test/treehouse.ts`), not by a new mobile test. Ran: `tsc --noEmit` (exit 0) and the timeline tests (6 of 6 pass). Not run
on this commit: the full Core suite, any simulator or device. Tier: Core.

### 2026-12-10 · feat(763): mobile demo uses the steward and neighbor identities (row 763 Part B)

The demo roles are now `steward` and `neighbor` (`DEMO_ROLES`; the default is the steward, labelled "Demo admin").
`loadDemoIdentity` fetches `/demo-seed/<role>`; for the steward only it falls back to `/demo-seed/founder` when the
steward seed is not served (a 404 or a reply that is not JSON), and fails on anything else (another status, a
timeout, an oversized or malformed reply). The fallback exists until the demo host is redeployed and is removed in
Part D. The loopback fixture (`test/support/loopback_demo.ts`, `group_fixture.ts`) builds its group from a separate
root key that admits the steward and transfers the Space admin and moderator roles and the Thread moderator role to
it; the root's seed is not served and the root is in no peer list; `/demo-seed/founder` answers 404. Manifest types
allow a `root` entry and no `seed_file` or `manifest_path`. The observer and smoke scripts name the new roles
(`m1_exit_observe` the observer, `m2_exit_observe` and `sim2_observe` the steward, `demo_relay` smoke the neighbor).
Three new Core tests: the admin ceremony completes when the admin is a transferred, non-root holder; the loopback
server serves steward and neighbor, answers 404 for founder and root, and its steward is not the Space root; the
steward falls back only when its seed is not served (a 503, a malformed seed and an oversized reply do not fall
back). Each failed before the change. `admin_app_ceremony.test.mts` and `demo_fence.test.mts` changed with the role
rename. Ran: `tsc --noEmit` (exit 0), `npm test` (558 of 558 pass). Not run: any smoke or observer script (they take a relay origin), any
simulator or device. Known limit, unchanged by this entry: a persona session cannot admit into a bounded Thread
(`thread_key_unavailable`), whoever the admin is. Tier: Core.


### 2026-12-09 · fix(treehouse-mobile): rows 670-673 review: a closed admin saga runs nothing queued and writes nothing late

From the Codex and CodeRabbit reviews of PR #285. A step queued before `close()` and started after it refuses
`not_open` at entry, so it neither signs nor writes; every ceremony record write (save, release, scan, name, cancel,
revoke) goes through one `write` that checks `closed` with no await before the store call, so a step awaiting
custody or the relay when the saga closed writes nothing. `close()` now returns a promise that settles once the
running step finishes, and `SessionProvider` passes it to the replacement saga as `after`: its steps and `resume`
queue behind that drain (not awaited by the provider, whose previous session closes next). The closed-saga tests
now close while issuance awaits (a handshake); two new Core tests pin the entry refusal (a queued issue never
reaches custody), `close()` settling after the running step, and the replacement waiting. Each guard removed alone
fails one test. Ran: `tsc --noEmit` (exit 0), `npm run test:core` (555 of 555 pass). Tier: Core.

### 2026-12-06 · fix(treehouse-mobile): admin ceremony, revoke and Person follow-ups (rows 670 to 673)

- Row 670: the admin ceremony's Done view refreshes when the Space lists a Thread this phone already held,
  because it keys on the Space's own Thread refs (a new `threads` field on the group summary). A rescan of a
  ceremony whose posting grant was revoked after admission refuses `grant_revoked` and changes nothing, and
  `issueInvitation` refuses `already_admitted` instead of handing back a spent invitation.
- Row 671: four offer and invitation races in the admin saga are closed. A revoked invitation at
  `invitation_saved` is released; a closed saga, or a step whose record's realm changed meanwhile, writes
  nothing; the offer is refused after this phone's admit; `offer()` checks the invitation again after saving
  `offer_shown`. The `ceremony_saga` test that expected an offer after the admit and reuse of the spent
  invitation now expects `not_open` and `already_admitted`.
- Row 672: `revokeInvitation` refuses `already_admitted`, with nothing signed, when the held Space counts an
  honored admit of the invitation. The Revoke confirmation says the offer stops working once the revoke reaches
  the relay, and that an admission by another admin that gets there first still counts. Still open: an admit
  that arrives while custody signs the revoke is not refused (closing it needs a change to the shared command
  pipeline).
- Row 673: the Person screen's name field and its Save and Clear buttons are disabled while a petname write is
  pending (a `petnameField` helper in `people_view.ts`), so the saved name's sync no longer replaces text typed
  meanwhile. The helper is tested; the screen race itself cannot render in Core and did not run on a simulator.
- Ran: each row's new test failed on main first, then passed. `npm run typecheck` clean; `npm run test:core`
  438/438 (main: 429/429). Tier: Core.

### 2026-12-08 · docs(research): row 701 review round 3 (probe assertions tightened, report claims narrowed; no product change)

`test/support/founder_loss_probe.mts`: loss is checked through the sign function captured before loss (no
signature verifying under the lost key); the lapse step requires the honored epoch-8 beacon in the late command's
causal past; B checks the honored continuation's exact scope and that a `create_thread` citing it is
`operation_not_granted`; C delivers a root beacon signed before loss after the handoff and gets `lease_expired`;
E checks judged Space membership, the full Space delegation set, the chained grant's parent and operations,
General's judged moderator (`T`; the starting key's `archive_thread` is `not_holder`), an admitted member's post,
and an admission without `chainedThreadGrants` for a recipient that already holds a General grant (admitted, no
new grant). The report narrows the one-witness, stale-frontier, lapse-after-loss, horizon, revocation, General
moderator, V08 and enrollment-refusal claims to match. Ran: probe A to E each `PROBE_OK`; four mutations on a
temporary copy each `PROBE_FAIL` at the named step; `tsc --noEmit` clean; the section 1 BEAM command (78 tests,
0 failures). No file under `src/` or `lib/` changed since `f22b3a17`. Not run: the full Core suite, any simulator,
device or relay.
Tier: Core. No app capability is claimed.

### 2026-12-08 · docs(research): row 701 review round 2 (probe scenario E, enrollment and leasing corrected; no product change)

`test/support/founder_loss_probe.mts`: identity seeds are fresh random bytes (a lost key can no longer be re-derived);
the lease-boundary step asserts the epoch-7 beacon is honored and is a causal ancestor of the at-bound command; new
scenario E runs the mobile session's `issueInvitation`/`admitAndGrant` over the demo Start a group frames: a member
admitted by the starting key holds a live General grant and zero Space delegations, takes admin by an ordinary
transfer (no loss, no continuation), and admits a fresh member with `chainedThreadGrants` (one chained General grant)
but gets `thread_key_unavailable` without it. The report now separates those two cases, says admission issues no
Space grant (so leasing is about Thread grants), bounds the witness lapse power by the protocol horizon, and ties
Safety copy to plan 177's AF-2 and AF-3 stop condition. Ran: probe A, B, C, D, E each `PROBE_OK`; the reviewer's
boundary mutation (command after beacon 6, beacon 7 delivered later) on a temporary copy failed at the ancestor
assertion; `tsc --noEmit` clean; the Core test "bounded Thread: chained grant with chainedThreadGrants,
thread_key_unavailable without it" green. No file under `src/` changed. Not run: lint (no ESLint config), the full
Core suite, the BEAM tests (the report's section 1 is unchanged), any simulator, device or relay. Tier: Core. No app
capability is claimed.

### 2026-12-08 · docs(research): row 701 review round 1 (probe hardened, report corrected; no product change)

`test/support/founder_loss_probe.mts` now destroys a lost identity's frames and signing key and asserts it is gone;
requires every "honored" op to be held, in the judged order and unquarantined (and the new invitation in judged
state); names witnesses by key order; asserts the lease boundary (honored after beacon 7, `lease_expired` after 8);
asserts a witness-signed continuation is `wrong_signer`; adds scenario C's first handoff without `__beacon__` and a
scenario D with witness-authored epoch 0; and asks the app's grant lookup (`memberCapability`, mobile
`abilityOf`/`grantRefusal` over `viewReplica`), which finds no continuation grant for the promoted nominee, fresh or
after the lease lapses; `authorTreehouseIssueInvitation` as the nominee throws `no_capability`. Ran: A, B, C, D each
`PROBE_OK`; four mutations on a temporary copy (no-op loss, undelivered invitation, beacons past the lease before the
at-bound command, final beacon skipped) each failed the probe at the named assertion;
`tsc --noEmit` clean; the Core test "bounded Thread: chained grant with chainedThreadGrants,
thread_key_unavailable without it" green; the six BEAM test files cited in the report's section 1 (78 tests, 0
failures). No file under `src/` changed. Not run: lint (no ESLint config, as below),
the full Core suite, any simulator, device or relay. Tier: Core. No app capability is claimed.

### 2026-12-08 · docs(research): row 701 founder loss probe (design spike, no product change)

Added `docs/research/founder_loss_in_app.md` and the throwaway `test/support/founder_loss_probe.mts`. No file under
`src/` changed and the Safety card string is unchanged. The probe builds a six-identity witnessed Space in Node (no
relay, no network, disposable keys) and judges it with lattice-client only. Ran: scenario A (leased transfer, then the
starting key and the holder deleted), B (the starting key is the admin, deleted) and C (negative control: the
helper-authored pin has no beacon policy, so the witnessed beacon is refused `unauthorized_beacon`); A and B end with
every living identity naming the nominee as admin, and a lapsed lease refused `lease_expired`; `tsc --noEmit` clean (the tsconfig includes `test/**/*.mts`). The probe prints the judged `admin` field, not the Roster
projection (no `admit_member` was run).
Not run: lint (`expo lint` has no ESLint config in this package and its auto-setup failed on `"type": "module"`; the setup
changes were reverted), any simulator or device, any relay, `Lattice.Sim` against this probe, the Core suite. Tier: Core. No app
capability is claimed.

### 2026-12-09 · test(treehouse-mobile): row 700 seed script expects the removed refusal after row 638 merged

Merging main brought row 638's removed phase, under which a removed member's session refuses a post with `removed`
before signing, not `no_capability`. The seed script's check, its report validator, the Core fixture and the two test
headers now expect `removed`; the held-ops and relay non-growth checks are unchanged. Ran: `tsc --noEmit` (exit 0) and
`test/core/demo_seed_group.test.mts` (14 of 14 pass), then `npm run test:core` (544 of 544 pass). Tier: Core.

### 2026-12-08 · test(treehouse-mobile): row 700 seed script, an abort during a join stops the ceremony in flight

- The previous entry's "stops at once" held only for an abort before any join. A scratch probe that aborted 0 or
  100 ms after the second member's join line rejected 239.8 s after the abort: closing the phones under a running
  ceremony made the harness's `drive` loop spin on immediate refusals until its 240 s deadline, so the relay's exit
  was not processed until then. Every phone now shares one harness fault plan that an abort trips, so `drive` sees a
  crash at its next step. The same probe then rejected 5 to 9 ms after the abort at delays 0 to 1,000 ms, with the
  signal handlers back to baseline and no relay scratch directory left.
- New Core test: an abort 0 and 200 ms after the second member's join line rejects within 30 s. With the fault trip
  removed it failed (the run took 244 s); restored before the runs below.
- Ran, Core tier, loopback only: `npm run typecheck` passed; `npm run test:core` 443 of 443 passed in 163 s, the
  four-member test 17.8 s and the mid-join abort test 14.9 s inside the suite (load average about 18 to 25). `npm run
  test:seed-group` passed in 73.3 s (load average about 24 to 28). `npm run demo:seed-group -- --members 12` exited
  0 with the same summary as the previous entry, 163.7 s wall, thread judge 17 ms. `--members 3` exited 0: 6 posts
  sent, 5 visible. Not run: Simulator, device.

### 2026-12-08 · test(treehouse-mobile): row 700 seed script, round 3 review fixes

- Convergence also requires every honored message, a deleted post's placeholder included, to carry the author the
  observer's lattice-client judgment gives its post op; before, members that all credited a deleted post to the wrong
  member passed, because only live posts were compared with the observer.
- The activity script is one exported posting plan (a first post per member in join order, then members 0, 1 and 2
  again), and both seed tests share one exported report check that requires each message's author and text to match
  that plan through the legend. Before, the tests counted only size + 3 messages, so the wrong member posting passed.
- `seedGroup` takes an optional abort signal; both tests pass the test's own signal, so a timed-out test stops the
  phones and the relay at once (a relay still starting is waited for first) instead of leaving them to the 240 s join
  deadline. The four-member Core test's cap is now 300 s; the nine-member test stays at 600 s.
- Red first: with the new checks disabled one at a time (author oracle, plan check, abort handling) and with the old
  second-post loop restored, the matching new tests failed; each was restored before the runs below.
- Ran, Core tier, loopback only: `npm run typecheck` passed; `npm run test:core` 442 of 442 passed in 176 s, the
  four-member test 19.9 s and the abort test 6.8 s inside the suite (load average about 19 to 35). `npm run
  test:seed-group` (nine members) passed in 75.9 s (load average about 25 to 35). `npm run demo:seed-group --
  --members 12` exited 0: 12 seeded, 11 current and 1 removed, 15 posts sent, 14 visible, 1 edit, 1 deletion,
  refused for no_capability, 0 quarantined, space 26 and thread 30 ops, 170.6 s wall (load average about 20 to 35),
  judge of the thread 18 ms, space 17 ms in Node. `--members 3` exited 0: 6 posts sent, 5 visible, 2 current and
  1 removed. Not run: `--join-request` with a real Simulator, Simulator, device.

### 2026-12-08 · test(treehouse-mobile): row 700 seed script, round 2 review fixes

- Convergence now also requires the roster to be exactly the seeded members minus the removed one, and the
  observer's own lattice-client judgment of the Space (genesis author, admin, moderator, members) to equal it; before,
  members that all agreed on a stale roster passed. Each message's author is compared between members and with the
  observer's judged posts. Unit tests cover a same-length wrong roster, a roster still holding the removed key, an
  observer that still holds it, and a wrong author. Reproduced with a scratch script against the previous commit: it
  returned "converged" for a shared roster still holding the removed key and for a shared wrong author, and accepted
  an empty join request; the committed tests were not run red.
- `--join-request` with an empty or blank value is refused instead of running a plain `--keep`.
- Three second posts at every size: the first three members post again (the member removed later may be one, as the
  removal comes after every post), so `--members 3` sends 6 posts (5 visible after the deletion). Sizes 4 and up are
  unchanged.
- The signal handlers stay installed until cleanup has finished. Not re-measured with a live signal; the earlier
  leftovers (SIGINT to the tsx parent alone, SIGTERM to the whole process group) are not addressed.
- `--keep` prints a legend of each seeded member's key check and scripted name, and the report carries it: petnames are
  device-local, so the app on a Simulator shows "Key check" letters for scripted members until it names them itself.
  The offer, join request and Space schema carry no member name; scripted labels on the Simulator need a product
  change (follow-up). `--keep --members 3` printed the legend (three rows, the removed one marked); SIGINT to the
  child of `npm exec` then stopped it and the relay scratch directory under `_build/test/tmp` was gone.
- Still open: the joiner signer is not observed (no sign counter on the harness's joiner custody; follow-up).
- Ran, Core tier, loopback only: `npm run typecheck` passed; `npm run test:core` 438 of 438 passed, the four-member
  test 41.5 s inside the full suite (load average about 36 to 82). `npm run test:seed-group` (nine members) passed in
  85.4 s (load average about 26 to 58). `npm run demo:seed-group -- --members 12` exited 0: 12 seeded, 11 current and
  1 removed, 15 posts sent, 14 visible, 1 edit, 1 deletion, refused for no_capability, 0 quarantined, space 26 and
  thread 30 ops, 177.9 s wall (load average about 31 to 44), judge of the thread 18 ms, space 19 ms in Node.
  `--members 3` exited 0: 6 posts sent, 5 visible, 2 current and 1 removed. Not run: `--join-request` with a real
  Simulator, Simulator, device.

### 2026-12-07 · test(treehouse-mobile): row 700 seed script, round 1 review fixes

- Convergence: each remaining member's view now carries every message's root and winning ids, text, edit,
  removal and standing (not root ids only), plus its own edit and deletion counts; the final sync repeats (up to
  60 s) until all views agree and their live posts equal an observer's lattice-client judgment of a fresh relay
  pull, else the run fails. Both tests assert no quarantined op, one edit and one deletion in every view.
- Removed member: the refusal must be `no_capability`, the removed phone's held thread ops must not grow, and the
  relay must hold no new thread op by that key. Not observed: the joiner's signer itself (the harness's joiner custody
  has no sign counter); a sign-then-discard regression that still returns `no_capability` would pass.
- `--keep --join-request` now waits (waitAdmissionOnRelay, which syncs each time) until the admit and grants are
  on the relay before printing "admitted"; the acceptance prompt refuses a line over 8,192 characters before
  buffering more. Edits and deletions re-sync the authoring session while waiting for the relay log.
- Arguments: unknown, repeated or valueless flags, `--members=9`, non-integer counts and `--join-request` without
  `--keep` are refused (a typed `SeedArgumentError`); a direct `seedGroup` call gets the same limits before any
  relay starts. The script's SIGINT and SIGTERM handlers are installed before seeding (not only in `--keep`); they
  close the phones and stop the relay, which removes its scratch files.
- The summary times the Space and Thread judges apart and names the largest replica's own time.
- Ran, Core tier, loopback only: `npm run typecheck` passed; `npm run test:core` 435 of 435 passed, the four-member
  test 47.6 s inside the full suite (load average about 13 to 17) and 14.4 s alone (load average about 44 to 60).
  `npm run test:seed-group` (nine members) passed in 83 s at load average about 17 to 30. `npm run demo:seed-group --
  --members 12` exited 0: 12 seeded, 11 current and 1 removed, 14 posts visible, 1 edit, 1 deletion, refused for
  no_capability, 0 quarantined, space 26 and thread 30 ops, 177.4 s wall (load average about 21 to 46), judge of the
  thread alone 25 ms, space 19 ms in Node.
- Signals, measured: Ctrl-C as a terminal sends it (SIGINT to the process group) during the 15-member seeding and
  during `--keep` (3 members) removed the relay directory both times; SIGTERM to the script's own node process during
  seeding removed it too. Left the directory behind: SIGINT to the tsx parent alone, and SIGTERM to the whole process
  group (cause not established; the tsx wrapper and the BEAM relay receive it too). `--join-request` with a real Simulator
  acceptance: NOT run (its admission wait is tested with a stand-in ceremony only). Not run: Simulator, device. Tier: Core.

### 2026-12-07 · test(treehouse-mobile): row 700 seeded demo group script

- Added `test/support/demo_seed_group_run.mts` and `npm run demo:seed-group`: seeds a 3 to 15 person
  group on a local BEAM relay, every member through the real join request, offer and acceptance
  ceremony (joiner and admin sagas), petnames suffixed "(scripted)". Activity afterwards: one post
  per member, three second posts, one edit, one deletion, one removal, and the removed member's
  post attempt refused by its session (after its status reached `removed`). Nothing under `src/` changed.
- Ran, Core tier, loopback only: `npm run demo:seed-group -- --members 12` exited 0: 12 seeded,
  11 current and 1 removed, 14 posts visible, 1 edit, 1 deletion, 0 quarantined ops, space 26 and
  thread 30 ops, 229 s wall (machine load average about 70), final full judge of both replicas together 46 ms
  in Node (the summary labelled this the thread's alone; corrected in the round 1 review entry above).
  `--members 9`: 107 s wall, judge 40 ms. Join time per member grows with group size (2 s for the
  first joiner, 26 s for the eighth, at that load): bears on ledger row 657.
- Tests: `test/core/demo_seed_group.test.mts` (four members, in `npm run test:core`) passed in 12.7 s at
  load average about 40. `test/slow/demo_seed_group_full.test.mts` (nine members, 600 s timeout, `npm run test:seed-group`)
  passed in 99 s at load average about 35; it runs on demand and not in CI, and is the test behind the 9 to 15 person
  statement. Both compare every remaining member's ordered posts and roster, and that the removed member's post is
  refused by its session. `--keep` without `--join-request` ran once (3 members, printed routes and stayed up, Ctrl-C
  stopped relay and admin, ports closed). `--join-request` typechecks but was NOT run: untested. Not run: Simulator,
  device. The script says nothing about the Thread judge for a post signed outside the session. Tier: Core.

### 2026-12-08 · fix(treehouse-mobile): row 702 review round 3: Details' late caption is per session and live

Details now decides the late-arrival sentence from the live thread only: the projection's flag, or a caption the
thread screen holds under the current app session (`heldLate` is keyed by session object, then replica). The
route's `late` parameter is still passed but no longer decides, so a marker write that lands after Details opened
can still show the caption; the details screen subscribes to the store (`useSyncExternalStore`). The thread screen
publishes through `createLatePublisher`, which starts over on a session or replica change and publishes nothing
until it has the route replica's timeline; a post of mine is never captioned. The late-copy test now checks the
sentence's words (fails with the old "already shown"). Known gap, not changed here: the thread bubble's own
`OpenMarks` still keeps captions across a session switch (follow-up). The re-render of the mounted screens is not
render-tested. Ran: `tsc --noEmit` (exit 0) and `npm run test:core` (exit 0; 443 of 443 pass). No Simulator run.
Tier: Core.

### 2026-12-08 · fix(treehouse-mobile): row 702 review round 2: Details takes the late caption from the thread screen

The late-arrival sentence no longer re-derives the caption from the current timeline (`lateClaimHolds` is gone):
it dropped a genuine caption once the posts below stopped counting, and it accepted `late=1` for two counted posts
under an empty read marker. The thread screen now publishes the arrived-later ids it holds (`heldLate`, one entry
per open screen, released on unmount), and Details keeps the route's flag only when the projection flags the post
or that hold has it. A not-counted post of mine says it is listed after the counted posts. The thread screen
pushes `detailsRoute(...)`, which a Core test checks names the details route for that message; the JSX wiring of
`onDetails` is still not render-tested. A session-backed test checks that a timeline carries its own replica, the key both sides of the hold use. Ran: `tsc --noEmit` (exit 0) and `npm run test:core` (exit 0; 440 of 440 pass). No Simulator
run. Tier: Core.

### 2026-12-07 · fix(treehouse-mobile): row 702 review round 1: Message details guards and wording

`messageIn` reads only the timelines' own keys, so a route replica such as `constructor` shows the missing-message
state instead of throwing. A post edited and then deleted says Edited: Yes (from its lineage; the bubble's badge
is dropped on removal). The late-arrival flag from the route is kept only when the post is counted and a counted
post sorts below it in the same thread and the post is not mine (`lateClaimHolds`, a structural check; the screen
reaches it only through `messageDetailsFor`, which Core tests drive from the route parameters), and its sentence now says the
phone had "already marked" that post, not "shown" it, since the read marker marks the whole timeline. The
sheet's pick dispatch moved into `runPick` (`message_sheet.ts`), which the component calls and a Core test drives
with spies. The details screen sets the platform monospace font and a "Thread" back title (not seen on a
device). The snapshot's
"Does not work today" row no longer says Details is absent. Ran: `tsc --noEmit` (exit 0) and `npm run test:core`
(exit 0; 438 of 438 pass). No Simulator run. Tier: Core.

### 2026-12-07 · fix(treehouse-mobile): row 702 review: drop out-of-scope _layout entry, unused string, cast, stale comments

The route entry for `thread/details` in `_layout.tsx` is withdrawn (that file is outside row 702's scope; the
screen sets its title inline), the unused `notCounted` string and the `ConfirmedItem` cast are gone, and the
sheet comments and test names say "Copy and Details". Withdrawing the `_layout` entry also dropped the route's
pre-mounted title and its "Thread" back title (round 1 sets the back title inline; pre-mounting is a follow-up).
Tier: Core (no run recorded for this commit on its own).

### 2026-12-07 · feat(treehouse-mobile): a partial Message details sheet explains where a post sits and why (row 702)

Details is now in the long-press sheet for every message (removed and not counted included) and opens
`thread/details`, which takes the replica, the message id and the thread's merged late-arrival flag as
parameters and reads only that replica's timeline. Pure logic in `src/ui/message_details_view.ts`: author name
and key check, message id, counted or not counted with the judge's reason, edited flag, removal by role, and one
sentence on why the post is there. No timestamps. The late-arrival sentence avoids the word "read" (the strings
test forbids it): "It was unread and sorted above a post this phone had already shown." Partial by design:
no Verify action, delivery, edit-history count, dependency ids or remover identity (row 715). Ran: `tsc
--noEmit` and `npm run test:core` (exit 0; 435 of 435 pass). The route file and the sheet's render are
not render-tested (no harness); no Simulator run. Tier: Core.

### 2026-12-06 · fix(treehouse-mobile): member management review round 3, one handover at a time and moves after the saves (row 638)

Codex confirming round on #278 after the merge with main, two P2s, each reproduced as a failing Core test first.
`changeModerator`, `transferAdmin` and `removeMember` now run one at a time with every other member or pipeline
command on the replicas this phone holds (`oneAtATime` in `pipeline.ts`, generalised from `runCommand`'s per-replica
queue), so two overlapping handovers no longer both report success while the judge quarantines one as
`double_transfer`; the overlap tests reproduce the race only with delayed store writes. A role transfer plans its
targets again after the saves, so a Thread merged between the Thread and Space saves is moved in another round; the
new app refusal `transfer_incomplete` is returned only when part was saved and the rest could not be finished in
three rounds. 03 records both. Ran: `npm run typecheck` clean; `people_commands` 27/27; `npm run test:core` 472/472.
Tier: Core.

### 2026-12-06 · merge main into row 638 (#278)

Main had moved on by 370 commits (rows 641, 644, 625, 632 and #238 landed). Hand resolutions: the Person screen and a
test helper import `normalizePetname` and `pubkeyFingerprint` from `src/session/` where main moved them;
`session.ts` keeps both row 638's `heldSpace` and main's `issuing` chain; the moderator and admin confirmations keep
row 638's copy; this file keeps main's simulator pass 2 facts with row 638's Core status. Ran after the merge: `tsc --noEmit`
clean; `npm run test:core` 467/467. Tier: Core.

### 2026-12-07 · row 693 review round 4: an HTTP-served demo manifest accepts wss routes again

The manifest shape check required `ws:` for every route when the manifest came from an HTTP origin, so a Space route `wss://localhost:8443/carrier` served from `http://localhost:4177` was refused with `invalid_shape`, though main accepted it and the session route validator does. An HTTP origin now accepts `ws:` and `wss:`; an HTTPS origin still requires `wss:`. The host, port and `@`/`\` authority checks are unchanged. 1 new Core test (HTTP origin accepts wss and ws, HTTPS origin rejects ws): it fails on the previous source. Core 468/468 (0 skipped), `tsc --noEmit` clean. Not run: `join.tsx` rendering, any Simulator. Tier: Core.

### 2026-12-07 · row 693 review round 3: steps keep call order, demo fetches keep their old verdicts

Joiner saga: a step takes its place in the chain before its busy notice is published, so a step a listener starts from that notice runs after it (a request asked for on the discard's notice no longer overtakes the discard); a listener that throws on the notice rejects that step without running it and no longer leaves the ceremony busy. `cancel()` clears the refusal at once, as before, and drops the offer under review at once when nothing is queued, otherwise after the steps pressed before it, so Cancel pressed just after Confirm no longer drops the offer Confirm was pressed for and does not hide Confirm's refusal (one difference from main remains: a Cancel during a running replacing review now clears that review). Demo fetches: `@` and `\` are refused only in a ws_url's authority, so `?label=ops@example` is accepted again; a seed with surrounding whitespace is accepted and trimmed (the identity loader trims it); the admit reply keeps its UTF-16 code-unit bound (only the manifest and seed fetches count UTF-8 bytes); an unread or over-bound body is cancelled without waiting, so a cancel that never settles no longer turns a 503 or too_large into a timeout. Tests: the double-press discard counts saga calls, the empty-endpoints and wrong-field fixtures are otherwise valid manifests, and a headerless streamed seed one byte over its bound rejects. 8 new Core tests: 7 fail on the previous source; the streamed-seed test passes there and fails with the 16 KiB stream cap restored; the tightened discard and empty-endpoints tests fail with their guard disabled (each mutation checked by hand, not committed). Follow-ups, not fixed: a discard over a saved Group sends an unadmitted joiner to the tabs (launch-stage logic or Group replacement, row 666); a foreign key's unknown step still routes to /join (`onboarding_view.ts`). Core 467/467 (0 skipped), `tsc --noEmit` clean. Not run: `join.tsx` rendering, any Simulator. Tier: Core.

### 2026-12-07 · row 693 review round 2 (cont.): the discard and reconnect actions are one tested function

`join.tsx` now hands its discard and reconnect actions to `runDiscardAction()` in `join_view.ts` before its joiner guard. The tests drive that same function: a double dispatch over the real saga deletes once and reconnects once, the reconnect action calls the provider's retry with no joiner, and a refused or throwing delete returns to idle. A thrown delete used to leave the screen empty and now returns it to idle. The loopback demo's real manifest passes the stricter manifest check (`loopback_demo.test.mts` and `admin_app_ceremony.test.mts` fetch it). Not fixed: on React Native the manifest and seed bodies are still downloaded in full before the size cap applies, because whatwg-fetch resolves only in `xhr.onload`. The 10 s abort is the only limit there, and this is now a follow-up. Core 459/459 (0 skipped), `tsc --noEmit` clean. Not run: `join.tsx` rendering, any Simulator. Tier: Core.

### 2026-12-07 · row 693 review round 2: discard survives a fast reconnect and a double press; the demo manifest is a usable route set

Discard: `join.tsx` no longer needs a render that shows the reconnect loading. It tracks the discard as a phase (`nextDiscardPhase()` in `join_view.ts`: idle, deleting, reconnecting) held in a ref, so a second press in the same batch is ignored and its not_open refusal cannot undo the first. The phase becomes reconnecting in the same update as the provider's `retry()`, which clears the error. `afterDiscard()` then waits while loading, leaves on any stage but joining, fails on joining with an error (an immediate failed reconnect now shows its error and Try again), and shows a new ceremony that a finished connect left still joining. Manifest: `mode` must be a string (the composition root reads it after it opens the session). An endpoint `ws_url` with `@` or `\` is refused. The Space and Thread endpoints must pass the session's own `validateRoutes` (exactly one Space, no duplicate replica, valid URLs and peer keys) and each replica must carry its product's prefix, so a Thread labelled Space is refused before anything is adopted. An unread body (a too-large announced length, a non-2xx) is cancelled and the request aborted. 6 new Core tests across `join_unknown_step.test.mts` and `demo_fetch_bounds.test.mts` (the source changes are what make them pass; they fail on the previous source). Core 457/457, `tsc --noEmit` clean. Not run: `join.tsx` itself (no render harness), the public demo relay, any Simulator. Tier: Core.

### 2026-12-07 · row 693 review round 1: discard cannot rewrite the record; demo fetches read chunked replies

Discard: after `discardUnrecognized()` deletes the record, the joiner saga saves nothing again (a `joinRequest()` queued behind it, or fired by the Join screen at the key_ready the stale view now shows, refuses not_open and writes no record), and `join.tsx` sets its `discarded` flag before awaiting the discard, skips the request effect and the stage-group redirect while it is set, and shows an empty screen until the reconnect finishes. The leave/fail decision is now the pure `afterDiscard()` in `join_view.ts`: leave through `/` once the reconnect finished with any stage but joining, whatever error is left (so a saved Group no longer jumps to `/threads` before the install finishes, and a foreground reconnect that succeeded is not held by an earlier error); fail only when still joining with an error. A saved step that is not in `JOINER_STEPS`, including one named `no_key` or `key_unavailable`, is published as `unrecognized_saved_step` and offered the discard. Demo fetches: without a body stream (React Native) a reply with no content-length (the loopback demo server's chunked replies) is now read and then bounded for the manifest and seed only (the admit reply still fails closed), and text read without a stream is measured in UTF-8 bytes; the manifest must hold at least one endpoint of a product the app dials (`isTreehouseRouteProduct`, which `routesOf()` in `composition.tsx` now uses), and a written ws_url port must be canonical 1 to 65535. 9 new or reworked Core tests across `join_unknown_step.test.mts` and `demo_fetch_bounds.test.mts` (they fail on the previous source). Core 451/451, `tsc --noEmit` clean. Not run: the `join.tsx` effects and handlers (no render harness; only the pure functions they call are tested), the public demo relay, any Simulator. Tier: Core.

### 2026-12-07 · row 693 step 4: the public-demo manifest and seed fetches are bounded

`fetchDemoEndpoints` and `fetchDemoSeed` now share `fetchBoundedJson`: a 10 s timeout that also holds for a fetch that ignores its abort signal, a body bound read through `boundedText` (now taking an optional `maxBytes`; 262144 for the manifest, 4096 for a seed; no announced length still reads nothing), and a shape check. Manifest endpoints need string replica, product, ws_url, peer_realm and peer_pubkey, and every ws_url must be `wss:` (`ws:` for an `http:` origin) on the origin's host through `routesOnOrigin` (ports not compared, localhost equals 127.0.0.1); a seed needs a string realm and 64 hex characters. Failures throw the existing `demo_endpoints_fetch_failed:` / `demo_seed_fetch_failed:<role>:` messages with a reason suffix (timeout, network, too_large, invalid_json, invalid_shape or the status). New `demo_fetch_bounds.test.mts` (7 tests, fake fetch and fake timers). Core 442/442 on the full run, `tsc --noEmit` clean; an earlier full run had one load timeout in `app_session.test.mts`, which passes alone and in the rerun. Not run: the public demo relay, any Simulator. Tier: Core.

### 2026-12-07 · row 693 step 3: an unknown saved joiner step can be read and discarded

A joiner record whose step this build does not know now shows a Join screen with a body and one "Discard saved invitation" action, instead of an empty screen. `discardUnrecognized()` on the joiner saga deletes this key's record only when its step is not in `JOINER_STEPS` (a known step refuses with not_open and keeps the record); no existing path deleted a joiner record. `join.tsx` handles the new action ids (exported as constants from `join_view.ts`): discard, then the provider's `retry()` to recompute the stage, then replace the route with `/` once the reconnect finished with a stage other than joining; a failed reconnect shows its error with one Try again that calls `retry()` before the no-joiner guard. New `join_unknown_step.test.mts` (4 tests: views, discard then `launchStage` is onboarding, known step refused). Core 435/435, `tsc --noEmit` clean. Not run: `composition.tsx`'s `connectJoiner` itself (the test drives `launchStage`, the function it calls), the `join.tsx` effect and handlers (no render harness), any Simulator. Tier: Core.

### 2026-12-07 · row 693 step 2: joiner steps run one at a time

The joiner saga's `step()` now runs through a promise chain like the admin saga's, so two overlapping steps cannot both open a session on the same replica file; `busy` stays true until the last queued step settles. New Core test in `joiner_guards.test.mts` (resume's open pending, a verify tap arrives: fails without the chain with a second open, passes with one open and one close). Joiner and ceremony test files pass 60/60 and `tsc --noEmit` is clean. Tier: Core. Simulator not run.

### 2026-12-07 · row 693 step 1: Sync now respects a stopped link

`syncNow` now returns the idle state, as `goOnline` does, when the session is in the background or closed, so it no longer restarts the relay link against the no-background-work rule. New Core test in `link_commands.test.mts` (fails without the guard, passes with it); that file passes 6/6. Tier: Core. Simulator not run.

### 2026-12-06 · fix(treehouse-mobile): relay-loss send, card and held-copy follow-ups (rows 680 to 683)

- Row 680: a relay-loss send that finds a later route holding an id this phone lacks keeps what earlier routes
  sent and reports a new `relay_differs` stop with the accepted count; with nothing sent yet it still refuses
  as before. Still open: a `link_failed` or interruption on a later route drops the earlier routes' results.
- Row 681: a `nothing_to_send` refusal carries the send's own unrouted count, which the Relay card now uses.
  The result lines say the relay "lists" what this phone held when the copy started and that its operator can
  still withhold it (nothing is recomputed); `04-screens-and-flows.md` quotes the new line. `RELAY_COPY.same`
  and `.differs` still say "holds".
- Row 682: did not reproduce. lattice-client's 10 s dial limit rejects the dial and closes the socket before
  the 30 s route deadline, so no dial is pending then; no code changed. It returns if the dial limit is ever
  raised above 30 s.
- Row 683: a held-copy check or send records the session's close generation and refuses `not_open` after any
  close, even after a reopen, both after history verification and in the frame loop.
- Ran: each fixed row's new test failed on main first, then passed. `npm run typecheck` clean; `npm run
  test:core` 434/434. Tier: Core.

### 2026-12-06 · chore(deps): bump cross-spawn 7.0.6 to 7.1.2 in the mobile lockfile

Carries dependabot PR #284's lockfile change, which could not pass this file's same-commit check on
its own. Only `package-lock.json` changed (a dev-tooling transitive dependency). Ran `npm ci` and
`npm run typecheck` in `clients/treehouse-mobile` (results in the PR). Tier: Core.

### 2026-12-05 · merge row 641 (#276) into the simulator pass (row 644)

#276 landed on main first. PROGRESS took both sides: the status table keeps this pass's Simulator results for
M2.0 and row 625 and adds row 641's Core row; Next up keeps row 641's simulator step and this pass's row 625
remainder; the 2026-11-30 log keeps both sets of entries. No code conflicted. Not rerun on a simulator.

### 2026-12-05 · merge row 625's review fixes (#274) into the simulator pass (row 644)

Brought in #274's final tip (approved-only send, background epoch, layout-effect session ref) and plans row 683.
PROGRESS took both sides' entries; no code conflicted. Simulator pass 2's records still predate these fixes. Not
rerun on a simulator.

### 2026-12-05 · fix(treehouse-mobile): the relay-copy card tracks its session in a layout effect (row 625)

CodeRabbit on PR #274: the previous fix wrote the card's current-session ref during render, and a render React
discards would leave it pointing at a session never shown, so the shown session's reply is dropped and the card
stays on checking or sending. The ref now moves in a `useLayoutEffect`, which runs during the commit, before any
pending reply can settle. Not changed: the trailing ordinary `syncNow()` after a send can submit this member's own
posts authored since the check; that is ordinary sync, which sends them anyway, not the held copy. Ran: `npx tsc
--noEmit` clean. Tier: Core (typecheck only; no render harness). Not run: Simulator.

### 2026-12-05 · fix(treehouse-mobile): the relay-copy send carries only the confirmed frames, stops on any background, and drops stale replies (row 625)

Codex review of PR #274, three findings. Fixed: the confirmation counted the check's missing frames, but the send
re-checked and sent whatever the relay lacked by then, so a post authored while the dialog was open went to the
relay operator unapproved; `RelayCopyRoute` now carries `missingIds` and `sendHeldCopyToRelay(approved)` sends only
those (new `relay_reseed` case: a Thread post after the check is not offered). And `RelayCopyCard` now moves its
current-session ref during the render that resets for a new session, so an old session's reply settling before
the effect runs is dropped. From CodeRabbit's review of the same tip, also fixed: a background and foreground pair while
a check or send awaited its history verification cleared the flag, so the run went on and sent readable frames
without a fresh confirmation; every `background()` now bumps an epoch the run captured, and a changed epoch stops
it (new `relay_reseed` case). Filed: row 680 (a later route's `relay_differs` drops the earlier routes' results)
and row 681 (CodeRabbit's other three). Ran: `npx tsc --noEmit` clean; `npm run test:core` 406 of 406 (an earlier
run had 8 failures while a second test process shared the loopback relay; alone it passes). Tier: Core (the card change is typecheck only, no render
harness). Not run: Simulator.

### 2026-12-05 · simulator pass 2 predates the merge with main (rows 632, 625)

The refreshed stack (main through #267, rows 624, 632 and 625 with their 2026-12-05 confirming-review fixes)
merged in; `test/support/loopback_demo.ts` keeps this pass's `ADMIT_FORWARDED` log line and row 632's
announced reply length. Simulator pass 2's records (beats A and B) were made before that merge and those
fixes, so they are Simulator evidence for the pre-merge code only; the merged code is Core (stack tip #276,
425 of 425; this branch's `loopback_demo.test.mts` 4 of 4). Not rerun on a simulator.

### 2026-12-05 · merge into row 625 (#274), one background flag

Main and row 632 merged in; `session.ts` keeps this row's held-copy check and send beside main's activation,
`invitationProblem` and failed-start cleanup. The merge first kept two background flags (main's
`backgrounded`, set inside `whenOpen`, and this row's `inBackground`, set before it); the agy confirming
review showed they could disagree, so a `background()` refused `not_open` blocked the held-copy check of a
session opened later. The held-copy guards now read `backgrounded` only; `whenOpen` runs its callback at once
while open, so the flag is still set before the first await. New case in `relay_reseed.test.mts` fails
without the fix. Ran: `npm run typecheck` clean; `relay_reseed.test.mts` 25 of 25; the stack tip (#276) 425 of
425. Tier: Core. Not run: Simulator.
### 2026-12-05 · docs(treehouse-mobile): file the CodeRabbit review of PR #272 as rows 674 and 675 (row 632)

Seven findings, the PR's fifth bot round, so code is not changed for them: the restart-test cause is fixed
(entry below) and the same-commit finding is answered by the exemption entry below. Filed: row 674 (admission
reply bound in UTF-8 bytes; Retry-After measured from the reply; a key created mid-lookup is admitted at once)
and row 675 (Reconnect on the join screen after a mid-join `key_in_use`; the 05 wording). No tests run.

### 2026-12-05 · test(treehouse-mobile): the own-key restart test allows one refused POST before the admitting one (row 632)

CodeRabbit on PR #272 named the cause of the restart-test flake logged earlier on this branch: after
`e.restart()` the carrier listener (RuntimeSupervisor) can take the phone's redial before the admission
listener (a later child) binds, so one POST fails unreachable and the retry admits; `posts` counts both. The
assertion now allows one or two POSTs after the restart, still requiring the admitted status and a live link.
Not run locally (the loopback relay test needs the Elixir fixture); CI runs it. Tier: Core.

### 2026-12-05 · ci(treehouse-mobile): exempt four already-logged commits from the same-commit check (row 632)

Four commits pushed on 2026-12-05 changed the app without a PROGRESS line in the same commit (two from
#271, now on main, and one each on #272 and #274); the next commit on each branch logged them, but the range
check reads each commit alone, so #272's and every later stacked PR's `Required checks` would stay red, and
`main` went red at the #271 merge. Rewriting them would break every branch merged on top, so
`scripts/check_treehouse_mobile_progress.sh` now skips exactly those four SHAs, each commented with the entry
that covers it. Decided under delegation; no other check changes. Ran: the check over `origin/main..HEAD`
here and over the #276 branch: ok. Tier: n/a.

### 2026-12-05 · fix(treehouse-mobile): reuse a short-lived demo admission within its post window (row 632)

Codex review of PR #272: `ensure()` throttled only failures, so a relay admission with 60 s or less left
made `openGroup()` and `connectDemoOwnKey()` send two POSTs back to back, and the second reset the window
so the expiry re-admission was throttled. `ensure()` now returns the held admission while the post window
is open, success or not. New `demo_admission.test.mts` case (fails without the fix). Ran: `npx tsc
--noEmit` clean; `npm run test:core` 377 of 377. Tier: Core. Not run: Simulator.

### 2026-12-05 · merge main and row 624 into row 632 (#272), and the confirming review's follow-ups

Main (through #267) and the refreshed rows 621 and 624 merged in; `(tabs)/_layout.tsx` takes main's
`tabsLeaveFor`, which is the same check. An agy confirming review found three faults, all fixed: the own-key
path's tracked `resync` dropped the supersede check main added, so a superseded re-sync could still save the
store pointer (one line, typecheck only); the own-key connect did not forget a failed LocalStore open as the
other connects do since main (typecheck only); and the loopback relay sent forwarded `/demo/admit` replies
and its 413 without a length, which the app's bounded read needs when fetch has no body stream (React
Native). That last one is Core hardening, not a reproduced device fault: the simulator pass in row 644 ran
own-key admission against this relay. A new case admits through a streamless fetch and fails without the
fix. Ran: `npm run typecheck` clean; the four demo admission and loopback Core files 23 of 23; the stack tip
(#276) 425 of 425. Tier: Core. Not run: Simulator.
### 2026-12-05 · docs(treehouse-mobile): file the CodeRabbit review of PR #271 (row 624)

CodeRabbit's full review of the merged tip raised ten inline findings and two architecture notes. This is the
PR's fourth bot round, so nothing is fixed here; each finding is filed and the PR lands as reviewed. Rows 668
(per-action ability gates) and 669 (persist the Admit refusal) already cover two. New: row 670 (Done refresh on
the Space's Thread refs; grant-stale restart reusing the spent invitation), row 671 (four offer and invitation
races in the saga), row 672 (revoke after an honored admit; outbox revoke wording), row 673 (Person screen
draft replaced while Save is pending). The note that pre-change ceremonies are unreachable after the Space and
admin scoping is accepted: `main` never wired the admin saga, so no such records exist. No code change, no
tests run. Tier unchanged (Core).

### 2026-12-05 · fix(treehouse-mobile): second Codex review of PR #271 (row 624)

Four findings; this is the PR's third bot round, so the two that are bugs are fixed and two are filed. Fixed:
the custody adapter imported the key check from `ui/`, against the layer rule in 03; `key_check.ts` moves to
`session/`, and the UI and `native/custody.ts` import it from there. The Invite screen now holds its offer with
the saga and invitation it was handed out for and shows it only while both match the active view, so a role
or Space switch never shows the previous artifact for the render before the reset effects (typecheck only, no
render harness). Filed: row 668 (gate each later ceremony action on its own ability, not `issue_invitation`)
and row 669 (persist the Admit refusal so a relaunch keeps Paste and Revoke). Ran: `npm run typecheck` clean;
`admin_scope.test.mts` and the custody Core files pass. Tier: Core. Not run: Simulator.

### 2026-12-05 · fix(treehouse-mobile): Codex review of PR #271 (row 624, row 667)

Three findings from Codex on the ready PR, all fixed. Row 667: the admin saga now subscribes to the Thread
grants' ids and states, so a revoked grant alone marks an admitted invitation stale and Done stops promising
that they can finish; a new `admin_scope.test.mts` case changes only the grant and fails without the fix (the
scripted session now keeps its invitation desk's identity, as the real read model does, and lists Threads, so
the existing "Thread added" case adds one instead of relying on a rebuilt desk). The Invite screen's 2 s poll
skips ticks while the app is not active (03 Lifecycle: no background work; typecheck only, no render
harness). The Person screen takes the petname rule from the application layer (`session/petname.ts`), not
from the LocalStore. Ran: `npm run typecheck` clean; `admin_scope.test.mts` 13 of 13. Tier: Core. Not run:
Simulator.

### 2026-12-05 · merge main into row 624 (#271), and the confirming review's merge follow-ups

Main (#239, #267 and their review rounds) merged into this branch. Conflicts resolved: `admin_saga.ts` keeps
this row's per-Space `AdminScope` and main's `release()`, dead-invitation handling and petname-first scan;
`app_session.ts` keeps `routeConfig` inside main's open/close-on-failure structure. #267's merged behaviour
wins where they disagree: a stale-scope or revoked Admit now releases the ceremony to `request_scanned`, so
the Admit panel offers Create (a replacement invitation) instead of Revoke, and `admin_scope.test.mts` asserts
that. Its scripted session gained a live Space route, which the waits read since #267. An agy confirming
review then found two merge faults, both fixed: the Invite screen kept the dead invitation's offer and Next
after a release (`invite.tsx`, typecheck only, no render harness), and a refused realm change saved the
petname first (test added). Its third finding predates the merge and is row 667. Ran: `npm run typecheck`
clean; `npm run test:core` 354 of 354 after the merge, `admin_scope.test.mts` 12 of 12 after the fixes, and
425 of 425 on the stack tip (#276) carrying them. Tier: Core. Not run: Simulator.

### 2026-12-04 · fix(mobile): a closed join ceremony opens no session (#267)

CodeRabbit's follow-up on the second round: `close()` waited for an open already in flight, but a Confirm
still waiting on its `routes_saved` write (or the verify after it) could open a session after the ceremony
was dropped. A closed ceremony now stays closed and its steps refuse `not_open`. Ran: `npm run typecheck`
clean; the joiner-guard, ceremony, lifecycle and onboarding Core files pass run one file at a time, with a
new case that holds the save across the close. Tier: Core. Not run: Simulator, full `npm run test:core`.

### 2026-12-04 · fix(mobile): second review round on the M2 ceremony (#267)

Second hosted review round on PR #267: five Codex and two CodeRabbit findings. The one-Group lock is back at
`routes_saved`: lifting it left the first Group's Space row in the per-key replica store, so a replacement
Group opened `history_invalid`. A joiner who confirmed a wrong, unverified Group is therefore still held to it
until app data is cleared; the discard path is plans row 666 and is added to Known gaps by that row, not
here. Admin: the petname is saved before the ceremony record; a refused Space route reports `relay_refused`
from both waits; `admit` on a stale or revoked invitation returns the ceremony to `request_scanned`. Joiner:
`close()` waits for an open in flight; admission polling runs only while the app is active. Ran:
`npm run typecheck` clean; the ceremony, lifecycle and joiner-guard Core files 62 of 62 run one file at a
time. The full `npm run test:core` on the same loaded Mac had 25 relay-backed failures, the ones inspected
being `carrier connect timeout`; hosted CI is the full-suite result. No dedicated test for the polling or
refused-route change. Tier: Core. Not run: Simulator.

### 2026-12-04 · fix(mobile): address the Codex and CodeRabbit review of the M2 ceremony (#267)

First hosted review round on PR #267: four Codex and six CodeRabbit findings, all changed in code.
Joiner: a check turns a device-wide sync-off back on before it syncs; the one-Group lock was moved to
`invitation_verified` (reverted in the next entry). Admin: a wait on a stale or revoked invitation refuses
with the reason and returns the ceremony to `request_scanned`; a failed petname save refuses the scan;
overlapping `issueInvitation` calls author one invitation. App: the tabs hand back to `/` once a stage
other than the Group is known; dropping a join ceremony closes the app session it opened; Review lists
the offered threads; the M2 milestone table is contiguous. Ran: `npm run typecheck` clean and
`npm run test:core` 317 of 317 on a development Mac. Tier: Core. Not run: Simulator.

### 2026-12-01 · fix(treehouse-mobile): address the seventh Codex review of PR #239

Seventh review round: four Codex findings. Two are bugs and are fixed; two are filed as row 664.

- **A pending Resume could start the link after a stop.** `goOnline` saved `syncEnabled` and then
  started the link, so a background transition or a session close that landed during the write was
  undone by the start. The session now tells the link commands when it is stopped (in the
  background, or closed), and `goOnline` asks after the write: the choice stays saved, the link
  stays stopped, and the next foreground starts it. Test in `link_commands.test.mts` with a gated
  settings write: background during the write, close during the write, and back in the foreground
  before the write settles. The test fails with the check removed.
- **No retry after a failed first connect.** A build without the demo bar has no Reconnect, so a
  connect that failed at launch (the key store locked, for one) left no session until the app was
  force-quit. `SessionProvider` now connects again on the next foreground after a failed connect. A
  connect in flight, or one that succeeded with no group, is left alone. Not covered by a test:
  the provider is a React component and the Core suite does not mount it. Not run on a simulator.
- **Filed, row 664:** (a) a re-sync saves the store pointer before a first completed sync from the
  relay; (b) a demo role or origin switch inside the draft debounce drops the last keystrokes.
- Ran: `npm run typecheck` (clean) and `npm run test:core` (239 pass, 0 fail). Tier: Core.

### 2026-12-01 · fix(treehouse-mobile): address the fifth Codex review of PR #239

Fifth review round: two Codex findings, both bugs, both fixed. CodeRabbit raised no inline finding;
its two new deployment findings (an interrupted first hosted preparation, a fixture directory
override against Caddy's fixed paths) are filed as row 663, not reproduced.

- **Orphaned frame row** (row 662 b, raised again). `SqliteReplicaStore.open` threw
  `frame_without_replica` before it published the replicas it had loaded, so Export from the problem
  card answered `no_space` with the Space rows intact. The orphaned frames are now left out, the
  intact replicas are published, and open still rejects (history_invalid, `frame_without_replica`)
  with no writes. Test in `app_session.test.mts`: the Thread's replica row deleted on disk, Export
  returns the Space frames, a post is refused, the file is not rewritten.
- **Sync now kept the last error.** The Group tab's Sync now did not clear the provider error before
  a retry, so a `link_failed` line stayed up after a retry that succeeded. It clears it first, as
  Pause sync already did. No render harness, so typecheck only.

Row 662 keeps (a) and (c).

Ran: mobile typecheck, the Core suite. Not run: any simulator or device. Tier: Core.

### 2026-12-01 · fix(treehouse-mobile): address the fourth Codex and CodeRabbit review of PR #239

Fourth review round, so only bugs and contradictions of this PR's own claims were fixed; the rest
were answered or filed. Fixed here:

- **Overlapping commands on one thread.** `runCommand` read the held frames, pre-judged and then
  saved through the store's write queue, so an edit and a delete of one message started together
  both passed the pre-judge and the second was saved although the judge quarantines it. Commands
  now run one at a time per held replica (`pipeline.ts`), so the second reads the first's saved
  frame and is refused or counted on it. A pull merged between a pre-judge and its save is not
  covered; that frame shows as not counted like any other.
- **Re-sync contract wording.** The `resync` comment said a close during the re-sync saves nothing.
  The checks run before the pointer write is queued; the comment now says so. No behaviour change.
- **Demo seed exports** (`scripts/demo_ecosystem_prepare.exs`) are written to a temp file, synced
  and renamed, as `demo-endpoints.json` already was.
- **Composer cap test** compares the clamped string itself, so a lone surrogate cannot pass.

Filed: row 661 (validate the route set before adopting, and do not start a route whose replica was
not adopted), row 662 (Relay card shows a failed sync on a live route; an orphaned Thread frame
keeps the Space exportable; the reconnect test seeds a legacy post).

Ran: mobile typecheck, the Core suite, `mix format --check-formatted`, the prepare script into a
scratch directory with seed export. Not run: any simulator or device, the Docker image, a Fly
boot. Tier: Core.

### 2026-12-01 · fix(treehouse-mobile): address the third Codex and CodeRabbit review of PR #239

Third review round, so only bugs and contradictions of this PR's own claims were fixed; the rest
were answered or filed. Fixed here:

- **Composer length.** The native `maxLength` counted UTF-16 units, so a draft of emoji stopped at
  2,000 although O-10 and the post command allow 4,000 code points. The cap is now
  `clampMessageText` in `message_sheet.ts`, counted as the command counts it.
- **Group waiting total.** An outbox id the relay currently refuses now waits whatever the saved
  acknowledgment says (`waitingIds` in `session.ts`), as the timeline and the Thread row already did.
- **Re-sync and close.** A session closed while its re-sync opens the fresh store rejects with
  `session_closed` and saves no pointer. Once the pointer is saved the fresh session is returned even
  if closing the replaced one fails, and the replaced store's handle is closed even if its session's
  close rejects.
- **First open failed.** A store whose first open failed and whose second succeeded did not get the
  M0 carry-over or route adoption. `openAppSession` now rejects with `replica_store_open_interrupted`
  and closes the handle; the next connect opens again and runs both. (The first form of this fix only
  skipped `goOnline` at launch, which Sync now and foreground would have bypassed; corrected in the
  follow-up commit of the same day.)
- **Database handles.** A failed PRAGMA or schema load after `openDatabaseAsync` now closes the
  handle in both adapters before rethrowing.
- **Frame rows.** A row whose stored id or replica differs from its frame's makes that replica
  unreadable, as a row that does not parse does.
- **Export error.** A new export clears the previous export's error.
- **PROGRESS check.** Every diff runs with `--no-renames`, so a file moved out of the watched tree
  is seen.
- **Demo deploy.** `demo-endpoints.json` is replaced by rename, and both readiness probes in the
  Fly entrypoint have a transfer deadline.

Filed, not fixed: Audit "Yes" and "last synced" bound to a completed comparison (row 659), and
overlapping demo connects on one database (row 660).

Ran: `tsc --noEmit` (clean); the Core suite (236 pass, 0 fail; 8 new tests); `mix format
--check-formatted`; `bash -n` on the entrypoint; `demo_ecosystem_prepare.exs` twice into a scratch
directory (prepare, then refresh with a public origin); the progress script against a staged move
out of `docs/treehouse-mobile/` with `diff.renames=true` (old script: ok, new script: exit 1).
Not run: any simulator or device, the Docker image, a Fly boot. The two `openExpo*` close paths and
the composer's `onChangeText` wiring are typechecked only. Tier: Core.

### 2026-12-01 · fix(treehouse-mobile): address the second Codex and CodeRabbit review of PR #239

Six Codex threads on the previous fix commit, and CodeRabbit's replies on four threads it would not
mark as addressed. Fixed here:

- **Local store listeners.** A listener that throws no longer rejects a write that is already durable,
  and the remaining listeners still hear of it (`local_store.test.mts`, both adapters).
- **Sync now after a failed start.** `goOnline` saves `syncEnabled` before it starts the link, so a
  failed start left the switch on with no feed and Sync now reported only the idle state. The
  `syncNow` command now starts the feed first while sync is on, as foreground does; 03 says so
  (`link_commands.test.mts`).
- **Export belongs to its session.** The export flow moved from `SessionProvider` to
  `src/ui/export_held.ts`. After a role or origin switch or a re-sync replaces the session it started
  from, it writes no file, opens no share sheet and reports no error (`export_held.test.mts` runs the
  flow with a stand-in writer and share sheet; before, only the Group tab's saved-file line was
  guarded).
- **Stale key after a failed reconnect.** `SessionProvider` clears the identity and route line once
  the previous session is closed, so a connect that then fails no longer leaves the Group tab and the
  banner showing the old role's key. No Core render harness; typecheck only.
- **Close during a store open.** `close()` waits for an activation that is already inside
  `store.open()` or the history check, and an activation closed while it waited on custody never
  opens the store (`session_open_close.test.mts`).
- **Re-sync button.** Disabled while a confirmed re-sync runs (`resyncing` on the session context).
  Typecheck only.
- **PROGRESS check.** A merge of three or more parents fails the check outright, because
  `--remerge-diff` prints nothing for one.
- **Fly demo entrypoint.** The shell stays as supervisor: Caddy runs in the background and the script
  exits non-zero when the relay, the LiveView or Caddy ends, so Fly restarts a machine whose
  `/township` died. `TERM` and `INT` now exit (cleanup runs once, on exit) instead of returning into
  the readiness loops.

Filed, not fixed: plan row 658 (after a reconnect the audit can show a retained relay match as
current until the first sync on the new connection completes; shell-kit's route state carries no
mark of it).

Checks run: `tsc --noEmit`, the Core suite, the progress script, `bash -n` on both scripts, and the
entrypoint's trap and supervision lines with stand-in processes in the image's bash 5.2. Results
are in the commit message. Not run: simulator, Docker image build, Fly boot. Tier: Core.

### 2026-12-01 · fix(treehouse-mobile): address the first Codex and CodeRabbit review of PR #239

Thirty-five review threads and three summary findings on PR #239. Fixed here, each with a Core test
unless noted:

- **Local state per identity.** Drafts and read markers are stored under `pubkey#thread`
  (`identityLocalStore`), so a demo role switch no longer carries one role's draft and read state into
  another. Settings and petnames stay device-wide. Drafts and read markers written by earlier builds
  are orphaned: old messages show as unread once.
- **Session open and close.** Concurrent `open()` calls share one activation; a `close()` during a
  pending `open()` wins; a failed `feed.start()` leaves no controller behind; a subscriber or store
  listener that throws is reported and no longer fails a committed write or skips the other listeners
  (SQLite and memory stores, and the session's `publish`).
- **App session.** `close()` closes the replica database handle after queued writes settle. A failure
  after `session.open()` (configure, go online) closes the session and its handle. A failed local
  store or legacy database open is forgotten, so Reconnect can try again.
- **Re-sync.** One re-sync runs at a time. A re-sync superseded by a reconnect or role switch saves no
  store pointer and closes its fresh store. The provider wiring has no render harness and is pinned by
  a source test only.
- **Legacy snapshot.** `profiles` given as an array is unreadable.
- **Waiting and refused.** A current relay refusal overrides a carried-over acknowledgment in the
  timeline and in the Threads waiting count, as the shell kit counts it.
- **Audit view.** A failed sync on a live route makes a retained relay match not current. This reads
  the shell kit's message wording (`Sync failed: ` / `Poll sync failed: `), because `RouteFeedState`
  has no failure field. On reconnect there is still a short window where an old match shows as
  current.
- **Thread screen.** Edit is offered only where the composer can open. The composer flushes its draft
  when the app leaves the foreground. An export that finishes after the session was replaced is
  dropped. An error stays visible while relay access is refused. The last two are source-pattern
  tests only.
- **Remove confirmation.** The string and 04 no longer say a removed member stops receiving once the
  removal reaches the relay; relay admission removal is a gap (03, 05 G-1). The text is the one row
  638 uses.
- **Test support.** A loopback demo server whose HTTP port is taken stops its relay. The command
  test `deliver` goes through the session host's verified merge. The re-sync test counts sockets.
  The launcher comment no longer claims it stops when stdin closes (it never read stdin, and a
  background launch starts at EOF).
- **07.** M0.1 starts the loopback demo server before the posting scenario. M1a.7 keeps `index.ts`
  as the entry that installs the polyfills. M1a.8 names the separate PROGRESS job.

Not changed, with the reason:

- **Rollover size in UTF-16 units.** Not reachable: message text travels as a base64 binary term, so
  the frame JSON is ASCII and its length is the UTF-8 byte count the SQLite store writes. A guard test
  fails if a frame ever holds raw non-ASCII. Transport bytes were not measured.
- **Read marker marks rows never shown.** Right, and already in Known gaps. Filed as plan row 656.
- **Full re-judge on every change.** Right, and already in Next up. Filed as plan row 657.

Outside the mobile tree in the same commit: the Fly entrypoint exits when `/township` never answers,
the prepare script applies `--public-origin` and `--export-demo-seeds` to a retained fixture without
touching its logs, the PROGRESS check reads NUL-delimited paths, fails on a bad range and checks what
a merge commit itself changed, and CI runs it in a job that is not path-gated.

Ran: `tsc --noEmit` and the Core suite in `clients/treehouse-mobile`; results in the commit's gate.
The relay-backed tests need a temp directory that is not world-writable. Not run: lint (no config),
any simulator or device, the Docker image or a Fly boot, the new CI job on GitHub. Tier: Core.
### 2026-11-30 · fix(treehouse-mobile): a button tap is not swallowed by the open keyboard (row 624)

The M2 exit run observed that the first tap on Create invitation only closed the keyboard. The
shared `Page` scroll view now sets `keyboardShouldPersistTaps="handled"`, which covers the Invite,
Person and onboarding pages. Ran: `tsc --noEmit`, 0 errors. Not run: any simulator step, so the fix
has not been seen on a device and the Known gaps row stays until it is. Tier: Core (typecheck only).

### 2026-11-30 · docs(treehouse-mobile): M2 exit record corrected to what the files show (row 624)

An independent check of the M2 exit evidence found claims with no file behind them. Rerunning was not cheap (the
joiner simulator is shut down and the relay stopped), so the record now says what the files show. Committed the
run's scratch files unchanged: `m2_exit_acceptance_before_relaunch.txt`, `m2_exit_acceptance_after_relaunch.txt`
and `m2_exit_acceptance_copied.txt` (byte-identical, 525 bytes, the sha256 in the run notes, recomputed now) and
the two join requests (`m2_exit_join_request_joiner.txt`, `m2_exit_join_request_second.txt`). Beat 12's relaunch
remains the operator's account: stills 11 and 12 are the same screen, so no file shows a relaunch. New
`m2_exit_fresh_install_containers.txt` (read with `stat` and `xattr` only) backs the fresh install: the only
Treehouse bundle and data containers on C6AA2B68 were born at 14:34:08 to 14:34:09 local; the 21-minute gap between
still 01 and still 02 is noted. Relabelled as the operator's observation or account: the Create invitation keyboard
tap (its cause still confirmed in `src/ui/OnboardingParts.tsx`), that every UI step went through `agent-device`,
the load averages, and stopping the relay and Metros. Beat 22 now says Sam's key `0sNpCnJQeB` is an inference from
the observer and watch timeline; the record adds that phone authorship of the joiner's Space ops rests on that
timeline (the fixture signs with the same demo-founder seed). Beat 6 names the member as the still shows it
("Key check Xy5bkI2J4L"); the record says the stills tell the devices apart only by key check, and a new finding
records the stale "Copied" line on You're in (still 17, not fixed). The M2.4 row drops "screens typecheck only"
(now Person Save and Clear only) and, like the M2 exit gap row, says "through the app alone" was not met as
written. Checked: `scripts/check_treehouse_mobile_progress.sh 0a97642aa..HEAD` ok for both earlier commits. Docs
only; no app code changed. Tier: unchanged (Simulator for what the stills show).

### 2026-11-30 · test(treehouse-mobile): M2 exit run on two simulators against a local relay (row 624)

Third attempt at the M2 exit (06: a fresh install with its own key joins a Group on a local relay through the
app alone and posts; not met as written, see the scaffolding below), at load averages the operator read as roughly 100 to 720 (no file). Joiner: iPhone 17 iOS 26.5 (C6AA2B68), the existing
dev build freshly installed (`simctl uninstall`, `simctl keychain reset`, `simctl install`), Metro on 8652 with
`EXPO_PUBLIC_TREEHOUSE_DEMO=0 --clear`. Admin: iPhone 17 Pro iOS 26.5 (0CD290A4) as the loopback demo-founder
role, Metro on 8653 with `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=http://127.0.0.1:4177 --clear`. Relay: `npm run
ceremony:relay -- 4177 --join-request <the joiner's request> --watch`, started after the joiner showed its
request (manifest fixed at start, G-1). Every UI step through `agent-device` (operator's account); artifacts moved with `agent-device
clipboard read` and `clipboard write`, then the app's Paste and iOS's Allow Paste. Result: Welcome, Trust card,
key, Choose, join request; admin People, Invite, Paste, Is this them? (key checks matched) named Robin, Create
invitation, offer; joiner Review, Confirm, Show your acceptance; joiner relaunched there and resumed (operator's account; no still shows the relaunch, and the before, after and
copied acceptance files, committed later, are byte-identical); admin People showed the invitation in progress, Resume, Paste acceptance, Admit,
Done "On relay"; joiner You're in, Open, posted, "On relay"; admin saw the post named Robin, the roster with
Robin, the Person screen; a second, throwaway join request (`test/support/join_request.mts`, by the operator's
account; Sam's key is inferred from the observer, not shown on a still) invited as Sam and revoked from People after its confirmation. New `test/support/m2_exit_observe.mts` (read-only, imports no app or
test-support code) pulled both logs: one `issue_invitation`, one `admit_member` and one Thread grant for the
joiner, its post, one `revoke_invitation` of Sam's invitation, 0 not counted. The phones and the observer share
lattice-client's judge, so this checks the app's sync, store, sagas and screens, not the judge; no Lattice.Sim
comparison. Finding, not fixed (operator's observation, cause confirmed in source): the first tap on Create
invitation with the keyboard up only dismisses the keyboard (Known gaps). One `agent-device` stall ("Daemon request timed out") recovered after `device_open`
again. Not run: QR, Share sheets, Person Save and Clear, Cancel at Is this them?, an admin-side relaunch, an
admin who onboarded in the app, VoiceOver, dark mode, large text, Android, physical phones. Relay and both
Metros stopped by their pids and both devices closed (operator's account; a later check found nothing listening on
the run's ports). Both simulators were shut down at the start (the brief expected 0CD290A4 booted); both were booted with `simctl`, 0CD290A4 left booted, C6AA2B68 shut down after the run. `tsc --noEmit` 0 errors (no output file; reproduced later at a895c99a8). Evidence:
`docs/treehouse-mobile/evidence/m2_exit_record.md`, `m2_exit_01` to `m2_exit_25` PNGs, `m2_exit_observer.txt`,
`m2_exit_relay_watch.txt`, `m2_exit_run_notes.txt` (acceptance hashes before and after the relaunch, fresh-install commands, route ownership; added in a follow-up commit with the Known gaps rows for the fresh install and the `Page` cause). Tier: Simulator.
### 2026-11-30 · docs(treehouse-mobile): simulator pass 2 record corrected after an independent check (rows 632, 625)

An independent check of the simulator pass 2 evidence found no false claim, but several that rested on the
operator's account or went stale. Corrected in `docs/treehouse-mobile/evidence/sim2_record.md` and here:
the first-tap row in Known gaps is open again ("did not recur in one operator-observed run"; the stills cannot tell
one press from two); M2.0's tier reads "Core (public relay); Simulator (local demo-admission relay only)"; row 625
again says the wipe kept the same routes and relay key, and the record says R16 and R13 stay open; admit counts are
counts of logged `ADMIT_FORWARDED` lines from untested support code; A23 says "no other admit line before the
wipe"; B4's stale "On relay" marks are expected from the source, not seen; the first launch as the demo role and the
demo-bar tap are labelled the operator's account; the "3 members" on screen against the judge's two is explained
from the source (the app counts the founder, the judge's `members` set holds only admitted keys); b2b's order
before Check, the late "relay started" stamp and the twice-captured a22 are labelled; "about 10 KB" is the
observer's pulled JSON size. New files: `sim2_observer_hashes.txt` (both hashes recomputed offline from the
committed id lines: every printed hash is the backslash-n one; the outputs were not regenerated and the newline fix
was not rerun against a relay) and `sim2_core_rerun.txt` (rerun at `8ae9d12a4`: `loopback_demo.test.mts` 4/4,
`tsc --noEmit` exit 0; those tests do not exercise the admit logging, `--allow-restart` or the stdin `restart`
branch, which have no test). No simulator was rerun. Tier: none (docs and evidence).

### 2026-11-30 · fix(treehouse-mobile): simulator pass 2 corrections, observer hash separator and record wording (rows 632, 625)

`test/support/sim2_observe.mts` joined the sorted ids with a literal backslash-n (`"\\n"` in the source) before
hashing, while its label said newline; it now joins with a newline. The committed `sim2_observer_*.txt` outputs were
made with the old separator, which the record now states (recomputed from their `  id` lines: `67517c7b…` is the
backslash-n hash, the newline hash of the same Space list is `902b456a…`); the identity claim rests on the full id
lists and their diff, not on the hash. The record also says: "pulled frame bytes" is the JSON size of the pulled
frames, not what the relay meters; the single press on Create invitation and the admin app closed before the wipe
are the operator's account; the relay log's RELAY_WIPED and RELAY_RESTARTED lines now carry a time prefix (nothing
in the repo parses the bare line); beat B showed the relay comparison by the card's Check lines and did not open
Verify & audit after the wipe. PROGRESS: the G-1, M2.4 and Next up lines match simulator pass 2, and Next up says
what both simulators hold now. Run: `tsc --noEmit` 0 (after the change, with `sim2_observe.mts` included).
Tier: none (test support and docs).

### 2026-11-30 · test(treehouse-mobile): simulator pass 2, beat B, relay loss on two simulators against a local relay (row 625)

First simulator run of the relay-loss card. Record: `docs/treehouse-mobile/evidence/sim2_record.md` (beats B1 to
B11). Same local relay process as beat A. With both phones synced and posts from each (two by the own-key joiner,
one by the demo-founder admin), the admin app was closed and the relay wiped through `--allow-wipe` (same address
and relay keys, empty logs). On the joiner (C6AA2B68), Group tab > Relay: Check read "the relay has 0 of this
phone's 7" on both routes; Send (its confirmation names 14 items, both routes and who can read and withhold)
gave "Sent 14. The relay now holds everything this phone holds."; a second Check said 7 of 7 and "Nothing to
send" (the refusal). The brief's "relay comparison says the relay holds less" was shown by the card's Check lines; Verify & audit's "Matches relay" was not opened after the wipe. Then 0CD290A4 got a fresh install (uninstall, keychain reset, install; not Re-sync) and, as
the demo-founder role, pulled the full history: all three posts. The independent observer
(`test/support/sim2_observe.mts`, no app imports, shared lattice-client judge) shows 7 and 7 frames before the
wipe, 0 and 0 after it and again just before Check (ordinary sync put nothing back), and after the reseed and after
the fresh install the same 14 frame ids (sorted lists and their sha256 identical), the same members and posts, 0
not counted. The relay log has one `ADMIT_FORWARDED` line after the wipe, and the demo key's 32 KiB share was not
reached (about 10 KB by the observer's pulled JSON size, 5242 + 5119 bytes, not what the relay metered).
Not shown: the stale "On relay" marks after the wipe (no thread-screen still), Re-sync, Verify & audit after the
wipe, `read_only`. No app bug found. Tier: Simulator (beat B).

### 2026-11-30 · test(treehouse-mobile): simulator pass 2, beat A, own-key join over demo admission on a local relay (row 632)

First simulator run of the demo "This phone's key" choice. Record: `docs/treehouse-mobile/evidence/sim2_record.md`
(beats A1 to A25, each still with its accessibility tree beside it). Local relay only
(`loopback_demo_server.mts 4187 --demo-admission --allow-wipe --allow-restart`); the public relay was not contacted.
On a fresh install of C6AA2B68 (uninstall, keychain reset, install) in a demo build, the phone chose "This phone's
key", onboarded, created its key (key check `2DV7dZShsu`; the relay forwarded one admit, status 200, that second),
and joined through the invitation ceremony with the admin side driven in the app on 0CD290A4 as the demo-founder
role (People > Invite; scaffolding, not an admin who onboarded in the app), then posted; the admin saw the post.
Seen: the demo bar's admitted line ("can connect to the demo relay for about 24 more hours …"), the demo relay line
and the Relay card's hosting sentence. No budget is shown on screen while admitted (the copy names it only in
`read_only`, which did not occur). After a relay restart (same logs and ports, admissions forgotten) the relay log
shows exactly one more logged `ADMIT_FORWARDED` line (untested logging), 1.5 s later, and the phone posted again "On relay". An independent observer
(`test/support/sim2_observe.mts`, no app imports; it shares lattice-client's judge with the phones) counts one
`issue_invitation`, one `admit_member`, one Thread grant and both posts for the joiner's key, 0 not counted. Not
shown by any file: the realm the phone dialled (the relay log prints no realm). The first-tap problem on Create
invitation did not recur in one operator-observed run (press count by the run log only; keyboard fix of row 624). Test support: `--allow-restart` (stdin
`restart`) and one `ADMIT_FORWARDED` line per forwarded admit in `loopback_demo_server.mts` and `loopback_demo.ts`.
Run (operator's account, no output committed; see the later rerun in the Log): `tsc --noEmit` 0;
`loopback_demo.test.mts` 4/4 alone; the full Core suite was not rerun (machine load). Tier: Simulator (beat A).
### 2026-12-01 · fix(treehouse-mobile): member management review round 2, re-check after signing for handovers, re-plan after the removal's saves, and removal copy that keeps earlier posts (row 638)

Two reviewers (round 2); each P2 reproduced as a failing Core test first (4 failing on the old code). removeMember
plans again after its last save, so a grant of the member merged between the saves is revoked before success is
reported; `removal_incomplete` (new app refusal, not a wire atom or quarantine reason) when part was saved and the
rest could not be finished (the copy promises no button: the Person screen offers nothing for a pending removal, a
follow-up). changeModerator and transferAdmin make their recipient, missing-Thread and target checks
again on the frames held after signing: a recipient removed while custody signed refuses `not_a_member` with nothing
saved, and a Thread added meanwhile is moved too (signed again, up to three rounds, then `history_changed`). The
removal confirmation now says posts already on this phone keep counting, and only ones not yet received or made
later stop. Known gaps: the stale "Remove still offered after Transfer admin" text is corrected; added a grant merged
after a removal returns, and a handover's saves straddling a removal. Ran: `tsc --noEmit` 0; `people_commands` 22/22, `strings`, `person_screen`,
`started_group_people`, `refusal_states`; `npm run test:core` 412/412 (with `people_two_phones` on a local BEAM
relay), run before the `removal_incomplete` test and the final copy edit, which then ran alone (`people_commands` pattern
2/2, `strings` 4/4, `tsc` 0). No lint config is present in this package (`eslint` finds none), so lint did not run. Evidence tier: Core. Nothing in this slice
was seen on a simulator or a device, and nothing was sent to the public demo relay.

### 2026-12-01 · fix(treehouse-mobile): member management review round 1 follow-through, history_changed pinned and the removed line states facts only (row 638)

A Core test now pins `history_changed`: a distinct live Space grant of the member delivered during every signature
(each checked live by the judge as it lands) exhausts the three re-plan rounds and nothing is saved. The removed line
reads "Not counted. Your posting was taken back, and you are no longer in the group.", stating both facts without
saying the removal caused the revocation (a grant can be revoked separately, earlier) or who revoked it (the starter
can too). 03 records that removeMember's target checks now come before the Ability. Known gap added: a referenced
Thread this phone can never pull blocks Remove and Make moderator for good. Ran: `tsc --noEmit` 0;
`people_commands` 17/17, `person_screen` 5/5, `strings` 4/4, `refusal_states` 6/6, `started_group_people` 2/2;
`npm run test:core` 408/408. Evidence tier: Core. Nothing in this slice was seen on a simulator or a device, and
nothing was sent to the public demo relay.

### 2026-12-01 · fix(treehouse-mobile): member management review round 1, no removal or moderator move past a missing Thread, re-plan after signing, canonical role parent, and Person actions that match the commands (row 638)

Two reviewers (round 1); each P1 and P2 reproduced as a failing Core test first. removeMember and changeModerator
refuse `thread_not_available` while a Thread the Space references is not held with frames (not adopted, or adopted
before its first pull), since a grant or moderator there could not be seen. removeMember's target checks are one
pure `planRemoval`; after signing it plans again on the frames held then: a grant of the member merged while custody
signed is revoked too (signed again, up to three rounds, then `history_changed`), and a child grant merged meanwhile
refuses `grant_has_dependents` with nothing saved. `roleParent` takes the delegation of the last honored role
acquisition (genesis, transfer or succeed) in the judge's canonical order, so frame arrival order and a narrower
grant carrying the role no longer change what a transfer hands on. The Roster carries `removeRefusal` (from
`planRemoval`) and `missingThreads`; the Person screen offers Remove only where those checks pass, nothing for a
pending removal, and Make moderator wherever a replica's moderator is not yet theirs and this key may hand on each
(the Space-moved-first repair). Copy: the removal confirmation says this app can't admit their key again (not a
key ban: a grant with other bounds would count, checked against the judge), and the removed line no longer claims
which reached the admin first. The petnames test now removes a member with a post on another phone (it fails with
timeline authors left out of the read model). Ran: `tsc --noEmit` 0; `people_commands` 16/16, `person_screen` 5/5,
`started_group_people` 2/2, `strings` 4/4, `refusal_states` 6/6; `npm run test:core` 407/407 (with
`people_two_phones` on a local BEAM relay). Evidence tier: Core. Nothing in this slice was seen on a simulator or a
device, and nothing was sent to the public demo relay.

### 2026-12-01 · fix(treehouse-mobile): Transfer admin keeps its contract name, and the post-transfer removal limit is pinned (row 638)

The admin handover button and confirmation say "Transfer admin" (Plan 178's action word and 04's), not "Make
admin". A Core test now pins that after a transfer the root, no longer the admin holder, is refused `not_holder`
for removeMember, beside the new admin's `grant_not_revocable`, so no one can remove members admitted before the
transfer; the Known gap says so, and `person_view.ts` no longer claims Remove can never be refused. A petnames test
checks the read model follows setPetname at once and keeps a removed member's name. Ran: `tsc --noEmit` 0;
`people_commands` 12/12, `person_screen` 3/3, `strings` 4/4; `npm run test:core` 401/401; `npm run demo:people`
PEOPLE_DEMO OK. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-12-01 · docs(treehouse-mobile): M2.5 as built in 03, 04, 05 and 06 (row 638)

03: the member command rows, the M2.5 refusals, the revoker rule (issuer or replica root), and the two multi-frame
commands made retry-safe by order rather than a saved intent. 04: the Person actions as built, the new
confirmation copy (no claim that the person stops receiving), the removed card over the tabs, and the in-app
"Removing…" derivation. 05: remove member, change moderator and transfer admin marked mobile Core. 06: M2.5 as
built at Core; its Simulator gate is not met. Ran: `scripts/check_treehouse_mobile_progress.sh` ok. Docs only;
nothing was seen on a simulator.

### 2026-12-01 · feat(treehouse-mobile): remove member, make moderator and make admin with confirmations, and the removed lines (row 638)

M2.5 at Core. New session commands `removeMember`, `changeModerator` and `transferAdmin` (`src/session/commands/
remove_member.ts`, `role_transfer.ts`) with typed refusals made before any signature; the multi-frame ones are
retry-safe by order (all checks first, each frame pre-judged with the earlier frames of its replica, saved in
order). `CommandContext.ability` gates the holder arm before signing in `runCommand`, `issueInvitation` and
`admitAndGrant`; Abilities add `transfer_admin` and `change_moderator`. The removed phase refuses `removed` (was
`no_capability`) and shows "Not counted. You were removed from the group before it reached the admin's phone."
under posts the removal uncounted. A `petnames` read model names every timeline author, so a removed member keeps
the name given. Person screen: actions from `src/ui/person_view.ts` behind confirmations that say what can't be
undone; the removal copy no longer says they stop receiving messages. `npm run demo:people` added. Ran:
`tsc --noEmit` 0; `people_commands` 12/12, `people_vectors` 3/3, `started_group_people` 2/2, `person_screen` 2/2,
`people_two_phones` 5/5 (local BEAM relay), `strings`, `abilities`, `m1_close`, `refusal_states` green;
`npm run test:core` 400/400; `npm run demo:people` PEOPLE_DEMO OK. Evidence tier: Core. Nothing in this slice
was seen on a simulator or a device, and nothing was sent to the public demo relay.

### 2026-11-30 · fix(treehouse-mobile): start-group review round 4, the started Group is kept on this phone before it is saved, and Trust cannot reopen onboarding over it (row 641)

Codex reviewed round 3; both findings reproduced as failing tests first. A start finished with sync paused saved
the Group with an empty replica store: unnamed, no posting authority, Export refused. The `on_relay` step now
writes both logs into the replica store `openAppSession` opens for this key (same name and epoch), verified the
way a carry-over is, Space first, every id read back, before the Group is saved; skipped once the Group is saved
(a session may hold that store). A failure there stops at `on_relay` with a new `storage_failed` refusal whose
copy names the phone, not the relay. Revisiting Trust after a finished start let Create key write a `key_ready`
joiner record, which sent the next launch to onboarding over the saved Group; the joiner saga now never saves a
record when a Group is saved with none (Create key answers `key_exists`, Join request `not_open`), which also
closes the same hole through Join request and a confirmed offer. 03 and 04 name the kept frames and
`storage_failed`. Ran: `tsc --noEmit` 0;
`demo_start_group_unit.test.mts` 13/13 (the new round 4 test red before each fix, green after); the loopback `demo_start_group.test.mts` 8/8 (all twelve crash points still trip); joiner_guards, ceremony_saga, ceremony_crash, ceremony_refusals, onboarding, demo_fence, admin_app_ceremony and revoke_invitation all green one file at a time; `npm run test:core` 375/375.
The second replica-store handle on expo-sqlite, the Start screen and the Trust revisit were not rendered or run on
any phone. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · fix(treehouse-mobile): start-group review round 3, a refused 2xx claim reply stays bound, a way out of Start, and the reconnect after it (row 641)

Codex and agy reviewed round 2. Fixed: a Space claim whose 200 reply failed the phone's checks (a route on another
host) cleared `spaceClaimSent`, so Cancel could delete a genesis the relay had committed and a new Start would get
`key_claimed`; now every refused 2xx carries `maybeClaimed` and keeps the flag (a new test, red before the fix and
green after). Start had no exit: Choose is replaced on the way in and Start hides its header, so after a Cancel or
a refusal there was no way back to Join; Start now always offers Back to Choose (keeping what is saved) and a
Cancel that deletes the record goes to Choose (typecheck only). After a finished run the reconnect used the demo
bar's unsaved address draft; it now uses the session's `retry()` on the active origin (typecheck only). A
reconnect that ended without the Group left a blank page for good; now a key problem stage goes to `/` (its card)
and any other end, error or not, stays on a failure page with Retry, so the render right after a Retry tap cannot
drop the person on Choose (`startRoute`, pure, Core-tested; the page itself typecheck only). A store failure
during Start, Continue or Cancel is shown, not swallowed (typecheck only). The loopback suite's founder post moved
into a shared helper; the join test then passed when run alone. Ran: `tsc --noEmit` 0;
`demo_start_group_unit.test.mts` 11/11; `demo_fence.test.mts` 9/9; `demo_start_group.test.mts` 8/8, and its join
test alone 1/1 (both before the last `startRoute` change, which they do not use); `npm run test:core` 373/373 (full suite, including import_boundaries and demo_fence); `npm run demo:start-group` START_GROUP_DEMO OK. The screens were not rendered. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · fix(treehouse-mobile): start-group review round 2, a claim flag outlives a later refusal, the read_only count, and the route into the Group (row 641)

From the closing check of round 1: `spaceClaimSent` set by an earlier lost reply was cleared by a later plain
refusal (a 403 then a rate-limited re-admit), bringing Cancel back over a claim the relay may hold; now only the
attempt that set it clears it. A `read_only` stop after the Space log was taken said "took nothing"; it now carries
the run's accepted count and uses row 625's "stopped taking more after N items". After Start finished, the
reconnect nulled the port and the Start route went back to `/` with a stale onboarding stage, which would have left
the person on Choose; now it waits until the launch says group and goes to the Threads tab, and Choose leaves at the
group stage too (`startRoute`, pure, Core-tested; the screens were not rendered). Ran: `tsc --noEmit` 0;
`demo_start_group_unit.test.mts` 10/10; `npm run test:core` 372/372 (full suite, including import_boundaries and
demo_fence); `npm run demo:start-group` START_GROUP_DEMO OK; `npm run demo:own-key` OWN_KEY_DEMO OK. At the round 1
commit the same gates gave 371/371 and both demos OK. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · fix(treehouse-mobile): start-group review round 1, a lost Space claim reply keeps Cancel away, own origin only, whole frames on the pull (row 641)

Codex (Sol 6.1 high) and agy (medium) reviewed the branch. Fixed: Cancel after a Space claim whose reply was lost
could drop a committed claim and leave the key `key_claimed` for good (now `spaceClaimSent` is saved before the
POST, kept on a lost reply or 503 unavailable, and binds the key at launch); a resume against another demo origin
could claim the Thread on a second relay (now `other_relay`); the post-relay pull accepted bare ids (now each frame
must be of the replica with a verified hash and signature); the start port's view was a new object per read, a
render loop under `useSyncExternalStore` (now stable); T's drawn seed buffer was not wiped (now wiped on copy); a
pre-claim start left under a saved Group could claim again on a later launch (now `group_exists` before
`on_relay`). Ran: `tsc --noEmit` 0; `demo_start_group_unit.test.mts` 9/9 (one new test for the round); the loopback
`demo_start_group.test.mts`, demo_fence, enrollment_commands, local_store and onboarding 48/48 together;
`npm run demo:start-group` START_GROUP_DEMO OK. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · docs(treehouse-mobile): the start saga, the Start screen and the G-2 demo shortcut (row 641)

03 records the start saga, its record, steps, refusals, the chained-grant option and the decisions taken under
delegation; 04 the Choose and Start screen states and copy; 05 the G-2 demo shortcut, why New thread and rollover
stay absent (the Thread root is gone by design, O-11) and that the BEAM reader has not judged the chained grant.
Status board gains the row 641 row; Known gaps and Next up updated. The saga now also refuses `group_exists` at
`on_relay` when a join past `key_ready` appeared after the start began (fail closed). Ran: `npm run test:core` 370/370 at the previous commit (Core, full suite, including import_boundaries and demo_fence);
`tsc --noEmit` 0 and `demo_start_group_unit.test.mts` 8/8 after the `group_exists` change. Evidence tier: Core.
Nothing in this slice was seen on a simulator.

### 2026-11-30 · feat(treehouse-mobile): Start a group on Choose in the demo's own-key choice (row 641)

Demo composition only. `composition.tsx` requires `src/demo/start_group` and `src/demo/slots` inside the demo
guard; `connectDemoOwnKey` alone sets `chainedThreadGrants`, builds the start port and passes the start record's
launch facts. `SessionProvider` carries `startGroup` (null in release and in the public-role paths). Choose offers
Start a group with the disclosure when a port exists and hides Join while a start is saved; the new
`onboarding/start` route (name, disclosure, Start or Continue, Cancel before the Space claim, a progress line per
step, the refusal line) redirects without a port and reconnects once the run it started saves the Group, so the app
opens the Group. `demo_fence.test.mts` gains a test: the claim path, slot realms and URLs and every start-copy line
appear only in src/demo, and only the composition root sets `chainedThreadGrants: true`. Ran: `tsc --noEmit` 0;
demo_fence 9/9, onboarding, import_boundaries, app_session and navigation 23/23. The screens were not rendered:
no simulator or device step ran, and nothing in this slice was seen on a simulator. Release `expo export` was not
run. Evidence tier: Core.

### 2026-11-30 · test(treehouse-mobile): Start a group against a local demo relay with slots (row 641)

`demo_start_group.test.mts` 8/8 against real `scripts/demo_relay_node.exs` relays (loopback): the one shared group
is built through a crash at every saga step before and after its save (12 crashes, each followed by a relaunch over
the same disks); claims.json then lists exactly two claims, both this group's, one seed is on the phone's disks and
the Space replica never changed; the founder lands in the Group with thread General, can post and invite, posts,
and a freshly admitted observer counts it honored; a second fresh key joins through the ceremony and posts, the
observer counts 2 members, both posts honored, and the joiner's grant is chained from the founder's own Thread
delegation; a full pool refuses the Space claim and claims nothing; one free slot reserves the Space and stops at
full_after_space with nothing relayed; a relay without slots answers 404 and Start says no_slots; the manifest's
listed key is refused on both slots under all three realms and its admit is 409 key_in_use; the claimant and T
re-admit with 200. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · test(treehouse-mobile): the demo slots environment and `npm run demo:start-group` (row 641)

Demo scaffolding, loopback only. `test/support/demo_slots_env.ts` boots `scripts/demo_relay_node.exs` with demo
admission and `--slots-dir` (only the fixture admin in its manifest; optional preclaimed claims), and builds a
founder phone as the demo's own-key composition would (custody wrapped by the own key, `chainedThreadGrants`,
node:sqlite replica files, a fault plan on local writes). `demo_relay_node.ts` and `local_relay.ts` gain the slot
options. `npm run demo:start-group` ran once on loopback: DEMO_SLOTS_READY 0/16; STARTED space 01 thread 02; the
founder opened "Demo group" with thread General, can post yes, can invite yes, and posted on the relay; a second
fresh key joined through the ceremony and posted; a freshly admitted observer counted 2 members, 1 post each, all
honored (lattice-client `observeTreehouse` over its own pull); the manifest's listed key was refused on both slots
under all three realms and its admit was 409 key_in_use; START_GROUP_DEMO OK. Evidence tier: Core. The public
demo relay was not contacted. Nothing in this slice was seen on a simulator.

### 2026-11-30 · feat(treehouse-mobile): the demo start-group saga, its record and the chained-grant option (row 641)

Demo composition only (row 641, phone side of the G-2 demo shortcut). Adds `src/demo/start_group_frames.ts` (the
group's signed frames: this key roots the bounded Space, a one-shot key T roots a bounded Thread with no
continuation pin and grants this key all Thread ops as moderator, then T's seed is zeroed), `src/demo/slots.ts`
(`POST /demo/slots/claim` and its reply checks), `src/demo/start_group.ts` (the saga over one durable
`ProvisionRecord`), `src/ui/start_group_view.ts` (pure screen view; no copy, the port supplies it), the start copy in
`src/demo/copy.ts`, `ProvisionRecord` in the LocalStore (SQLite `group_config` key `provision`, no schema change),
`launchStage`'s optional `startBound`/`startOwnKey` facts and `chooseView(start?)`. Release code gains one option,
`chainedThreadGrants` (default false): only with it may a key holding a live member-ops delegation in a bounded
Thread admit and grant there. Ran: `tsc --noEmit` 0; `demo_start_group_unit.test.mts` 8/8 (fake relay and
connector); `enrollment_commands.test.mts` 7/7 (the new test both ways); onboarding, local_store, local_commands,
import_boundaries, demo_fence, demo_admission and ceremony_saga 47/47. The full `test:core` was not run at this
commit. Evidence tier: Core. Nothing in this slice was seen on a simulator.

### 2026-11-30 · fix(treehouse-mobile): relay-loss review round 2, a held thread with no route limits the completeness line (row 625)

Demo scaffolding and Core only. Nothing in this slice was seen on a simulator, and R16 stays open.
Review round 2 found that a held replica whose route a later manifest dropped was neither checked nor sent, yet
the result line still said the relay holds everything this phone holds. The check and the send now report those
replicas as `unrouted` (sorted; never sent). With any unrouted, the result and "nothing to send" lines say
"on its routes" and add how many threads or groups have no route and were not checked or sent; the check line
says so too. Decision (assumed under delegation): limit the claim rather than refuse the whole send, so a
dropped Thread route does not block reseeding the Space.

Run on this tree:
- Typecheck 0. The new `relay_reseed.test.mts` case was shown red on the previous `send_held_copy.ts`, then
  green. Full `npm test` (test:core) 352/352, local BEAM relay runs included. `npm run demo:relay-loss`, the
  release `expo export` fence and eslint were not rerun. The card change is typecheck only: there is no
  component test harness, and nothing was run on a simulator.

### 2026-11-30 · fix(treehouse-mobile): relay-loss review round 1, recheck every route, stop on background, honest read_only line (row 625)

Demo scaffolding and Core only. Nothing in this slice was seen on a simulator, and R16 stays open.
Review round 1 (two reviewers) on the row-625 slice:
- The send no longer reports a route the first check found `same` as complete from that observation: every
  route is dialled again, so a Space lost while the Thread was being checked is sent again.
- Backgrounding stops a running check or send (`backgrounded`, a new local `SendCopyRefusal`, not a wire atom):
  `background()` sets the flag at once, and the feed link's `stop()` aborts a dial in flight and closes every
  open `withRoute` socket. A socket closed under the run reports why, not `link_failed`.
- `read_only` with nothing accepted no longer says the operator has to list this key: it names no listing, a
  used-up share and a full relay, since one relay reason covers all three.
- A failed last advertise after a stop keeps the typed stop and earlier routes (`relayNowHolds` is now
  nullable). The card ignores a second tap while a check or send runs. `causalOrder` uses a min-heap and
  pushes dependents in place (same order).

Run on this tree:
- Typecheck 0. eslint (expo ruleset through a temporary config, removed) 0 errors on the changed sources; one
  pre-existing unused-import warning in `session.ts`.
- Shown red on the previous code first, then green: the recheck test (Space offered 0), the failed-last-advertise
  test (`link_failed`), the background test (no `backgrounded`), the read_only copy assertion, and the real-link
  stop test, whose open-socket half failed first, so its dial-in-flight half was not seen red on its own. The
  20,000-frame `causalOrder` test has no time bound and would pass on the old code; it pins the order only.
  `goOffline` writes `syncEnabled` before `stop()`, which now also closes copy sockets,
  so a pause still reports `sync_paused`. One file at a time: `relay_reseed.test.mts` 23/23 (both
  local BEAM relay runs included), `demo_fence` 8/8, `link_commands` 3/3, `lifecycle` 9/9, `app_session`
  13/13, `session_tracer` 7/7, `import_boundaries` 2/2, `harness` 5/5, `verify_held` 12/12, `group_tab` 6/6, `loopback_demo` 4/4. `npm run demo:relay-loss` rerun on this
  tree: RELAY_LOSS_DEMO OK. The full `test:core` and the release `expo export` fence were not rerun.
- The card's double-tap guard is typecheck and lint only: there is no component test harness, and nothing was
  run on a simulator.

### 2026-11-30 · fix(treehouse-mobile): the relay-loss card updates its session ref in an effect, and the row-625 counts are corrected (row 625)

Demo scaffolding, typecheck and Core only. Nothing was seen on a simulator, and R16 stays open.
`RelayCopyCard` now updates the ref it uses to drop late replies inside an effect, not during render. Corrections
to the entry below: `demo_fence.test.mts` is 8/8, not 9/9 (the run's 10 passes included `import_boundaries`).
The final full `test:core` run had 21 failed and 2 cancelled, all in `ceremony_crash.test.mts`. Its lint and
release-fence claims are superseded here.

Run on this tree:
- Typecheck 0.
- The expo eslint ruleset, applied once through a temporary `.cjs` config that was then removed, gives 0
  problems in `src/demo/RelayCopyCard.tsx`, `src/demo/copy.ts` and `src/session/*` changed files. The remaining
  findings predate this row: the `group.tsx` and `SessionProvider.tsx` effect errors, the `require()`
  warnings of the demo fence, and an unused import in `session.ts`.
- Release `npx expo export --platform ios` without the demo flag exits 0. Its Hermes bundle holds 0 "Send this
  phone's copy", 0 "the relay lost its copy", 0 "Check the relay's copy" and 1 "operator can read it".
- `mix format --check-formatted` 0, `MIX_ENV=test mix compile --warnings-as-errors` 0 and `mix credo --strict`
  0. No Elixir file changed.

### 2026-11-30 · feat(treehouse-mobile): "Demo: the relay lost its copy" on the Group tab's Relay card (row 625)

Demo scaffolding, typecheck and Core only. Nothing in this slice was seen on a simulator, and R16 (a relay with
a new identity) stays open. `src/demo/RelayCopyCard.tsx` sits inside the Relay card below Sync now through the
new optional `children` slot. It renders only when `bootstrap.demo` provides `RelayCopy`, and the composition
root requires it behind `DEMO_ENABLED` like the other demo modules. It shows "Check the relay's copy", one
"<name>: the relay has X of this phone's Y" line per route, and "Send this phone's copy to the relay" behind a
confirmation. That confirmation's last sentence names who can read and who can withhold (Plan 177 D1). After
that comes the result or a stop line. All words are in `src/demo/copy.ts` and never say "restore" or point to
Re-sync. The `withRoute` callback is named `run` (eslint's hooks rule flags a callback called `use`).

Codex review (gpt-6.1-sol, high) of the row's diff found five issues. Four were fixed here:
- A relay that gains an id this phone lacks between the check and a route's send now refuses `relay_differs`,
  and nothing more is sent.
- Closing the session or pausing sync stops a running check or send before its next connection or frame, and
  `opened` is checked again after the second verify.
- The trailing sync is skipped after an interruption.
- A reply that arrives after a role switch or re-sync is dropped by the card.

The relay_differs line now says "this phone does not send its copy" instead of "nothing was sent", which a
partial send could make false. Two findings were kept as recorded decisions:
- The trailing ordinary sync may ack or pull, because the brief asks for it so Matches relay refreshes. 03 now
  says it is not part of the send.
- The `read_only` line with nothing accepted names the missing key listing, as the brief words it. A used-up
  budget can also give `read_only` on the first frame (Known gaps). New tests: the 40-stall cutoff at 250 ms
  apart, a relay-only id appearing after the check, and pausing sync mid-send. `relay_reseed.test.mts` 18/18.

Run: typecheck 0. `demo_fence.test.mts` 9/9: the new test checks that the relay-loss words appear nowhere
outside `src/demo` or in `composition.tsx`, that the D1 sentence and both read_only lines are right, and that no
refusal line names Re-sync. `import_boundaries.test.mts` 2/2.

Full `test:core` on the final tree, on a machine with load average above 100: 346 tests, 323 pass. Every failure
(21 failed or cancelled) was in `ceremony_crash.test.mts`, all "ceremony did not finish" timeouts; this slice does
not touch the ceremony. Rerun alone on the same tree, that file passed 35/35. An earlier full run at the first
commit was 342/342. `demo:relay-loss` was rerun on the final tree: RELAY_LOSS_DEMO OK, exit 0. Release fence, a
manual count, run before the review-round edits (which touch only `src/demo` and `src/session`): `npx expo
export --platform ios` without the demo flag exits 0. Its Hermes bundle holds 0 "Send
this phone's copy", 0 "the relay lost its copy" and 0 "Check the relay's copy", and 1 "operator can read it"
(the positive control). Lint: `npx expo lint` is still not configured. It scaffolds an `eslint.config.js` that
fails to load under `"type": "module"`. Run once with that config renamed to `.cjs`, it found no problems in this
slice's new files beyond the existing `require()` warnings of the demo fence. The `group.tsx` effect error it
reports predates this slice. The scaffold was not kept.

### 2026-11-30 · test(treehouse-mobile): runnable relay-loss demo and a wipe line for the loopback demo server (row 625)

Demo scaffolding, Core tier, loopback only. Nothing was seen on a simulator, and R16 stays open. `npm --prefix
clients/treehouse-mobile run demo:relay-loss` (`test/support/demo_relay_loss_run.mts`) runs the relay-loss beat
end to end on a local BEAM relay and prints only the beat lines, never a seed. `npm run ceremony:relay -- <port>
--allow-wipe` reads stdin only with that flag: a `wipe` line calls `LocalRelay.wipeAndRestart()` and prints
RELAY_WIPED. That is for a later simulator step that did not run here.

Run, 2026-11-30, macOS, after `MIX_ENV=test mix compile`, `demo:relay-loss`: BEFORE space 7 thread 5 posts 1 members 2;
RELAY WIPED AND RESTARTED, observer sees 0/0; ORDINARY SYNC: relay holds 0/7 and 0/5, phone A's own post not taken;
CHECK: relay_empty on both routes; SENT space 7 thread 5; FRESH MEMBER B pulled 7/5, OBSERVER ids identical to
BEFORE: yes, judged posts, members, grants equal: yes; B POSTED after the reseed, A sees it; RELAY_LOSS_DEMO OK.
The loopback server on port 4199 with `--allow-wipe` printed RELAY_WIPED for a piped `wipe` line and was then
stopped by SIGTERM.

### 2026-11-30 · feat(treehouse-mobile): check and send this phone's held copy to a relay that lost its copy (row 625)

Core tier only. Nothing in this slice was seen on a simulator, and R16 (a new-identity relay) stays open.
`RelayLink.withRoute(replica, use)` opens one bounded, pinned connection offering `advertise` and `relay` only.
`TreehouseSession.checkRelayCopy()` and `sendHeldCopyToRelay()` (`src/session/commands/send_held_copy.ts`) compare
held ids with the relay's advertised ids per route, Space first. If the relay holds anything this phone lacks,
they refuse `relay_differs` and send nothing on any route. Otherwise they send the held frames the relay lacks, one
`relay` message per frame in causal order. Nothing is signed except the hello, and nothing is written to the store
or outbox. `SendCopyRefusal` stays out of `AnyCommandRefusal`. The test relay fixture gains `wipeAndRestart()` (the
same manifest, ports and relay keys over rewritten empty logs) and `readOnly` peers.

Run: `relay_reseed.test.mts` 15/15. Two of its tests run on the local BEAM relay. In the first, phone A (the real
app session on node:sqlite) syncs and posts, then the relay is wiped. Ordinary sync does not bring the history back
(A's own post is not taken). The check reads `relay_empty` on both routes, and the send completes both routes with
no stop. A fresh phone B pulls everything. The observer's sorted frame ids are byte-identical to before, and its
judged posts, members and grants are equal. B posts and A receives it. In the second, a read-only key stops at
`read_only` with nothing accepted. The FakeRelay cases cover the rest: relay_differs, a strict subset, causal
order, the 120-frame rate-limit burst, read_only part way, unavailable, pending, the guards (no connection made),
nothing_to_send, signs nothing, busy, and no_relay_access versus link_failed. Also new: `harness.test.mts`
"wipeAndRestart keeps the routes and relay key and empties both logs". Typecheck 0. Full `test:core` 342/342
(macOS, loaded machine).

The mechanism was checked first: the server relays frames other keys signed for any relay realm. The probe
passed before any other work.

### 2026-11-30 · fix(treehouse-mobile): demo admission review round 2, bounded replies, capped retry-after and honest status lines (row 632)

Demo scaffolding, Core only. `src/demo/admission.ts`: the status is read before the body; 404, 405 and 429 never
read it, and any other reply is read only up to 16 KiB (a body stream stops and is cancelled past the bound; with
no stream, as in React Native's fetch, the text is read only when a content-length within the bound announces it,
and a reply with no length is not read at all, so it counts as non-JSON: decided fail closed). The React Native
path is proven against a fake fetch only, not on a device, and there the bound is weaker: React Native's fetch
(whatwg-fetch over XHR) resolves only after the whole body has downloaded, so skipping `text()` skips the copy
into JS and the parse, not the download, which only the 10 s abort bounds (follow-up: a streaming fetch on device). A 429's retry-after is capped at an hour
(`MAX_RETRY_AFTER_S`), and the re-admission watch clamps every timer to 2^31-1 ms, so a huge retry-after no longer
overflows into a 1 ms loop. `src/demo/own_key.ts` and `src/demo/copy.ts`: an admission that has asked nothing
reads "has not asked the demo relay yet" instead of "Asking"; a saved Group on another host says its relay is not
the demo relay and nothing is asked; with no key the connect-time check records that (no POST) and the bar says
so. A no demo access or `key_in_use` answer that arrives at a later re-admit, after the link already dials the
derived realm, now says reading and sending are stopped until Reconnect; the link itself is still not redialed
in place (follow-up: an in-place redial needs a provider-level session swap). Rejected: the finding that a release
build with `EXPO_PUBLIC_TREEHOUSE_DEMO=1` reaches the own-key module; that flag is the documented demo-build
opt-in (07, `SessionProvider`, the fence test's pinned expression), the same as the public demo identities. 04 now
says "demo builds" (a dev build or one made with the flag) for the demo relay line and the own-key choice, not
"dev builds only". Run, one file at a time: `tsc --noEmit` 0 errors; `demo_admission` 14/14 (new: bounded replies,
the retry-after cap and timer clamp, the not-asked, other-relay, no-key and Reconnect lines); `demo_fence` 7/7 (the
new copy appears nowhere outside `src/demo`); `strings` 3/3; `import_boundaries` 2/2; `loopback_demo` 4/4;
`custody` 6/6; `app_session` 13/13; `admin_app_ceremony` 1/1; `demo_own_key` 4/4 (local `scripts/demo_relay_node.exs` relay). The full Core suite was not rerun
(machine load), and the public relay was not contacted. `expo export` was not rerun at this tip. Nothing in this slice was seen on a simulator: no simulator or device step ran.
Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): demo admission review round 1, terminal refusals and backoff (row 632)

Demo scaffolding, Core only. `src/demo/admission.ts`: a 409 `key_in_use` is its own reason (the relay already
lists the key in its manifest); no demo access, `key_in_use`, any other 4xx (`refused`) and a realm the phone did
not derive are terminal: sent once per admission, then `ensure()` and `readmit()` return that answer without a
POST, so the re-admission watch stops for good instead of posting every minute. `ensure()` also keeps the last
transient failure for max(60 s, retry-after), so the open's admit and the connect-time admit no longer post
twice. `src/demo/own_key.ts`: `key_in_use` dials the offer's realm, as no demo access does (`dialRealm`);
`localhost` and `127.0.0.1` count as one host in `routesOnOrigin`; `admitFor(group)` replaces the composition
root's unconditional admit, so a saved Group on another host never sends this key to the demo origin. Copy: new
lines for `key_in_use` and `refused` (no longer "Could not reach"), no demo access no longer claims the key cannot
connect, and a lapsed admission no longer claims time left. Reconnect makes a new admission, so it may ask again
after a terminal answer (decided: a person's retry is allowed). `key_in_use` is proven against a stub reply only,
not a relay whose manifest lists the joiner's key. Run, one file at a time: `tsc --noEmit` 0 errors;
`demo_admission` 11/11 (new: terminal refusals, ensure backoff, loopback alias, realm choice, `admitFor`);
`demo_fence` 7/7 (the own-key copy appears nowhere outside `src/demo`); `strings` 3/3; `demo_own_key` 4/4 (local `scripts/demo_relay_node.exs` relay; posts counts unchanged);
`loopback_demo` 4/4. The full Core suite was not rerun (machine load).
`expo export` was not rerun at this tip; the earlier fence counts are not carried forward as current. Nothing in
this slice was seen on a simulator: no simulator or device step ran. Follow-up commit: the `key_in_use` line no
longer claims the key connects (the relay matches the key on any instance, under whatever realm the operator
gave it); 05 G-1 names the stop and the `key_in_use` realm; `custody` rerun for the composition change.
Tier: Core.

### 2026-11-30 · test(treehouse-mobile): the public demo relay admits a fresh key, read only (row 632)

Run once, last, after the reviews: `npm run test:smoke:admit -- https://lattice-demo-wss.fly.dev` with Node
22.15.1 and `NODE_OPTIONS="--network-family-autoselection-attempt-timeout=5000 --dns-result-order=ipv4first"`.
A disposable in-memory key (never written or printed) posted one admit, which created one admission row on the
public relay that lapses on its own in 24 hours; nothing was authored or relayed. Output:

```
ADMITTED demo-key-pfiHyKz2… budget_left_bytes 32768 expires_in_s 86400
ROUTES on lattice-demo-wss.fly.dev: 2
Treehouse.Space frontier 5 ids
Treehouse.Thread frontier 10 ids
ADMIT_SMOKE OK (read only: nothing authored or sent)
```

So the public relay has demo admission on, and a key it was not told about reads both Treehouse routes under its
derived realm. M2.0 is `done (Core)`. Not run: the app's "This phone's key" choice against the public relay, on a
simulator or a device; nothing in this slice was seen on a simulator. Release fence for row 632: `expo export
--platform ios --no-bytecode` with the demo variables unset, exit 0; the JS bundle holds 0 `demo-key-`, 0
`/demo/admit`, 0 "anyone can join this demo relay", 0 `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`,
0 "Demo identities", and 1 "operator can read it" (the positive control). The default Hermes export (exit 0)
also showed 0 for each, but its `.hbc` showed 0 for the positive control too, so a grep of the `.hbc` is not
evidence for long strings; earlier fence counts taken from the `.hbc` should be read with that in mind.
`mix test apps/lattice_carrier_server/test/demo_relay_node_test.exs` 3/3, `mix format --check-formatted` clean
(no Elixir changed). `npm run demo:own-key` rerun at this tip after the review fixes: exit 0, same lines
(`RELAY RESTARTED; re-admitted 1; live` under the default one-minute window); full Core suite at this tip 318/318.
Tier: Core.

### 2026-11-30 · docs(treehouse-mobile): G-1 option (b) status and the demo own-key lines (row 632)

05 G-1 records option (b) as built on both sides as demo scaffolding (server row 621, phone row 632, Core only),
with (c) still open; 04 adds the Safety card's demo relay line and the demo bar's "This phone's key" status lines.
06 M2.0's scope is unchanged. Docs only; nothing run. Nothing in this slice was seen on a simulator.
Tier: none (docs).

### 2026-11-30 · feat(treehouse-mobile): this phone's own key admits itself on a demo relay, Core (row 632)

Demo scaffolding, G-1 option (b), phone side (server side is row 621). `src/demo/admission.ts` posts
`{"pubkey"}` to `/demo/admit` and classifies the reply (200 with `scaffolding:"demo"` and the realm the phone
derives itself, `demo-key-<base64url key>`: admitted; another realm: `realm_mismatch`, never dialed; 404, 405 or
a non-JSON reply below 500: no demo access; 5xx `full`: full; other 5xx, a 10 s timeout or a network failure:
unreachable; 429: rate limited with its retry-after; 400, 409, 413: refused). Re-admission is single flight and
at most once per max(60 s, retry-after). `src/demo/own_key.ts` opens the saved Group's session under the derived
realm (only the link: the identity, the saved Group's realm, the carry-over namespace and the ceremony records
are unchanged), falls back to the offer's realm after "no demo access" or when the routes are on another host,
re-admits once after a relay restart (a redial first, then one POST, then a sync), follows a re-sync's new
session, and shows `read_only` as a plain state with no POST. `AppSessionConfig.transportRealm` and
`openSavedGroup(..., {transportRealm})` carry the realm; `src/native` names no demo literal. Test support:
`demo_relay_node.ts` spawns `scripts/demo_relay_node.exs`; `startLocalRelay(..., {demoAdmission})` with a fixed
admit port and `restart()`; `loopback_demo` and `ceremony:relay --demo-admission` forward POST `/demo/admit`
(405 without it); `demo_ceremony_env.ts`; `npm run demo:own-key`; `test/smoke/demo_admit.mts`
(`npm run test:smoke:admit`, read only, outside CI and the Core glob).
Run, one file at a time unless noted: `tsc --noEmit` 0 errors; `demo_admission` 6/6; `demo_own_key` 4/4 (the restart
test failed once in 5 runs before the redial-after-admit change; its log was not kept, so the cause is
unconfirmed: a second POST after a late refusal, or an admit counted while the restarted relay's endpoint was
not yet answering (`posts` counts attempts) are both possible; 12 of 12 runs passed after the change, an open
risk for the hosted job); `loopback_demo` 4/4; `app_session` 13/13; `demo_fence` 7/7; `strings` 3/3; full Core suite before the
review fixes 318/318. `npm run demo:own-key` exit 0 (`ADMITTED demo-key-… budget_left_bytes 32768 expires_in_s
86400`, `JOINER dials demo-key-…; saved Group realm j-00 kept`, `OBSERVER admits 1 grants 1 posts ["hello from
this phone's own key"]`, `RELAY RESTARTED; re-admitted 1; live`, `SECOND POST on relay; OBSERVER posts 2`,
`OWN_KEY_DEMO OK`). Reviews: Codex (Sol 6.1 high) and agy on the diff; fixed: the re-sync session keeps the
watch, no retry after no demo access, a longer retry-after is not cut short, the loopback forward reads the
body before replying, SQLite handles closed, admit after the key-mismatch check, plural and expiry copy. Nothing
in this slice was seen on a simulator: no simulator or device step ran (another task held them).
Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): stuck admitted ceremonies end or restart, and Done tells the truth (row 624)

PR review round 2 (Codex, agy). An admitted ceremony (this phone's `admission_saved` or later, or
`acceptance_scanned` where the held Space counts an admit) whose recipient was removed, or whose invitation no
longer passes the held review (a thread added, so the joiner's review refuses `stale_scope`) or lost a posting
grant since this phone's admit, could not advance, be cancelled or be replaced. The saga's view gains
`invitationStale` and `recipientRemoved` now covers the admitted `acceptance_scanned` case; such a ceremony stops
polling, Done says their phone cannot finish (`doneRemoved` or the new `doneStale`) and offers Cancel (it signs
nothing; the spent invitation is never revoked), People labels it "No longer a member" or "Invitation out of
date", and a fresh scan of their join request starts a new record. The Admit panel after a refusal also offers
Revoke while the invitation is unspent, or Cancel once the Space counts an admit. The Invite screen drops an offer
that resolves after the saga, person or poll changed, and asks the saga for nothing once this key cannot invite
(`InviteContext.canInvite`); that stale-result guard in `invite.tsx` is typecheck only. The saga republishes when
the Space's thread ids change (not on every post) and judges each record once per publish. `admin_app_ceremony`
now asserts over the real session that a normal admit is neither removed nor stale at `admission_saved` and
`admission_on_relay`; the stale case itself (a thread added after the admit) ran only over the scripted session.
Known gaps: the two round 1 rows (shared LocalStore, another person's acceptance) are marked closed in code.
`admin_scope` gains 5 cases (6 of its 11 failed on the pre-fix source, the source reverted and the patch
reapplied). Run at this tip, one file at a time: `tsc --noEmit` 0 errors; `admin_scope` 11/11; `invite_screen` 7/7;
`people_tab` 6/6; `strings` 3/3; `navigation` 5/5; `import_boundaries` 2/2; `revoke_invitation` 4/4;
`admin_app_ceremony` 1/1; `ceremony_saga` 6/6; `ceremony_refusals` 10/10; `ceremony_crash` 35/35. `expo lint` did not run: lint is not configured here, and `expo lint` generated a config that failed to load
(`require is not defined in ES module scope`); that config and its package changes were discarded, not committed. No screen of this slice has been seen on a simulator: no simulator or device step ran.
Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): Invite polls what is left, and only an inviter starts a ceremony (row 624)

Follow-up to the scope fix: that commit made the Invite screen stop polling for any admitted invitation, which
includes this phone's own admit, so `admission_saved` never asked the relay again. `inviteScreen` now returns
`poll` (the invitation, the offer or the admission, or null once revoked, spent elsewhere or the recipient was
removed) and the screen obeys it; `invite_screen` gains a case over realistic views. `scanRequest` refuses
`no_capability` to a key without `issue_invitation` in the held Space and saves nothing. Correction to the
previous entry: `admin_scope` was first written with an acceptance helper that did not decode, so three of its
six first failures were that helper; run afterwards against the pre-fix tree (567f2383a, temporary worktree, now
removed) all six fail on the defects they name. Run at this tip, one file at a time: `tsc --noEmit` 0 errors;
`admin_scope` 6/6; `invite_screen` 7/7; `people_tab` 6/6; `strings` 3/3; `import_boundaries` 2/2;
`admin_app_ceremony` 1/1; `revoke_invitation` 4/4; `ceremony_saga` 6/6; `ceremony_refusals` 10/10;
`ceremony_crash` 35/35 (155 s; load average had fallen to about 60). No screen of this slice has been seen on a
simulator: no simulator or device step ran. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): admin ceremonies scoped to their Space and admin key (row 624)

PR review round 1 (Codex, agy, security review). An admin ceremony now belongs to the Space and the admin key
that started it: the record id is `admin:<space>:<admin key>:<recipient>`, the record saves both, and the saga
lists and acts on only the scope the session holds now (no scope: nothing listed, every step `not_open`); the
desk's ceremonies are filtered the same way, so a demo role switch or another Space no longer shows, continues or
reuses another ceremony. `InvitationDesk.admittedInvitations` marks an invitation the judged Space admitted: before
this phone has the acceptance it shows "Already admitted" with only Cancel, its offer is refused, and Revoke is
refused even when its review no longer passes (a removal or a new thread after an admit signed before a crash).
`offer` refuses `invitation_not_found` for an invitation the held Space does not know. Cancel signs nothing: at
Is this them? an invitation already held (a crash, or another admin phone's live one) stays outstanding and
People lists it with Revoke and its confirmation; this reverses the earlier silent revoke. `scanAcceptance` takes
the screen's person and refuses another person's acceptance without touching their ceremony. Done says plainly
when the recipient is no longer a member. The Invite screen shows only to a key with `issue_invitation` and resets
its offer when the identity changes. The Person screen hides the name field for an empty or unknown key and
shows the saved (normalized) name after Save. The revoke-crash test now syncs and asserts exactly one revoke on
the relay. Run, one file at a time (the full suite is not run under this load): `tsc --noEmit` 0 errors;
`admin_scope` 6/6 (written first and red, see the next entry's correction); `invite_screen` 6/6; `people_tab` 6/6;
`invitation_desk` 1/1; `strings` 3/3; `import_boundaries` 2/2; `local_store` 12/12; `abilities` 2/2;
`navigation` 5/5; `admin_app_ceremony` 1/1; `revoke_invitation` 4/4; `demo_fence` 6/6; `loopback_demo` 3/3;
`ceremony_crash` 35/35 (about 10.5 min); after a rerun (the first attempt hit relay start and carrier connect timeouts under the load, and one `ceremony_saga` case expected a repeated offer after the admit, which the fix then kept) `ceremony_saga` 6/6, `ceremony_refusals` 10/10 and `app_session` 13/13. No screen of this slice has been seen on a simulator:
no simulator or device step ran in this run. Tier: Core.

### 2026-11-30 · docs(treehouse-mobile): row 624 verified at the branch tip, second simulator attempt (row 624)

Run at bc21ddc0d (after both review-fix commits), one file at a time: `MIX_ENV=test mix compile` exit 0; `tsc
--noEmit` 0 errors; `revoke_invitation`, `invite_screen`, `people_tab`, `admin_app_ceremony` and `loopback_demo`
20/20; `ceremony_saga` 6/6; `ceremony_refusals` 10/10; `app_session` 13/13; `ceremony_crash` 35/35 (about 4 min
50 s). The 290-test full run in the M2 exit record entry predates the review fixes. Simulator, second attempt:
`device_list` answered with both simulators booted and `device_open` on C6AA2B68 succeeded, but `agent-device
open … --relaunch --metro-port 8642` timed out ("Daemon request timed out"), its advised `snapshot` timed out
too, and `device_screenshot` and `device_close` answered "Could not communicate with device support", at a load
average of 700 to 900. Metro A was started with `EXPO_PUBLIC_TREEHOUSE_DEMO=0 --clear` and stopped by its pid.
The exit run stays not run; C6AA2B68 was booted with `simctl` for this run and holds the dev build. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): keys as base64url route parameters and a usable relay watch (row 624)

Keys travel to the Person and Invite routes as base64url (`src/ui/route_param.ts`): a standard base64 key's
`+`, `/` and `=` are not safe in a path segment or query, and no route had carried one before. `npm run
ceremony:relay -- <port> --join-request '<text>' --watch` now watches the join request's key when no key is
given (the app shows only a 10-character key check). 03 records the review fixes, including that Cancel at Is
this them? signs a revoke without a confirmation (a departure from the brief's "cancel unchanged"). Run: `tsc
--noEmit` 0 errors; `people_tab.test.mts` 6/6 with a new round-trip case over keys holding `+`, `/` and `=`;
smoke of the scaffolding in Node: `test/support/join_request.mts` printed a 173-character request, and
`ceremony:relay -- 4177 --join-request <it> --watch` printed "joiner realm m-… in the relay manifest", the
origin and "watch …: invitations 0, revokes 0, admits 0, grants 0; space revokes 0", then stopped by its pid
(relay child gone, port 4177 free). Simulator: not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): agy review fixes for the admin screens (row 624)

agy review (medium) of the row 624 commits, five findings: the saga now normalizes a petname as the
LocalStore does (trimmed, at most 40 code points) before saving it on the ceremony record, for `name()` and
`scanRequest`; the Invite name field fills once the record is read, so a resumed Create invitation no longer
erases a saved name; Revoke clears a stale paste refusal; the Person screen clears an old error on a later
save. Not fixed, recorded in Known gaps: unused invitations without a ceremony show a key check rather than a
petname (no read model exposes petnames for non-members). Run: `tsc --noEmit` 0 errors; the `name()` saga test
1/1 with a new 45-character case; `ceremony_refusals`, `strings`, `import_boundaries` 15/15. Simulator: not run.
Tier: Core.

### 2026-11-30 · docs(treehouse-mobile): M2.4 as built, doc fixes and the M2 exit record (row 624)

03 records M2.4 as built (`revokeInvitation`, `RevokeRefusal`, the saga additions, `routeConfig`, `openAdmin`).
04's Invite entry names the real gate (`abilities.replicas[<Space replica>].issue_invitation.allowed`). 06's
"As built" paragraph moves below the M2 table so rows M2.3 to M2.5 render again, and records the M2.4 cut and
that the M2 exit did not run on simulators. Baseline at `origin/claude/demo-stack` 6744c92bc: `tsc --noEmit` 0
errors; `npm run test:core` 270 tests, 258 pass, 10 fail, 2 cancelled, all in `ceremony_crash.test.mts`'s admin
matrix (60 s drive deadline under a load average of about 330); the brief's 270/270 was taken at 9837513e9.
This branch: `tsc --noEmit` 0 errors; full `npm run test:core` 290 tests, 271 pass, 17 fail, 2 cancelled, every
failure in `ceremony_crash.test.mts` under the same load (load average 300 to 800); run alone, before the review
fixes, that file passed 32/32, and after them its three new cases passed 4/4 with `--test-name-pattern`.
Release fence: `expo export --platform ios --clear` with the demo variables unset, exit 0; the bundle holds 0
matches each for `lattice-demo-wss`, `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, `demo-endpoints.json`, "anyone can
post as" and "Run Self-check", and 1 each for "Paste their join request", "Revoke invitation" and "Is this
them?". Simulator: not run. `device_open` on C6AA2B68 timed out booting ("CoreSimulatorService may need
restarting"); after a device refresh both C6AA2B68 and 0CD290A4 answered "Could not communicate with device
support". The app was installed on C6AA2B68 with `simctl` and Metro A started, then stopped by its pid. No
screenshot or relay output exists for this run, and the M2.1 and M2.2 simulator evidence still predates review
rounds 1 and 2. Lint: not configured, not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): review fixes for the admin screens (row 624)

Codex review (Sol 6.1 high) of the row 624 commits, seven findings, all fixed: Revoke is refused `not_open`
when an admit is already held for the invitation (a crash before `admission_saved`); Cancel at Is this them?
revokes an invitation signed before `invitation_saved` was saved, so it never leaves one usable; the Admit
panel offers Paste after a refusal so a damaged acceptance can be replaced; the Invite screen retries an offer
that could not be handed out; Create invitation stops when the name could not be saved, and `name()` saves the
petname before the record; Person Clear empties the field; the loopback absent-key case keeps the admitted realm
so only the key differs. Run: `tsc --noEmit` 0 errors; `invite_screen.test.mts` 6/6; the two new crash cases and
the revoke crash case 4/4 (`--test-name-pattern`; a first attempt under load average about 300 failed both and
the rerun passed); `loopback_demo`, `revoke_invitation`, `admin_app_ceremony` 8/8. The agy review did not run
(the CLI took `--mode` as the prompt). Simulator: not run. Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): Person screen with the name you gave (row 624)

Adds `src/app/person/[pubkey].tsx`, pushed from a People row: the key check to compare aloud, Admin and
Moderator, Started this group, and a "Name you gave" field (Save calls `setPetname`, Clear sets it to null;
hidden for this phone's own key). No member actions (M2.5). Run: `tsc --noEmit` 0 errors, `strings.test.mts`
passes. Simulator: not run in this commit. Tier: Core (typecheck only for the screen).

### 2026-11-30 · feat(treehouse-mobile): People tab with invitations in progress and revoke (row 624)

Replaces the People placeholder with a pure `peopleScreen()` (`src/ui/people_view.ts`) over Roster,
InvitationDesk, Abilities and the admin ceremonies: rows (You, petname or key check; Admin and Moderator pills;
Started this group; Removing…), Invite and Invitations in progress (step label, Resume, Revoke) only when
`issue_invitation` is allowed on the Space (the demo roles share one LocalStore, so another role's records stay
hidden), and invitations not yet used that have no ceremony on this phone (deduped by id, revoked ones hidden,
Revoke only with `revoke_invitation`). "Just you so far." plus Invite when alone. Invite pushes `/invite`, Resume
`/invite?recipient=`, Revoke confirms first; a row opens the Person screen. Run: `people_tab.test.mts` 5/5 over a
`buildGroup` projection, `tsc --noEmit` 0 errors. Simulator: not run in this commit. Tier: Core.

### 2026-11-30 · test(treehouse-mobile): local relay script for the M2 exit run (row 624)

Demo scaffolding under `test/support` only. `startLoopbackDemo({admit, observer})` adds keys to the relay
manifest (fixed at start, G-1) and, with `observer`, admits an observer and exposes `observe(recipient)`
(ceremony_harness `observeRelay`, judged by `observeTreehouse` over its own pull). `npm run ceremony:relay --
<port> --join-request '<text>' --watch <key>` admits the request's key with its default realm and prints, when
they change, the honored invitation, revoke, admit and grant counts for the watched key and the Space's revoke
count, then each of its posts. `test/support/join_request.mts` prints a join request for a throwaway key (the
revoke beat). No seed is printed. Run: `loopback_demo.test.mts` 3/3 (an admitted request key dials with its
default realm, an absent key is refused), `admin_app_ceremony.test.mts` 1/1 (the Core twin of the exit run: the
saga built from an AppSession's `routeConfig` as the loopback founder, a joiner saga verifies, is admitted and
posts; the observer counts 1 invitation, 1 admit, 1 grant and the post), `tsc --noEmit` 0 errors. Simulator: not
run in this commit. Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): the admin's Invite screens over the admin saga (row 624)

Adds the Invite route (`src/app/invite.tsx`, optional `?recipient=` to resume) over a pure `inviteScreen()`
(`src/ui/invite_view.ts`): Paste their join request; Is this them? (the key check to compare aloud and the name
you give, Create invitation or Cancel; `thread_scope_exceeds_routes` shows here); Putting the invitation on the
relay (Sync now, and a line when the link is not live); Show the offer (Share, Copy, Next, then Paste their
acceptance); Admit (name, level Member); Done (Saved on this phone, then On relay). Once an invitation exists
Revoke invitation replaces Cancel, with one confirmation; a revoked invitation shows only Cancel. The screen
syncs before Create invitation and polls the relay waits every 2 s, skipping a tick while a step runs. An
acceptance from another person says so and the screen stays. `Connected.openAdmin` builds the saga over the app
session's LocalStore and `routeConfig`; the provider rebuilds `admin` whenever the app session changes. Run:
`tsc --noEmit` 0 errors; `invite_screen.test.mts` 6/6; `strings`, `import_boundaries`, `demo_fence`,
`group_tab`, `navigation`, `invitation_desk`, `onboarding` pass. Simulator: not run in this commit (see the M2
exit record entry). Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): revoke an invitation and close the admin saga's gaps (row 624)

Adds `TreehouseSession.revokeInvitation(id)` (`src/session/commands/revoke_invitation.ts`, refused early as
`already_revoked` from the judged Space, `no_space` with no Space held; `RevokeRefusal` and its copy). The admin
saga now runs its steps one at a time (a 2 s poll and a tap never interleave, and a save never writes back a
record that Cancel or Revoke deleted), caches its view for `useSyncExternalStore`, and adds `busy`,
`invitationRevoked` (from `ReadModels.invitations`), `name(recipient, petname)` (saved on the record at any step
and as the petname; a rescan with a new name saves it too), `revoke(recipient)` (signs the revoke first, durable
in the outbox, then deletes the record; refused `not_open` once the admit is saved) and `close()`. `scanRequest`
and `scanAcceptance` keep a refusal under the recipient once the text decoded. `offer` and `waitOnRelay` refuse
`revoked` for a revoked invitation. `AppSession.routeConfig` is the realm and routes the link was configured
with. `pubkeyFingerprint` moved to pure `src/ui/key_check.ts` (custody re-exports it). The harness tags a record
deletion `deleted` and counts honored revokes. Run: `tsc --noEmit` 0 errors; `revoke_invitation.test.mts` 4/4,
`ceremony_saga.test.mts` + `ceremony_refusals.test.mts` 16/16, `app_session.test.mts` 13/13 over the local
relay; the crash file's new revoke case is recorded in the M2 exit record entry. Red: the new
tests fail on the base (no `revokeInvitation`, `name`, `routeConfig`). Simulator: not run. Tier: Core.

### 2026-11-30 · test(treehouse-mobile): re-enrollment after a removal reaches Open and a counted post (row 624)

Extends the round 2 re-enrollment case past the invitation review: after the second admission,
`checkAdmitted` (now decided by the session's phase) is true again, Open (`finish`) succeeds with phase
`member`, and the joiner's post reaches the relay and is counted by `observeTreehouse` over an independent
pull, with two honored admits for the key. A red run with only the admin's fresh-record branch reverted
failed at "a new invitation, not the finished one". Run: `ceremony_refusals.test.mts` 10/10 over the local
relay, `tsc --noEmit` 0 errors. Simulator: not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): exclusive key creation, ceremony session reconcile at watch start, rescan and re-enrollment (row 624)

Review round 2 (row 624). Key creation is exclusive per key store, so overlapping Create key taps leave one
key and the second refuses `key_exists` (before, both could read "none" and the second overwrote a key whose
join request was already shown). `watchCeremonySession` (src/native/lifecycle.ts) replaces the provider's
inline watcher and also reconciles the ceremony session already open when watching starts (resume opens it
during connect, so a launch or background during connect left its sockets live). The admin's rescan saves a
realm correction only at `request_scanned` and refuses a different realm (`not_open`) once the offer exists,
so the returned realm is the offer's; a rescan at `admission_on_relay` starts a fresh record, so a removed
member gets a new invitation instead of the finished one. A removal after admission (`member_removed`) now
offers Paste for a replacement offer at `acceptance_shown` and `admitted`; the old invitation id is refused.
The stale Known gaps row on the joining session's lifecycle is replaced (Core only; call site typechecked);
a removal after `ready` stays a follow-up. Run: `keychain_custody.test.mts` 5/5, `joiner_guards.test.mts`
4/4, `lifecycle.test.mts` 9/9, `ceremony_refusals.test.mts` 10/10 over the local relay (each new case failed
on the previous code; the re-enrollment case admits the removed key again and sees "You're in"); full Core
suite 270/270 and `tsc --noEmit` 0 errors on the same tree. Simulator: not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): keep Open after a failed save and check removal on resume (row 624)

Follow-on to the review round 1 joiner fix: at `admitted` the join screen hides Open only for a lost
admission (`member_removed`, `identity_mismatch`, `history_invalid`); a `storage_failed` or `relay_refused`
keeps Open with its reason shown. The removal relay case now also relaunches once the removal is held and
sees `member_removed` straight after resume, with no "You're in". The M2.2 status row lists the round's
tests. Run: `onboarding.test.mts` 3/3, the removal case over the local relay 1/1, full Core suite 264/264,
`tsc --noEmit` 0 errors. Simulator: not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): lifecycle stops the join ceremony's session before Open (row 624)

Review round 1 (row 624). Background and foreground reached only the installed app session, so the session
a join ceremony opens on Confirm (installed only at Open) kept its feed and sockets while the person left
the app to share the acceptance. `openSessionTarget` (src/native/lifecycle.ts) targets the installed app
session, else the ceremony's; the provider binds it and calls `reconcile()` when the ceremony opens a
session, as install() does. A backgrounded session's `syncNow` dials nothing, so the 5 s admission check
does not reopen it. Run: new lifecycle case (ceremony session backgrounded, reconciled, then the installed
session takes over) in `lifecycle.test.mts` 8/8; full Core suite 264/264 on the same tree; `tsc --noEmit`
0 errors. Simulator: not run. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): joiner ceremony keeps another key's Group, recovers key Retry, replacement offers and current membership (row 624)

Review round 1 (row 624), joiner saga and launch. A joiner record at `routes_saved` or later (or a saved
Group) is bound to its key: with no key or another key, launch goes to the new `key_mismatch` problem card
(Retry; 04's `key_missing` line, or the identity-mismatch line), every saga write refuses
`identity_mismatch`, and `createKey` refuses before writing a key, so neither onboarding nor `/join` can
overwrite that ceremony. `createKey` Retry after a failed key read-back loads the written key (returns
`key_exists`, which the Trust card treats as created) instead of leaving Join at `no_key`. After the
acceptance, Paste appears when the saved invitation is `revoked` or `stale_scope`, a replacement offer is
reviewed only then, and confirming it drops the old acceptance. At `admitted`, checkAdmitted, Open (finish)
and resume check current membership; a removal refuses `member_removed` and the screen shows no "You're
in". Not fixed: an unverified Group from a wrong offer still blocks another Group's offer (Known gaps,
follow-up). 03's as-built notes updated. Run: new `joiner_guards.test.mts` 4/4 and two new
`ceremony_refusals` cases over the local relay (all five failed on the previous code); launch stage and join
screen cases in `onboarding.test.mts`; `ceremony_crash` and `ceremony_saga` over the local relay 36/36;
full Core suite 264/264; `tsc --noEmit` 0 errors. Simulator: not run (the problem card and the new join
actions are typechecked only). Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): enrollment judges against frames held after signing and counts only honored admits (row 624)

Review round 1 (row 624), enrollment commands. `issueInvitation` and `admitAndGrant` now judge every frame
they authored against the frames held after custody signed, before any is saved (the pipeline's step 3): an
admin transfer merged while signing makes the candidate `stale_holder`, refused as `quarantined` with
nothing queued. `admissionFacts` counts only honored `admit_member` ops (a stranger's quarantined admit is
never the admission), treats a pulled frame (not in the outbox) as on the relay as `thread_timeline` does,
and takes the saved invitation id, so the admin saga waits on the invitation it saved; reuse and the facts
share one choice (admitted, else latest). Reusing an invitation whose scoped Thread is not held refuses
`thread_not_available`. The ceremony test's reuse assertion now requires `ok && reused`. Run: new
`enrollment_commands.test.mts` 6/6 (6/6 failed on the previous code); `ceremony_saga` and
`ceremony_refusals` over the local relay 11/11; `tsc --noEmit` 0 errors. Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): keep the demo path's first render and pill as before M2.1 (row 624)

Found in review: with the demo, the provider's stage started null, so `/` rendered nothing until connect
finished, and the pill said "not in a group yet" whenever the session was null, including while a demo
connect ran. Now the demo starts at the group stage and the pill says "Connecting" while loading, "not in a
group yet" only after a connect left no session. Simulator: a dev build with the demo on (no flag) against
the loopback demo server (`test/support/loopback_demo_server.mts`, port 4177) opened at the Threads tab,
Live, as the demo founder; Group tab showed the loopback relay addresses
(`docs/treehouse-mobile/evidence/m2_1_demo_path_threads.png`). Metro and the loopback server were stopped by
their own pids. PROGRESS corrections: the M1a.6 release-export recheck after the fence change, the M0.3 row,
the key-unavailable card's tier (typechecked only), and Next up. Run: `tsc --noEmit` 0 errors; Core suite
252/252. Tier: Simulator (demo path launch), Core.

### 2026-11-30 · docs(treehouse-mobile): as-built notes for M2.1 and M2.2 in 03, 06 and 07 (row 624)

03 gains "As built at M2.1 and M2.2": the ceremony lives in `src/session/ceremony/`, `Handoff` is text only,
`KeyCustody` still holds one key, LocalStore holds ceremony records and the saved Group,
`ReadModels.invitations`, the three added refusals and the resume rules. 07's M2 outline names
`src/session/ceremony/` and the explicit key creation; 06 records what M2.1 and M2.2 covered. Docs only; no
test reads them. Tier: none (docs).

### 2026-11-30 · feat(treehouse-mobile): M2.1 simulator run of onboarding and the join ceremony (row 624)

Simulator, iPhone 17 Pro, iOS 26.5, the existing dev build (built from the main checkout; no native module
was added), Metro from this worktree on port 8642 with `EXPO_PUBLIC_TREEHOUSE_DEMO=0` and `--clear`, every
step through the T3 device tools (`agent-device`):
1. The app opened at Welcome (no device key), then the Trust card (hosting sentence and three points), Create
   key, Choose (Start a group explained), Join: the join request (173 characters) on screen; Copy.
2. `npm run ceremony:admin` read the request, started the local relay with that key and realm
   `m-05f31e93d4a1` in its manifest, and printed the offer (1,177 characters) once the invitation was on the
   relay. The offer went to the simulator clipboard (`agent-device clipboard write`); Paste raised iOS's paste
   permission alert ("Allow Paste" pressed).
3. Review (group check, relay address, one thread, hosting sentence), Confirm, Checking, then Show your
   acceptance: the phone pulled the Space over ws loopback and verified the invitation.
4. The app was relaunched at Show your acceptance (`open --relaunch`) and resumed there with the same text.
   Copy, then the acceptance went to the CLI; it admitted (admit and one grant) and saw them on the relay.
5. Within the 5 s check the phone showed "You're in"; Open went to the Threads tab (Canopy, Live). A post in
   General showed "On relay", and the CLI printed it from its observer pull: "post seen on relay (observer
   pull, judged by observeTreehouse): First post from the simulator after joining".
6. A relaunch after joining opened straight to the Threads tab with the post.
Fix found on the device: the pill row said "This phone is not in a group yet" on a joined phone, because
`SessionBanner` keyed it on the demo; it now follows the session (seen as "Live" after the fix, hot reload).
Durable screenshots: `docs/treehouse-mobile/evidence/m2_1_welcome.png`, `m2_1_trust_card.png`,
`m2_1_choose.png`, `m2_2_review_offer.png`, `m2_2_show_acceptance.png`, `m2_2_relaunched_at_acceptance.png`,
`m2_2_youre_in.png`, `m2_2_post_on_relay.png`, `m2_2_relaunch_after_join.png`.
Not run: a fresh install (reinstall refused, Known gaps), the Keychain key-creation failure and the
key-unavailable card (Core only), VoiceOver, dark mode and large text for the new screens. The CLI and Metro
were stopped by their own pids; the CLI stopped its relay. Tier: Simulator (joiner screens), Core (sagas).

### 2026-11-30 · feat(treehouse-mobile): onboarding, the join ceremony screens and the admin CLI (row 624)

M2.1 joiner side, Core:
- Composition: `DEMO_ENABLED = process.env.EXPO_PUBLIC_TREEHOUSE_DEMO !== "0" && (__DEV__ ||
  process.env.EXPO_PUBLIC_TREEHOUSE_DEMO === "1")`, so a dev build can run without the demo for the
  simulator gate (`demo_fence.test.mts` pins the new expression). Without the demo, connect reads the key
  without creating one (`keychainCustody`; the silent `loadOrCreateDeviceIdentity` at launch is gone from the
  release path), resumes the joiner ceremony and routes by launch stage: no key (Welcome), a key only
  (Choose), a ceremony in progress (the join screen at its saved step), a saved Group (the tabs), or a key
  store that does not answer (the problem card with Retry).
- `SessionProvider`: `stage`, `joiner`, `retry()`, `keyCreated()` and `finishJoin()`, which installs the one
  session the ceremony opened as the app session (lifecycle binds to it). A reconnect closes a joiner's
  session that was never installed.
- Routes: `onboarding/welcome`, `onboarding/trust` (hosting sentence, three points, Create key, the failure
  line and Retry), `onboarding/choose` (Join a group; Start a group explained: a relay operator sets up groups,
  G-2), `join` (one screen over the saved step: Share and Copy out, Paste in, Review with the hosting
  sentence, Checking, Show acceptance, Waiting with Sync now and a 5 s check, You're in with Open),
  `problem` (key unavailable, Retry). `index` redirects by stage.
- Pure helpers `src/ui/onboarding_view.ts` and `src/ui/join_view.ts`; `src/ui/handoff.ts` (React Native
  Share, expo-clipboard; no new native module); the session's `Handoff` port type (text only; QR is M2.3).
  `SavedGroup` is not re-exported from `ports.ts`: that would make every signing module reach src/local,
  which `local_store.test.mts` forbids.
- `openSavedGroup` in `src/native/app_session.ts`: the saved Group's routes, its realm, the device key.
- `test/support/ceremony_admin.mts` (`npm run ceremony:admin`): a Node admin that reads the join request,
  starts the local relay with that key and its default realm in the manifest, prints the offer once the
  invitation is on the relay, reads the acceptance, admits, and prints each joiner post seen in the relay log
  (observer pull, judged by `observeTreehouse`). Demo scaffolding for the gate, stops its own relay.

Run: `tsc --noEmit` 0 errors; full Core suite 252/252 (2 min 56 s); `onboarding.test.mts` 3/3. The CLI ran
headless against a Node joiner (the joiner saga over the same harness): offer 1,177 characters, admitted,
post seen on the relay. Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): joiner and admin ceremony sagas with crash and resume tests (row 624)

M2.2 Core. `src/session/ceremony/` (03 puts the ceremony inside the session; 07's `src/ceremony/` is
superseded, and `import_boundaries.test.mts` already polices `src/session/**`):
- `types.ts`: `JoinerStep`, `AdminStep`, ids (`joiner`, `admin:<recipient key>`).
- `joiner_saga.ts`: `createJoinerCeremony({custody, local, openGroup, now})` with `createKey`, `joinRequest`,
  `reviewOffer` (memory only), `confirmOffer` (ceremony record first, then the saved Group, then the one
  session over it), `verify` (sync, `relay_refused` when the relay refuses this key, then lattice-client's
  review with the offer's threads), `acceptance` (signed through the session; the text is saved),
  `checkAdmitted` (admitted in the Space and an honored post grant in every scoped Thread), `finish`,
  `cancel`. Resume uses only durable facts (03's rules); `offer_reviewed` is memory only.
- `admin_saga.ts`: `createAdminCeremony({session, local, routes})`, one record per recipient key:
  `scanRequest` (recipient, petname and realm saved before any signature; realm defaults to
  `defaultJoinerRealm`), `createInvitation` (the reuse rule, so a crash after the invitation was appended never
  mints a second), `waitOnRelay`, `offer` (only once the relay acknowledged the invitation), `scanAcceptance`
  (saved before admit signs), `admit` (retry-safe; ids found from held frames), `waitAdmissionOnRelay`,
  `cancel` (returns `revokeOffered` for M2.4).
- `test/support/ceremony_harness.ts`: a fault plan over the memory key store, LocalStore disk and replica disk
  (trips before or after the durable save of a named step, then every later write throws), a pool of 40
  joiner identities seeded per process and admitted in one relay manifest per test file, fresh admin disks
  per case, a driver that advances both sides from their saved steps, and an observer that pulls the relay
  log over its own connection and judges it with lattice-client's `observeTreehouse`.

Run against the local BEAM relay (real sockets):
- `ceremony_saga.test.mts` 5/5 (about 7 s). Measured artifact lengths: join request 173, offer 1,163 (one
  Thread, loopback routes), acceptance 524 characters (logged as lengths only).
- `ceremony_crash.test.mts` 31/31 (14 joiner cases, the `offer_reviewed` case, 14 admin cases; about 2 min 20 s).
  Every case ends with one seed, the slot's key, the joiner a member with its post on the relay, and the
  relay log holding at most one honored invitation, exactly one admit and exactly one grant for the joiner.
- `ceremony_refusals.test.mts` 6/6: `wrong_recipient`, `revoked`, `stale_scope`, `relay_refused`,
  `invalid_acceptance` (nothing signed, op counts unchanged), `wrong_product` at every paste. The reasons
  are lattice-client's review and admit reasons; none of these is Sim-referenced (the Sim enrollment vectors
  carry no refusal reasons and their replica names fail the mobile route validators).
Thread before Space: shell-kit's feed pulls the anchor (Space) route first whenever no Space is held
(`feed.ts`), so the order cannot be inverted from the app; no separate test was added for it.
Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): enrollment commands, ceremony refusals and the InvitationDesk (row 624)

- `src/session/commands/enrollment.ts`: `issueInvitation` (the Tauri reuse rule first: an honored,
  unrevoked invitation for the same recipient with a current scope is reused, so nothing is signed again),
  `admitAndGrant` (retry-safe through lattice-client; a bounded `#authority:` Thread whose grant is not
  already complete refuses `thread_key_unavailable`, since mobile custody holds no Thread root key),
  `reviewInvitation` and `signAcceptance` (joiner), and `admissionFacts` (admin: invitation, admit and grant
  ids and whether the relay acknowledged them, found again from held frames on resume). All authoring goes
  through lattice-client's helpers and `appendAuthored`, then a nudge; no LocalStore is reachable from it.
- `outcomes.ts`: the closed `CeremonyRefusal` union (03's reasons, the artifact errors, plus
  `invalid_route`, `invalid_local_realm` and `thread_not_available` from the shell's validators and the
  scope check); an unknown thrown string becomes `quarantined`.
- The session wires the commands through `signed()` (now generic over the value type) and adds
  `ReadModels.invitations` (`projectInvitationDesk`: ceremonies in progress by step, outstanding
  invitations with their revoked flag). LocalStore ceremony changes recompute it.
- `strings.ts`: one line per `CeremonyRefusal` (`ceremonyRefusalCopy`, an exhaustive Record), the
  onboarding and join copy, and `NO_GROUP_YET` no longer says joining comes later. 04's trust-card point
  "there is no account" is said without the word "account" (01 never uses it): the card reuses the Safety
  card's lost-phone line.
- `LocalStore`: the memory backend is exported as `memoryLocalBackend` so the ceremony harness can wrap it.

Run: `tsc --noEmit` 0 errors; full Core suite 207/207 (before the backend export); `invitation_desk.test.mts`
1/1, `strings.test.mts` passes with the new copy; `local_store` and `local_commands` rerun after the backend
export, pass. Tier: Core.

### 2026-11-30 · feat(treehouse-mobile): ceremony and group records, offer routes and explicit key custody (row 624)

Row 624 (M2.1 and M2.2), first commit, stacked on `claude/treehouse-mobile-m1`:
- `LocalStore` gains ceremony records and the saved Group (`ceremonies()`, `ceremony(id)`,
  `saveCeremony`, `group()`, `saveGroup`; kinds `ceremony` and `group`). The SQLite adapter adds the
  `ceremony` and `group_config` tables with `CREATE TABLE IF NOT EXISTS`; `schema_version` stays "1"
  because the change only adds tables.
- `src/session/ceremony/offer_routes.ts`: the app's copy of the Tauri shell's `routesForOffer` and
  `offerRoute` over the session's own route validators (now one shared module,
  `src/session/route_validators.ts`), plus `defaultJoinerRealm` ("m-" and 12 hex characters of the key's
  SHA-256, for the relay operator only). A malformed route refuses `invalid_route`; a set that does not
  match the scope refuses `route_replica_mismatch`.
- `src/native/keychain_custody.ts`: `keychainCustody` (explicit `create()` only on a positive "none", write
  then read back, never overwrite, any failure unavailable; injectable random for tests) and
  `loadDeviceIdentity` (load without creating).
- Typecheck repair: the base tip did not typecheck, because shell-kit's `RouteConnection` gained `full`
  (row 257) without copy in `strings.ts`; the Relay card now says "Paused: this phone could not hold more.
  Sync now to try again".

Run: `tsc --noEmit` 0 errors; `offer_routes.test.mts` 4/4, `keychain_custody.test.mts` 5/5,
`local_store.test.mts` with the new round-trip test, `custody.test.mts` and `local_commands.test.mts` pass.
Tier: Core.

### 2026-11-30 · fix(treehouse-mobile): name the shell kit's "full" route state

The merge of the PR #238 branch brought in the shell kit's new route state `full` (the local store
could not hold the last merge; paused until a manual sync). The strings table had no entry, so the
hosted `Treehouse mobile core` job failed at typecheck (run 46428700463), after `npm ci` had passed
for the first time. Added the line. Ran: `tsc --noEmit` in `clients/treehouse-mobile`, result below
in the commit's gate. Not run: the Core suite, the simulator. Tier: Core (typecheck only).

### 2026-11-30 · docs(treehouse-mobile): downgrade the M1 exit record after an independent check

An independent check of the M1 exit evidence found claims without evidence. Corrections:
- Status: the exit check is "done, Sim comparison open", not "passed". 06's exit criterion asks for
  results equal to Sim and no Sim comparison ran.
- Independence: the phone's own projection (`src/session/projections/replica_view.ts`,
  `src/session/verify_held.ts`) calls the same lattice-client `observeTreehouse` as the observer and the
  browser starter, so the judge, order and winning text are shared three ways and were not checked
  independently. What the observer checks independently is the app's sync, store, outbox and timeline
  wrapper (the phone held and rendered the relay's frame set). The script header now says so.
- `m1_exit_06_phone_resumed_group.png` was a black frame with a spinner and is removed. No file shows
  "Nothing waiting to send" after resume; beat 5 now cites what 08 shows (Live, `m1x-3` On relay,
  `m1x-4` "Arrived later") and observer block 04.
- Space audit: `m1_exit_11` shows only the tail of the Space card. Re-taken on the same, still-Live app
  session at 13:21Z through the device tools (scroll only, no relaunch, no write):
  `m1_exit_12_phone_audit_space.png` shows Space 5 ops, frontier `4-rg1h6FN07C…`, relay generation 5,
  Matches relay Yes, every entry counts. The observer re-run at 13:18:30Z (by the checker) matched the
  final block, so the relay had not moved.
- The observer "signs nothing" is corrected to "authors no ops; signs only the connection handshake".
- Not evidenced by any file and not re-verified: that the browser dialled the public relay (its banner
  reads "Plaintext Loopback Relay"; inferred from matching id prefixes and generations), "no manual
  sync" in beats 2 and 3 (operator's account), the order of the phone's paused screenshot against the
  browser's `m1x-4`, the simulator model and iOS version, Metro flags, agent-device-only driving, and
  the earlier typecheck, `test:core` 198/198 and pid-based shutdowns. The frontier "last op" is inferred;
  the observer prints no frontier.
- The two earlier entries below carry inline corrections for the "ids agree" and "independent part"
  wording.

Tier: Simulator (one screenshot). Nothing else re-run. Checks: progress check ok; the observer
script change is comment-only, so typecheck and `test:core` were not re-run.

### 2026-11-30 · docs(treehouse-mobile): correct the M1 exit record (ids, op count, phone audit)

Corrects the previous entry, which said ids matched both screens: the phone's thread screen shows no
ids, so the phone's posts were matched by unique marker text, and the browser's by 10-character id
prefixes. Added an id-level phone check run afterwards on the same app session (Metro already stopped):
Group > Verify & audit showed the Thread at 10 signed ops with frontier `BoUXAA9hs9uJ…`, which is the
observer's `author_tombstone` op, Relay generation 10, Matches relay Yes, every entry counts; Space 5
ops, Matches relay Yes (`m1_exit_11_phone_audit.png`; corrected later: that file shows only the Thread
and the tail of the Space card, the Space numbers are in `m1_exit_12_phone_audit_space.png`). The browser's final page text is now kept as
`m1_exit_10_browser_snapshot.yml`. The public Thread gained six ops (four posts, one edit, one
tombstone), not five posts. `m1_exit_09` was never written (that screenshot failed silently). The phone
says 2 members and the starter 1, because the starter leaves out the admin. Snapshot "Works today" now
names the public-relay run. Simulator tier; nothing else re-run. Checks: progress check ok.

### 2026-11-30 · test(treehouse-mobile): M1 exit check against the public demo relay with the browser starter

Ran the M1 exit check (06, M1b Exit) with the operator's go-ahead to write to the public demo relay.
Added `test/support/m1_exit_observe.mts`, a read-only observer that pulls the relay's Space and Thread
frames as a demo identity and materializes them with lattice-client's `observeTreehouse` (no app code);
it prints live posts in order with full ids, authors and text, honored edits and tombstones, every op
not counted and each role's post, edit and tombstone capability.

Setup: iPhone 17 Pro simulator, iOS 26.5, existing dev build; Metro `expo start --dev-client --clear`
without `CI` and with `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` unset (unset is the public relay;
`demoOrigin()` refuses a non-loopback value, so the task's "set it to the public origin" was not
possible and not needed). The Group tab showed `wss://lattice-demo-wss.fly.dev`, both routes
Connected, Pause sync off, nothing waiting. Phone as demo-founder. Browser: this branch's
`clients/lattice-browser-starter` under Vite on 127.0.0.1:5180 with `DEMO_ECOSYSTEM_DIR` holding a copy
of the relay's own `/demo-endpoints.json` and `/demo-seed/neighbor`, opened at `?role=neighbor`
through Playwright; it dialled the public `wss://` routes directly. The relay was not deployed,
restarted or changed. Starting state (observer): Space 5 ops, Thread 4 ops, one post, 0 not counted.

Run, all through agent-device and Playwright: phone posted `m1x-1`, browser showed it with no action;
browser posted `m1x-2`, phone showed it with no manual sync; phone Pause sync on, phone posted `m1x-3`
("Saved on this phone"), browser posted `m1x-4`; the observer during the pause had `m1x-4` and not
`m1x-3`, and the phone did not show `m1x-4`; Pause sync off: phone "Nothing waiting to send" (corrected: no file shows this; 06 was blank), `m1x-3`
On relay, `m1x-4` above it with "Arrived later" under "1 unread"; browser listed `m1x-4` then `m1x-3`.
Phone edited `m1x-3` (shown "edited") and deleted `m1x-1` (placeholder); the browser showed the edited
text and dropped `m1x-1`. Final observer: Thread 10 ops, live posts Welcome, `m1x-2`, `m1x-4`,
`m1x-3` (edited), honored `author_edit` and `author_tombstone`, 0 not counted. Order, authors, text,
edit and delete agree across observer, phone and browser (corrected: ids match the browser's prefixes
only; the phone shows no ids).

Result: PASS at Simulator tier (corrected later: done with the Sim comparison open, see the newer entry). Evidence: `docs/treehouse-mobile/evidence/m1_exit_comparison.txt`
(the five observer outputs and the three-way table) and `m1_exit_01` to `m1_exit_10` screenshots (06 since removed as blank) of
both sides. Limits, plainly: the reference is lattice-client's `observeTreehouse`, not `Lattice.Sim`
(the Core suite checks that library against Sim vectors; no BEAM run here), and the browser renders with
the same library, so the independent part is the phone against the observer (corrected: the phone's
projection uses that library too, so only its sync, store, outbox and timeline wrapper are independent); the offline period was
Pause sync, not a network cut, and the browser stayed online; no edit or delete was made in the
browser, because the starter never shows Edit (its gate compares a public key with a realm); the
`DEMO_WSS_WRITE=1` smoke branch was not run; one agent-device snapshot failed with "Runner did not accept
connection (xcodebuild exited early)" and the retry succeeded. Node needed
`--network-family-autoselection-attempt-timeout=5000` to reach Fly on the loaded machine (noted in the
script). Vite and Metro were stopped by their own pids.

Checks: `npm run typecheck` exit 0 (includes the new script); `npm run test:core` 198/198;
`scripts/check_treehouse_mobile_progress.sh` ok. Lint not configured, not run. Physical: not run.

### 2026-11-30 · fix(treehouse-mobile): pin react-dom to Expo SDK 58's 19.3.0 so plain npm ci resolves

The first hosted run of the M1a.8 job (run 45828628753, job "Treehouse mobile core") passed the BEAM
build and failed at `npm --prefix clients/treehouse-mobile ci`: ERESOLVE, react-dom 19.3.1 (in the lock
only as a peer of expo-router's Radix tabs and `@expo/router-server`) wanted react ^19.3.1, and the app
pins react 19.3.0.

- Cause: `react-dom` was not a direct dependency, so npm resolved the peer to the newest 19.x.
  Expo SDK 58's `bundledNativeModules.json` names react 19.3.0 and react-dom 19.3.0, so react stays
  and react-dom is pinned. `package.json` adds `"react-dom": "19.3.0"`; `npm install
  --package-lock-only` (Node 22.15.1, npm 10.9.2, no legacy flags) changed only the react-dom entry
  (19.3.1 to 19.3.0, no longer `peer`) and the root dependency list (react-dom added, the hand-edited
  `expo-file-system` order restored). No other package moved.
- Run locally (macOS, Node 22.15.1), in the job's order: fresh `npm ci` in lattice-client, lattice-shell-kit
  and treehouse-mobile: exit 0 each (mobile added 518 packages); `npm ls` exit 0 (react 19.3.0, react-dom
  19.3.0, scheduler 0.28.0); lattice-client build exit 0; `npm run typecheck` exit 0; `MIX_ENV=test mix
  compile` exit 0; `npm run test:core` 198/198 pass; `scripts/check_treehouse_mobile_progress.sh` ok on the
  staged change and on the PR range.
- `npm run test:smoke` rerun read-only for the first time since its M1a.7 rewrite (`DEMO_WSS_WRITE`
  unset): PASS against `https://lattice-demo-wss.fly.dev`. Space "Canopy Demo Space" (2 members),
  "#General" (1 post); the post written with the link stopped survived a relaunch as saved and was not
  relayed. No script change was needed. The write branch was not run.
- `npx expo install --check` now flags only patch drift (expo ~58.1.0, expo-file-system ~58.0.15,
  expo-router ~58.0.33); left alone, recorded under Known gaps.
- Not changed: the same run's "Verify flagship artifact" failure is the `ubuntu-latest` runner moving
  to Ubuntu 26.04, where the locked Playwright refuses to install chromium. main fixes it by pinning
  that job to `ubuntu-24.04` (`4b7765102`, row 398); this branch picks it up when the stack takes main.
  `flagship.yml` is not edited here.
- Not run: the hosted rerun at this commit (a commit cannot record its own run), simulator, device.
  Tier: Core.

### 2026-11-25 · fix(treehouse-mobile): close M1 review findings (custody fallback, recovery, audit) and correct the record

Closing round on the final M1 source (`af29e3a09`). Two independent reviews ran on that source:
Codex (`gpt-6.2-sol`, reasoning high) and Antigravity Neon (medium), 12 findings each. Every finding
was checked against the code before any change; each accepted one got a failing Core test first.

- **Accepted and fixed (Core tier unless the simulator line below says otherwise).**
  - Custody (both, blocker): `ExpoSecureStoreKeyStore` turned every expo-secure-store error into an
    in-memory lookup, so a locked Keychain at launch could make a replacement key, overwrite the real
    one and call it Keychain-backed. Now there is no fallback (an injectable module loader for tests);
    `loadOrCreateDeviceIdentity` returns an outcome: a failed read, a stored value that is not a seed
    (left untouched), a failed write or a write that does not read back are `key_unavailable`; a key
    is created only when the store answers null. SDK 58 docs fetched (getItemAsync "rejects if an
    error occurs"); the installed iOS module returns null only on errSecItemNotFound. The release
    path shows 04's `key_unavailable` line instead of a native error. Dev builds use demo keys, so
    this path is Core only.
  - Re-sync pointer (Codex): the fresh store now opens first, by epoch, and the pointer is saved only
    after it opened with verified history; otherwise the fresh session closes and the old one stays.
  - Malformed row (Codex): one unparsable JSON row now drops only its replica; intact replicas are
    published for reading, open still rejects (history_invalid, `malformed_frame_json`), no writes.
    Export from the problem card offers the intact Group.
  - Removed phase (Codex): a removed key gets the removal line instead of the composer even with a
    Thread grant still live, every ability is refused (so the sheet's Edit, Delete, Remove and Thread
    info's Archive are hidden), and signed commands are refused `no_capability` before signing.
  - Pre-judge (Codex): the pipeline judges the frames held after signing; a revoke merged during
    signing now refuses the post (`revoked_capability`) and nothing is saved. Residual in Known gaps.
  - Audit grants (Codex): a raw delegation record takes the judge's state only if it equals the
    judge's own record, not merely its id; a record borrowing an honored id is `not_usable`.
  - Audit comparison (Codex, Neon): new `AuditReplica.comparisonCurrent`; a retained "Yes" reads
    "Changed since the last comparison. Sync to compare again." when the route is not live or this
    phone has ops waiting (shell-kit keeps `matchesRelay` across a failed sync). A "No" is always
    shown as "No" (a relay-refused op stays pending after a completed sync, so syncing would not clear
    a softer line; a Core assertion pins it). New Core test against
    the local BEAM relay (sync, then Yes and the relay's ids; offline post, no longer Yes; online
    again, compared again).
  - In-batch dedupe (Neon): the session host's gated `mergeSync` drops a repeated id within one pull.
  - Re-invite (Neon): a removed key with an honored, unrevoked invitation after its last removal in
    the judge's order is `joining`; withdrawing that invitation makes it `removed` again. App display
    rule over the judge's order (Known gaps).
  - Stale confirmation (Neon): the sheet closes a Delete or Remove confirmation whose action is no
    longer offered (`confirmationLeft`). Stale re-sync alert (Neon): confirming acts only if the
    session the alert was raised for is still the current one.
  - Self-check fence (Neon): `group.tsx` requires `src/native/selfcheck.ts` behind `__DEV__` like the
    replica store check. Release `.hbc` before: `treehouse_selfcheck_throwaway_v1` 1,
    `treehouse_selfcheck_v1.db` 1, the RFC 8032 seed 1; after: 0, 0, 0.
  - Demo label (both): "Founder" (01 "Not to be called") is now "Started this group"; the new
    `m1_close` test scans the demo labels against 01's never-used words and its "Not to be called"
    column.
- **Accepted as documentation.** 07's Non-goals now record the `treehouseDelegationStates` export as
  an explicit scope exception, assumed under delegation, for the operator to confirm (both). Why the
  export was added: two review findings showed the audit and the cannot-post reason classifying grants
  with app-side filters, and the only alternative was to keep capability logic in the app (07's first
  STOP condition); the export is additive and changed no existing behaviour. The agent did not stop
  and ask at the time, as the Non-goal requires. The Status
  board now says which Simulator rows rest on scratchpad screenshots that predate the M1a.7 fix round,
  that M1b.3's second-device check for edit and delete was not independent, and that VoiceOver never
  ran (Neon 9, Codex 10).
- **Rejected, with evidence.** Neon 6, concurrent author and moderator tombstones: both are honored
  (lattice-client `treehouse.ts:380` refuses only a tombstone with a causally prior honored one; a new
  `m1_close` test authors both on the same deps and the judge honors both), so both labels are true,
  and the fixed precedence gives the same label on every phone (the test feeds both arrival orders); its broader drift
  point stays in Known gaps ("Winning edit id grouped in the app"). Codex 11 / Neon 7, "un-rebuilt
  lattice-client fails to compile": the dist with the export is committed in `af29e3a09` and the CI job
  builds lattice-client before the typecheck; the scope part is accepted above.
- **Deferred, recorded.** Codex 8 / Neon 3 (abilities and the pipeline decide separately): not
  fixable by composition, since `memberCapability` re-judges from frames per call and no lattice-client
  export takes a judged view; the needed upstream query is written in Known gaps. Codex 9 (read marker
  marks the whole timeline): existing Known gaps row and Next up.
- **Record corrections.** The Snapshot said plain `npm ci` ERESOLVE was not verified at HEAD; it was
  (and again now: `npm ci --dry-run --ignore-scripts` on the unchanged HEAD lock, "While resolving:
  react-dom@19.3.1, Found: react@19.3.0"). It said history_invalid recovery had no surviving
  screenshot; `docs/treehouse-mobile/evidence/m1b7_history_invalid_recovery.png` is durable.
- **Review integrity.** In three juncture runs (M1a.0+M1a.1; the parallel four, M1a.2+M1a.3+M1a.6+M1a.8;
  M1b.5 to M1b.7) the Codex and Neon relay outputs were identical because both relays wrote the same
  scratch file names, so only one reviewer's findings were really used there; the log entries for those runs
  report both reviewers returning the same findings, which is what identical files would show. Those Codex relays ran `gpt-6.1-sol`. This closing round re-ran both independently on the
  final source with separate output files (Codex `gpt-6.2-sol` high, Antigravity Neon medium) and the
  findings differ (12 and 12, overlapping on custody, abilities, the label and the scope exception).
- **RED.** New `test/core/custody.test.mts` (6), `test/core/m1_close.test.mts` (8, plus a ninth that
  pins the Neon 6 rejection and passed without a change) and three new `app_session.test.mts` tests:
  17 of 17 failed before the fixes (custody: "Missing expected rejection:
  the read failure is not turned into null", "composition maps unavailable custody to 04's line"; re-sync:
  "Missing expected rejection"; malformed row: Export refused after `Expected property name or '}' in
  JSON`; audit: "timed out waiting for a completed sync" (no `comparisonCurrent`); re-invite: expected
  `joining`, actual `removed`; removed: footer `composer`, expected `cannot_post`; pre-judge: `{ ok:
  true }`, expected `revoked_capability`; dedupe: `invalid_retained_history`; audit grants: 2 usable
  records, expected 1; `confirmationLeft is not a function`; "no static import of the self-check";
  `demo copy "Founder" uses "founder"`). The 9 existing `app_session` tests passed. Release `.hbc` RED
  for the self-check is listed above. One fix broke an existing test once: a "Keychain" word in a new
  comment tripped `demo_fence`'s scan; reworded.
- **Gate** (from `clients/treehouse-mobile`, Node 22.15.1): `tsc --noEmit` exit 0; Core 198/198 pass,
  0 fail (was 179 at M1b.7 close; 19 tests added, none removed); release `expo export --platform ios`
  with the demo env unset, exit 0, `.hbc` holds 0 `treehouse_selfcheck_throwaway_v1`, 0
  `treehouse_selfcheck_v1.db`, 0 RFC 8032 seed, 0 "Run Self-check", 0 "Run replica store check", 0
  `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 "Their keys are public", 0
  `demo-endpoints.json`, 0 "Neighbor" (the demo labels stay fenced; "Started this group" appears once,
  from `strings.ts` (`startedGroup`)); `scripts/check_treehouse_mobile_progress.sh` on the staged change. 03 and 04 updated for the
  new `removed`/`joining` rule, custody and the audit comparison.
  Not run: lint (not configured), the CI job, VoiceOver, Android, the smoke script (`test:smoke`, now
  typechecked against the new custody outcome).
- **Simulator (one launch of this source).** iPhone 17 Pro, iOS 26.5, existing dev build, loopback
  relay through `test/support/loopback_demo_server.mts` (`http://127.0.0.1:4100`), Metro `--clear`
  with `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` at it, never the public relay. Opened General, posted
  "Closing round check": "On relay", the relay's thread ids went to 4. Group > Verify & audit: Group 5
  entries, generation 5, Matches relay Yes, the admin grant usable; General 4 entries, frontier
  `8YlIPyT5dLf-…` (one of the relay's ids), generation 4
  (`docs/treehouse-mobile/evidence/m1_close_audit.png`). The demo bar showed "Started this group" and
  "Neighbor" (accessibility tree). Not exercised on the device: custody (dev builds use demo keys), the
  stale comparison line, removed phase, re-invite, malformed row, re-sync failure, the stale
  confirmation and alert. Metro and the loopback server were stopped by PID; nothing listened on 4100
  or 8081 afterwards.
- **M1 status, stated plainly.** Still not done: the public-relay exit check (needs the operator's
  go-ahead); the CI job has never run and its plain `npm ci` fails ERESOLVE; the named-tests audit
  across 03 was not redone; the read marker marks the whole timeline on open. No slice claims Physical.

### 2026-11-25 · feat(treehouse-mobile): M1b.5 to M1b.7 refusal states, archived thread and Group tab

Three slices run one after another in this checkout, each on the previous one's uncommitted work.
All simulator runs: iPhone 17 Pro, iOS 26.5, loopback relay `http://127.0.0.1:4100` through
`test/support/loopback_demo_server.mts` (a fresh one per run), Metro with
`EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` pointing at it, never the public relay. The second participant
is the Node script `test/support/second_participant.mts`, now with `--revoke founder` and
`--archive founder` (both signed through lattice-client authoring helpers and relayed), and `--show`
also printing the judge's `archived` flag and every not-counted op with its reason. The app gained
no people-management UI; admin actions came from that script or from the demo role switcher (used on
screen for the first time in M1b.5). The plan has no `## M1b.5` to `## M1b.7` sections, so each slice
took its spec from the M1b table row and doc 04. Durable screenshots are in
`docs/treehouse-mobile/evidence/`; the rest are in the clearable session scratchpad
`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`.
Metro, the loopback server and its BEAM child were stopped by PID after each slice; at integration
nothing listened on 4100 or 8081 and no `pilot_node`, `expo start` or loopback process remained.

- **M1b.5 Refusal states (Simulator; some lines Core only).**
  - Projection: new `ThreadTimeline.postRefusal` (null when this key can post). It starts from the
    Abilities reason for `post`; a `no_capability` is refined by the new `grantRefusal` in
    `abilities.ts`, which takes the judge's validated delegation records (`authoritySecurity`)
    addressed to this key and carrying `post`, and asks lattice-client's `delegationFrontierRefusal`
    about each: `revoked_capability`, `lease_expired`, or `no_capability` when never given.
    `Ability` itself is unchanged (`abilities.test` pins its `no_capability` to `memberCapability`).
  - New pure `src/ui/refusal_view.ts`: `cannotPostLine` combines `postRefusal` with SessionStatus
    `removed` and the archived flag; `notCountedLine` gives the judge's reason. `CannotPostBar`
    replaces the composer with one line from `cannotPostCopy`, naming who can fix it.
  - `NotCountedBubble`: dashed and muted instead of 0.6 opacity (keeps text contrast), shows "Not
    counted", the judge's reason and a "Copy text" button; Copy text is also a custom accessibility
    action (RN 0.88 docs checked) and the label includes the reason.
  - Copy is back in the long-press sheet, first for every message with text; a not-counted message
    gets Copy only. `src/ui/clipboard.ts` uses expo-clipboard `setStringAsync` (SDK 58 docs fetched)
    then announces "Copied". Core modules do not import expo-clipboard (a test checks).
  - Install: `expo install expo-clipboard` wrote `~58.0.4` but npm failed ERESOLVE (react-dom 19.3.1
    vs react 19.3.0). A `--legacy-peer-deps` retry pruned 15 peer packages from the lock, so the lock
    was restored and only the `expo-clipboard` entry spliced in by hand; node_modules reinstalled with
    `npm ci --legacy-peer-deps`. One dev-build rebuild: `expo run:ios --device 0CD290A4-...
    --no-bundler`, exit 0.
  - Tests: new `test/core/refusal_states.test.mts` (6): revoked grant gives the bar and the admin
    line; a post signed before the revoke arrived is not counted with a reason equal to lattice-client
    `observeTreehouse`'s quarantine reason, the sheet offers Copy only, the bar agrees, the label has
    no doubled full stop; a key with no grant gets `no_capability`; precedence and words for every
    reason; source scans. 12 `message_sheet` assertions now expect Copy; `postRefusal: null` added to
    literal timelines in three tests. No test removed.
  - RED: 11 of 12 failed (`ERR_MODULE_NOT_FOUND` for `src/ui/refusal_view`, sheet assertions missing
    `copy`, no `<CannotPostBar`). A second RED came from the simulator, which showed a doubled full
    stop in the label ("...away from you.. On relay"); the new assertion failed, then passed.
  - Simulator: switched to Neighbor; posted "Before the revoke" (On relay); paused sync;
    `--revoke founder` accepted by the relay; posted "Said while paused" (Offline · 1 waiting); sync
    on: the post went On relay but Not counted with "The admin took this away from you." and Copy
    text, and the composer became "The admin took back posting in this thread from you. Only the admin
    can give it back." (`docs/treehouse-mobile/evidence/m1b5_cannot_post_bar.png`). Copy text put
    "Said while paused" on the clipboard (`agent-device clipboard read`). Long-press on the counted
    post offered only Copy (the revoke removed Edit and Delete), which copied "Before the revoke"
    (`docs/treehouse-mobile/evidence/m1b5_sheet_copy.png`). Dark mode at accessibility-extra-large
    wraps without clipping (`m1b5_03_dark_axl.png`, scratchpad); the SessionBanner key check
    truncates with an ellipsis (pre-existing). The role reset to Founder after relaunch.
  - Core only or not exercised: the lapsed-grant line (no lease or beacon fixture), removed-from-group
    (pure helper only), never-granted and key-unavailable lines; VoiceOver's Copy action; `--show`
    after the revoke (no second-party view of that not-counted post in this slice); Android.
  - The deferred trio (viewport read-marking, arrival-based "Arrived later" using
    `ReplicaStore.firstSeenMs`, scroll to the divider) was not attempted: three coupled changes,
    withdrawn once before after a simulator false positive, with M1b.6 and M1b.7 building on this tree.
- **M1b.6 Archived thread (Simulator; some parts Core only).**
  - New `ArchivedBanner` ("Archived. No new messages.") replaces the composer in an archived thread
    for every key, the moderator included, ahead of removal or any grant reason, decided by the new
    pure `threadFooter` in `refusal_view.ts` (composer, archived or cannot_post). No successor link:
    the Thread replica records none, and rollover needs G-2.
  - New route `src/app/thread-info/[replica].tsx` (registered in `_layout.tsx`; chosen over a path
    nested under `thread/[replica]` to avoid route ambiguity), opened from an "Info" header button
    (screen-reader name "Thread info"). It shows title, archived line, Messages, Signed entries "N of
    4,000", Size "N KB of 8 MB" (pure `src/ui/thread_info.ts`) and a note that this app can't continue
    a thread in a new one yet. Archive thread shows only when Abilities allow `archive_thread` and the
    thread is not archived, and confirms with 04's sentence; the confirmation closes if an archive
    arrives from elsewhere while open (Core/code only).
  - Projection: `ThreadHealth` gains `messages`, `opsLimit`, `bytesLimit`; new exports `ROLLOVER_OPS`
    = 4000 and `ROLLOVER_BYTES` = 8 MiB, recorded in 03. Finding: the judge still allows
    `archive_thread` after an archive; a Core test pins this and the screen hides the item.
  - Tests: `test/core/archived_thread.test.mts` (5), references the Sim `treehouse_thread_archive`
    vector (archived, live-post count, op count), real fixture sessions and lattice-client
    `observeTreehouse`. RED 5/5 (`Cannot find module .../src/ui/thread_info` twice, `threadFooter is
    not a function`, `Cannot read properties of undefined (reading 'confirmArchive')`,
    `AssertionError: thread-info/[replica] route`). ThreadTimeline literals in `arrived_later`,
    `message_sheet` and `thread_screen` gained the health fields; no test removed.
  - Simulator run A (founder, existing dev build, Metro `--clear`): neighbor posted; Thread info showed
    Messages 1, Signed entries 4 of 4,000, Size 3 KB of 8 MB and Archive thread; confirmation with 04's
    sentence (`m1b6_01_confirm.png`, scratchpad); on Archive relay ids went 4 to 5 and the thread
    screen showed the banner (`docs/treehouse-mobile/evidence/m1b6_founder_archived_banner.png`). The
    other side then posted; relay accepted it; `--show` printed `archived (judge's state): true` and
    `not counted 0DHVUTL49lIW: application_archived_thread`; the app did not show it. The Threads tab
    moved the thread under "▸ Archived threads (1)" (first time seen on a device). Dark mode at
    accessibility-extra-large: banner and info screen do not clip (`m1b6_03_info_dark_axl.png`,
    scratchpad); the Info header label crowded the title, so it was capped with
    `maxFontSizeMultiplier={1.5}`, not re-seen on the device.
  - Simulator run B (neighbor, after a server restart, thread open with the composer showing):
    `--archive founder` accepted by the relay; the composer turned into the banner with no manual sync
    (`docs/treehouse-mobile/evidence/m1b6_neighbor_live_banner.png`); Thread info as neighbor showed
    no Archive button.
  - Not seen on a device: the 1.5x cap; confirmation and Archive button in dark mode or large type;
    confirmation closing on a remote archive; moderator Remove after archive (Core only); VoiceOver.
- **M1b.7 Group tab (Simulator; some parts Core only).**
  - `group.tsx`: summary card in words, `RelayCard`, `SafetyCard`, `KeyCard` (My key) and Export; the
    demo bar and dev checks stay below. `RelayCard`: the approved hosting sentence, relay address, a
    connection line per route ("Group: Connected", "General: Reconnecting · 2 waiting"), waiting
    total, Sync now, a Pause sync switch (label and hint) and the Verify & audit link.
  - Safety lines: readable by the relay operator, who can also take the relay offline; no recovery if
    this phone is lost; the lost-admin line in Plan 178's terms; text only; Delete and Remove leave
    synced copies in the signed history; the demo-keys line in dev builds only, from `src/demo`
    through `Bootstrap.demo.safetyNote`. No encryption, deletion-from-other-phones or availability
    claim. My key: key check, Keychain or test key, can't be moved to another phone.
  - Verify & audit (`src/app/audit.tsx`, pushed): per replica, Group first: op count, frontier, relay
    generation, matches-relay ("Not compared yet" before a sync), every grant with its state and every
    not-counted op with the judge's raw reason; ids and reasons selectable.
  - Projections: `AuditGrant.state` is now `usable | revoked | lapsed | not_usable` (was `live |
    not_live`), from `liveTreehouseDelegations` then `delegationFrontierRefusal` over
    `authoritySecurity`; `LinkStatus.syncEnabled` added (the switch reads it, not the Offline pill);
    the relay address is owned by `AppSession.relayAddresses` (`relayOrigins`), recorded in 03.
  - Export writes a file: new adapter `src/native/export_file.ts` (expo-file-system SDK 58
    `File`/`Paths.document`, docs fetched); `exportHeld` writes the D-31 text, shares the file URL and
    returns the name ("Saved as {name}"); a failed write falls back to sharing the text.
    `expo-file-system ~58.0.14` is now a declared dependency (already in the build's pods, no
    rebuild). The lock entry was hand-hoisted from `node_modules/expo/node_modules/expo-file-system`
    (same tarball and integrity), because `expo install` and plain `npm ci` fail ERESOLVE.
  - Tests: new `test/core/group_tab.test.mts` (5). RED 5/5 (`Cannot find module src/ui/group_view`
    four times; `AssertionError` on the missing `src/ui/RelayCard.tsx`). `audit_view.test.mts` (state
    names; the revoked grant now asserts `revoked`) and `threads_tab.test.mts` (LinkStatus literal
    gains `syncEnabled`) adjusted; no test removed. Reference: the judge's `revoked_capability`
    quarantine from lattice-client `observeTreehouse`. The vectors carry no grant state, and the
    usable-iff-live assertion uses the same lattice-client call as the projection, so it is not
    independent.
  - Simulator: as Neighbor with Pause sync on, posted "Said while the revoke was on its way" (Saved on
    this phone); `--revoke founder` accepted; Pause sync off, pill Live; Verify & audit for General
    showed "You · author_edit, author_tombstone, post · revoked" and "nzremf7x-MGY… ·
    revoked_capability" (`docs/treehouse-mobile/evidence/m1b7_audit_revoked_not_counted.png`);
    `--show founder` independently printed `not counted nzremf7x-MGY: revoked_capability`. Observed:
    General showed relay generation 4 beside 5 ops with Matches relay Yes (generation is shell-kit's
    latest hint seen, not an op count).
  - Export: Save group data wrote `Documents/treehouse-space-WqzIoz1Xb1BH.frames.json` (3,914 bytes,
    5 frames, frame ids equal the relay's Space ids); the share sheet offered it ("JSON · 4 KB", Save to
    Files). Only shape and counts were inspected, never contents.
  - Foreground pull (first time): app on Threads, sent home (0 relay sockets); the founder posted
    "Posted while your phone was in the background"; foregrounded (same pid 38609, no relaunch): the
    General row changed to the new post with "1 unread" and the app held 4 relay sockets again
    (`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m1b7_02_foreground_pull.png`,
    scratchpad only).
  - Recovery rerun: one Thread frame's `sig` was tampered in the neighbor's replica store with python
    sqlite3 on the simulator data (nothing printed; frame-table sha256 9a58… to 5b6e…). Switching to
    Neighbor showed `history_invalid` (`invalid_retained_history`), Offline, 0 relay sockets, with
    Export and Re-sync (`docs/treehouse-mobile/evidence/m1b7_history_invalid_recovery.png`). Export from
    the problem card wrote the file (the Space was intact). The earlier export JSON this run had made
    was deleted from the app's Documents first (an export file, not held frames). Re-sync came back
    Live in `_r1` with 11 frames; the old store's frame sha256 stayed 5b6e….
  - Accessibility: Group cards in dark mode at accessibility-extra-large wrap without clipping
    (`m1b7_04_dark_axl_group.png`, `m1b7_05_dark_axl_switch.png`, scratchpad); the navigator header
    "Group" clips (known M3 gap). Not seen on a device: the audit screen in dark mode or at large
    text, the final Safety wording (edited after the device run), the saved-line reset on role switch.
  - Not exercised: `lapsed` and `not_usable` grant states (no fixture); file-URL share on Android.
  - Release check: `expo export --platform ios` exit 0; the `.hbc` holds 0 `lattice-demo-wss`, 0
    `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 "Their keys are public", 0 "Run Self-check", 0
    `demo-endpoints.json`. `src/App.tsx`, `src/lib/treehouse_mobile_host.ts` and
    `src/native/storage.ts` are absent.
- **Integrated gate** (from `clients/treehouse-mobile`, Node 22.15.1): `tsc --noEmit` exit 0; Core
  179/179 pass, 0 fail; slice gates `refusal_states`, `message_sheet`, `archived_thread`,
  `group_tab` 22/22; `scripts/check_treehouse_mobile_progress.sh` on the staged change. No
  cross-slice fixes were needed. Integration review found the two grant classifiers
  (`grantRefusal`, `audit_view`) both delegate revoke/lapse to lattice-client but build separate
  `authoritySecurity` caches with different candidate filters; recorded under Known gaps. During
  M1b.5 one full Core run had 8 failures (7 local-relay tests run while `expo run:ios` was building,
  plus the implementer's own source-scan test); the rerun was 169/169.
- **Not run:** VoiceOver itself (accessibility tree only), Android, lint (not configured), the CI
  job, plain `npm ci` on the HEAD lock, the public demo relay; the release `expo export` check was
  run by the M1b.7 implementer and not rerun at integration.
- **M1 status, stated plainly.** Done: `src/App.tsx`, `src/lib/treehouse_mobile_host.ts` and
  `src/native/storage.ts` are gone; the import-boundary tests pass; no slice claimed Physical.
  Outstanding: the M1 exit check (M1b.2 repeated on the simulator against the public demo relay
  with the browser starter) was NOT run, because it writes to a shared public thread and needs the
  operator's go-ahead, so "Simulator against both relays" is open; the M1a.8 CI job has never run
  (and its plain `npm ci` will probably fail ERESOLVE); "every read model and command M1 covers has
  its named tests and Sim-vector comparison" was not re-audited.
- **Independent review** (one fix round, no second review): Codex (Sol 6.1 high, the user's standing
  model) and Antigravity Neon (medium) ran and returned the same 8 findings. Accepted 5, partly
  accepted 2, rejected 0 outright, deferred the remaining parts:
  - Accepted, fixed: (1) the audit called a forged grant under a revoked parent `revoked`; (2)
    `grantRefusal` filtered delegation records in the app without the honored-introduction condition.
    Both now read one lattice-client query: a new additive export `treehouseDelegationStates`
    (`clients/lattice-client/src/treehouse_enrollment.ts`, dist rebuilt, the diff touches only the
    enrollment files; `test/treehouse_enrollment.ts` asserts it for a revoke and a lapsed lease and
    passes, as does lattice-client's `tsc`). `ReplicaView.delegationStates` holds it and `live` is
    derived from it, so both projections' own `authoritySecurity` passes are gone. RED: a new
    `group_tab` test failed with `forged sub-grant (invalid_capability)`: expected `not_usable`,
    actual `revoked`; it passes now. For (2), no fixture builds a valid grant introduced only by a
    refused frame (an authority grant frame is not refused for who relays it, and not after its
    parent's revoke), so that sub-case is fixed by using lattice-client's filter, not shown by RED.
    (3) `exportHeld` swallowed a failed file write: it now shows "Could not save the file on this
    phone, so the share sheet has the text instead." and still shares the text; Share's `url` is iOS
    only (reactnative.dev/docs/share fetched), so Android now shares the text as `message`. (7) Copy
    no longer swallows a clipboard failure: it shows "Could not copy the text. Try again." (8) The
    Archive hint said "Closes"; it is now "Archives this thread: no new messages, edits or deletes
    for anyone. Asks first." The three new strings were not seen on a device; Android not run.
  - Partly accepted: (4) the "usable exactly when live" loop compared the projection with itself; it
    is replaced by a signed post citing the grant that the judge honors, and the lapsed path now has a
    Core fixture (a leased grant to a key with no other grant plus a root beacon past its epoch; the
    judge gives `lease_expired`, the audit `lapsed`, `grantRefusal` `lease_expired`). The audit's
    `generation` and `matchesRelay` are still tested with a literal route: the projection only passes
    shell-kit's feed values through, and no test compares them with a real relay sync (deferred,
    Known gaps). (5) Accessibility: the M1b.6 and M1b.7 rows now say accessibility is partly
    outstanding (the items were already listed under "Not seen on a device"); no simulator rerun in
    this round. The foreground-pull screenshot stays in the scratchpad, because the juncture keeps two
    durable screenshots per slice; its loss would leave that claim with this log text only.
  - Fact-checked and deferred: (6) the hand-edited lock. Plain `npm ci --dry-run` on the HEAD lock
    fails the same way (`ERESOLVE ... While resolving: react-dom@19.3.1 Found: react@19.3.0`), so
    the conflict predates this juncture; `npm ci --dry-run --legacy-peer-deps` on the new lock
    resolves. The fix belongs to M1a.8.
- **Gate after the review fixes** (Node 22.15.1, from `clients/treehouse-mobile`): `tsc --noEmit`
  exit 0; Core 180/180 pass, 0 fail; slice gates `refusal_states`, `message_sheet`,
  `archived_thread`, `group_tab` all pass; `demo_fence` and `strings` rerun after these doc edits;
  `scripts/check_treehouse_mobile_progress.sh` on the staged change. lattice-client: `tsc` exit 0,
  `tsx test/treehouse_enrollment.ts` all PASS.
- **Tier:** Simulator for the M1b.5 revoke scenario and both Copy paths, the M1b.6 archive scenario
  on both roles, and the M1b.7 audit, export, foreground pull and recovery scenarios; Core for the
  parts named above.

### 2026-11-25 · feat(treehouse-mobile): M1b.1 to M1b.4 threads tab, thread screen, edit and delete, arrived-later and unread

Four slices run one after another in this checkout. All simulator runs: iPhone 17 Pro, iOS 26.5,
the existing dev build (no native module added, no rebuild), loopback relay
`http://127.0.0.1:4100` through `test/support/loopback_demo_server.mts`, Metro with
`EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` pointing at it, never the public relay. The app ran as the
demo founder. The second participant in every scenario is the new Node script
`test/support/second_participant.mts` (posts as a demo role; `--show` prints the role's view;
loopback origins only; fetches the seed the way the app does and never prints it). The plan's
browser starter was not used because it needs the public demo relay. Durable screenshots are in
`docs/treehouse-mobile/evidence/`; the rest are in the clearable session scratchpad
`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`.
Metro and the loopback server were stopped after each slice.

- **M1b.1 Threads tab (Simulator).**
  - `src/app/(tabs)/threads.tsx` is one virtualized FlatList of the new `ThreadRow` and
    `LinkPill`. The tab draws its own header (Group name plus pill, safe-area top inset) because
    the navigator header clipped at accessibility sizes. The pill opens the Group tab (no Relay
    screen yet). Rows say every state in words ("N unread", "N waiting to send", "Not
    connected") with one screen-reader label per row. Archived threads sit behind a collapsed
    "Archived threads (N)" toggle (a footer at first; a list row heading the archived rows after review). New thread and the slots-full line are hidden for all of M1
    (G-2; `create_thread` is never allowed).
  - Projection (`thread_list.ts`, Core tested): `last.authorPetname` from the session's
    `local.petname`; `routeNotConnected` only when some route is live and this thread's is not.
    Pure helpers in `src/ui/thread_rows.ts`.
  - Realm no longer shown (01): `displayName` gives You, petname, then "Key check
    <fingerprint>"; `SessionBanner` and `group.tsx` show the key check; `Connected.names` removed
    from SessionProvider and composition (`demoRealmByPubkey` stays in `src/demo/manifest.ts`).
  - Dark mode: the root layout wraps the Stack in expo-router's `ThemeProvider` with the app
    palette; the tab bar and headers stayed light before.
  - Docs 03 and 04 record the M1a.7 decisions and the M1b.1 decisions.
  - Tests: `test/core/threads_tab.test.mts` (9). RED 9/9 (missing `src/ui/thread_rows`,
    `routeNotConnected` undefined, `authorPetname` undefined, realm rendered in `group.tsx`).
  - Simulator: the neighbor posted and the row went to "2 unread" with no manual sync or
    relaunch; opening the thread and going back cleared it; repeated on the final layout as "1
    unread" then cleared (`docs/treehouse-mobile/evidence/m1b1_unread_raised.png`,
    `docs/treehouse-mobile/evidence/m1b1_unread_cleared.png`). With sync paused the pill said
    Offline and a neighbor post did not arrive; after "Turn sync on" it arrived as "1 unread"
    (pull after pause, not after backgrounding). Dark mode at accessibility-extra-large
    (`m1b1_05_dark_large_text_offline.png`, `m1b1_06_dark_resumed_unread.png`, scratchpad).
  - Not seen on a device: archived section, waiting-to-send and "Not connected" marks; the
    unread badge at accessibility sizes.
- **M1b.2 Thread screen (Simulator for the scenario; some parts Core only).**
  - `thread/[replica].tsx` renders `MessageList`, an inverted virtualized FlatList of `Bubble`,
    with author runs and day separators by first-seen time ("Today", "Yesterday", or a local
    date). `DeliveryMark` is a glyph and words: ◷ Saved on this phone / Sending, ✓ On relay,
    ⚠ Relay did not accept, ⚠ Relay is not accepting messages; no second check. Each bubble has
    one label that says every state. Author names use Roster petnames, never the realm.
  - `Composer` saves the draft through `session.saveDraft` after a 400 ms pause, on blur and on
    unmount; fills from the stored draft once, never over typed text; clears it after an
    accepted post; retries a failed save; locks input while a post runs; send needs text and
    `canPost`. `keyboardVerticalOffset` is `useHeaderHeight()` minus the bottom inset (replaces
    the fixed 90).
  - New `ReadModels.drafts`, separate from timelines so a draft save never rebuilds one (a test
    asserts this). identity_mismatch problem card branches on `reason` (`key_unavailable`,
    `key_missing`, `outbox_other_key`) through `src/ui/problem_copy.ts` and never offers reset.
  - Tests: `test/core/thread_screen.test.mts` (8). RED 8/8 (`ERR_MODULE_NOT_FOUND` for
    `src/ui/thread_view` and `problem_copy`; `undefined !== {}` for `drafts`; no `<MessageList`).
  - Simulator: neighbor posted (relay ids 4); sync paused; three posts each "◷ Saved on this
    phone", pill "Offline · 3 waiting", relay still 4; composer flush on the keyboard
    (`m1b2_03_three_saved_keyboard.png`, scratchpad); typed a draft, force-relaunched: posts still
    saved, sync still paused, draft in the composer
    (`docs/treehouse-mobile/evidence/m1b2_relaunch_saved_draft.png`); sync on: relay 4 to 7, pill
    Live, all three "✓ On relay", draft kept
    (`docs/treehouse-mobile/evidence/m1b2_resumed_on_relay.png`); posting the draft took relay to
    8 and after another relaunch the composer was empty. Dark mode and accessibility-large type
    did not clip (`m1b2_06_dark.png`, `m1b2_07_dark_large_type.png`, scratchpad).
  - Core only: the identity_mismatch branch; failed-save retry, the input lock and the hidden
    mark text (made after the device run).
  - Cleanup used `pkill -f pilot_node.exs` by pattern (would also stop another session's
    fixture; nothing matched afterwards).
- **M1b.3 Edit and delete (Simulator; Copy regressed).**
  - New `MessageSheet` and `ConfirmDialog` share one RN `Modal` whose content switches, so iOS
    never presents two at once. Item rules live in pure `src/ui/message_sheet.ts`, combining the
    Abilities read model (`author_edit`, `author_tombstone`, `moderator_tombstone`) with the
    timeline's mine, standing and removed facts; a removed or not-counted message offers
    nothing; a moderator's own message offers Delete, not Remove. The sheet holds only an id and
    closes when its message is removed elsewhere or the thread archives.
  - Composer edit mode ("Editing message", Cancel, Save): the saved draft is flushed first and
    comes back unchanged; edit keystrokes are never saved as the draft. The bubble declares
    "Message actions" as an accessibility action with a hint; the backdrop is hidden from screen
    readers.
  - Tests: `test/core/message_sheet.test.mts` (6), checked against real fixture sessions with the
    judge as reference. RED 6/6 (`ERR_MODULE_NOT_FOUND`).
  - Simulator: posted "Meet at the shed at six" with "half a draft" in the composer; Edit to
    "...seven" showed "edited" with the draft restored
    (`docs/treehouse-mobile/evidence/m1b3_edited_draft_kept.png`); Delete showed 04's
    confirmation and then "Message deleted · On relay"
    (`docs/treehouse-mobile/evidence/m1b3_deleted_placeholder.png`). `second_participant.mts
    --show neighbor` printed posted (4 ops), edited (5), `[Message deleted]` (6). A moderator
    Remove in dark mode left `[Removed by moderator]` on both sides (8). Edit then Cancel left the
    message unchanged. At the largest text size the sheet fits and the confirmation scrolls in its
    card. Fixed during the run: confirmation text colour in dark mode, confirmation ScrollView
    clipping.
  - Limits: the other side is a Node script printing the app's own projection; the relay op
    counts are the independent fact. Modal close fade not checked frame by frame.
  - Regression: Copy is not in the sheet (needs `expo-clipboard` and a rebuild) and bubbles that
    open a sheet are no longer selectable, so a moderator cannot copy any counted message.
    Details left out (no details screen). Both go to M1b.5.
- **M1b.4 Arrived later and unread by id (Simulator).**
  - New `UnreadDivider` ("N unread", read as "N unread from here") and `ArrivedLateCaption`
    ("↑ Arrived later", hidden from the screen reader because the bubble label says it).
  - Projection (`thread_timeline.ts`, Core tested): new `ThreadTimeline.unmarked`, the counted
    messages, own included, not in the read marker. The screen marks `unmarked`, so a post that
    arrives while this phone is paused can be arrived later relative to its own posts. Own
    history held with an empty read marker (reinstall, re-sync, role switch) still marks nothing
    arrived later (guard test). `unreadIdsOf` removed from `thread_rows.ts`.
  - `createOpenMarks` in `src/ui/thread_view.ts` holds the divider (taken once per open, above
    the first unread id, count at open) and the arrived-later ids (only grow while open) from
    the timeline seen before the read-marker write; both reset when another replica opens.
    Decisions recorded in 03 and 04.
  - Tests: `test/core/arrived_later.test.mts` (6), including a partition and heal over
    `createFakeFeed` with `judgeTreehouseFrames` as the order reference. RED 5/6 (`unmarked`
    missing, `createOpenMarks is not a function`, `thread.unreadDivider is not a function`, two
    assertions); the empty-marker guard passed before and after. Earlier slices' tests were
    adjusted for `unmarked` (`thread_screen`, `message_sheet`, `threads_tab`); no test was removed.
  - Simulator: neighbor posted "Before the pause"; the app opened the thread; Pause sync; the app
    posted "Mine one", "Mine two", "Mine three" (Offline · 3 waiting); the neighbor posted "While
    you were paused" at the relay heads; Turn sync on. The row said "1 unread"
    (`docs/treehouse-mobile/evidence/m1b4_counted.png`); the thread showed the "1 unread" divider
    above the late post, between "Mine one" and "Mine two" with "↑ Arrived later", still there
    after the read-marker write (`docs/treehouse-mobile/evidence/m1b4_divider_caption.png`). Dark
    mode and accessibility-extra-large divider (`m1b4_03_dark.png`,
    `m1b4_05_dark_axl_divider.png`, scratchpad).
  - Not run: the caption at accessibility-extra-large; a late post arriving while the thread is
    open (Core only). The list does not scroll to the divider.
- **Integrated gate before review** (from `clients/treehouse-mobile`, Node 22): `tsc --noEmit` exit 0; Core
  162/162 pass, 0 fail (includes the four slice gates); `scripts/check_treehouse_mobile_progress.sh`
  on the staged change. No cross-slice fixes were needed.
- **Not run:** VoiceOver itself (accessibility tree only), Android, lint (not configured), the
  CI job, the public demo relay.
- **Tier:** Simulator for M1b.1 to M1b.4 scenarios, with the Core-only parts named above.
- **Independent review (one round).** Codex (run on `gpt-6.1-sol` high, the user's standing
  model, not the 6.2 the workflow named) reported 5 findings and Antigravity Neon (medium) 9.
  Three were reported by both (self-comparing second participant, missing Copy, removed-member
  petname), counted once each: 11 distinct findings. Accepted 11, rejected 0. Fixed 8:
  - a pause-save that fails is kept and retried by the next flush, including one still in flight
    at unmount (`createDraftSaver`; new assertions in `thread_screen.test.mts`, RED against the
    old saver: test 6 failed);
  - `second_participant.mts --show` prints lattice-client's `observeTreehouse` posts, not the
    app's projection, and PROGRESS no longer claims an independent cross-device check for M1b.3;
  - the archived toggle is a list row heading the archived rows (`threadsTabRows`, Core test);
  - the link pill shows before a Space is pulled; `Composer` is keyed by replica; the message
    sheet ignores Android Back and VoiceOver escape while a delete or remove runs; People no
    longer says "You (you)"; the `message_sheet.ts` comment no longer claims selectable text;
    PROGRESS overclaims on accessibility sizes reworded.
  Deferred 3 (Known gaps): whole-timeline read marking (M1b; viewport marking was implemented,
  seen on the simulator to caption backlog rows "Arrived later" falsely, and withdrawn:
  `docs/treehouse-mobile/evidence/m1b_review_viewport_marking_withdrawn.png`), Copy text
  (M1b.5), removed-member petname (M2).
  - Simulator after the fixes (iPhone 17 Pro, iOS 26.5, loopback relay, same dev build, servers
    stopped by PID afterwards with no `pilot_node` left): 14 then 3 neighbor posts; the row said
    "3 unread", the thread showed the "3 unread" divider with no false caption
    (`docs/treehouse-mobile/evidence/m1b_review_divider_no_false_caption.png`), the row cleared
    on return; People showed "You" alone; `--show` printed 17 live posts. The other fixes are
    Core only.
  - Gate after the fixes: `tsc --noEmit` exit 0; Core 163/163 pass, 0 fail (slice gates
    threads_tab 10, thread_screen 8, message_sheet 6, arrived_later 6); progress check on the
    staged change.

### 2026-11-25 · feat(treehouse-mobile): M1a.7 navigation, lifecycle and SQLite-backed session

Built in three stages. Screenshots are in the session scratchpad
`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`.
That folder was emptied between stages 1 and 2, so every `m1a7s1_*` screenshot named below no
longer exists; only the `m1a7s3_*` files do.

- **Stage 1: session wiring (Simulator at the time; screenshots since lost, so claimed as Core
  here except where stage 3 re-ran it).**
  - The app runs on `TreehouseSession` over `SqliteReplicaStore` (expo-sqlite, one file per key)
    and `openExpoLocalStore`; no in-memory LocalStore remains. New composition root
    `src/native/app_session.ts` (`openAppSession`): opens the store sharing one db handle with
    `session.open()`; calls `carryOverLegacyProfiles` with the M0 snapshot, read by the new
    read-only `src/native/legacy_snapshot.ts` (plan defect (a): no unsynced post is stranded);
    adopts the route replicas, opens the session and configures the link; goes online only when
    history is ok, the key matches and the saved `syncEnabled` is on.
  - Gated merges: the session's verified `mergeSync` is the only merge path; a static test
    allows only `session.ts` and the carry-over to call it.
  - Deleted `src/lib/treehouse_mobile_host.ts`, `src/lib/host_session_ports.ts`
    (`identityCustody` moved into `app_session.ts`) and `src/native/storage.ts`, after the demo
    code had moved to `src/demo/` (plan defect (e)).
  - Self-check storage leg now round-trips a row on its own `treehouse_selfcheck_v1.db`;
    `backend` is `sqlite | none`, no memory fallback. `test/smoke/demo_relay.mts` rewritten onto
    the app session; it stops the link before it posts.
  - Recovery (04): `session.exportSpaceFrames()` (new `src/session/commands/export_space.ts`)
    builds the D-31 `lattice-space-frames-export-v1` file through lattice-client's
    `buildSpaceFramesExport`, reading the root through `committedRootAuthor`, now shared with
    `verify_held.ts`. New refusals `no_space` and `export_failed` (`ExportRefusal`, copy in
    `strings.ts`). The UI hands the text to RN `Share.share` (RN 0.88 docs fetched). Re-sync,
    after an `Alert` confirmation, opens a fresh `..._r<N>.db`; the pointer is the new LocalStore
    setting `replicaStoreEpochs` (per public key). The failed store is never touched; `resync()`
    is refused (`history_ok`) unless history failed.
  - Dev-build loopback pointer: `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, read only in
    `src/demo/manifest.ts`; `demoOrigin()` accepts loopback only and never falls back to the
    public relay. New `test/support/loopback_demo.ts` and `loopback_demo_server.mts` sit in front
    of the local relay fixture and serve `/demo-endpoints.json`, `/demo-seed/founder|neighbor`
    (random per process, never printed) and `/relay-ids/<space|thread>`. `group_fixture.ts`
    gained `identityFromSeed` and `buildGroup({identities})`. `sqlite_local_store.ts` accepts
    object-valued settings and rejects null or arrays.
  - Tests: `app_session.test.mts` (5: carry-over then relay; relaunch over the same file then
    relay; history_invalid export plus re-sync with the old file byte-identical; re-sync refused
    while ok; no merge path or M0 files), `loopback_demo.test.mts` (2), self-check (2 rewritten,
    1 new), `local_store` epoch setting across a reopen (added after GREEN on review, so no RED),
    `demo_fence` history-before-online check now on `app_session.ts`.
  - RED: 14 of 20 failed (`ERR_MODULE_NOT_FOUND`, `ERR_ASSERTION`, `ERR_TEST_FAILURE`), e.g.
    `not ok 1 - the app session carries an unsynced M0 post over before open, and it reaches the
    relay  code: 'ERR_MODULE_NOT_FOUND'`; `not ok 5 - the app source has no merge path around the
    session and no M0 host or snapshot storage  code: 'ERR_ASSERTION'`; `not ok 13 - the demo
    origin pointer is loopback only, and is read only inside src/demo`.
  - Gate then: `tsc` 0; Core 116/116; release export with the pointer unset held 0
    `lattice-demo-wss`, 0 pointer name, 0 dev-check strings.
  - Simulator then (existing dev build, loopback server on 4100, never the public relay): origin
    and "Mode: loopback" shown; self-check pass; post "On relay", relay ids 3 to 4; pause sync and
    post: "Saved on this phone", "Offline · 1 waiting"; relaunch kept both posts and sync off
    (first device run of `openExpoLocalStore`); sync on: both "On relay", relay 5 ids; export
    opened the share sheet; one Thread frame's sig tampered in the app container (python sqlite3
    on simulator data) showed history_invalid with `invalid_retained_history`, sync stayed off,
    Export and Re-sync offered; re-sync came back live in `_r1` with 5 ops and the old file's
    frame-table sha256 unchanged; "store 1" persisted after relaunch. Screenshots
    (`m1a7s1_relay_origin_loopback.png`, `m1a7s1_posted_on_relay.png`,
    `m1a7s1_offline_saved.png`, `m1a7s1_relaunch_saved.png`, `m1a7s1_relaunch_on_relay.png`,
    `m1a7s1_export_share.png`, `m1a7s1_history_invalid.png`, `m1a7s1_resync_confirm.png`,
    `m1a7s1_resync_fresh_store.png`, `m1a7s1_relaunch_after_resync.png`,
    `m1a7s1_selfcheck.png`) no longer exist.
  - Not run: carry-over on a device (Core only); the rewritten smoke script (typechecked only).
- **Stage 2: Expo Router skeleton and lifecycle (Core; the simulator was blocked).**
  - Installed with `node_modules/.bin/expo install` for SDK 58: `expo-router` ~58.0.32,
    `react-native-safe-area-context` ~5.11.1, `react-native-screens` ~4.30.1, `expo-linking`
    ~58.0.17, `expo-constants` ~58.0.16; the install added the `expo-router` plugin to `app.json`.
    Docs read first from docs.expo.dev (context7 failed to connect): SDK 58 Expo Router
    manual-install, core concepts, tabs, navigation, notation, stack and src directory.
  - Routes in `src/app`: `_layout.tsx` (Stack inside SessionProvider), `index.tsx` (redirects `/`
    to `/threads`, an extra file because the tabs are named routes), `(tabs)/_layout.tsx`
    (Threads, People, Group), the three tab screens and `thread/[replica].tsx`, all placeholders
    printing their read model. The thread screen has a minimal Post; the Group tab keeps the trust
    card, export, the demo bar and the dev-only Self-check and Replica store check cards.
  - `index.ts` installs the polyfills then imports `expo-router/entry`; `main` stays `index.ts`
    (custom-entry variant); `src/App.tsx` is deleted (plan defect (b)).
  - New `src/composition.tsx` is the composition root and the only file that reaches `src/demo`
    (the demo fence bans `src/ui` and `src/app` from importing it, so 07's SessionProvider
    placement was split). `SessionProvider` takes a structural `Bootstrap`, keeps the
    connect-generation guard, carry-over notice, history_invalid notice, export and confirmed
    re-sync, and binds lifecycle to the current session through a ref. Extra files
    `src/ui/read_model_source.ts`, `theme.ts`, `SessionBanner.tsx`.
  - `useReadModel(select, deps)` calls `useSyncExternalStore` over `read_model_source.ts`; the
    snapshot is cached per ReadModels object, so selectors only pick.
  - `native/lifecycle.ts` `bindLifecycle(AppState, target)`: active foregrounds, background
    backgrounds, inactive is ignored, transitions are serialized, repeats collapse, a failing
    transition does not stop the next. New `session.foreground()` and `background()` via
    `link_commands`: foreground starts the link and syncs only when sync is on and history and key
    are ok; background stops the link; neither writes `syncEnabled`. `strings.ts` gains `tabs.*`,
    `thread.*` and `relay.resumeSync`.
  - Tests: new `navigation.test.mts` (4) and `lifecycle.test.mts` (6, adopted from an interrupted
    attempt, its `MemoryKeyCustody.empty()` test bug fixed before implementation). `demo_fence`,
    `import_boundaries` and `strings` retargeted from `App.tsx` to `composition.tsx`,
    `group.tsx`, `SessionProvider.tsx` and `src/app`, every assertion kept.
  - RED: all 10 new tests failed: `session.background is not a function`,
    `session.foreground is not a function`, `ERR_MODULE_NOT_FOUND` for `src/native/lifecycle` and
    `src/ui/read_model_source`, `AssertionError` "app/_layout.tsx exists" (plus the test bug
    `MemoryKeyCustody.empty is not a function`). Baseline before edits: 115/126 with one
    `loopback_demo` "carrier connect timeout" flake that has passed since.
  - Gate then: `tsc` 0; Core 126/126. Release export (3.6 MB `.hbc`): 0 `lattice-demo-wss`, 0
    demo-bar and dev-check strings, routes present. Dev bundle with the pointer: every route, the
    demo, both dev cards and `127.0.0.1:4100`.
  - Simulator BLOCKED: `expo run:ios` reached Build Succeeded then hung; agent-device install and
    open timed out; device tools returned "Could not communicate with device support";
    `xcrun simctl list` did not answer (CoreSimulatorService hung). Not restarted by the agent.
- **Stage 3: simulator gate (Simulator).** The orchestrator restarted CoreSimulatorService.
  Stages 1 and 2 were not rewritten.
  - Native rebuild for expo-router: `node_modules/.bin/expo run:ios --no-bundler --device
    0CD290A4-...` (iPhone 17 Pro, iOS 26.5), Build Succeeded and installed; Expo's own `simctl
    openurl` then timed out (Metro not yet up), so the app was launched through agent-device.
    `test/support/loopback_demo_server.mts 4100` and Metro with
    `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=http://127.0.0.1:4100`; never the public relay. All UI
    actions through agent-device.
  - Seen: launches into the tabs, Threads lists `# General` (`m1a7s3_01_threads_tab.png`);
    People and Group (relay origin `http://127.0.0.1:4100`, both replicas live, trust card,
    demo-keys notice) (`m1a7s3_02_people_tab.png`, `m1a7s3_03_group_tab.png`); tapping the thread
    pushes `thread/[replica]` with its timeline, so a colon-bearing replica id survives as a route
    param (`m1a7s3_04_thread_pushed.png`); post while live: "On relay", relay ids 3 to 4
    (`m1a7s3_05_posted_on_relay.png`); background via agent-device `home`: pid 74050 held 2
    established sockets to relay ports 54420 and 54421 before and 0 after
    (`m1a7s3_06_backgrounded_home.png`); foreground via `open` without relaunch: same pid, 2 new
    sockets, "Live", a second post took the relay from 4 to 5
    (`m1a7s3_07_foreground_reconnected_post_on_relay.png`); force-quit and relaunch (pid 74050 to
    84009): both posts "On relay", relay still 5, sockets back (`m1a7s3_08_relaunch_threads.png`,
    `m1a7s3_09_relaunch_thread_posts_on_relay.png`); Self-check custody, storage sqlite row
    round-trip, crypto pass (`m1a7s3_10_selfcheck.png`); Replica store check "SqliteReplicaStore
    on expo-sqlite: 6/6 pass" (`m1a7s3_11_replica_store_check.png`). Socket and relay counts in
    `m1a7s3_evidence.txt`.
  - Defect exposed and fixed: on iOS 26 the SDK 58 native stack with no header background uses
    the translucent Liquid Glass bar and lays the screen under it; the thread banner sat under the
    status bar and header and the back button read "(tabs)"
    (`m1a7s3_04a_thread_header_overlap_before_fix.png`). `src/app/_layout.tsx` now sets
    `<Stack screenOptions={{ headerTransparent: false }}>` and `headerBackTitle: tabs.threads` on
    `thread/[replica]` (sources: docs.expo.dev stack page, installed expo-router
    `useHeaderConfigProps` and react-native-screens `ScreenStackItem` `getSafeAreaEdges`).
    Confirmed on screen after a Metro restart without `CI=1` (the first Metro run with `CI=1`
    did not watch files). New test in `navigation.test.mts`: "the thread screen sits below an
    opaque stack header and its back button names the Threads tab"; RED `not ok 5 ...
    AssertionError` (4 pass, 1 fail), green after.
  - Not run or limits: the plan's "local relay log shows the disconnect" is evidenced by `lsof`
    on the app process (the fixture logs no connections); foreground pull of ops authored
    elsewhere was not exercised; `keyboardVerticalOffset={90}` no longer fits the opaque header
    (M1b.2); a launch toast from lattice-client require cycles; no Hermes timing; the demo role
    switcher not exercised; lint not run.
- **Close (integrator).** `tsc --noEmit` exit 0; Core 127/127; release
  `expo export --platform ios --clear` with the demo env unset (exit 0,
  `index-938a3d7336369501b7b83ee1e574f00f.hbc`): 0 `lattice-demo-wss`, 0
  `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 `DEMO_KEYS_PUBLIC`, 0 `replica_store_device_check`, 0
  "Run replica store check", 0 "Run Self-check", 0 `demo-endpoints.json`. Lint not run: no ESLint
  config or script exists and `expo lint` would install one. Smoke script not run. Docs 03 and 04
  not updated for the stage 1 and 2 decisions (Known gap). Status board rows that cited deleted
  screenshots now cite `m1a7s3_*` files or say the file is gone.
- **Independent review and fix round (closer).** Reviewers: Codex (`gpt-6.1-sol`, high; the
  user's standing instruction) and Antigravity Neon (medium), both ran. 14 findings (Codex 3,
  Neon 11; Codex 1 and Neon 3 are the same race): 12 accepted (two only in part), 2 deferred plus
  the deferred half of one partial, 1 half rejected.
  - Accepted and fixed:
    - Background during startup (Codex 1, Neon 3): `bindLifecycle` now returns a binding with
      `reconcile()`; `SessionProvider.install` calls it, so a session that opened while the app was
      already in the background is stopped, queued behind any running transition.
    - Failed carry-over was only a notice (Codex 2): 03 says a verify failure on launch is
      history_invalid. New `SessionPorts.blockedHistory`; `openAppSession` passes a failed carry-over
      as `carry_over: <reason>`, so the session never goes online or signs, and re-sync is offered.
    - Carry-over on every store epoch (Neon 1): only epoch 0 carries the M0 snapshot, so a
      confirmed re-sync can leave a failed carry-over behind (the M0 file stays untouched).
    - Re-sync closed the session first (Neon 2): `resync()` persists the pointer, opens the fresh
      session, and only then closes the old one; on failure it restores the pointer and the old
      session stays open.
    - Export threw on a genesis frame without `deps` (Codex 3): root discovery moved into the
      `try`, so it is `export_failed`; the provider's export now guards the whole call.
    - Adoption failures swallowed (Neon 4): `AppSession.adoptFailed` lists them and the provider
      shows them as a notice (not blocking).
    - Smoke race (Neon 5): `demo_relay.mts` waits for both the Space and the Thread
      (typechecked only, not run).
    - Same-origin Reconnect was a no-op (Neon 6, in part): an attempt counter re-runs connect.
    - Moderator removal shown as author deletion (Neon 8): `ThreadListItem.last.removed` is now
      `Removed | null` and the Threads tab uses `removedPlaceholder[removed]`.
    - Self-check probe test used a fresh database (Neon 10): it now reruns over the same database
      and asserts the `probe` table is empty.
    - Stale notice (Neon 11, in part): `install(null)` clears the notice.
  - Rejected: Neon 6's other half. The `initialError` early return is the loopback fence: a
    pointer that is not loopback is an error to fix in the env, not something the demo bar may
    route around.
  - Deferred (Known gaps): ReplicaDb handles never closed (Neon 7); realm strings on screen
    (Neon 9, M1b petnames and fingerprints); the dev detail line keeps the old store epoch after a
    re-sync (Neon 11's other half, dev only).
  - RED (fix round, against the staged pre-fix source): 6 of the new tests failed:
    `expected: 'history_invalid' actual: 'key_only'` (failed carry-over); `the failed session stays
    open: {"ok":false,"reason":"not_open"}`; adoption failure not reported;
    `Cannot read properties of undefined (reading 'length')` (export);
    `binding.reconcile is not a function`; `expected: 'by_moderator' actual: true`. The
    strengthened self-check test passed before and after (it guards behaviour that was already
    correct).
  - Final gate: `tsc --noEmit` exit 0; Core 133/133 pass, 0 fail; release `expo export --platform
    ios --clear` with the demo env unset (exit 0, `index-fcfd532da7303128ab2000e79af3018f.hbc`): 0
    `lattice-demo-wss`, 0 `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`, 0 `DEMO_KEYS_PUBLIC`, 0
    `replica_store_device_check`, 0 "Run replica store check", 0 "Run Self-check", 0
    `demo-endpoints.json`. Lint not run (not configured). The fix round did not run on the
    simulator: the stage 3 screenshots predate it.
- Tier: Simulator for navigation, lifecycle, post, force-quit and relaunch, and the dev checks
  (before the review fixes); Core for carry-over, recovery, the review fixes and the rest.

### 2026-11-25 · feat(treehouse-mobile): M1a.4 read models and M1a.5 command pipeline

Screenshots are in the session scratchpad
`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`.

- **M1a.4 read models (Core only; nothing ran on the simulator or Hermes for this slice).**
  - New pure projections under `src/session/projections/`: `replica_view` (one shared decode and
    judge per replica change; live delegations computed on first read), `abilities`,
    `group_summary`, `link_status` (takes over `relayAccess`; `trust_card.ts` re-exports it),
    `roster`, `session_status`, `thread_list` and `audit_view`.
  - `thread_timeline` extended: delivery saved, sending, on_relay, relay_refused, stopped;
    standing and the not-counted reason from the judge; lineage ref, edited flag, removed
    placeholder (by author or moderator); first-seen time, unread, arrivedLate, unreadCount and
    thread health (ops and bytes).
  - `TreehouseSession` publishes status, group, linkStatus, threads, abilities, roster and audit
    beside the existing timelines, link and history; unchanged models stay identical and an
    untouched thread is not re-projected. `SessionPorts` gains an optional `local: LocalStore`
    (defaults to an empty memory store so the host bridge still typechecks). `App.tsx` gained two
    delivery labels only because `Record<Delivery, string>` grew.
  - Decisions under delegation, recorded in 03: pill precedence offline, relay_refused,
    reconnecting, live, partly_connected, connecting; arrivedLate is positional (unread and sorted
    above a read id; LocalStore keeps no viewed time); my own, removed and not-counted messages are
    never unread; my not-counted posts follow the counted timeline, other people's appear in the
    audit view only; audit grants are live or not_live; `threadSlots.total` is
    `TREEHOUSE_LITE_THREAD_CAP` (3); custody unavailable with history present is
    identity_mismatch (`key_unavailable`); "joining" is inferred from an honored, unrevoked
    invitation; `lastSyncMs` is stamped by the session.
  - App-side logic weighed against STOP condition 1, none re-implements a reducer: abilities
    composes `liveTreehouseDelegations`, `treehouseCommandRoles`, `authorityRole` and the
    materialized holder, as the Tauri snapshot does, and hard-codes the archive-blocked commands
    (`post`, `author_edit`, `author_tombstone`) mirroring `archiveStatus` (new Known gap); removed
    placeholders use `causalListEntries` over honored post effects without deletes; the winning
    edit is lattice-client's `lww`.
  - References: Sim vectors (Space state, holders, members, roster; thread order and winning
    text; quarantine reasons verbatim in the audit view; every Sim command op checked against
    abilities over its own causal past); the judge through real-signed authoring over 3 states ×
    4 keys × 9 commands; shell-kit's real `createFeedController` over FakeRelay for delivery
    (`test/support/fake_feed_link.ts`, plus `test/support/authoring.ts`).
  - RED: 18 new tests, 0 pass (module not found, undefined `phase`, assertion failures, and the
    4,000-op test at 5,267.8 ms). Mutation check: removing the holder rule from `abilities.ts`
    failed "abilities match the judge"; restored.
  - Tests changed after RED: the 4,000-op test asserts the 150 ms budget on the app's projection
    over the shared judged view only (about 10 ms); the standing test pins the judge's verdict
    (both posts `revoked_capability`); edit-lineage asserts added; the abilities property gained a
    "roles moved to alice" state so `not_holder` is exercised; the delivery test asserts
    `lastSyncMs`. M1a.1's `session_tracer.test.mts` now filters removed placeholders.
  - FAILED budget end to end: building the judged view (decode plus two materializes) costs about
    2.5 s + 2.5 s at 4,000 ops in Node and grows quadratically (48+49 ms at 500, 153+143 ms at
    1,000, 522+525 ms at 2,000). Measured and printed, not asserted; needs a lattice-client change;
    not measured on Hermes. The carried "gated merge re-verifies every held replica" was not
    measured.
  - NOT DONE, carried to M1a.7 (they conflict with the slice file list and Core tier, and an
    unverified storage swap is the stranded-posts risk of defect (a)): switching the app to
    `SqliteReplicaStore`, calling `carryOverLegacyProfiles`, deleting `src/native/storage.ts` and
    `src/lib/treehouse_mobile_host.ts`, gating the host's merges, the export / re-sync action (04),
    seeing the history_invalid notice on a simulator, and moving the screen off the M0 capability
    picker and per-render reduction.
- **M1a.5 commands and strings (Core).**
  - New commands under `src/session/commands/`, all through `pipeline.ts` (ability, author,
    pre-judge, save, nudge): `edit_message.ts` (`author_edit`; target is the held lineage's latest
    edit, never the caller's `ref.latest`), `delete_message.ts` (`author_tombstone`),
    `remove_message.ts` (`moderator_tombstone`), `archive_thread.ts`, `local_commands.ts`
    (petname, draft, markRead; nothing signed; a failed write is `storage_failed`) and
    `link_commands.ts` (goOnline, goOffline, syncNow over `syncEnabled`; refused with
    `history_invalid`). `pipeline.ts` lets `PipelineStep.command` be a function of held frames;
    `post_message.ts` shares `checkText` with edit; `outcomes.ts` gains the Text, ThreadCommand,
    Edit, Delete, Remove, Archive, Local, Link and AnyCommand refusal unions.
  - `TreehouseSession` exposes `editMessage`, `deleteMessage`, `removeMessage`, `archiveThread`,
    `setPetname`, `saveDraft`, `markRead`, `goOnline`, `goOffline` and `syncNow`, closing the
    gap "goOnline/goOffline/syncNow not on TreehouseSession". Signed commands share
    `postMessage`'s guards; local and link commands refuse `not_open` before open.
  - New `src/ui/strings.ts`: all copy as typed Records keyed by session unions (`refusalCopy`
    over `AnyCommandRefusal | AbilityRefusal`, so a missing reason fails `tsc`), plus delivery,
    pill, removed placeholder, phase copy and 04's confirmations; `trust_card.ts` re-exports it.
  - Decisions recorded in 03: signatures are `editMessage(thread, ref, text)`,
    `deleteMessage(thread, ref)`, `removeMessage(thread, ref)` with the timeline's
    `MessageLineage` (03 said `editMessage(ref, text)`; `MessageRef` has no replica and
    `local_store.test`'s import scan forbids signed commands reaching `src/local`); only
    `ref.root` is trusted; no app-side archive or target pre-check; new reasons `not_open` and
    `link_failed`. Copy change: 04's archived banner "Archived. Read only." used 01's never-used
    "Read"; it is now "Archived. No new messages." in `strings.ts` and 04.
  - Six application denials: Sim reference (`treehouse_thread_archive`; the session's audit
    quarantine set equals Sim's) for `archived thread`, `wrong author`, `quarantined target`;
    judge only, authored through the commands, for `missing or not-causal target`, `wrong target
    kind or thread`, `already tombstoned` (no Sim vector pins them at full frontier). The
    moderator test uses a real `change_moderator` transfer: the former holder is refused
    `not_holder` by the pre-judge, the new holder's remove counts, a member without the role gets
    `no_capability` before signing.
  - RED: 16 new tests in 8 files, 0 pass (missing session methods, missing `src/ui/strings`).
    Mutation checks: a lineage target forced to the root failed the edit and delete tests; "Read
    only." and "Nothing hosted." in strings failed the never-used and Plan 178 scans; restored.
  - Hermes: the new commands reach WebCrypto only through `canonicalHash` SHA-256, which the shim
    covers.
  - Simulator launch smoke (optional, launch only, not a slice gate): iPhone 17 Pro, iOS 26.5,
    dev build, fresh Metro bundle (827 modules). The app launches; Threads shows "Live · gen#5"
    with the welcome post "On relay" (`m1a5_threads_live.png`); Relay & Safety shows the approved
    hosting sentence and the demo-keys notice, read from the accessibility tree
    (`m1a5_trust_card.png`), the first on-screen sighting of both. Only lattice-client require
    cycle warnings. No command ran on the simulator (the M0 screen has no such controls).
  - NOT DONE: `App.tsx` inline copy not moved into `strings.ts` (M1a.7 replaces the screen);
    commands not wired to any control. NOT RUN: post, force-quit, relaunch; no loopback pointer
    was added because nothing local serves `/demo-endpoints.json` or `/demo-seed/<role>`. Left
    for M1a.7.
- **Integrator gate.** `tsc --noEmit` exit 0; Core suite 104/104 pass, 0 fail; `expo export
  --platform ios --clear` bundled `index-249eb2ae6828df541d832f9bb7ecd329.hbc` (2.6 MB) with 0
  `lattice-demo-wss` and 0 replica-store devcheck strings; progress script ok (staged). No
  cross-slice fixes were needed. Tier: Core for both slices; the M1a.5 launch smoke is Simulator
  launch evidence for M0.2 copy only. Nothing was written to the public demo relay (the launch
  smoke synced read-only).

- **Independent review and fix round.** Reviewers: Codex (`gpt-6.1-sol`, high; the user's standing
  model, run in place of the requested 6.2) and Antigravity Neon (medium). 17 findings (7 Codex, 10
  agy; 13 distinct after duplicates): 16 accepted (3 of them in part), 1 rejected, and 2 parts
  deferred. One fix round, no second review.
  - Accepted and fixed:
    - abilities (Codex blocker, agy major, STOP 1): `ARCHIVE_BLOCKED` is removed. The archive refusal
      now comes from lattice-client's `treehouseCommandOpStatus` over a probe op (mutation check:
      dropping the probe fails "abilities match the judge" on the archived state). The delegation
      match is kept as composition, as the Tauri shell's `treehouse_workflow.ts:623-635` does it, and
      a new test pins it to `memberCapability` at every prefix of the four vectors, with both
      granted and denied verdicts exercised.
      `postMessage`'s app-side archive pre-check is gone, so the pre-judge names "archived thread"
      after the capability check.
    - delivery (both): a message now shows the least delivered of my lineage ops. A new test
      covers an offline edit of an acked post (`saved`), a refused edit (`relay_refused`) and an
      unsent delete (`saved`). RED: `on_relay` where `saved` was expected. `edited` is false on
      removed placeholders, and the O(E²) spread is gone.
    - identity_mismatch (Codex): signing, `goOnline` and `syncNow` now stop. RED (observed with the gate
      disabled once): under Bob's key over Alice's outbox, `postMessage` returned `ok: true` with an
      id, so the post was signed and saved. A locked key with
      nothing held is `identity_mismatch` (`key_unavailable`), not `no_key` (agy, in part). The new
      reason `identity_mismatch` has copy.
    - `local` (Codex) is now a required port, and the no-op backend is deleted. The 4,000-op test
      (both) asserts the whole change under a measured ceiling, and the projection-only 150 ms under
      an honest name.
    - Roster: a Thread with zero frames is no longer a moderator mismatch (both). GroupSummary slots
      are the contract's 12, with `inviteScopeCap` 3 (both).
    - Refusal copy no longer says "grant" (agy).
    - `lastSyncMs` (agy, in part): every completed `syncNow` stamps, and only all-live routes
      stamp. RED: 2,000 where 62,000 was expected.
  - Rejected, with evidence:
    - agy claimed `thread_timeline` duplicates `causalListEntries` (STOP 1). The placeholder list
      is `causalListEntries` itself. The edit grouping only prepares input for upstream's `lww`,
      because `causalListEntries` (`reducers.ts:77`) returns the winning value, not its op id. This
      is recorded as a Known gap.
    - Also rejected, in part:
      - agy's "a true-to-false `matchesRelay` flip is stamped as success". `matchesRelay` is
        shell-kit's comparison result after a completed sync (`feed.ts:39`). The delivery test
        stamps a pending sync by design.
      - agy's "a key not in the Space should be `identity_mismatch`". The outbox keeps every
        authored id, so a key change on a phone that ever authored is already `outbox_other_key`.
        A revoked invitee is `key_only`.
  - Deferred, both recorded in Known gaps:
    - the pipeline signs before the pre-judge refuses `not_holder` (agy minor), to M1a.7;
    - the end-to-end 150 ms budget, to lattice-client.
  - Decisions are recorded in 03 ("Decisions recorded in the M1a.4-M1a.5 review fix round").
  - The fixes do not change what the M0 screen shows. `App.tsx` passes an explicit in-memory
    LocalStore, which is the same default as before. The launch-smoke screenshots predate the fix
    round, and the app was not relaunched after it.
- **Final gate (after the fix round).** `tsc --noEmit` exit 0. Core suite 108/108 pass, 0 fail.
  `expo export --platform ios --clear` exit 0, `index-cb19e4060f9a0ba7b97774b366f107bf.hbc`, with
  0 `lattice-demo-wss` and 0 replica-store devcheck strings. Progress script ok (staged). Tier:
  Core.

### 2026-11-25 · feat(treehouse-mobile): M1a.2 SQLite replica store, M1a.3 local store, M1a.6 demo fence, M1a.8 CI

Screenshots are in the session scratchpad
`/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/`.

- **M0.1 simulator gate (stage 1).** iPhone 17 Pro, iOS 26.5, Xcode 27.2 selected; input
  through agent-device now works. The existing Xcode-beta `ios/` build was reused (JS from Metro).
  - Found: on Hermes, sync never merged anything. Hermes has no WebCrypto, so
    `lattice-client/src/codec.ts:129` `canonicalHash` threw `crypto.subtle unavailable`; both
    routes flapped between live and reconnecting with `ops 0`. The earlier "Live gen#5" launch
    evidence covered the subscription only. Node tests cannot catch this, and the first
    self-check missed it because its crypto leg called noble directly.
  - Fix: new `src/polyfills_crypto.ts`, imported from `src/polyfills.ts`, installs
    `crypto.subtle.digest` (SHA-256 only, `@noble/hashes`; other algorithms throw) when
    `crypto.subtle` is missing. The self-check crypto leg also checks the subtle SHA-256 known
    answer. Two new tests in `test/core/selfcheck.test.mts`; RED 2 failing (`ERR_ASSERTION`,
    `ERR_MODULE_NOT_FOUND`), GREEN 7/7.
  - After the fix: self-check custody, storage `sqlite`, crypto all pass (`m01_selfcheck_subtle.png`,
    `m01_selfcheck.png`, and one more observed pass after stage 3, `m01_selfcheck_after_m1a2.png`).
    Routes steadily live (gen#5 Space, gen#4 Thread, `matchesRelay` true); Threads shows
    "1 posts · 4 ops" with the welcome post "On relay", the same after relaunch
    (`m01_threads_live.png`, `m01_threads_relaunch.png`). Matches the read-only Node smoke.
  - NOT RUN: the post, force-quit and relaunch scenario (M0.1 and M1a.1). The app knows only the
    public demo relay and goes online on every launch, so even an offline post would reach it.
- **M1a.2 SQLite replica store (stage 2 Core, stage 3 Simulator).**
  - New `src/native/sqlite_replica_store.ts` (`SqliteReplicaStore`): 07 schema (replica, frame,
    meta schema_version 1); inserts only, the only UPDATEs move `authored`/`acked` 0 to 1; one
    `withTransactionAsync` per write, held copy and `onChange` after commit; no fallback on open
    error or unknown schema; `first_seen_ms` written in the retaining transaction (owner stays
    `ReplicaStore.firstSeenMs`, already in 03, defect (d) needs no change); one database per
    identity (`replicaDbName(pubkey)`), never the M0 `treehouse_mobile_v1.db`.
  - New `src/session/verify_held.ts` (`verifyHeld`, pure; mobile form of Tauri's
    `verifyProfile` plus `validateProfiles`): ids and signatures, closed deps, outbox and acked
    held, `#root:` genesis, creation command, every Thread referenced by the one Space. An adopted
    replica with no frames passes; Tauri's 43-character replica regex is not ported.
    `strictOpVerifier` moved here and is re-exported from `session.ts`.
  - `session.ts`: `open()` verifies held replicas; a failed open or verify sets
    `ReadModels.history = {ok:false, replica, reason}`, posting is refused `history_invalid`,
    nothing is deleted. The host's `mergeSync` verifies the candidate set before writing.
    `outcomes.ts` and 07's PostRefusal sample gain `history_invalid` (07 also gains
    `malformed_text`).
  - Defect (a): new `src/session/carry_over.ts` (`carryOverLegacyProfiles`) carries one
    identity's M0 snapshot profiles including the unsynced outbox, verifies first, writes nothing
    on failure, is idempotent, skips non-Treehouse replicas and never modifies the legacy
    snapshot. NOT WIRED: the app still runs on the host bridge; M1a.4 must call it before
    `storage.ts` is deleted. `storage.ts` stays.
  - Core tests: `replica_store_contract.mts` (cases now in `replica_store_contract_cases.ts`
    because Metro does not resolve `.mts`; the `.mts` re-exports them), `replica_store.test.mts`
    (memory and node:sqlite adapters, static no-DELETE scan, mid-transaction rollback, no
    fallback, per-identity name, two carry-over tests), `verify_held.test.mts` (2 named plus
    acceptance, merge gate, fresh device converging through the local relay). M1a.1's
    `session_tracer.test.mts` now seeds the Space; only the lone-Thread Sim vector sessions skip
    verify (`SIM_VECTOR_THREAD_ONLY`). RED: 20 of 25 failed (module not found, ENOENT,
    `history` undefined).
  - Simulator: dev-only `src/native/replica_store_device_check.ts` and a "Replica store check"
    card in `App.tsx` (required under `__DEV__` only) run the same contract cases through
    `openExpoReplicaDb`, plus a device-only case injecting a failure inside mergeSync. GREEN 6/6
    (`m1a2_replica_store_green.png`). RED control (acked UPDATE dropped): 4/5 with the mergeSync
    case failing (`m1a2_red_control.png`). "Reopen" here is close and reopen in one process;
    force-quit relaunch not run.
- **M1a.3 local store (Core).** New `src/local/local_store.ts` (port, `Draft`, `MessageRef`,
  `Settings = { syncEnabled }`, petname normalisation trimmed and capped at 40 code points,
  cached store, memory adapter) and `src/local/sqlite_local_store.ts` (own file
  `treehouse_local_v1.db`; petname, draft, read_marker, setting, meta; no silent fallback; writes
  queued in order and durable before the cache changes). `test/core/local_store.test.mts` 10/10
  (memory and node:sqlite); RED module not found. A transitive import scan proves nothing in the
  local store is reachable from the replica store or a signed op, so `LocalStore` must not be
  re-exported from `ports.ts`. NOT RUN: `openExpoLocalStore` on a device.
- **M1a.6 demo fence, trust card, no-access state (Core).** Demo code moved out of
  `treehouse_mobile_host.ts` into `src/demo/` (`manifest.ts`, `identities.ts` with founder and
  neighbor only, `DemoBar.tsx` with the public-keys notice); the host keeps `HostEndpoint` and no
  demo code, so M1a.4 can delete it (defect (e)). `App.tsx` reaches the demo only through
  `DEMO_ENABLED = __DEV__ || process.env.EXPO_PUBLIC_TREEHOUSE_DEMO === "1"` and a guarded
  `require`; Keychain mode removed. New pure `src/ui/trust_card.ts`: approved hosting sentence,
  `relayAccess()` and 04's no-access copy with the "Relay refused this phone" pill.
  `test/smoke/demo_relay.mts` imports from `src/demo`. `test/core/demo_fence.test.mts` 5/5
  (plus 3 solo reruns), refused and admitted cases against the local relay; RED 4 of 5.
  Release export has 0 `lattice-demo-wss` strings. M0.3 screen copy is still not reachable in the
  app (no in-app path dials with the device key).
- **M1a.8 CI (never run).** `flagship.yml`: new `mobile` path class (`clients/treehouse-mobile/**`,
  `docs/treehouse-mobile/**`, `clients/lattice-shell-kit/**`, the reused Tauri
  `treehouse_enrollment_fixture.exs`, core fan-out, workflow_dispatch); mobile paths no longer
  classify as core. New `treehouse_mobile` job builds the BEAM relay (`MIX_ENV=test mix compile
  --force --warnings-as-errors`) and lattice-client, runs typecheck, the Core suite and the
  progress check over the changes job's `BASE..HEAD` (falls back to `HEAD`, failing closed); added
  to `required`. No simulator job, no demo-relay smoke. Local: actionlint no new findings, the
  classifier simulated on sample paths, existing workflow contracts pass, steps dry-run on macOS.
  NOT RUN: the hosted job; `npm ci` and the Core suite have never run on Linux.
- **Integrator gate.** `tsc --noEmit` exit 0; Core suite 68/68 pass; `expo export --platform ios
  --clear` bundled `index-99429f3b76472e2304fd86c9b7bac3d5.hbc` (2.5 MB) with 0 demo-relay or
  devcheck strings; actionlint unchanged (5 pre-existing SC2209); progress script ok (staged).
  No cross-slice fixes were needed. Tier: Simulator for the self-check, read-only sync and
  relaunch, and the replica store contract on expo-sqlite; Core for the rest; none for M1a.8.
- **Review.** Codex (gpt-6.1-sol, high) and Antigravity Neon (medium) ran; both raised the same
  three findings (Neon read repo files only, its diff input was empty). 3 accepted, 0 rejected,
  0 deferred, fixed in one round:
  - (major) `App.tsx` ran verify-on-open through `session.open()` over the M0 snapshot but ignored
    `read().history` and went online anyway, with a blank Threads tab and no notice. Now a failure
    shows 04's "Saved group data failed its check." with the reason code (`HISTORY_INVALID` in
    `src/ui/trust_card.ts`), returns before `host.goOnline()`, and the manual toggle stays offline.
    Static test in `demo_fence.test.mts` (fails on the pre-fix App.tsx). Not seen on a simulator.
  - (major) `carryOverLegacyProfiles` could write before failing when the store already held some
    frames: a legacy outbox id held only by the store threw a TypeError mid-carry, and a misfiled
    legacy frame with an id the store held threw `wrong_replica` after the Space was written. Each
    legacy profile is now checked on its own first (frames filed under their replica, outbox and
    acked ids in that snapshot). New test in `replica_store.test.mts`, RED with
    `Cannot read properties of undefined (reading 'replica')`, writes nothing on either case.
  - (minor) without the demo, the status pill called `host.goOnline()` and showed the raw
    `host_not_configured`; the pill is now `disabled={!demo}`.
  - Final gate: `tsc --noEmit` exit 0; Core suite 70/70 pass; `expo export --platform ios --clear`
    with 0 demo-relay or devcheck strings; actionlint unchanged (5 pre-existing SC2209).

### 2026-11-25 · feat(treehouse-mobile): M1a.0 test harness and M1a.1 session tracer

- M1a.0. New `test/support/vectors.ts` (`loadTreehouseVector`, `judgeTreehouseFrames`,
  `verifyFrames`, `productOf`): expected state is `expectAtFullFrontier.state`, order is the
  `treehouseObservation.posts` ids, quarantined is `authorityQuarantine` (checked equal to
  `quarantine` in all four vectors). New `test/support/group_fixture.ts` (`buildGroup`,
  `testIdentity`, `heads`): a legacy root-only Space and legacy-rooted Thread built with
  lattice-client helpers, then invitation, acceptance and admit-and-grant per member. A
  TestIdentity exposes realm, public key and signer only; seeds come from a random per-process
  namespace and are never exposed. New `test/support/local_relay.ts` (`startLocalRelay`,
  `connectAs`): `pilot_node.exs` on loopback from a hand-written manifest, empty logs from the
  Tauri shell's `treehouse_enrollment_fixture.exs` (called by path, no Elixir changed), seeded by
  the admin relaying every frame over the real socket. `package.json`: `test`/`test:core` run the
  Core suite; `test:smoke` runs `test/smoke/demo_relay.mts`, moved from `test/m0_wss_gate.mts`,
  which reads only unless `DEMO_WSS_WRITE=1`.
- M1a.0 named tests in `test/core/harness.test.mts`; the refusal test also checks an unlisted key
  claiming a listed realm, and the convergence test posts concurrently from two members with the
  relay's advertised ids as reference. RED: all 4 failed with "Cannot find module
  test/support/...".
- M1a.1. New `src/session/`: `ports.ts` (KeyCustody, ReplicaStore with `firstSeenMs`, RelayLink,
  Clock as in 07), `outcomes.ts` (Outcome, PostRefusal, a closed QuarantineReason union of the six
  pinned denials in 03 wording, 12 judge reasons and a `quarantined` fallback; `MESSAGE_MAX_CHARS`
  4,000 code points, text trimmed, exactly 4,000 accepted), `session.ts`
  (`createTreehouseSession`, shell-kit's ShellHost inside; `createFeedRelayLink` wraps
  `createFeedController` unchanged), `projections/thread_timeline.ts` (id, author, text, mine,
  delivery saved/sending/on_relay for my own messages, null for others; canPost; order and
  quarantine from `observeTreehouse`), `commands/pipeline.ts` (ability via `memberCapability`,
  author, pre-judge via `materialize`, save, nudge), `commands/post_message.ts`, and memory
  adapters for every port.
- M1a.1 `src/App.tsx`: the thread tab reads `session.read().timelines[thread]` and Post calls
  `session.postMessage`. The M0 host still owns routes, sync and People. New, outside the slice
  file list: `src/lib/host_session_ports.ts`, a temporary bridge so the session reads and writes
  the host's identity-scoped snapshot (one frame source, no queued post stranded). A
  connect-generation guard drops a session superseded by an identity switch.
- M1a.1 decisions under delegation: `SessionPorts.link` is a factory over the ShellHost so the
  route book comes from RelayLink config; a stopped link's `syncNow` dials nothing and returns the
  idle state; `ReadModels = { timelines, link }`; a post of mine that is not in the outbox (pulled
  from the relay) shows `on_relay`; the boundary test also bans `node:` imports in
  `src/session` and scans `src/App.tsx` as the UI layer until M1a.7. First-seen owner stays
  `ReplicaStore.firstSeenMs`, already recorded in 03, so no doc change.
- M1a.1 RED: 8 of 9 new tests failed (7 ERR_MODULE_NOT_FOUND for `src/session/session`; the
  session boundary test failed its assertion with no files to scan). `ui and route layers do not
  import lattice-client` passed at RED because `src/app` and `src/ui` do not exist and `App.tsx`
  never imported lattice-client.
- Integrator gate: `tsc --noEmit` exit 0; Core suite 18/18 pass, exit 0 (also 3/3 implementer
  runs); `expo export --platform ios` bundled `index-d7e05ea4d8946f698ab4febd878cb833.hbc` (2.5 MB); progress
  script ok (staged). The relay tests need
  `MIX_ENV=test ~/.asdf/shims/mix compile` first. No cross-slice fixes were needed.
- NOT RUN: M1a.1 simulator relaunch and the M0.1 scenario through the new path (Xcode selection
  blocks simulator input); `test:smoke`, so nothing reached the public relay, and its new
  `DEMO_WSS_WRITE` branch is typechecked only. Tier: Core.
- Independent review: Codex (Sol 6.1 high) and Antigravity (Neon medium) both ran and reported
  the same 5 findings. Fact-checked against the code: 5 accepted, 0 rejected, 0 deferred, all
  fixed in one round.
  - (major) `App.tsx` connect: a superseded connect could overwrite the manifest, close the
    current session and reconfigure the host. It now checks `stale()` after every await before
    touching shared state, and its catch and finally do nothing when stale.
  - (major) the bridge's `appendAuthored` awaited the host's relay sync, so a failed sync turned
    a saved post into `storage_failed` (and a retry duplicated it). The host's write is split into
    `saveLocalFrame` (save only); the bridge uses it, and the bridge link's `syncNow` (the
    session's never-awaited nudge) syncs through the host when it is online.
  - (minor) `createFeedRelayLink.configure` checked routes one by one; it now calls
    `validateRoutes`, so an empty, duplicate, Spaceless or too-long set is refused and not saved.
    `SessionHost.validators` is the full `RouteValidators`.
  - (minor) a lone surrogate was reported as `identity_unavailable`; `postMessage` now refuses
    it before signing as `malformed_text`, a new app-level reason recorded in 03 (07's sample
    PostRefusal type does not list it yet).
  - (minor) a link-only state change replaced the timelines record; an unchanged set now keeps
    the identical record.
  - New assertions in `test/core/session_tracer.test.mts` (Spaceless route set refused,
    `malformed_text`, whole-record selector quiet on a link change). RED for `malformed_text`:
    `reason: 'identity_unavailable'` where `malformed_text` was expected.
- Final gate after fixes: `tsc --noEmit` exit 0; Core suite 18/18 pass, exit 0; `expo export
  --platform ios` bundled `index-ed1a8eaf135077c38848a9dfaba1832f.hbc` (2.5 MB); progress script
  ok (staged). Tier: Core.

### 2026-11-25 · feat(treehouse-mobile): M0.1 simulator boot and self-check

- Added `src/native/selfcheck.ts` (`runSelfCheck`, injectable deps): custody through
  expo-secure-store with no fallback, storage via `ExpoSqliteStorage.backend()` reporting
  sqlite vs memory, crypto via getRandomValues, SHA-256 "abc" and RFC 8032 test 1 known
  answers. Added a `__DEV__` Self-check card to the Relay & Safety tab in `src/App.tsx`, and
  `backend()`/`ready()` accessors on `ExpoSqliteStorage` (outside the slice file list, so the
  silent memory fallback is observable). Declared `@noble/hashes` 2.2.0 (already transitive).
- RED: `test/core/selfcheck.test.mts` failed with ERR_MODULE_NOT_FOUND before the module
  existed. GREEN: 3/3 pass; `tsc --noEmit` clean.
- Simulator: `expo run:ios` built with 0 errors, installed and launched on iPhone 17 Pro,
  iOS 26.5; Threads screen showed Live gen#5 as demo-founder (launch evidence only,
  `/private/tmp/claude-501/-Users-nicholas-develop-lattice/7ca0f07f-6bd2-42cc-82d3-4b6ed54121d7/scratchpad/m01_launch.png`).
- FAILED / NOT RUN: `agent-device press` and `dismiss-overlay` failed three times with "this
  Xcode cannot start its simulator service on this macOS" (DTServiceHub; `xcode-select -p` is
  Xcode-beta), so Self-check was not tapped and the three-pass `storage: sqlite` gate did not
  run. The post, force-quit, relaunch scenario was deliberately not run: the app only reaches
  the public demo relay and posting there is forbidden. The adapter itself has not failed.
- Doc changes: ground rule 1 of 07 now commits once per juncture (operator instruction); plan
  fixes: M1a.4 keeps `treehouse_mobile_host.ts` until M1a.6 moves the demo code, M1a.7 rewires
  `index.ts`, M1a.8 builds `lattice-client` and the BEAM relay and uses flagship.yml's
  `BASE..HEAD`, first-seen owner is `ReplicaStore.firstSeenMs` (07 M1a.2, 03).
- Review (Codex Sol, Antigravity Neon), one fix round: 10 findings (3 + 7), 9 accepted and fixed
  (default deps load inside error handling; run guard and disabled button; throwaway key deleted
  on exception paths; shared storage handle; keychainAccessible option mirrored; sqlite open error
  surfaced; tests for backend()/ready() and cleanup; stale PROGRESS wording; 07 firstSeenMs port).
  1 partly rejected: the screenshot path is session scratch and stays, labelled launch-only. 0
  deferred. The agy "spec edits outside file list" point is covered by the operator-requested
  plan-defect fixes.
- Final gate: `tsc --noEmit` 0; core tests 5/5; progress script ok. Tier: Core. Simulator not claimed.

### 2026-11-25 · Add Treehouse Mobile implementation plan

- Wrote `07-implementation-plan.md`: target layout, test references, build order, and for M0.1
  and M1a.0 to M1a.8 the files, signatures, named tests, gates and tiers; M1b as scenario
  table; M2 as outline.
- Aligned `06-milestones.md` with it: added M1a.0 (harness) and M1a.8 (CI), made M1a.1 a
  tracer, and narrowed the G-1 block to the public demo relay.
- Found while planning: shell-kit's test helpers boot a local BEAM relay from a manifest that
  can admit any key, so the invitation flow is testable without server changes. The M0 gate
  does not submit to the public relay. Xcode 27 and iOS simulators are installed. The relay's
  socket frame limit is 64,000 bytes.
- No app code changed. Checks run: progress script. Tier: none (docs).

### 2026-11-25 · Add Treehouse Mobile design set and progress log

- Wrote `docs/treehouse-mobile/` (README, 01 to 06, this file) and
  `scripts/check_treehouse_mobile_progress.sh`; linked them from Plan 296 and
  `clients/treehouse-mobile/AGENTS.md`.
- No app code changed.
- Measured enrollment artifact sizes with the real encoders and the live demo's route shapes:
  join request 173 chars, offer 1,494 (one thread), 2,705 (three), 8,155 (twelve), acceptance
  560. Thread ids beyond the first were synthetic.
- Read the live demo manifest: `relay_realms` is `demo-founder`, `demo-neighbor` for both
  Treehouse routes; `demo-observer` is a third participant.
- Ran M0.3 from Node with a fresh `MemoryKeyStore` key: Space and Thread routes both refused
  with `carrier peer error: unauthenticated`; nothing pulled.
- Added `clients/treehouse-mobile/CLAUDE.md` pointing at `AGENTS.md` and the update rule.
- Corrected the M0 record: the gate used memory adapters, and the simulator was never booted.
- Checks run: the progress script in all three modes (working tree: ok; a staged mobile-only
  change: fails as intended; `origin/main..HEAD`: ok with the M0 commit as baseline).
  Tier: Core for the M0.3 result; the rest is docs.

### 2026-11-25 · Scaffold Treehouse Mobile M0 (commit `bd9ddcc55`)

- Added `clients/treehouse-mobile`: Expo SDK 58, React Native 0.88, `TreehouseMobileHost`
  over shell-kit, SecureStore and SQLite adapters, a three-tab screen in `src/App.tsx`.
- Ran: `tsc --noEmit` (clean), `npm test` live relay gate (pass), `expo export --platform
  ios` (pass).
- Not run: any simulator or device launch. Tier: Core.
