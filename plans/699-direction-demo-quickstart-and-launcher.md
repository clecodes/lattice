# Plan 699 (direction): A clone-to-two-participants quickstart and one launcher for the Treehouse demo

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report; do not
> improvise. Every command you document must be one you ran yourself. Report your final status to
> whoever dispatched you; edit the `plans/README.md` row only if they did not say they maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 88d406b6..HEAD -- README.md clients/treehouse-mobile/package.json clients/lattice-browser-starter/package.json scripts/demo_ecosystem_up.sh`
> If anything changed, re-read those files before writing.

## Status

- **Priority**: P2
- **Effort**: S for the document, M with the launcher
- **Risk**: LOW
- **Depends on**: none
- **Category**: direction
- **Planned at**: commit `88d406b6`, 2026-12-06

## Why this matters

The project's current aim is demoable Treehouse apps: a small-group chat shown through the Expo app
and the browser starter against a relay. A newcomer cannot get there from the repository. The root
`README.md` (309 lines) never mentions Treehouse, the mobile app or the browser starter; neither
client directory has a README; the pieces are separate npm scripts that need an Elixir test build
first; and the environment variable that turns the demo on appears only in source. The mobile
design docs run to about 4,900 lines written for the maintainer. One page and one command would let
an evaluator, or the maintainer recording a demo, reach "two participants chatting" without archaeology. The supported path is two browser profiles or
private windows on one host over loopback; the guide must not call that two devices.

## Current state

- `README.md` describes the 2025 tab-realm proof of concept. `AGENTS.md` is accurate about the
  toolchain and is the source for the commands below.
- `clients/treehouse-mobile/package.json` scripts: `start` (`expo start`), `ios` (`expo run:ios`),
  `ceremony:relay` (a loopback demo relay: `test/support/loopback_demo_server.mts`),
  `ceremony:admin` (a Node admin that runs the real invitation ceremony:
  `test/support/ceremony_admin.mts`), `demo:own-key`, `demo:relay-loss`, `demo:start-group`.
- `clients/treehouse-mobile/test/support/ceremony_admin.mts:15-22` documents itself: paste the join
  request, later the acceptance; it prints the offer and then the joiner's posts; it "Needs the BEAM
  test build: `MIX_ENV=test ~/.asdf/shims/mix compile` from the repo root".
- `clients/lattice-browser-starter/package.json`: `dev` runs Vite on `127.0.0.1:5180`.
- `scripts/demo_ecosystem_up.sh` and its siblings (`demo_ecosystem_prepare.exs`,
  `demo_ecosystem_relay.sh`, `demo_ecosystem_env.sh`) start a local multi-app relay; it prints
  "Relay Health: http://127.0.0.1:4200/readyz".
- The demo is switched on in the mobile app by `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN`
  (`clients/treehouse-mobile/src/demo/manifest.ts`).
- Evidence tiers used by this repo: "Core" means Node, ExUnit or Docker; "Simulator" means an iOS
  Simulator run. No physical phone or signing identity exists, so nothing may claim device behaviour.
- The public relay at `lattice-demo-wss.fly.dev` is a readable public log; its "start a group" slot
  pool is not deployed (ledger row 643 is parked). Do not promise it in the guide.
- Toolchain facts (from `AGENTS.md`): Erlang/OTP 28 and Elixir 1.19.5 through `~/.asdf/shims/mix`;
  Node 22; on a fresh checkout build `clients/lattice-client` before anything that uses it.

## Commands you will need

```sh
export PATH="$HOME/.asdf/installs/erlang/28.3.1/bin:$HOME/.asdf/installs/elixir/1.19.5-otp-28/bin:$HOME/.nvm/versions/node/v22.15.1/bin:$PATH"
```

| Purpose | Command | Expected |
|---|---|---|
| BEAM test build | `MIX_ENV=test ~/.asdf/shims/mix compile` | exit 0 |
| Client build | `npm --prefix clients/lattice-client ci && npm --prefix clients/lattice-client run build && npm --prefix clients/lattice-shell-kit ci` | exit 0 |
| Mobile install | `npm --prefix clients/treehouse-mobile ci` | exit 0 |
| Starter install | `npm --prefix clients/lattice-browser-starter ci` | exit 0 |
| Link check | `grep -o '](\([^)#h][^)]*\))' docs/treehouse_demo_quickstart.md` then confirm each path exists | every path exists |

## Scope

**In scope**: `docs/treehouse_demo_quickstart.md` (create); a short "Treehouse demo" section near
the top of `README.md` that links to it; optionally `scripts/treehouse_demo_up.sh` (step 4).

**Out of scope**: app source, the mobile design docs, `deploy/`, the public relay, and any claim
above the tier you actually ran.

## Git workflow

- Branch `claude/699-demo-quickstart` from `origin/main`. Commit style: `docs: ...`, `chore(demo): ...`.
- Do not push or open a PR unless told.

## Steps

### Step 1: Walk the path yourself and write down every command

On a clean clone (or a clean worktree), go from nothing to: local relay running, the browser starter
open as one participant, and a second participant posting. The supported two-participant path is the
browser starter's own founder and neighbor roles (each in its own browser profile or private window).
The starter has no invitation, offer or acceptance code (`grep -rniE 'invit|offer|accept|ceremony'
clients/lattice-browser-starter/src` finds nothing) and its seeded founder cannot issue one, so the
iOS Simulator app cannot be joined into the starter's group; do not write or imply that it can, and
do not point this step at `ceremony_admin.mts` (it builds its own group and relay and waits for a
phone's join request, `clients/treehouse-mobile/test/support/ceremony_admin.mts:43-52`).
Separately, if Xcode is installed, walk the mobile app's own demo path as its own labelled section:
`npm --prefix clients/treehouse-mobile run ceremony:admin` as the group's admin (it builds its own
group and starts its own relay), and Metro started with `EXPO_PUBLIC_TREEHOUSE_DEMO=0`. A dev build
is in demo mode unless that flag is `0` (`src/composition.tsx:26`), and in demo mode the app opens
straight into the demo group and never produces a join request, so the ceremony cannot run. Do not
start `ceremony:relay` or set `EXPO_PUBLIC_TREEHOUSE_DEMO_ORIGIN` for this path. That group is the
mobile demo's own, not the browser starter's. Record each command, how long it took, and every error you hit with its fix.

**Verify**: a post made by one participant appears for the other. Save a screenshot or terminal
capture under `docs/treehouse-mobile/evidence/` only if the mobile `PROGRESS.md` rule allows it;
otherwise keep it out of the tree and describe it in your report.

### Step 2: Write `docs/treehouse_demo_quickstart.md`

Sections, in order: "What you will see" (three sentences); "Prerequisites" (versions and how to
check each); "Start the relay"; "Open the first participant (browser)"; "Open the second participant
(the starter's neighbor role)"; "Invite and join" (browser path: the fixture already admits the
neighbor, so there is no ceremony to run); "Mobile app demo (separate path)" (include this section only if you ran it in step 1, which needs
Xcode; without Xcode leave it out, the guide then has nine sections, and say so in your report.
Simulator only, clearly labelled as a different group with its own relay: `ceremony:admin` builds
its own group and starts its own relay, and its offer routes the phone there, so name that relay,
not the browser starter's, when you describe stopping or wiping it. Commands: `ceremony:admin`, Metro with
`EXPO_PUBLIC_TREEHOUSE_DEMO=0`, then the three ceremony hand-offs, join request, offer and
acceptance, as `ceremony_admin.mts` describes them; say plainly that the phone does not join the
browser starter's group); "Try the beats" (pause sync and post on both sides; relay
loses its copy and a member reseeds it), each with the exact script or screen; "What this does not
show" (no end-to-end encryption, relay can read everything, no physical-device evidence, founder
loss not survivable today); "Troubleshooting" (the errors from step 1). State the evidence tier in
the first paragraph.

**Verify**: every command block in the document was run in step 1; the link check passes.

### Step 3: Point the README at it

Add a section "Treehouse demo (start here)" directly under the README's title paragraph: two
sentences and the link. Do not rewrite the rest of the README.

**Verify**: `grep -n 'treehouse_demo_quickstart' README.md` shows the link.

### Step 4 (only if step 1 needed more than three terminals): one launcher

Create `scripts/treehouse_demo_up.sh` modelled on `scripts/demo_ecosystem_up.sh` (same
`set -euo pipefail`, same cleanup trap): it starts the local relay and the starter's dev server,
prints the two URLs and the next command to run, and stops both on exit. It must not start a
simulator, reach the public relay, or write outside a temp directory.

**Verify**: `bash -n scripts/treehouse_demo_up.sh` exits 0; running it and then pressing Ctrl-C
leaves no process listening on the ports it printed (`lsof -i :<port>` prints nothing).

## Done criteria

- [ ] `docs/treehouse_demo_quickstart.md` exists with ten sections (nine if the mobile section was left out for lack of Xcode)
- [ ] `grep -n 'treehouse_demo_quickstart' README.md` has a match
- [ ] The report lists the commands run in step 1 with timings, and the tier reached (Core or Simulator)
- [ ] `git status --short` shows only in-scope files

## STOP conditions

- The path cannot be completed on a clean clone (something is broken on `main`): report the exact failure; that is a finding.
- The only way to get a second participant is the public relay's own-key path.
- Writing the guide would need a statement about physical devices, signing, or the public relay's slot pool.

## Maintenance notes

- The guide will drift whenever a demo script is renamed. Plan 685 adds a CI build of the starter; consider a CI step that runs the guide's non-interactive commands.
- Plan 700 (seeded group) should add a "populated group" section here when it lands.
