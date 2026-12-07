#!/usr/bin/env bash
set -euo pipefail

# One-command launcher for the two-participant Treehouse browser demo (plan 699):
#   1. the local demo relay on 127.0.0.1:4200..4205 (fixture in a fresh temp directory)
#   2. the browser starter's Vite dev server on http://127.0.0.1:5180/
# Open the two printed URLs in two browser profiles or private windows. Loopback only: it does not
# start a simulator, does not reach the public relay and keeps its fixture in a temp directory that
# it deletes on exit. It does not install packages or build the clients; it checks the one-time setup
# from the guide and stops before starting the relay if a piece is missing. Build caches in the
# checkout are not covered by that: the relay's fixture step (`mix run`) may recompile Elixir sources
# that changed since the last `mix compile` into _build/, and Vite keeps its dependency cache and
# bundled config under clients/lattice-browser-starter/node_modules/.
# Guide: docs/treehouse_demo_quickstart.md
#
# Usage:
#   scripts/treehouse_demo_up.sh [--web-port <port>]

# An inherited CDPATH makes `cd` print the directory, which would corrupt the paths captured below and
# in the relay script this launcher runs.
unset CDPATH
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT_DIR"

WEB_PORT=5180
RELAY_PORT=4200
# The relay binds six consecutive loopback ports starting at RELAY_PORT.
RELAY_PORTS=(4200 4201 4202 4203 4204 4205)
# Total seconds to wait for the relay's PILOT_READY line (fixture preparation compiles on a cold build).
RELAY_READY_TIMEOUT="${DEMO_RELAY_READY_TIMEOUT:-600}"

usage() {
  echo "usage: $0 [--web-port <port>]" >&2
  exit 64
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --web-port)
      [[ $# -ge 2 && -n "$2" ]] || usage
      WEB_PORT="$2"
      shift 2
      ;;
    *)
      usage
      ;;
  esac
done

# The web port must be an unprivileged TCP port that browsers will open and that the relay is not
# about to bind. Browsers refuse the Fetch standard's "bad ports"; these are the ones from 1024 up.
BROWSER_BLOCKED_PORTS=(1719 1720 1723 2049 3659 4045 4190 5060 5061 6000 6566 6665 6666 6667 6668 6669 6679 6697 10080)
if [[ ! "$WEB_PORT" =~ ^[0-9]{1,5}$ ]] || ((10#$WEB_PORT < 1024 || 10#$WEB_PORT > 65535)); then
  echo "--web-port must be an integer from 1024 to 65535" >&2
  usage
fi
WEB_PORT=$((10#$WEB_PORT))
for port in "${RELAY_PORTS[@]}"; do
  if [[ "$WEB_PORT" -eq "$port" ]]; then
    echo "--web-port must not be one of the relay ports ${RELAY_PORTS[0]} to ${RELAY_PORTS[5]}" >&2
    usage
  fi
done
for port in "${BROWSER_BLOCKED_PORTS[@]}"; do
  if [[ "$WEB_PORT" -eq "$port" ]]; then
    echo "--web-port $WEB_PORT is a port browsers refuse to open; pick another" >&2
    usage
  fi
done
# Base 10 and at most one day, so the deadline arithmetic below can neither misread nor overflow it.
if [[ ! "$RELAY_READY_TIMEOUT" =~ ^[0-9]{1,5}$ ]] || ((10#$RELAY_READY_TIMEOUT < 1 || 10#$RELAY_READY_TIMEOUT > 86400)); then
  echo "DEMO_RELAY_READY_TIMEOUT must be a whole number of seconds from 1 to 86400" >&2
  exit 64
fi
RELAY_READY_TIMEOUT=$((10#$RELAY_READY_TIMEOUT))

# The demo relay must never act on, or be configured from, a real carrier deployment or a live
# Phoenix endpoint in this shell. The fixture step boots the whole umbrella, whose runtime config
# reads these variables: an inherited manifest and operator root would make it reconcile that
# deployment's journal and replace its incarnation marker outside the temp directory.
for var in $(compgen -e); do
  case "$var" in
    LATTICE_CARRIER_*) unset "$var" ;;
  esac
done
unset RELEASE_ROOT RELEASE_NAME PHX_SERVER PORT

# The one-time setup from the guide must have run; this script does not install packages or build the clients.
missing=()
# The relay scripts resolve mix the same way (scripts/demo_ecosystem_env.sh); a subshell keeps its
# exit-on-missing from ending this script before the full list is printed.
# shellcheck source=scripts/demo_ecosystem_env.sh
(source scripts/demo_ecosystem_env.sh) >/dev/null 2>&1 || missing+=("mix (install Elixir, or set MIX)")
[[ -d deps ]] || missing+=("deps/ (mix deps.get)")
[[ -d "_build/${MIX_ENV:-dev}/lib/lattice_carrier_server" ]] || missing+=("_build/${MIX_ENV:-dev} (mix compile)")
# The client's only ESM entry point; the starter's pages cannot load without it.
[[ -f clients/lattice-client/dist/src/index.js ]] ||
  missing+=("clients/lattice-client/dist/src/index.js (lattice-client ci + build)")
[[ -d clients/lattice-shell-kit/node_modules ]] || missing+=("clients/lattice-shell-kit/node_modules (npm ci)")
[[ -e clients/lattice-browser-starter/node_modules/.bin/vite ]] ||
  missing+=("clients/lattice-browser-starter/node_modules (npm ci)")
command -v curl >/dev/null 2>&1 || missing+=("curl on PATH")
command -v lsof >/dev/null 2>&1 || missing+=("lsof on PATH")
command -v npm >/dev/null 2>&1 || missing+=("npm on PATH (Node 22.12 or later)")
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "The one-time setup is incomplete. Missing:" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  echo "Run the setup block in docs/treehouse_demo_quickstart.md from the repository root, then retry." >&2
  exit 1
fi

# A listener already on one of our ports would make the printed URLs lie.
# lsof exits 0 when it finds a listener and 1 when it finds none; anything else, or an error message
# with exit 1, means the port could not be inspected, so the launcher stops rather than guess.
for port in "${RELAY_PORTS[@]}" "$WEB_PORT"; do
  rc=0
  lsof_err="$(lsof -w -nP -iTCP:"$port" -sTCP:LISTEN 2>&1 >/dev/null)" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    echo "Port $port is already in use; stop that process first." >&2
    exit 1
  fi
  if [[ "$rc" -ne 1 || -n "$lsof_err" ]]; then
    echo "Could not check whether port $port is free (lsof exit $rc); stopping." >&2
    [[ -n "$lsof_err" ]] && printf '  lsof: %s\n' "$lsof_err" >&2
    exit 1
  fi
done

# The carrier server refuses a manifest unless every ancestor directory is a real directory owned by
# root or by us with no group or other write bit (LatticeCarrierServer.Manifest). Linux /tmp is
# 01777, so it never qualifies; pick the first candidate whose whole chain does.
file_owner_mode() {
  if stat -c '%u %a' / >/dev/null 2>&1; then
    stat -c '%u %a' "$1"
  else
    stat -f '%u %Lp' "$1"
  fi
}

trusted_chain() {
  local dir="$1" me owner mode
  me="$(id -u)"
  while :; do
    [[ -d "$dir" && ! -L "$dir" ]] || return 1
    read -r owner mode < <(file_owner_mode "$dir") || return 1
    [[ "$owner" == 0 || "$owner" == "$me" ]] || return 1
    ((8#$mode & 8#022)) && return 1
    [[ "$dir" == / ]] && return 0
    dir="$(dirname "$dir")"
  done
}

DEMO_TMP=""
TMP_PARENT=""
RELAY_PID=""
WEB_PID=""
DRAIN_PID=""

# Print a pid and all of its descendants (the relay's BEAM is a grandchild of the shell).
descendants() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null || true); do
    echo "$child"
    descendants "$child"
  done
}

cleanup() {
  trap - EXIT INT TERM HUP
  # A closed terminal or output pipe must not stop the cleanup half way: ignore SIGPIPE and let
  # the messages fail quietly.
  trap '' PIPE
  { echo ""; echo "Shutting down the Treehouse demo..."; } 2>/dev/null || true
  local web_tree=""
  if [[ -n "$WEB_PID" ]]; then
    # The starter also runs in its own process group (set -m), so signalling the group reaches Vite
    # even after npm has died and Vite was reparented; the descendant list is a second net.
    web_tree="$(descendants "$WEB_PID")"
    kill -- "-$WEB_PID" 2>/dev/null || true
    # shellcheck disable=SC2086 # $web_tree is a whitespace-separated pid list
    kill "$WEB_PID" $web_tree 2>/dev/null || true
  fi
  [[ -n "$DRAIN_PID" ]] && kill "$DRAIN_PID" 2>/dev/null || true
  # Closing the relay's stdin is how its entrypoint is told to stop. Only this shell holds the
  # write end (the other children start with 4>&-), so the close delivers EOF.
  exec 4>&- 2>/dev/null || true
  if [[ -n "$RELAY_PID" ]]; then
    local _ tree
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$RELAY_PID" 2>/dev/null || break
      sleep 0.5
    done
    # Backstop: the relay runs in its own process group (set -m), so stop the whole group and
    # any remaining descendants, including the BEAM.
    tree="$(descendants "$RELAY_PID")"
    kill -- "-$RELAY_PID" 2>/dev/null || true
    # shellcheck disable=SC2086 # $tree is a whitespace-separated pid list
    kill "$RELAY_PID" $tree 2>/dev/null || true
    sleep 1
    kill -9 -- "-$RELAY_PID" 2>/dev/null || true
    # shellcheck disable=SC2086
    [[ -n "$tree" ]] && kill -9 $tree 2>/dev/null || true
  fi
  if [[ -n "$WEB_PID" ]]; then
    kill -9 -- "-$WEB_PID" 2>/dev/null || true
    # shellcheck disable=SC2086
    [[ -n "$web_tree" ]] && kill -9 $web_tree 2>/dev/null || true
  fi
  exec 3<&- 2>/dev/null || true
  # Delete only the directory this script created: a fresh treehouse-demo.* child of TMP_PARENT.
  if [[ -n "$DEMO_TMP" && "$DEMO_TMP" == "$TMP_PARENT"/treehouse-demo.* && -d "$DEMO_TMP" && ! -L "$DEMO_TMP" ]]; then
    rm -rf "$DEMO_TMP"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# Closing the terminal (HUP) or the reader of this script's output (PIPE) would otherwise end the
# shell without running cleanup, leaving the relay, Vite and the temp directory behind.
trap 'exit 129' HUP
trap 'exit 141' PIPE

# Create the fixture directory under the first candidate whose whole chain the relay accepts and
# where mktemp succeeds; an unwritable candidate falls through to the next. The root directory is
# never used, so the created path always starts with "$TMP_PARENT/treehouse-demo." exactly.
TMP_PARENT=""
for candidate in "${TMPDIR:-}" "${XDG_RUNTIME_DIR:-}" /tmp; do
  [[ -n "$candidate" && -d "$candidate" ]] || continue
  resolved="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
  [[ -n "$resolved" && "$resolved" != / ]] || continue
  trusted_chain "$resolved" || continue
  created="$(mktemp -d "$resolved/treehouse-demo.XXXXXX" 2>/dev/null)" || continue
  if [[ -z "$created" || "$created" != "$resolved"/treehouse-demo.* || ! -d "$created" || -L "$created" ]]; then
    # Not the path we asked for; remove it only if it is the empty directory mktemp just made.
    [[ -n "$created" && -d "$created" && ! -L "$created" ]] && { rmdir "$created" 2>/dev/null || true; }
    continue
  fi
  TMP_PARENT="$resolved"
  DEMO_TMP="$created"
  break
done
if [[ -z "$DEMO_TMP" ]]; then
  echo "No temporary directory the relay accepts: \$TMPDIR, \$XDG_RUNTIME_DIR and /tmp are each missing," >&2
  echo "not writable, or have an ancestor that is group or other writable. Set TMPDIR to a directory only" >&2
  echo "you can write (for example: mkdir -m 700 -p \"\$HOME/.treehouse-demo-tmp\" && export TMPDIR=\"\$HOME/.treehouse-demo-tmp\")." >&2
  exit 1
fi

export DEMO_ECOSYSTEM_DIR="$DEMO_TMP/demo_ecosystem"
# The browser demo is loopback only: an inherited public origin would publish remote routes, and an
# inherited seed export would write demo seeds. Neither belongs in this launcher.
unset DEMO_PUBLIC_ORIGIN DEMO_EXPORT_SEEDS
RELAY_IN="$DEMO_TMP/relay.in"
RELAY_OUT="$DEMO_TMP/relay.out"
mkfifo "$RELAY_IN" "$RELAY_OUT"

# Job control gives the relay its own process group, so a terminal Ctrl-C reaches only this
# script (which then stops the relay on purpose) and not the BEAM's BREAK handler.
set -m

scripts/demo_ecosystem_relay.sh --reset < "$RELAY_IN" > "$RELAY_OUT" 2>&1 &
RELAY_PID=$!
exec 4> "$RELAY_IN"
# One read end held for the whole run: the ready loop and the log drain share it, so the relay's
# output FIFO always has a reader.
exec 3< "$RELAY_OUT"

READY=0
ready_deadline=$((SECONDS + RELAY_READY_TIMEOUT))
while :; do
  remaining=$((ready_deadline - SECONDS))
  ((remaining > 0)) || break
  IFS= read -r -t "$remaining" -u 3 line || break
  echo "[relay] $line"
  if [[ "$line" == PILOT_READY* ]]; then
    READY=1
    break
  fi
done

if [[ "$READY" -ne 1 ]]; then
  echo "Demo relay failed to start within ${RELAY_READY_TIMEOUT} seconds." >&2
  exit 1
fi

# Drain relay logs in the background so its pipe never blocks.
(while IFS= read -r line; do echo "[relay] $line"; done <&3) 4>&- &
DRAIN_PID=$!

# --strictPort: the URL printed below must be the one the starter listens on. stdin is /dev/null: the
# starter runs in a background process group, and reading the terminal there would stop it (SIGTTIN).
npm --prefix clients/lattice-browser-starter run dev -- --port "$WEB_PORT" --strictPort < /dev/null 3<&- 4>&- &
WEB_PID=$!

# Ready means our starter answers: it serves this run's own fixture file at /demo-endpoints.json,
# which an unrelated server on the port cannot, and the npm child is still running.
endpoints_probe="$DEMO_TMP/endpoints.probe"
deadline=$((SECONDS + 60))
while :; do
  if ! kill -0 "$WEB_PID" 2>/dev/null; then
    echo "The browser starter exited before it was ready; see its output above." >&2
    exit 1
  fi
  if curl --noproxy '*' --silent --fail --output "$endpoints_probe" --max-time 2 "http://127.0.0.1:${WEB_PORT}/demo-endpoints.json" &&
    cmp -s "$endpoints_probe" "$DEMO_ECOSYSTEM_DIR/demo-endpoints.json" &&
    kill -0 "$WEB_PID" 2>/dev/null; then
    break
  fi
  if ((SECONDS >= deadline)); then
    echo "The browser starter did not answer within 60 seconds." >&2
    exit 1
  fi
  sleep 1
done

echo ""
echo "============================================================================"
echo "  Treehouse two-participant demo is running (loopback, plaintext, demo keys)"
echo "============================================================================"
echo "  First participant (founder):   http://127.0.0.1:${WEB_PORT}/?role=founder"
echo "  Second participant (neighbor): http://127.0.0.1:${WEB_PORT}/?role=neighbor"
echo "  Relay health:                  http://127.0.0.1:${RELAY_PORT}/readyz"
echo "  Next: open each URL in its own private window or browser profile. The relay"
echo "  starts empty each launch. Private windows of one browser can share one private"
echo "  session until the last one closes (Chrome's do), so before this launch every private window"
echo "  of that browser must have been closed (or use profiles with no data for this"
echo "  address); a session kept from an earlier launch holds history this relay lacks."
echo "============================================================================"
echo "Press Ctrl-C to stop both services."
echo ""

# Supervise: the demo needs both, so one exiting stops the other (bash 3.2 has no `wait -n`).
while true; do
  if ! kill -0 "$RELAY_PID" 2>/dev/null; then echo "The relay exited; stopping." >&2; exit 1; fi
  if ! kill -0 "$WEB_PID" 2>/dev/null; then echo "The browser starter exited; stopping." >&2; exit 1; fi
  sleep 1
done
