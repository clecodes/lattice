# Treehouse demo quickstart: two participants on one host

Evidence tier: Core. This guide was walked on one macOS host with Node, Elixir and two
isolated browser contexts over loopback. The mobile app's own demo path was not walked and is not covered here, and no physical device was used. You start one
local relay and the browser starter, open the steward and the neighbor as two participants, and watch a
post made by one appear for the other.

## What you will see

A small group chat ("General", in a space called "Canopy Demo Space") served by a local demo relay. The
first participant is the seeded demo steward (a delegated admin, not the root) and the second is the seeded demo neighbor, each in its own
browser profile or private window on this host. A post from either one shows up for the other, and the
second participant can go offline, post, and catch up after reconnecting.

## Prerequisites

| Need | Check | Expected |
|---|---|---|
| Node 22.12 or later (the starter's Vite needs at least 22.12.0) | `node -v` | `v22.12.0` or later |
| Erlang/OTP 28 and Elixir 1.19.5 | the `"$MIX" --version` line of the setup block below | `Mix 1.19.5 (compiled with Erlang/OTP 28)` |
| Rust's `cargo` (the umbrella compile builds a Rustler NIF for `apps/township_bench`) | `cargo --version` | a version line |
| Ports 4200 to 4205 and 5180 free | `lsof -nP -iTCP:4200-4205 -iTCP:5180 -sTCP:LISTEN` | no output |
| `curl` and `lsof` | `command -v curl lsof` | two paths |
| A private temporary directory | `echo "$TMPDIR"` | a directory that no ancestor makes group or other writable (see Troubleshooting) |

One-time setup from the repository root (about 4 seconds for deps and about 10 seconds for the npm steps;
the first Elixir compile took about 6 minutes on a busy machine, so allow time). The first line picks the
`mix` the launcher will use: `$MIX` if you set it, else the asdf shim if you have one, else `mix` on
`PATH`. A mise `mix` shim that is first on `PATH` can fail even when asdf works (`AGENTS.md`), so the block
never calls a bare `mix`. The second line selects the `dev` build, the one the launcher runs: an exported
`MIX_ENV=prod` would compile a build that needs deployment secrets the demo does not have. If you use asdf, also put its Erlang and Elixir `bin` directories first on `PATH`
as `AGENTS.md` shows, so the BEAM processes the relay starts do not pick up another Erlang.

```sh
if [ -z "${MIX:-}" ]; then if [ -x "$HOME/.asdf/shims/mix" ]; then MIX="$HOME/.asdf/shims/mix"; else MIX=mix; fi; fi; export MIX
export MIX_ENV=dev
"$MIX" --version
"$MIX" deps.get
npm --prefix clients/lattice-client ci
npm --prefix clients/lattice-client run build
npm --prefix clients/lattice-shell-kit ci
npm --prefix clients/lattice-browser-starter ci
"$MIX" compile
```

The relay is started without compiling (`mix run --no-compile`), so `mix compile` must have run first.
The launcher does not install packages or build the clients: it checks for this setup's output (including
`_build/` and the client's `dist/src/index.js`) and stops, naming what is missing, before it starts the
relay. Its runtime data stays in a temporary directory, but build caches in the checkout do not: the
fixture step (`mix run`) may recompile Elixir sources that changed since your last `mix compile` into
`_build/`, and Vite keeps its caches under `clients/lattice-browser-starter/node_modules/`.

## Start the relay

```sh
scripts/treehouse_demo_up.sh
```

The launcher prepares a fresh demo fixture in a new temporary directory, starts the relay on
`127.0.0.1:4200` to `4205`, starts the browser starter's Vite server on `127.0.0.1:5180`, and prints the
two participant URLs. Startup took about 45 to 65 seconds. It stops both processes and deletes the
temporary directory on Ctrl-C. It stays on loopback, never starts a simulator, and never contacts the
public relay. It ignores any carrier deployment settings in your shell (`LATTICE_CARRIER_*`,
`RELEASE_ROOT`, `PHX_SERVER`) and clears the startup hooks known to set them again (`BASH_ENV`, `ENV`,
`ERL_AFLAGS`, `ERL_FLAGS`, `ERL_ZFLAGS`, `ELIXIR_ERL_OPTIONS`); that list is not proof against every
hook, so do not run it from a shell set up to operate a deployment. It always runs the `dev` build,
whatever `MIX_ENV` your shell exports, and it runs Vite directly rather than through npm. Pass
`--web-port <port>` to move the starter (1024 to 65535, not 4200 to 4205, and not a port browsers refuse
to open such as 6667).

The relay starts empty on every launch, but the browser keeps what each participant stored. Private
windows of one browser share one private session until the last of them closes: in Chrome, a new
Incognito window opened while any Incognito window is still open reuses the earlier history. Before each
launch, close every private window of that browser (or use two browser profiles with no stored data for
`127.0.0.1:5180`). A session kept from an earlier launch holds history the new relay does not have.

Check the relay: `curl --noproxy '*' -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4200/readyz` prints `204` (ready, no body; `503` while an instance is not ready).

## Open the first participant (browser)

In one browser profile or private window open `http://127.0.0.1:5180/?role=steward`. The identity shows
`demo-steward`, the status reads `Online (Live Push)`, and the Treehouse panel shows the thread "General"
with one welcome post.

## Open the second participant (the starter's neighbor role)

In a different browser profile or private window open `http://127.0.0.1:5180/?role=neighbor`. Use a separate
profile or private window so each participant keeps its own browser storage. The identity shows
`demo-neighbor`. Type a post into the Treehouse post box and press Post: it appears in the steward's window
within a few seconds, and a post from the steward appears here.

## Invite and join

There is no ceremony to run on this path. The fixture already admitted the neighbor to the space, and the
browser starter has no invitation, offer or acceptance step. The iOS app's invitation ceremony is a separate
demo with its own group and relay, and it is not covered here.

## Try the beats

Pause sync and post on both sides, in the neighbor's window:

1. Press the `Online (Live Push)` button. It changes to `Offline (Local Outbox)`.
2. Post a message as the neighbor, then post a different message as the steward.
3. While the neighbor is offline neither window shows the other's message.
4. Press the button again in the neighbor's window. Both messages appear in both windows.

The "relay loses its copy and a member reseeds it" beat is not available in the browser starter. It is a
mobile-client script (`demo:relay-loss` in `clients/treehouse-mobile`) that needs that client's own
`npm ci` and a `MIX_ENV=test` BEAM build, neither of which the setup above does; it was not run for this
guide.

## What this does not show

- No end-to-end encryption: the relay is plaintext loopback and can read every stored operation.
- Browser IndexedDB custody with per-fixture demo keys, not a native keychain.
- No physical-device evidence of any kind, and no iOS Simulator run in this walkthrough. The mobile app's
  own demo (its invitation ceremony, with its own group and relay) was not walked, so this guide gives no
  commands for it; the phone does not join the browser starter's group.
- Losing the unpublished root key is not survivable today, and the steward cannot replace it.
- The group is the fixture's own; nothing here joins a group on any other relay.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Port 4200 is already in use` (or 5180) | Another listener holds the port. Stop it, or pass `--web-port` for the starter. The relay ports are fixed. |
| `Could not check whether port ... is free` | `lsof` failed to inspect the port. The launcher stops rather than assume the port is free; run `lsof -nP -iTCP:<port> -sTCP:LISTEN` yourself to see why. |
| `No temporary directory the relay accepts` | The carrier server refuses a manifest unless every ancestor directory is owned by root or you and is not group or other writable, so Linux `/tmp` (mode 1777) never qualifies. The launcher tries `$TMPDIR`, then `$XDG_RUNTIME_DIR`, then `/tmp`, and skips one it cannot create a directory in. Point `TMPDIR` at a directory only you can write, for example `mkdir -m 700 -p "$HOME/.treehouse-demo-tmp"` and `export TMPDIR="$HOME/.treehouse-demo-tmp"`. |
| `manifest_path_permissions` refusal when you run the relay script yourself | The same rule. Give `DEMO_ECOSYSTEM_DIR` a real path (no symlinks) whose ancestors pass it. |
| `The one-time setup is incomplete` | Run the setup block again; the message names the missing piece. |
| `The demo relay exited before it was ready` | The relay stopped during startup. Read the `[relay]` lines above it; if a setup step was skipped, run the setup block again. |
| `Demo relay failed to start within 600 seconds.` | Read the `[relay]` lines above it. If a setup step was skipped, run the setup block again. |
| `mix compile` fails building `township_bench` | `cargo` is not on `PATH` (`AGENTS.md` lists it for this NIF; not reproduced for this guide). Install Rust and retry. |
| A new post stays pending after restarting the launcher | The browser kept history from an earlier launch that the new, empty relay does not have. Closing only that window is not enough while any other private window of the same browser is open. Close every private window of that browser, then open two new ones (or use fresh profiles). |
