#!/usr/bin/env bash
set -euo pipefail

# One-command launcher for the two-participant Treehouse browser demo (plan 699):
#   1. the local demo relay on 127.0.0.1:4200..4205 (fixture in a fresh temp directory)
#   2. the browser starter's Vite dev server on http://127.0.0.1:5180/
# Open the two printed URLs in two browser profiles or private windows. Loopback only: it does not
# start a simulator, does not reach the public relay and writes nothing outside a temp directory.
# Guide: docs/treehouse_demo_quickstart.md
#
# Usage:
#   scripts/treehouse_demo_up.sh [--web-port <port>]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

WEB_PORT=5180
RELAY_PORT=4200

while [[ $# -gt 0 ]]; do
  case "$1" in
    --web-port)
      WEB_PORT="${2:?--web-port needs a port}"
      shift 2
      ;;
    *)
      echo "usage: $0 [--web-port <port>]" >&2
      exit 64
      ;;
  esac
done

# A listener already on one of our ports would make the printed URLs lie.
for port in "$RELAY_PORT" "$WEB_PORT"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port $port is already in use; stop that process first." >&2
    exit 1
  fi
done

# Resolve symlinks (macOS /var is /private/var): the carrier server checks every ancestor of the manifest.
DEMO_TMP="$(cd "$(mktemp -d)" && pwd -P)"
export DEMO_ECOSYSTEM_DIR="$DEMO_TMP/demo_ecosystem"
RELAY_IN="$DEMO_TMP/relay.in"
RELAY_OUT="$DEMO_TMP/relay.out"
mkfifo "$RELAY_IN" "$RELAY_OUT"

RELAY_PID=""
WEB_PID=""

cleanup() {
  echo ""
  echo "Shutting down the Treehouse demo..."
  [[ -n "$WEB_PID" ]] && kill "$WEB_PID" 2>/dev/null || true
  # Closing the relay's stdin is how its entrypoint is told to stop; the kill is a backstop.
  exec 4>&- 2>/dev/null || true
  [[ -n "$RELAY_PID" ]] && kill "$RELAY_PID" 2>/dev/null || true
  rm -rf "$DEMO_TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

scripts/demo_ecosystem_relay.sh --reset < "$RELAY_IN" > "$RELAY_OUT" 2>&1 &
RELAY_PID=$!
exec 4> "$RELAY_IN"

READY=0
while IFS= read -r -t 600 line; do
  echo "[relay] $line"
  if [[ "$line" == PILOT_READY* ]]; then
    READY=1
    break
  fi
done < "$RELAY_OUT"

if [[ "$READY" -ne 1 ]]; then
  echo "Demo relay failed to start." >&2
  exit 1
fi

# Drain relay logs in the background so its pipe never blocks.
(while IFS= read -r line; do echo "[relay] $line"; done < "$RELAY_OUT") &

# --strictPort: the URL printed below must be the one the starter listens on.
npm --prefix clients/lattice-browser-starter run dev -- --port "$WEB_PORT" --strictPort &
WEB_PID=$!

deadline=$((SECONDS + 60))
until curl --silent --fail --output /dev/null --max-time 2 "http://127.0.0.1:${WEB_PORT}/"; do
  if ! kill -0 "$WEB_PID" 2>/dev/null; then
    echo "The browser starter exited before it was ready; see its output above." >&2
    exit 1
  fi
  if (( SECONDS >= deadline )); then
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
echo "  Next: open each URL in its own browser profile or private window."
echo "============================================================================"
echo "Press Ctrl-C to stop both services."
echo ""

# Supervise: the demo needs both, so one exiting stops the other (bash 3.2 has no `wait -n`).
while true; do
  if ! kill -0 "$RELAY_PID" 2>/dev/null; then echo "The relay exited; stopping." >&2; exit 1; fi
  if ! kill -0 "$WEB_PID" 2>/dev/null; then echo "The browser starter exited; stopping." >&2; exit 1; fi
  sleep 1
done
