# Treehouse demo quickstart: two participants on one host

Evidence tier: Core. This guide was walked on one macOS host with Node, Elixir and two
isolated browser contexts over loopback. The mobile app's own demo path was not walked (see "Mobile app demo" below), and no physical device was used. You start one
local relay and the browser starter, open the founder and the neighbor as two participants, and watch a
post made by one appear for the other.

## What you will see

A small group chat ("General", in a space called "Canopy Demo Space") served by a local demo relay. The
first participant is the seeded demo founder and the second is the seeded demo neighbor, each in its own
browser profile or private window on this host. A post from either one shows up for the other, and the
second participant can go offline, post, and catch up after reconnecting.

## Prerequisites

| Need | Check | Expected |
|---|---|---|
| Node 22 | `node -v` | `v22.x` |
| Erlang/OTP 28 and Elixir 1.19.5 | `mix --version` (on a machine whose `mix` is not on `PATH`, use `~/.asdf/shims/mix`, see `AGENTS.md`) | `Mix 1.19.5 (compiled with Erlang/OTP 28)` |
| Ports 4200 to 4205 and 5180 free | `lsof -nP -iTCP:4200 -sTCP:LISTEN` | no output |
| `curl` and `lsof` | `command -v curl lsof` | two paths |

One-time setup from the repository root (about 4 seconds for deps and about 10 seconds for the npm steps;
the first Elixir compile took about 6 minutes on a busy machine, so allow time):

```sh
mix deps.get
npm --prefix clients/lattice-client ci
npm --prefix clients/lattice-client run build
npm --prefix clients/lattice-shell-kit ci
npm --prefix clients/lattice-browser-starter ci
mix compile
```

The relay is started without compiling (`mix run --no-compile`), so `mix compile` must have run first.

## Start the relay

```sh
scripts/treehouse_demo_up.sh
```

The launcher prepares a fresh demo fixture in a temporary directory, starts the relay on
`127.0.0.1:4200` to `4205`, starts the browser starter's Vite server on `127.0.0.1:5180`, and prints the
two participant URLs. Startup took about 45 to 65 seconds. It stops both processes and deletes the
temporary directory on Ctrl-C. It stays on loopback, never starts a simulator, and never contacts the
public relay. Pass `--web-port <port>` to move the starter.

Check the relay: `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4200/readyz` prints `204` (ready, no body; `503` while an instance is not ready).

## Open the first participant (browser)

In one browser profile or private window open `http://127.0.0.1:5180/?role=founder`. The identity shows
`demo-founder`, the status reads `Online (Live Push)`, and the Treehouse panel shows the thread "General"
with one welcome post.

## Open the second participant (the starter's neighbor role)

In a different browser profile or private window open `http://127.0.0.1:5180/?role=neighbor`. Use a separate
profile or private window so each participant keeps its own browser storage. The identity shows
`demo-neighbor`. Type a post into the Treehouse post box and press Post: it appears in the founder's window
within a few seconds, and a post from the founder appears here.

## Invite and join

There is no ceremony to run on this path. The fixture already admitted the neighbor to the space, and the
browser starter has no invitation, offer or acceptance step. The iOS app's invitation ceremony is a separate
demo with its own group and relay, and it is not covered here.

## Try the beats

Pause sync and post on both sides, in the neighbor's window:

1. Press the `Online (Live Push)` button. It changes to `Offline (Local Outbox)`.
2. Post a message as the neighbor, then post a different message as the founder.
3. While the neighbor is offline neither window shows the other's message.
4. Press the button again in the neighbor's window. Both messages appear in both windows.

The "relay loses its copy and a member reseeds it" beat is not available in the browser starter; it is a
mobile-app demo script (`demo:relay-loss` in `clients/treehouse-mobile`) and was not run for this guide.

## What this does not show

- No end-to-end encryption: the relay is plaintext loopback and can read every stored operation.
- Browser IndexedDB custody with fixed demo keys, not a native keychain.
- No physical-device evidence of any kind, and no iOS Simulator run in this walkthrough.
- Losing the founder is not survivable today.
- The group is the fixture's own; nothing here joins a group on any other relay.

## Mobile app demo (separate path)

Not walked, so no commands are given here. Xcode is installed on the host used for this guide, but the
walk was not done: this worktree has no `clients/treehouse-mobile/node_modules` and no native `ios/` project,
so it needs a native build of the app on a simulator that other work on the host was already using, and a
manual join hand-off through the app. The mobile app has its own group and relay (`ceremony:admin` builds
them) and its phone does not join the browser starter's group. Evidence tier for this path: none from this
guide; the maintainer's scripts and `clients/treehouse-mobile` documentation remain the source.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Port 4200 is already in use` (or 5180) | Another listener holds the port. Stop it, or pass `--web-port` for the starter. The relay ports are fixed. |
| `manifest_path_permissions` refusal naming `/var` | The carrier server rejects a manifest whose path crosses a symlink or loosely permissioned ancestor. The launcher already resolves its temporary directory to its real path; if you run the relay script yourself, give it a real path in `DEMO_ECOSYSTEM_DIR`. |
| `Demo relay failed to start.` | Read the `[relay]` lines above it. If a setup step was skipped, run the setup block again. |
