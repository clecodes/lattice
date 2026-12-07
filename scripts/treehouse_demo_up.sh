#!/usr/bin/env bash
set -euo pipefail

# One-command launcher for the two-participant Treehouse browser demo (plan 699):
#   1. the local demo relay on 127.0.0.1:4200..4205 (fixture in a fresh temp directory)
#   2. the browser starter's Vite dev server on http://127.0.0.1:5180/
# Open the two printed URLs in two browser profiles or private windows. Loopback only: it does not
# start a simulator, does not reach the public relay and keeps its fixture in a temp directory that
# it deletes on exit. It does not install packages or build the clients; it checks the one-time setup
# from the guide and stops before starting the relay if a piece is missing. The relay's fixture step
# (`mix run`) may still recompile Elixir sources that changed since the last `mix compile`.
# Guide: docs/treehouse_demo_quickstart.md
#
# Usage:
#   scripts/treehouse_demo_up.sh [--web-port <port>]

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

# The web port must be a real TCP port and must not be one the relay is about to bind.
if [[ ! "$WEB_PORT" =~ ^[0-9]{1,5}$ ]] || ((10#$WEB_PORT < 1 || 10#$WEB_PORT > 65535)); then
  echo "--web-port must be an integer from 1 to 65535" >&2
  usage
fi
WEB_PORT=$((10#$WEB_PORT))
for port in "${RELAY_PORTS[@]}"; do
  if [[ "$WEB_PORT" -eq "$port" ]]; then
    echo "--web-port must not be one of the relay ports ${RELAY_PORTS[0]} to ${RELAY_PORTS[5]}" >&2
    usage
  fi
done
if [[ ! "$RELAY_READY_TIMEOUT" =~ ^[0-9]+$ ]] || ((RELAY_READY_TIMEOUT < 1)); then
  echo "DEMO_RELAY_READY_TIMEOUT must be a positive number of seconds" >&2
  exit 64
fi

# The one-time setup from the guide must have run; this script does not install packages or build the clients.
missing=()
[[ -d deps ]] || missing+=("deps/ (mix deps.get)")
[[ -d clients/lattice-client/dist ]] || missing+=("clients/lattice-client/dist (lattice-client ci + build)")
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
for port in "${RELAY_PORTS[@]}" "$WEB_PORT"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port $port is already in use; stop that process first." >&2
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

TMP_PARENT=""
for candidate in "${TMPDIR:-}" "${XDG_RUNTIME_DIR:-}" /tmp; do
  [[ -n "$candidate" && -d "$candidate" ]] || continue
  resolved="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
  [[ -n "$resolved" ]] || continue
  if trusted_chain "$resolved"; then
    TMP_PARENT="$resolved"
    break
  fi
done
if [[ -z "$TMP_PARENT" ]]; then
  echo "No temporary directory the relay accepts: \$TMPDIR, \$XDG_RUNTIME_DIR and /tmp are each missing" >&2
  echo "or have an ancestor that is group or other writable. Set TMPDIR to a directory only you can" >&2
  echo "write (for example: mkdir -m 700 -p \"\$HOME/.treehouse-demo-tmp\" && export TMPDIR=\"\$HOME/.treehouse-demo-tmp\")." >&2
  exit 1
fi

DEMO_TMP=""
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
  trap - EXIT INT TERM
  echo ""
  echo "Shutting down the Treehouse demo..."
  [[ -n "$WEB_PID" ]] && { descendants "$WEB_PID" | xargs kill 2>/dev/null || true; kill "$WEB_PID" 2>/dev/null || true; }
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
  exec 3<&- 2>/dev/null || true
  # Delete only the directory this script created: a fresh treehouse-demo.* child of TMP_PARENT.
  if [[ -n "$DEMO_TMP" && "$DEMO_TMP" == "$TMP_PARENT"/treehouse-demo.* && -d "$DEMO_TMP" && ! -L "$DEMO_TMP" ]]; then
    rm -rf "$DEMO_TMP"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# mktemp runs on its own so a failure stops the script (set -e) instead of yielding an empty path.
created="$(mktemp -d "$TMP_PARENT/treehouse-demo.XXXXXX")"
if [[ -z "$created" || "$created" != "$TMP_PARENT"/treehouse-demo.* || ! -d "$created" || -L "$created" ]]; then
  echo "Could not create a temporary directory under $TMP_PARENT." >&2
  exit 1
fi
DEMO_TMP="$created"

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
  if curl --silent --fail --output "$endpoints_probe" --max-time 2 "http://127.0.0.1:${WEB_PORT}/demo-endpoints.json" &&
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
echo "  Next: open each URL in its own new private window (or a profile with no"
echo "  data for this address). The relay starts empty each launch, so do not"
echo "  reuse a window or profile from an earlier launch."
echo "============================================================================"
echo "Press Ctrl-C to stop both services."
echo ""

# Supervise: the demo needs both, so one exiting stops the other (bash 3.2 has no `wait -n`).
while true; do
  if ! kill -0 "$RELAY_PID" 2>/dev/null; then echo "The relay exited; stopping." >&2; exit 1; fi
  if ! kill -0 "$WEB_PID" 2>/dev/null; then echo "The browser starter exited; stopping." >&2; exit 1; fi
  sleep 1
done
