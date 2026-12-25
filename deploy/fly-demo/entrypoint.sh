#!/usr/bin/env bash
set -euo pipefail

# On Fly.io, mounted volumes at /data start owned by root. Fix ownership once and
# immediately drop privileges to the non-root `lattice` user (uid 1000) so
# LatticeCarrierServer.Manifest's 0700/0600 uid checks and Linux fsync work natively.
if [[ "$(id -u)" -eq 0 ]]; then
  mkdir -p /data
  chown -R lattice:lattice /data
  chmod 755 /data
  exec setpriv --reuid=1000 --regid=1000 --clear-groups -- /app/entrypoint.sh "$@"
fi

cd /app
export HOME=/home/lattice
export MIX_ENV=prod
export SECRET_KEY_BASE="${SECRET_KEY_BASE:-$(openssl rand -hex 48)}"
export LIVE_VIEW_SIGNING_SALT="${LIVE_VIEW_SIGNING_SALT:-$(openssl rand -hex 16)}"

# Demo admission (row 621, demo scaffolding). Only an exact "1" turns it on; anything else
# fails closed to off, so the Caddyfile only ever sees exactly 0 or 1.
case "${DEMO_ADMISSION:-0}" in
  1) ADMIT=1 ;;
  0 | "") ADMIT=0 ;;
  *)
    echo "DEMO_ADMISSION must be 0 or 1 (got '${DEMO_ADMISSION}'); demo admission stays off." >&2
    ADMIT=0
    ;;
esac
export DEMO_ADMISSION="$ADMIT"
ADMIT_PORT=4210

# Row 703: the visitor address Caddy puts in X-Lattice-Source for the relay's per-source limits.
# On Fly the direct peer of Caddy is Fly's proxy, which names the client in Fly-Client-IP.
if [[ -n "${FLY_APP_NAME:-}" ]]; then
  export LATTICE_SOURCE_VALUE='{http.request.header.Fly-Client-IP}'
else
  export LATTICE_SOURCE_VALUE='{http.request.remote.host}'
fi

# Demo slots (row 623, demo scaffolding), parsed exactly like DEMO_ADMISSION. Slots ride on the
# admit listener, so DEMO_SLOTS=1 with admission off stays off. fly.toml does not set it.
case "${DEMO_SLOTS:-0}" in
  1) SLOTS=1 ;;
  0 | "") SLOTS=0 ;;
  *)
    echo "DEMO_SLOTS must be 0 or 1 (got '${DEMO_SLOTS}'); demo slots stay off." >&2
    SLOTS=0
    ;;
esac
if [[ "$SLOTS" == 1 && "$ADMIT" != 1 ]]; then
  echo "DEMO_SLOTS=1 needs DEMO_ADMISSION=1; demo slots stay off." >&2
  SLOTS=0
fi
export DEMO_SLOTS="$SLOTS"
SLOT_BASE_PORT=4220

# The fixture lives at one fixed path on the volume. Caddy serves the endpoint summary and the public
# seeds from it, and the prepare lock is its sibling. Another DEMO_ECOSYSTEM_DIR is refused rather
# than followed: Caddy would keep serving this path, and a path under the web root would publish
# every seed file.
DEMO_DIR="/data/demo_ecosystem"
if [[ -n "${DEMO_ECOSYSTEM_DIR:-}" && "$DEMO_ECOSYSTEM_DIR" != "$DEMO_DIR" ]]; then
  echo "DEMO_ECOSYSTEM_DIR is not supported in this image: the fixture is always ${DEMO_DIR}." >&2
  exit 1
fi
FLY_HOST="${PHX_HOST:-${FLY_APP_NAME:+${FLY_APP_NAME}.fly.dev}}"
PUBLIC_ORIGIN="${DEMO_PUBLIC_ORIGIN:-${FLY_HOST:+https://${FLY_HOST}}}"

mkdir -p "$DEMO_DIR"
chmod 700 "$DEMO_DIR"

# There is no adoption branch: a volume without the completion marker is refused by the prepare
# script, and a fixture that was not prepared with random keys never serves a public origin or
# exports seeds. A new image never serves an old fixture.

# A prepare that died with the machine leaves its lock on the volume, and the script never removes a
# lock it did not take. Nothing else in this container runs a prepare, so at boot the lock is stale.
rm -rf "${DEMO_DIR}.prepare.lock"

echo "Preparing demo ecosystem in ${DEMO_DIR} (public origin: ${PUBLIC_ORIGIN:-loopback})..."
PREP_ARGS=(--dir "$DEMO_DIR" --export-demo-seeds)
if [[ -n "$PUBLIC_ORIGIN" ]]; then
  PREP_ARGS+=(--public-origin "$PUBLIC_ORIGIN")
fi
# A new DEMO_FIXTURE_RESET_TOKEN regenerates the fixture once (every key and replica id changes); a
# token the marker already records, or none, keeps it. Set it with `fly deploy -e`. The reset runs
# here, at the first boot of an image that refuses the old fixture, because that machine cannot be
# reached to reset by hand. A crash mid-reset leaves no marker, so the next boot repeats it.
# The token is passed as one --name=value word: as a separate word, a token that starts with a
# dash would be read as a switch and stop the boot.
if [[ -n "${DEMO_FIXTURE_RESET_TOKEN:-}" ]]; then
  PREP_ARGS+=("--reset-token=${DEMO_FIXTURE_RESET_TOKEN}")
fi
mix run --no-compile scripts/demo_ecosystem_prepare.exs "${PREP_ARGS[@]}"

RELAY_IN="$(mktemp -u)"
mkfifo "$RELAY_IN"
exec 4<> "$RELAY_IN"

echo "Starting LatticeCarrierServer (all 5 replicas on loopback 4201..4205, health on 4200)..."
if [[ "$DEMO_ADMISSION" == 1 ]]; then
  echo "Demo admission ON (demo scaffolding): POST /demo/admit admits any public key to treehouse_space and treehouse_thread; admit listener 127.0.0.1:${ADMIT_PORT}. The relay operator can read every stored operation and can withhold any of them."
  SLOT_ARGS=()
  if [[ "$DEMO_SLOTS" == 1 ]]; then
    SLOT_ARGS=(--slots-dir "${DEMO_DIR}/slots" --slot-base-port "$SLOT_BASE_PORT")
    if [[ -n "$PUBLIC_ORIGIN" ]]; then
      SLOT_ARGS+=(--slot-public-origin "$PUBLIC_ORIGIN")
    fi
    echo "Demo slots ON (demo scaffolding): POST /demo/slots/claim lets an admitted key claim one of 16 slots (loopback 127.0.0.1:$((SLOT_BASE_PORT + 1))..$((SLOT_BASE_PORT + 16)), routed at /ws/slot/NN). The relay operator can read every operation stored in a slot and can withhold any of them."
  else
    echo "Demo slots off."
  fi
  mix run --no-compile --no-start scripts/demo_relay_node.exs "${DEMO_DIR}/manifest.json" \
    --admit-instances treehouse_space,treehouse_thread --admit-port "$ADMIT_PORT" \
    --source-header x-lattice-source \
    ${SLOT_ARGS[@]+"${SLOT_ARGS[@]}"} < "$RELAY_IN" &
else
  echo "Demo admission off."
  mix run --no-compile --no-start -e '
  Enum.each([Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool], &Code.ensure_loaded!/1)
  Application.put_env(:lattice_carrier_server, :source_header, "x-lattice-source")
  Code.require_file("apps/lattice_carrier_server/priv/pilot_node.exs")
' -- "${DEMO_DIR}/manifest.json" < "$RELAY_IN" &
fi
RELAY_PID=$!

cleanup() {
  echo "Shutting down..."
  [[ -n "${CADDY_PID:-}" ]] && kill "$CADDY_PID" 2>/dev/null || true
  [[ -n "${LV_PID:-}" ]] && kill "$LV_PID" 2>/dev/null || true
  exec 4>&- 2>/dev/null || true
  kill "$RELAY_PID" 2>/dev/null || true
  rm -f "$RELAY_IN"
}
# cleanup runs once, on exit. A signal has to end the script itself: a trap that only cleaned up would return
# into the readiness loops below, which would then wait out their timeouts on children already killed.
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

READY=0
for _ in $(seq 1 45); do
  CODE="$(curl -s --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:4200/readyz || echo 0)"
  if [[ "$CODE" == "204" ]]; then
    READY=1
    break
  fi
  sleep 1
done

if [[ "$READY" -ne 1 ]]; then
  echo "Carrier relay failed to become ready (/readyz != 204)" >&2
  exit 1
fi
echo "Carrier relay ready (/readyz=204)."

if [[ "$DEMO_ADMISSION" == 1 ]]; then
  # A GET never admits; the listener answers it 405.
  ADMIT_READY=0
  for _ in $(seq 1 15); do
    CODE="$(curl -s --max-time 5 -o /dev/null -w "%{http_code}" "http://127.0.0.1:${ADMIT_PORT}/demo/admit" || echo 0)"
    if [[ "$CODE" == "405" ]]; then
      ADMIT_READY=1
      break
    fi
    sleep 1
  done
  if [[ "$ADMIT_READY" -ne 1 ]]; then
    echo "Demo admit listener failed to become ready (GET /demo/admit != 405)" >&2
    exit 1
  fi
  echo "Demo admit listener ready (GET=405)."
  if [[ "$DEMO_SLOTS" == 1 ]]; then
    CODE="$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${ADMIT_PORT}/demo/slots/claim" || echo 0)"
    if [[ "$CODE" != "405" ]]; then
      echo "Demo slot claim route failed to answer (GET /demo/slots/claim != 405)" >&2
      exit 1
    fi
    echo "Demo slot claim route ready (GET=405)."
  fi
fi

export PORT=4120
export PHX_SERVER=true
export PHX_HOST="${FLY_HOST:-localhost}"

echo "Starting Township Phoenix LiveView on 127.0.0.1:4120 (PHX_HOST=${PHX_HOST})..."
mix run --no-compile --no-start --no-halt scripts/demo_ecosystem_township_live.exs "$DEMO_DIR" &
LV_PID=$!

# Fly probes only the carrier's /livez, so a LiveView that never answers must stop the boot here
# rather than leave Caddy proxying /township to nothing.
LV_READY=0
for _ in $(seq 1 30); do
  CODE="$(curl -s --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:4120/township || echo 0)"
  if [[ "$CODE" == "200" ]]; then
    LV_READY=1
    echo "Township LiveView ready."
    break
  fi
  kill -0 "$LV_PID" 2>/dev/null || break
  sleep 1
done

if [[ "$LV_READY" -ne 1 ]]; then
  echo "Township LiveView failed to become ready (/township != 200)" >&2
  exit 1
fi

echo "Starting Caddy reverse proxy on :8080..."
caddy run --config /app/Caddyfile --adapter caddyfile &
CADDY_PID=$!

# This shell stays as the supervisor. Fly probes only the carrier's /livez through Caddy, so a LiveView that
# died later would leave /township answering proxy errors on a machine Fly still calls healthy. When any of the
# three ends, the script exits non-zero (cleanup stops the other two) and Fly restarts the machine.
set +e
wait -n "$RELAY_PID" "$LV_PID" "$CADDY_PID"
STATUS=$?
set -e
for NAME_PID in "carrier relay:$RELAY_PID" "Township LiveView:$LV_PID" "Caddy:$CADDY_PID"; do
  kill -0 "${NAME_PID##*:}" 2>/dev/null || echo "${NAME_PID%%:*} exited (wait status ${STATUS}); stopping the machine's processes." >&2
done
exit 1
