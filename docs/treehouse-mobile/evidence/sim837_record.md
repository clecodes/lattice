# Simulator pass: joining, a refused Thread, removal, joining again, and the kept demo choice (row 837)

2026-12-29, 21:17 to 21:42 UTC. Tier: **Simulator**, and only where a file below shows the beat. App code: `origin/main`
at `fd702ce9`, unchanged. Everything ran against local servers on this Mac; the public demo relay was not contacted.
No physical phone ran.

## Setup

- **Simulator**: iPhone 17, iOS 26.5, one device. Debug build of the app, driven through its accessibility tree.
- **Ceremony part** (01 to 22): Metro with `EXPO_PUBLIC_TREEHOUSE_DEMO=0`. The admin was not an app. It was a scripted
  Node admin, `test/support/rejoin_admin.mts` (added here), on one local relay; an observer's own pull printed the
  `[relay]` counts in `sim837_admin_log.txt`.
- **Demo part** (23 to 34): `test/support/loopback_demo_server.mts 4137 --demo-admission`, and Metro with
  `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN=http://127.0.0.1:4137`. The served bundle was checked for that address first. The app was
  reinstalled before 23 and again before 33; its key stayed in the Keychain.
- Offers, requests and acceptances were carried by the clipboard, through the iOS paste prompt. The long texts are cut in the
  `.txt` files here.
- "Other relay addresses" means the same relay under `ws://localhost` where it had been `ws://127.0.0.1`. A move to
  a second relay process did not run.

## Beats

| Files | What was seen |
|---|---|
| 01 to 03 | Welcome, this phone's key created, the join request |
| 04 to 06 | An offer whose Thread route the relay refuses: the acceptance is shown, the join screen names the refused Thread and offers Reconnect, and after Reconnect the phone is still not let in |
| 07, 08 | "Leave this invitation" asks first; after it the phone is back at its join request with the same key |
| 09 to 11 | A good offer: acceptance, admitted, first post on the relay and counted by the observer |
| 12 | The admin removes the member: the phone says so, the history stays readable, no composer, "Join again" |
| 14, 15 | The join request again; the old invitation is refused, and the screen says a new one is needed |
| 16, 17 | A new offer with the `localhost` addresses: reviewed, confirmed, reconnected by itself, new acceptance |
| 18, 19 | Relaunched mid-rejoin: the group opens, "Continue joining again" is offered, and the acceptance is byte for byte the same |
| 20, 21 | Admitted again: back in the group; the next post is counted (admits 2, grants 2, both posts) |
| 22 | Relaunched: the Group tab still shows the `localhost` addresses, Live |
| 23, 25 to 27 | Demo: first launch opens as Demo admin; Neighbor chosen; after a relaunch still Neighbor (same key check, "You are a member") |
| 29, 30 | Demo: this phone's key chosen and a join begun; after a relaunch the same join request is back |
| 31, 32 | "Use a public demo identity" leads back to the tabs; choosing this phone's key returns to its join |
| 34 | Starting a group on this demo server is refused with "This relay does not offer new groups." |

## Not run

- A physical phone; Android; VoiceOver.
- A second app as the admin, and a move to a different relay.
- A rejoin whose offer has a refused Thread, "Stop joining again", and unsent posts across a removal.
- The demo status line with the share left: the local demo server offers no groups to start, so this phone's key never
  reached the tabs.
- The "update the app" screen (row 743).

## Seen, not fixed (row 838)

- "Copied" is still shown on the "You're in" screen (10).
- On a removed phone, "Join again" sits above the message that explains it (12).
- The demo's group name field has no accessible label, and the chosen demo identity is marked by colour only.
