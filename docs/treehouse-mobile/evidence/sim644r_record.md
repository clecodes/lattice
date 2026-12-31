# Row 644 rerun: first post with a phone's own key on the public demo relay, on current `main`

2026-12-31, 16:52 to 17:02 UTC. Operator go-ahead D-999 (post from a Simulator run only); the operator asked on
2026-12-31 for this rerun on current `main` instead of landing the unpushed 2026-12-11 run (`sim644_*`, branch
`claude/644-public-relay-sim`, built on a client 634 commits older). Tier: **Simulator**, against the **public** demo
relay `https://lattice-demo-wss.fly.dev`. Nothing was restarted or wiped on the relay.

## Setup

- **App code**: `origin/main` at `e926cafa`, unchanged. One Metro (port 8637) with `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`
  and `EXPO_PUBLIC_TREEHOUSE_DEMO` unset, so both phones used `DEFAULT_DEMO_WSS_ORIGIN`. Both phones ran the row 837
  Debug build (2026-12-29); no native file has changed since that build, and the JavaScript came from this Metro.
- **Joiner, own key**: "Treehouse 837", iPhone 17, iOS 26.5 (7BEFD680). Fresh install: `simctl uninstall`,
  `simctl keychain reset`, `simctl install`, exit 0 each (`sim644r_fresh_install_commands.txt`). The first launch opened
  as "Demo admin" (`sim644r_a00`); "This phone's key" was then pressed in the demo bar.
- **Admin**: iPhone 17 Pro, iOS 26.5 (0CD290A4), the same Debug build installed over its earlier install, as the public
  **demo-founder** role (key check `FiQeBFDOQd`, "You are admin, moderator, a member"). Scaffolding: the demo-founder
  seed is public; this is not an admin who onboarded in the app.
- Every launch, tap, text entry, paste and screenshot went through the T3 device tools (`agent-device`). Text moved
  between phones by `agent-device clipboard read` / `clipboard write`; each Paste raised iOS's Allow Paste prompt, which
  was accepted. `simctl` was used only for boot, uninstall, keychain reset and install.
- `sim644r_run_log.txt` is the agent's own step log, not app or relay output. Each still `sim644r_<beat>.png` has a
  `sim644r_<beat>.txt` beside it: the accessibility tree read right after the still.
- **Observer**: `clients/treehouse-mobile/test/support/m1_exit_observe.mts` at the same head. It writes nothing,
  signs only the carrier handshake as a public demo identity, and judges both routes with lattice-client's
  `observeTreehouse`, **the same judge the app uses**. No `Lattice.Sim` comparison ran.

## Beats

| # | Beat | Side | File |
|---|---|---|---|
| A0 | First launch after the fresh install: Demo admin | joiner | `sim644r_a00_joiner_first_launch_demo_admin` |
| A1 | Welcome after choosing "This phone's key" | joiner | `sim644r_a01_joiner_welcome_own_key` |
| A2 | Trust card | joiner | `sim644r_a02_joiner_trust_card` |
| A3 | "This phone's key is ready. Key check a3wYkwYDaB." Start a group was not pressed | joiner | `sim644r_a03_joiner_key_ready` |
| A4 | Join request (copied: `sim644r_join_request.txt`) | joiner | `sim644r_a04_joiner_join_request` |
| A5 | People before: Started this group, You (Admin · Moderator), `B47XsjRPQu`, Invite | admin | `sim644r_a05_admin_people_before` |
| A6 | Invite: paste their join request | admin | `sim644r_a06_admin_invite_paste_request` |
| A7 | Is this them? Key check `a3wYkwYDaB`, the same as A3 | admin | `sim644r_a07_admin_is_this_them` |
| A8 | Show the offer after Create invitation (copied: `sim644r_offer.txt`). No petname: the fill by label matched both the field and its caption and was refused, and the agent pressed Create invitation without retrying | admin | `sim644r_a08_admin_show_offer` |
| A9 | Offer pasted: Review, group check `v39Q93kd3U` | joiner | `sim644r_a09_joiner_review_offer` |
| A10 | Confirm, then Show your acceptance (copied: `sim644r_acceptance.txt`; the first Copy press did not land, the second did) | joiner | `sim644r_a10_joiner_show_acceptance` |
| A11 | Acceptance pasted: "Admit key check a3wYkwYDaB as a member" | admin | `sim644r_a11_admin_admit_panel` |
| A12 | After Admit: "Saved on this phone…" during the press, then "On relay. Their phone can now finish joining." in the still | admin | `sim644r_a12_admin_done` |
| A14 | "You're in. This phone is now a member of the group." No stale "Copied" line (row 838) | joiner | `sim644r_a14_joiner_youre_in` |
| A15 | Group tab, key check `a3wYkwYDaB`: "4 members · 1 of 12 threads · You are a member", Live | joiner | `sim644r_a15_joiner_group_tab_own_key` |
| A16 | Demo bar: "This phone's key can connect to the demo relay for about 24 more hours. … About 32 KiB of this key's share was left …" | joiner | `sim644r_a16_joiner_demo_bar_admission` |
| A17 | Post `row644 rerun: first post from this phone's own key on the public demo relay`: "Sending", then "✓ On relay" | joiner | `sim644r_a17_joiner_posted` |
| A18 | People roster now lists `a3wYkwYDaB` | admin | `sim644r_a18_admin_people_roster` |
| A19 | Threads row: "General. Key check a3wYkwYDaB: row644 rerun: first post …" (the first tab press did not switch; the press by ref did) | admin | `sim644r_a19_admin_threads_row` |

## Observer before and after

The relay had been reset since 2026-12-11: it no longer held that run's frames.

- **Before** (`sim644r_observer_before.txt`, 16:52:18Z): Space 9 frames, members `+B47Xsj…` and `FiQeBF…`;
  Thread 5 frames, one live post (the relay's welcome). 0 not counted on both routes.
- **After** (`sim644r_observer_after.txt`, 17:01:27Z): Space 11 frames, members `+B47Xsj…`, `FiQeBF…` and
  `a3wYkwYDaB…`; Thread 7 frames, live post 2 `oHFin4t7oMeHbZTw…` by key `a3wYkwYD`: "row644 rerun: first post from
  this phone's own key on the public demo relay". 0 not counted on both routes.

What the relay holds from this run: two Space frames (the invitation and the admission) and two Thread frames (the grant
and the post), all permanent. The joiner's key also got demo admission (A16).

## Not claimed

- Simulator tier only; no physical phone. The admin is the public demo-founder role (scaffolding), not an in-app
  onboarded admin.
- The observer shares the app's judge; no `Lattice.Sim` comparison ran.
- The public relay's log was not read, so that the joiner dialled under its own `demo-key-…` realm is shown only by A16
  and the counted post.
