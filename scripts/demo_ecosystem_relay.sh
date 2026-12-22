#!/usr/bin/env bash
set -euo pipefail

# Unified local demo relay for the Lattice multi-app demo ecosystem
# (Treehouse Space+Thread, Township Matter, Toolshed Shed+Tool).
#
# Usage:
#   scripts/demo_ecosystem_relay.sh [--reset] [--dir <path>] [--base-port <port>]
#                                   [--derive-keys]
#                                   [--demo-admission [--admit-port <port>]
#                                    [--demo-slots [--slot-base-port <port>]]]
#
# Assisted demo only: plaintext loopback WebSocket, static routes. Keys are random per fixture;
# --derive-keys makes every key a hash of a public string, for a repeatable local fixture only.
#
# --demo-admission (row 621, demo scaffolding) also serves a loopback admit endpoint
# (POST http://127.0.0.1:<admit-port>/demo/admit, default port 4210) through which any
# local caller can admit a fresh public key to the two Treehouse routes. The relay
# operator can read every stored operation and can withhold any of them; an admitted key
# gains no semantic authority. Without the flag the relay starts exactly as before.
#
# --demo-slots (row 623, demo scaffolding; requires --demo-admission) also serves the
# labelled demo slot pool: an admitted key claims one of 16 slots through
# POST http://127.0.0.1:<admit-port>/demo/slots/claim with its bounded Space or Thread
# genesis and gets its own loopback carrier route (127.0.0.1:<slot-base-port + n>, default
# base 4220). Claims and slot logs live in <dir>/slots and survive restarts; to reset the
# slots only, stop the relay and remove that directory. The relay operator can read every
# stored operation in every slot and can withhold any of them; every admitted key (anyone
# can admit one) can read every slot.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/demo_ecosystem_env.sh
source "$ROOT_DIR/scripts/demo_ecosystem_env.sh"

DEMO_DIR="${DEMO_ECOSYSTEM_DIR:-output/demo_ecosystem}"
PREPARE_ARGS=()
DEMO_ADMISSION=0
ADMIT_PORT=4210
ADMIT_PORT_SET=0
DEMO_SLOTS=0
SLOT_BASE_PORT=4220
SLOT_BASE_PORT_SET=0

usage() {
  echo "usage: $0 [--reset] [--dir <path>] [--base-port <port>] [--derive-keys] [--demo-admission [--admit-port <port>] [--demo-slots [--slot-base-port <port>]]]" >&2
  exit 64
}

# An option that takes a value must have one; a missing value is a usage error.
need_value() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    usage
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reset)
      PREPARE_ARGS+=("--reset")
      shift
      ;;
    --dir)
      need_value "$@"
      DEMO_DIR="$2"
      PREPARE_ARGS+=("--dir" "$2")
      shift 2
      ;;
    --base-port)
      need_value "$@"
      PREPARE_ARGS+=("--base-port" "$2")
      shift 2
      ;;
    --derive-keys)
      PREPARE_ARGS+=("--derive-keys")
      shift
      ;;
    --demo-admission)
      DEMO_ADMISSION=1
      shift
      ;;
    --admit-port)
      need_value "$@"
      ADMIT_PORT="$2"
      ADMIT_PORT_SET=1
      shift 2
      ;;
    --demo-slots)
      DEMO_SLOTS=1
      shift
      ;;
    --slot-base-port)
      need_value "$@"
      SLOT_BASE_PORT="$2"
      SLOT_BASE_PORT_SET=1
      shift 2
      ;;
    *)
      usage
      ;;
  esac
done

# --admit-port only configures the admit endpoint; without --demo-admission there is none,
# so refuse instead of silently starting the ordinary relay.
if [[ "$ADMIT_PORT_SET" == 1 && "$DEMO_ADMISSION" != 1 ]]; then
  echo "--admit-port requires --demo-admission" >&2
  usage
fi

# Demo slots ride on the admit listener, so they require demo admission; the base port
# only configures slots.
if [[ "$DEMO_SLOTS" == 1 && "$DEMO_ADMISSION" != 1 ]]; then
  echo "--demo-slots requires --demo-admission" >&2
  usage
fi
if [[ "$SLOT_BASE_PORT_SET" == 1 && "$DEMO_SLOTS" != 1 ]]; then
  echo "--slot-base-port requires --demo-slots" >&2
  usage
fi
# Checked here, before preparation: with --reset preparation deletes and regenerates the
# fixture, and the relay entrypoint would only refuse a bad port after that. 0 asks for an
# ephemeral port.
if [[ "$DEMO_ADMISSION" == 1 ]]; then
  if [[ ! "$ADMIT_PORT" =~ ^[0-9]{1,5}$ ]] || ((10#$ADMIT_PORT > 65535)); then
    echo "--admit-port must be an integer from 0 to 65535" >&2
    usage
  fi
fi
# The slot listeners take base..base+15, so DemoSlots accepts 0 or 1..65519; checked here for
# the same reason as the admit port.
if [[ "$DEMO_SLOTS" == 1 ]]; then
  if [[ ! "$SLOT_BASE_PORT" =~ ^[0-9]{1,5}$ ]] || ((10#$SLOT_BASE_PORT > 65519)); then
    echo "--slot-base-port must be an integer from 0 to 65519" >&2
    usage
  fi
fi

"$MIX" run scripts/demo_ecosystem_prepare.exs ${PREPARE_ARGS[@]+"${PREPARE_ARGS[@]}"}

MANIFEST_PATH="$ROOT_DIR/$DEMO_DIR/manifest.json"
if [[ "$DEMO_DIR" = /* ]]; then
  MANIFEST_PATH="$DEMO_DIR/manifest.json"
fi

echo ""
echo "Starting unified Lattice demo relay (Ctrl-C to stop)..."
echo "Endpoints summary: ${MANIFEST_PATH%manifest.json}demo-endpoints.json"
echo ""

if [[ "$DEMO_ADMISSION" == 1 ]]; then
  SLOT_ARGS=()
  if [[ "$DEMO_SLOTS" == 1 ]]; then
    SLOT_ARGS=(--slots-dir "${MANIFEST_PATH%manifest.json}slots" --slot-base-port "$SLOT_BASE_PORT")
  fi
  # scripts/demo_relay_node.exs preloads the same schemas, enables demo admission for the
  # Treehouse instances only (and the slot pool with --demo-slots), then runs the unchanged
  # pilot_node.exs.
  exec "$MIX" run --no-compile --no-start scripts/demo_relay_node.exs "$MANIFEST_PATH" \
    --admit-instances treehouse_space,treehouse_thread --admit-port "$ADMIT_PORT" \
    ${SLOT_ARGS[@]+"${SLOT_ARGS[@]}"}
fi

# Preload all three product Replica schemas so their command/role atoms are interned
# before `Log.restore/1` (`[:safe]`) and wire decoding run in this fresh BEAM VM.
exec "$MIX" run --no-compile --no-start -e '
  Enum.each([Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool], &Code.ensure_loaded!/1)
  Code.require_file("apps/lattice_carrier_server/priv/pilot_node.exs")
' -- "$MANIFEST_PATH"
