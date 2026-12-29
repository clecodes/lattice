#!/usr/bin/env bash
# Local, Docker-only rehearsal of the Fly testbed deploy and rollback for demo admission
# (row 621/630) and the demo slot pool (row 623). Demo scaffolding. It never talks to Fly and never writes to the public demo
# relay: every container, volume and key here is local and disposable.
#
# Usage: deploy/fly-demo/rehearse.sh [--keep] [--old-ref 91f68015a] [--live-logs <dir>]
#
#   --keep             leave the rehearsal containers and volumes in place for inspection
#   --old-ref <ref>    git ref of the image that is live today (default 91f68015a, whose
#                      deploy files match the live image's blobs)
#   --live-logs <dir>  a directory holding the five live logs (treehouse_space.log,
#                      treehouse_thread.log, township_matter.log, toolshed_shed.log,
#                      toolshed_tool.log), fetched by the operator with `fly ssh sftp get`.
#                      R3 puts them on the old image's volume and prints their op counts; the
#                      new image refuses that volume, and the token boot then replaces them.
#                      Never fetch identities/.
#
# Scenarios, in order, each printing `REHEARSAL PASS <name>` or `REHEARSAL FAIL <name>: <why>`
# (the first failure exits 1; a clean run ends with `REHEARSAL OK`):
#   C1 caddy_only_admit_route_added      R1 fresh_volume_admission_on
#   R2 restart_keeps_logs_forgets_keys   R3 old_volume_refused_then_reset_under_token
#   R4 admission_unset_is_absent         R5 bad_value_fails_off
#   R7 slots_on_claim_join_post          R8 slots_unset_is_absent
#   R9 fixture_check_and_publication_refresh
#   R6 old_image_on_new_volume_serves_no_founder_seed
# (R7, R8 and R9 run before R6, so the old image boots on a volume holding slots/.)
# R1 and R3 also check row 763: the founder seed is a 404, steward, neighbor and observer are
# served, the marker records random keys, a volume from the old image is refused without a reset
# token and regenerated under one, and R9 runs the fixture check and a publication refresh (the
# entrypoint's prepare run, MIX_ENV=prod, mix run --no-compile) in the image.
# R7 also checks the row-642 `DEMO_SLOT_LIMITS` line: the per-slot ceiling and admitted cutoff.
#
# Evidence tier: these are local containers (arm64 on a Mac, amd64 on Fly). They prove the
# wiring logic and log compatibility, not the amd64 build or the hosted network path.
set -euo pipefail

KEEP=0
OLD_REF="91f68015a"
LIVE_LOGS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --old-ref) OLD_REF="${2:?--old-ref needs a git ref}"; shift 2 ;;
    --live-logs) LIVE_LOGS="${2:?--live-logs needs a directory}"; shift 2 ;;
    -h | --help) sed -n '2,34p' "$0"; exit 0 ;;
    *) echo "usage: $0 [--keep] [--old-ref <ref>] [--live-logs <dir>]" >&2; exit 64 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"

NEW_IMG="lattice-demo-rehearsal:new"
OLD_IMG="lattice-demo-rehearsal:old"
VOL_A="lattice-rehearsal-a"
VOL_B="lattice-rehearsal-b"
HOST_PORT=18080
BASE="http://127.0.0.1:${HOST_PORT}"
BOOT_TIMEOUT="${REHEARSAL_BOOT_TIMEOUT:-600}"
FIXTURE=/data/demo_ecosystem
LOG_NAMES=(treehouse_space treehouse_thread township_matter toolshed_shed toolshed_tool)

# Prints `{"<name>.log", <bytes>, <ops>, <quarantined>}` per log. Plain Elixir, no app code, so it
# reads the dumps of either core; RUNBOOK.md runs the same line in the Fly VM.
OPCOUNT_EXS='for p <- Enum.sort(Path.wildcard(~S(/data/demo_ecosystem/logs/*.log))), do: (({:lattice_log_dump_v1, l} = :erlang.binary_to_term(File.read!(p))); IO.inspect({Path.basename(p), File.stat!(p).size, map_size(l.ops), length(l.quarantine)}))'

# Points each endpoint's replica at the replica of the log now on disk (used by --live-logs, whose
# logs carry the live replicas while the rehearsal fixture's endpoints name its own).
RETARGET_EXS='dir = ~S(/data/demo_ecosystem); path = Path.join(dir, ~S(demo-endpoints.json)); summary = JSON.decode!(File.read!(path)); eps = Enum.map(summary[~S(endpoints)], fn ep -> {:lattice_log_dump_v1, l} = :erlang.binary_to_term(File.read!(Path.join([dir, ~S(logs), ep[~S(name)] <> ~S(.log)]))); Map.put(ep, ~S(replica), l.replica) end); File.write!(path, JSON.encode!(Map.put(summary, ~S(endpoints), eps)))'

# Copies the fixture's endpoints to /tmp/hosted-fixture with the live testbed's wss:// routes.
HOSTED_EXS='src = ~S(/data/demo_ecosystem/demo-endpoints.json); dst = ~S(/tmp/hosted-fixture); File.mkdir_p!(dst); summary = JSON.decode!(File.read!(src)); eps = Enum.map(summary[~S(endpoints)], fn ep -> Map.put(ep, ~S(ws_url), ~S(wss://lattice-demo-wss.fly.dev/ws/) <> ep[~S(name)]) end); File.write!(Path.join(dst, ~S(demo-endpoints.json)), JSON.encode!(Map.put(summary, ~S(endpoints), eps)))'

CURRENT=""
fail() {
  echo "REHEARSAL FAIL ${CURRENT}: $*"
  exit 1
}
pass() { echo "REHEARSAL PASS ${CURRENT}"; }

rehearsal_containers() { docker ps -aq --filter "name=^lattice-rehearsal-" 2>/dev/null || true; }

remove_all() {
  local ids
  ids="$(rehearsal_containers)"
  # shellcheck disable=SC2086
  [[ -n "$ids" ]] && docker rm -f $ids >/dev/null 2>&1 || true
  docker volume rm -f "$VOL_A" "$VOL_B" >/dev/null 2>&1 || true
}

WORK="$(mktemp -d)"
cleanup() {
  local status=$?
  if [[ "$KEEP" -eq 1 ]]; then
    echo "Kept containers (docker ps -a --filter name=^lattice-rehearsal-) and volumes ${VOL_A}, ${VOL_B}."
  else
    remove_all
  fi
  echo "Images are kept for faster reruns; remove them with: docker image rm ${NEW_IMG} ${OLD_IMG}"
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- helpers -------------------------------------------------------------------------------

indent() { printf '%s\n' "$1" | sed 's/^/  | /'; }

code() { # <method> <path> [curl args...]: HTTP status through the host-mapped Caddy port
  local method="$1" path="$2"
  shift 2
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X "$method" "$@" "${BASE}${path}" || true
}

bounded() { # <seconds> <command...>: run it, then TERM and KILL it at the bound; 124 if it was stopped
  # A foreground poll, not a watchdog process, so no timer outlives the command (macOS has no
  # `timeout`). A command stopped at the bound fails even if it exits 0 after the TERM.
  local end=$((SECONDS + $1)) pid rc=0 i
  shift
  "$@" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if ((SECONDS >= end)); then
      kill -TERM "$pid" 2>/dev/null || true
      for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null && sleep 0.2; done
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 0.2
  done
  wait "$pid" || rc=$?
  return "$rc"
}

ready_code() { # <container> [bound s]: HTTP status of the in-container /readyz (it is not served publicly)
  # curl waits up to 15 s like `code` (a valid probe can wait on the holder, then the storage
  # check). The whole `docker exec` is bounded (default 20 s), since a stall creating the exec
  # process is outside curl's timer. A failed or stopped exec prints `exec-failed`, never a
  # status it streamed before failing.
  local bound="${2:-20}" out rc=0
  out="$(mktemp "${WORK}/ready.XXXXXX")"
  bounded "$bound" docker exec "$1" curl -s --max-time "$((bound < 15 ? bound : 15))" -o /dev/null \
    -w '%{http_code}' http://127.0.0.1:4200/readyz >"$out" 2>/dev/null || rc=$?
  if ((rc == 0)); then cat "$out"; else printf 'exec-failed'; fi
  rm -f "$out"
}

boot_logs() { # <name>: the container's last 40 log lines, indented, bounded like the probes
  bounded 15 docker logs --tail 40 "$1" 2>&1 | sed 's/^/  | /' || true
}

stop_running() {
  local ids
  ids="$(docker ps -q --filter "name=^lattice-rehearsal-" 2>/dev/null || true)"
  # shellcheck disable=SC2086
  [[ -n "$ids" ]] && docker stop -t 20 $ids >/dev/null
  return 0
}

run_ctr() { # <name> <image> <volume> [docker run args...]
  local name="$1" image="$2" vol="$3"
  shift 3
  stop_running
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -p "127.0.0.1:${HOST_PORT}:8080" -v "${vol}:/data" "$@" "$image" >/dev/null
}

wait_boot() { # <name>: /livez 200 through Caddy, which the entrypoint starts last, then in-container /readyz 204
  local name="$1" deadline=$((SECONDS + BOOT_TIMEOUT)) left state
  # Each probe is capped at the time left, so none outlives the deadline by more than its 2 s kill
  # grace. The state check and the failure-path logs are bounded separately (15 s each).
  while left=$((deadline - SECONDS)); ((left > 0)); do
    # /livez first: the readiness probe checks storage, so run it only once Caddy is up.
    if [[ "$(code GET /livez --max-time "$((left < 15 ? left : 15))")" == "200" ]]; then
      left=$((deadline - SECONDS))
      if ((left > 0)) && [[ "$(ready_code "$name" "$left")" == "204" ]]; then return 0; fi
    fi
    # A stopped (slow) inspect is not an exit: 124 keeps waiting, and the deadline still governs.
    state="$(bounded 15 docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" || state="$?"
    if [[ "$state" != "true" && "$state" != "124" ]]; then
      boot_logs "$name"
      fail "container ${name} exited before /readyz answered 204 and Caddy served /livez"
    fi
    sleep 2
  done
  boot_logs "$name"
  fail "container ${name} not ready within ${BOOT_TIMEOUT}s"
}

wait_exit() { # <name>: print the container's exit code once it has stopped; return 1 at the boot timeout
  local name="$1" deadline=$((SECONDS + BOOT_TIMEOUT)) state=""
  while ((SECONDS < deadline)); do
    state="$(bounded 15 docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' "$name" 2>/dev/null)" || state=""
    if [[ "$state" == "false "* ]]; then
      printf '%s' "${state#false }"
      return 0
    fi
    sleep 2
  done
  return 1
}

# The log is captured first: `docker logs | grep -q` fails under pipefail when grep exits early.
logs_have() { # <name> <fixed string>
  grep -qF -- "$2" <<<"$(docker logs "$1" 2>&1)"
}

logs_count() { # <name> <fixed string>: occurrences across every boot of the container
  grep -cF -- "$2" <<<"$(docker logs "$1" 2>&1)" || true
}

vol_sh() { # <volume> <shell command>: a throwaway root container on the volume (works offline)
  local vol="$1"
  shift
  docker run --rm --entrypoint sh -v "${vol}:/data" \
    -e OPCOUNT_EXS="$OPCOUNT_EXS" -e RETARGET_EXS="$RETARGET_EXS" "$NEW_IMG" -c "$*"
}

hashes() { # <volume>: sha256 of manifest, endpoints, every log, and any slot claims and logs
  vol_sh "$1" "cd ${FIXTURE} && sha256sum manifest.json demo-endpoints.json logs/*.log && if [ -d slots ]; then find slots -type f \\( -name log -o -name claims.json \\) | sort | xargs -r sha256sum; fi"
}

seed_hashes() { # <volume>: every entry under public_seeds with its type, and the sha256 of each file
  vol_sh "$1" "cd ${FIXTURE} && if [ -L public_seeds ] || { [ -e public_seeds ] && [ ! -d public_seeds ]; }; then echo public-seeds-is-not-a-directory; elif [ -d public_seeds ]; then find public_seeds | sort | while IFS= read -r e; do if [ -L \"\$e\" ]; then echo \"link \$e\"; elif [ -d \"\$e\" ]; then echo \"dir \$e\"; elif [ -f \"\$e\" ]; then echo \"file \$e\"; else echo \"other \$e\"; fi; done; find public_seeds -type f | sort | xargs -r sha256sum; else echo no-public-seeds; fi"
}

slot_hashes() { # <volume>: sha256 of the slot claims and logs only
  vol_sh "$1" "cd ${FIXTURE}/slots && find . -type f \\( -name log -o -name claims.json \\) | sort | xargs -r sha256sum"
}

op_count() { # <volume> <log name>
  # shellcheck disable=SC2016 # expanded by the container's shell, not this one
  vol_sh "$1" 'elixir -e "$OPCOUNT_EXS"' | grep -F "\"$2.log\"" | tr -d '{}"' | awk -F', ' '{print $3}'
}

as_lattice() { # <container> <command...>: run as uid 1000 in /app, as the entrypoint does
  local name="$1"
  shift
  # config/runtime.exs requires these in prod; the smoke starts no endpoint, so throwaways do.
  docker exec -u 1000 -w /app -e HOME=/home/lattice -e MIX_ENV=prod \
    -e SECRET_KEY_BASE="$(openssl rand -hex 48)" -e LIVE_VIEW_SIGNING_SALT="$(openssl rand -hex 16)" \
    "$name" "$@"
}

slot_smoke() { # <container>: the slot smoke through Caddy, never the admit or slot ports
  as_lattice "$1" mix run --no-compile --no-start scripts/demo_slot_smoke.exs --dir "$FIXTURE" \
    --claim-url http://127.0.0.1:8080/demo/slots/claim --admit-url http://127.0.0.1:8080/demo/admit \
    --routes-origin http://127.0.0.1:8080 2>&1
}

smoke() { # <container> [extra smoke flags...]: the smoke through Caddy, never the admit port
  local name="$1"
  shift
  as_lattice "$name" mix run --no-compile --no-start scripts/demo_admit_smoke.exs \
    --dir "${SMOKE_DIR:-$FIXTURE}" --admit-url http://127.0.0.1:8080/demo/admit \
    --routes-origin http://127.0.0.1:8080 "$@" 2>&1
}

expect_lines() { # <output> <regex...>
  local out="$1"
  shift
  local re
  for re in "$@"; do
    grep -qE -- "$re" <<<"$out" || {
      indent "$out"
      fail "smoke output lacks /${re}/"
    }
  done
}

check() { # <what> <got> <want>
  [[ "$2" == "$3" ]] || fail "$1: got '$2', want '$3'"
}

# --- setup ---------------------------------------------------------------------------------

docker_up() { # `docker info` can hang when Docker Desktop is broken; give it 30 s
  docker info >/dev/null 2>&1 &
  local pid=$! i
  for ((i = 0; i < 30; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid"
      return $?
    fi
    sleep 1
  done
  kill "$pid" 2>/dev/null || true
  return 1
}

if ! docker_up; then
  echo "Docker daemon not reachable (start Docker Desktop: open -a Docker)" >&2
  trap - EXIT
  rm -rf "$WORK"
  exit 2
fi

if [[ -n "$LIVE_LOGS" ]]; then
  LIVE_LOGS="$(cd "$LIVE_LOGS" && pwd)"
  for log in "${LOG_NAMES[@]}"; do
    [[ -f "${LIVE_LOGS}/${log}.log" ]] || { echo "--live-logs: ${LIVE_LOGS}/${log}.log missing" >&2; exit 64; }
  done
fi

remove_all

echo "Building ${NEW_IMG} from the working tree..."
docker build -q -f "$ROOT/deploy/fly-demo/Dockerfile" -t "$NEW_IMG" "$ROOT" >/dev/null
echo "Building ${OLD_IMG} from ${OLD_REF} (git archive; the working tree is untouched)..."
git -C "$ROOT" archive --format=tar "$OLD_REF" |
  docker build -q -f deploy/fly-demo/Dockerfile -t "$OLD_IMG" - >/dev/null

docker volume create "$VOL_A" >/dev/null
docker volume create "$VOL_B" >/dev/null

ADMIT_BODY="$(printf '{"pubkey":"%s"}' "$(head -c 32 /dev/urandom | base64)")"
BIG_BODY="$(printf '%*s' 300 '' | tr ' ' 'a')"
BIG_CLAIM="$(printf '{"genesis":"%*s"}' 9000 '' | tr ' ' 'a')"

# --- C1 --------------------------------------------------------------------------------------
CURRENT=caddy_only_admit_route_added
adapt() {
  docker run --rm --entrypoint caddy -e DEMO_ADMISSION=0 "$1" \
    adapt --config /app/Caddyfile --adapter caddyfile 2>/dev/null
}
adapt "$OLD_IMG" | jq -S . >"$WORK/old.json" || fail "caddy adapt failed on ${OLD_IMG}"
adapt "$NEW_IMG" | jq -S . >"$WORK/new.json" || fail "caddy adapt failed on ${NEW_IMG}"
ADMIT_ROUTES="$(jq '[.. | objects | select(has("match")) | .match[] | (.path // [])[] | select(. == "/demo/admit")] | length' "$WORK/new.json")"
check "routes matching /demo/admit in the new config" "$ADMIT_ROUTES" "1"
# The admit listener enforces its own 256-byte limit and also answers 413, so R1's 300-byte
# POST cannot tell whether Caddy's limit is in place; assert the proxy limit on the config.
ADMIT_MAX_SIZE="$(jq -c '[.. | objects | select(has("match")) | select([.match[] | (.path // [])[]] | index("/demo/admit")) | .. | objects | select(.handler == "request_body") | .max_size]' "$WORK/new.json")"
check "request_body max_size on the /demo/admit route" "$ADMIT_MAX_SIZE" "[256]"
# Row 623: one claim route with Caddy's own 8 KiB limit and sixteen explicit slot routes.
CLAIM_ROUTES="$(jq '[.. | objects | select(has("match")) | .match[] | (.path // [])[] | select(. == "/demo/slots/claim")] | length' "$WORK/new.json")"
check "routes matching /demo/slots/claim in the new config" "$CLAIM_ROUTES" "1"
SLOT_ROUTES="$(jq '[.. | objects | select(has("match")) | .match[] | (.path // [])[] | select(test("^/ws/slot/(0[1-9]|1[0-6])$"))] | unique | length' "$WORK/new.json")"
check "distinct /ws/slot/NN routes in the new config" "$SLOT_ROUTES" "16"
LEASE_ROUTES="$(jq '[.. | objects | select(has("match")) | .match[] | (.path // [])[] | select(. == "/demo/slots/lease")] | length' "$WORK/new.json")"
check "routes matching /demo/slots/lease in the new config" "$LEASE_ROUTES" "1"
CLAIM_MAX_SIZE="$(jq -c '[.. | objects | select(has("match")) | select([.match[] | (.path // [])[]] | index("/demo/slots/claim")) | .. | objects | select(.handler == "request_body") | .max_size]' "$WORK/new.json")"
check "request_body max_size on the /demo/slots/claim route" "$CLAIM_MAX_SIZE" "[8192]"
# Caddy numbers its handle groups in order, so one more handle renumbers the later groups;
# rename groups by first appearance before comparing, so only a real route change differs.
# shellcheck disable=SC2016 # a jq program, not shell
CANON_GROUPS='([.. | objects | select(has("group")) | .group] | reduce .[] as $g ([]; if index([$g]) then . else . + [$g] end)) as $order | ($order | to_entries | map({key: .value, value: ("g\(.key)")}) | from_entries) as $names | walk(if type == "object" and has("group") then .group = $names[.group] else . end)'
# Row 686: the old image proxies /readyz to the carrier; the new one answers a static 404.
READYZ_HANDLERS='[.. | objects | select(has("match")) | select([.match[] | (.path // [])[]] | index("/readyz")) | .. | objects | select(has("handler") and .handler != "subroute") | if .handler == "static_response" then "static_response \(.status_code)" else .handler end]'
check "handlers on the /readyz route in the old config" "$(jq -c "$READYZ_HANDLERS" "$WORK/old.json")" '["reverse_proxy"]'
check "handlers on the /readyz route in the new config" "$(jq -c "$READYZ_HANDLERS" "$WORK/new.json")" '["static_response 404"]'
# Row 703: every proxy to the admit port or a carrier port replaces X-Lattice-Source. Its count is
# asserted on the new config and the setting is stripped before comparing, so any other change to a
# proxy still shows.
SOURCE_PROXIES="$(jq '[.. | objects | select(.handler? == "reverse_proxy") | select(.headers.request.set["X-Lattice-Source"] != null)] | length' "$WORK/new.json")"
check "proxies that replace X-Lattice-Source in the new config" "$SOURCE_PROXIES" "24"
NO_SOURCE_HEADER='walk(if type == "object" and .handler? == "reverse_proxy" then del(.headers.request.set["X-Lattice-Source"]) | if .headers.request.set? == {} then del(.headers.request.set) else . end | if .headers.request? == {} then del(.headers.request) else . end | if .headers? == {} then del(.headers) else . end else . end)'
# Drops the routes matching any listed path, then renames the groups (see CANON_GROUPS).
without_routes() { # <json file> <jq boolean over a path string>
  jq -S "$NO_SOURCE_HEADER | walk(if type == \"array\" then map(select((type != \"object\") or (((.match // []) | map(.path // []) | flatten | map(select($2)) | length) == 0))) else . end) | $CANON_GROUPS" "$1"
}
# Row 763: the seed routes differ by design (steward replaces founder; any other seed path is 404),
# so they are dropped from both configs and asserted on the new one below.
without_routes "$WORK/old.json" '. == "/readyz" or startswith("/demo-seed/")' >"$WORK/old-canon.json"
without_routes "$WORK/new.json" \
  '. == "/readyz" or . == "/demo/admit" or . == "/demo/slots/claim" or . == "/demo/slots/lease" or startswith("/ws/slot/") or startswith("/demo-seed/")' \
  >"$WORK/new-without-admit.json"
diff -q "$WORK/old-canon.json" "$WORK/new-without-admit.json" >/dev/null ||
  fail "the adapted configs differ beyond the /readyz, /demo/admit, /demo/slots/claim, /demo/slots/lease, /ws/slot/NN and /demo-seed routes: $(diff "$WORK/old-canon.json" "$WORK/new-without-admit.json" | head -20)"
seed_routes() { # <path>: how many routes of the new config match exactly that path
  jq --arg p "$1" '[.. | objects | select(has("match")) | .match[] | (.path // [])[] | select(. == $p)] | length' "$WORK/new.json"
}
for ROLE in steward neighbor observer; do
  check "routes matching /demo-seed/${ROLE} in the new config" "$(seed_routes "/demo-seed/${ROLE}")" "1"
done
check "routes matching /demo-seed/founder in the new config" "$(seed_routes /demo-seed/founder)" "0"
check "routes matching /demo-seed/* in the new config" "$(seed_routes '/demo-seed/*')" "1"
SEED_CATCHALL="$(jq -c '[.. | objects | select(has("match")) | select([.match[] | (.path // [])[]] | index("/demo-seed/*")) | .. | objects | select(has("handler") and .handler != "subroute") | if .handler == "static_response" then "static_response \(.status_code)" else .handler end] | unique' "$WORK/new.json")"
check "handlers on the /demo-seed/* route" "$SEED_CATCHALL" '["headers","static_response 404"]'
pass

# --- R1 --------------------------------------------------------------------------------------
CURRENT=fresh_volume_admission_on
R1=lattice-rehearsal-r1
run_ctr "$R1" "$NEW_IMG" "$VOL_A" -e DEMO_ADMISSION=1
wait_boot "$R1"
check "GET /livez" "$(code GET /livez)" 200
check "GET /readyz" "$(ready_code "$R1")" 204
check "GET /readyz (public)" "$(code GET /readyz)" 404
check "GET /demo-endpoints.json" "$(code GET /demo-endpoints.json)" 200
check "endpoint count" "$(curl -s --max-time 15 "${BASE}/demo-endpoints.json" | jq '.endpoints | length')" 5
# Row 763: no founder seed is served (an explicit 404, never the SPA's 200); the three personas are.
check "GET /demo-seed/founder" "$(code GET /demo-seed/founder)" 404
check "GET /demo-seed/anything" "$(code GET /demo-seed/anything)" 404
for ROLE in steward neighbor observer; do
  check "GET /demo-seed/${ROLE}" "$(code GET "/demo-seed/${ROLE}")" 200
done
check "endpoint file path fields" "$(curl -s --max-time 15 "${BASE}/demo-endpoints.json" |
  jq '[.. | objects | keys[] | select(. == "manifest_path" or . == "seed_file")] | length')" 0
check "endpoint file strings naming the fixture directory" "$(curl -s --max-time 15 "${BASE}/demo-endpoints.json" |
  jq --arg d "$FIXTURE" '[.. | strings | select(contains($d))] | length')" 0
check "completion marker (keys, reset token, base port)" \
  "$(vol_sh "$VOL_A" "cat ${FIXTURE}/.prepared.json" | jq -c '[.keys, .reset_token, .base_port]')" '["random",null,4200]'
check "founder seed files on the volume" \
  "$(vol_sh "$VOL_A" "ls ${FIXTURE}/identities ${FIXTURE}/public_seeds" | grep -c founder || true)" 0
logs_have "$R1" "Demo admission ON" || fail "container log lacks 'Demo admission ON'"
logs_have "$R1" "Demo admit listener ready" || fail "container log lacks 'Demo admit listener ready'"
check "GET /demo/admit" "$(code GET /demo/admit)" 405
# Caddy or the listener may answer this 413; C1 asserts Caddy's own 256-byte limit.
check "300-byte POST /demo/admit" \
  "$(code POST /demo/admit -H 'content-type: application/json' --data-binary "$BIG_BODY")" 413
check "POST /demo/admit with a bad key" \
  "$(code POST /demo/admit -H 'content-type: application/json' --data-binary '{"pubkey":"!"}')" 400
THREAD_BEFORE="$(op_count "$VOL_A" treehouse_thread)"
OUT="$(smoke "$R1")" || { indent "$OUT"; fail "smoke exited non-zero"; }
indent "$OUT"
expect_lines "$OUT" '^ADMITTED demo-key-' '^SPACE frontier [0-9]+ ops' '^THREAD frontier [0-9]+ ops' \
  '^SPACE pulled [0-9]+ ops' '^THREAD pulled [0-9]+ ops' '^RELAY accepted ' \
  '^VERDICT no_capability \(stored, not counted\)'
R1_THREAD="$(op_count "$VOL_A" treehouse_thread)"
check "treehouse_thread ops after the post" "$R1_THREAD" "$((THREAD_BEFORE + 1))"
hashes "$VOL_A" | grep -v treehouse_thread >"$WORK/r1-hashes"
pass

# --- R2 --------------------------------------------------------------------------------------
CURRENT=restart_keeps_logs_forgets_keys
docker stop -t 20 "$R1" >/dev/null
docker start "$R1" >/dev/null
wait_boot "$R1"
# The container log spans both boots: the fresh boot prepares, the restart finds the fixture.
check "'already prepared' lines across both boots" "$(logs_count "$R1" "already prepared")" 1
check "'Demo admit listener ready' lines across both boots" \
  "$(logs_count "$R1" "Demo admit listener ready")" 2
check "treehouse_thread ops after restart" "$(op_count "$VOL_A" treehouse_thread)" "$R1_THREAD"
hashes "$VOL_A" | grep -v treehouse_thread >"$WORK/r2-hashes"
diff -q "$WORK/r1-hashes" "$WORK/r2-hashes" >/dev/null || fail "restart changed a fixture file: $(diff "$WORK/r1-hashes" "$WORK/r2-hashes")"
# Admission lives in memory only (demo_relay_node_test.exs proves a restarted relay makes a key
# re-admit); here a fresh key admits after the restart and reads the persisted Thread log.
# RUNBOOK.md step 5 runs against the live fixture, whose routes are wss:// (hosted). Rehearse
# that exact combination on a copy of the endpoints with hosted URLs: a post is refused (64),
# and --no-post admits, reads through the loopback proxy origin, and pulls the persisted log.
docker exec -u 1000 -e HOSTED_EXS="$HOSTED_EXS" "$R1" sh -c 'elixir -e "$HOSTED_EXS"' ||
  fail "could not write the hosted endpoints copy"
set +e
OUT="$(SMOKE_DIR=/tmp/hosted-fixture smoke "$R1")"
STATUS=$?
set -e
check "smoke exit posting to a hosted fixture" "$STATUS" 64
expect_lines "$OUT" 'a hosted fixture is smoked read-only'
OUT="$(SMOKE_DIR=/tmp/hosted-fixture smoke "$R1" --no-post)" || { indent "$OUT"; fail "smoke exited non-zero"; }
indent "$OUT"
expect_lines "$OUT" '^ADMITTED demo-key-' '^SPACE frontier [0-9]+ ops' '^THREAD frontier [0-9]+ ops' \
  '^SPACE pulled [0-9]+ ops' "^THREAD pulled ${R1_THREAD} ops"
grep -q '^RELAY' <<<"$OUT" && fail "the read-only smoke relayed an op"
pass

# --- R3 --------------------------------------------------------------------------------------
# Row 763: the new image never serves the old image's fixture (its keys are derived from public
# strings). Without a reset token it stops and leaves the volume as it found it; under a new token
# it regenerates the fixture once, and a restart under the same token keeps it.
CURRENT=old_volume_refused_then_reset_under_token
R3_OLD=lattice-rehearsal-r3-old
run_ctr "$R3_OLD" "$OLD_IMG" "$VOL_B"
wait_boot "$R3_OLD"
docker stop -t 20 "$R3_OLD" >/dev/null
vol_sh "$VOL_B" "test ! -e ${FIXTURE}/.prepared.json" || fail "the old image wrote a completion marker"
if [[ -n "$LIVE_LOGS" ]]; then
  echo "  | restoring the operator-fetched live logs from ${LIVE_LOGS} (the token boot below replaces them)"
  docker run --rm --entrypoint sh -v "${VOL_B}:/data" -v "${LIVE_LOGS}:/live:ro" \
    -e RETARGET_EXS="$RETARGET_EXS" "$NEW_IMG" -c \
    "cp /live/*.log ${FIXTURE}/logs/ && elixir -e \"\$RETARGET_EXS\" && chown -R 1000:1000 ${FIXTURE} && chmod 600 ${FIXTURE}/logs/*.log ${FIXTURE}/demo-endpoints.json" ||
    fail "could not install the live logs"
  # shellcheck disable=SC2016 # expanded by the container's shell, not this one
  vol_sh "$VOL_B" 'elixir -e "$OPCOUNT_EXS"' | sed 's/^/  | live /'
fi
R3_OLD_KEYS="$(vol_sh "$VOL_B" "cat ${FIXTURE}/demo-endpoints.json" | jq -c '[.endpoints[].peer_pubkey]')"
hashes "$VOL_B" >"$WORK/r3-before"
# The old image exports its seeds, so the directory is already there: the refused boot must leave
# it as it found it, file for file.
seed_hashes "$VOL_B" >"$WORK/r3-seeds-before"

# No token: the new image refuses the old fixture and changes nothing on the volume.
R3_REFUSED=lattice-rehearsal-r3-refused
run_ctr "$R3_REFUSED" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=1
R3_EXIT="$(wait_exit "$R3_REFUSED")" || {
  boot_logs "$R3_REFUSED"
  fail "container ${R3_REFUSED} was still running after ${BOOT_TIMEOUT}s; it should have stopped"
}
[[ "$R3_EXIT" != "0" ]] || fail "the new image booted on the old image's volume without a reset token"
logs_have "$R3_REFUSED" "no completion marker" || {
  boot_logs "$R3_REFUSED"
  fail "the refusal does not say the fixture has no completion marker"
}
hashes "$VOL_B" >"$WORK/r3-refused"
diff -q "$WORK/r3-before" "$WORK/r3-refused" >/dev/null || fail "the refused boot changed a fixture file: $(diff "$WORK/r3-before" "$WORK/r3-refused")"
seed_hashes "$VOL_B" >"$WORK/r3-seeds-refused"
diff -q "$WORK/r3-seeds-before" "$WORK/r3-seeds-refused" >/dev/null || fail "the refused boot changed the exported seeds: $(diff "$WORK/r3-seeds-before" "$WORK/r3-seeds-refused" | sed 's/^\([<>]\) [0-9a-f]* /\1 /')"

# A new token: the fixture is regenerated (new keys, a marker that records the token), then served.
R3=lattice-rehearsal-r3
run_ctr "$R3" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=1 -e DEMO_FIXTURE_RESET_TOKEN=rehearsal-1
wait_boot "$R3"
check "completion marker (keys, reset token)" \
  "$(vol_sh "$VOL_B" "cat ${FIXTURE}/.prepared.json" | jq -c '[.keys, .reset_token]')" '["random","rehearsal-1"]'
R3_NEW_KEYS="$(vol_sh "$VOL_B" "cat ${FIXTURE}/demo-endpoints.json" | jq -c '[.endpoints[].peer_pubkey]')"
[[ "$R3_NEW_KEYS" != "$R3_OLD_KEYS" ]] || fail "the reset kept the old server keys"
check "GET /demo-endpoints.json" "$(code GET /demo-endpoints.json)" 200
check "GET /demo-seed/founder" "$(code GET /demo-seed/founder)" 404
check "GET /demo-seed/steward" "$(code GET /demo-seed/steward)" 200
# The same token again keeps the fixture byte for byte.
hashes "$VOL_B" >"$WORK/r3-after"
docker stop -t 20 "$R3" >/dev/null
docker start "$R3" >/dev/null
wait_boot "$R3"
hashes "$VOL_B" >"$WORK/r3-restart"
diff -q "$WORK/r3-after" "$WORK/r3-restart" >/dev/null || fail "a restart under the same token changed a fixture file: $(diff "$WORK/r3-after" "$WORK/r3-restart")"
R3_THREAD_BEFORE="$(op_count "$VOL_B" treehouse_thread)"
OUT="$(smoke "$R3")" || { indent "$OUT"; fail "smoke exited non-zero"; }
indent "$OUT"
expect_lines "$OUT" '^ADMITTED demo-key-' '^SPACE pulled [0-9]+ ops' '^THREAD pulled [0-9]+ ops' \
  '^RELAY accepted ' '^VERDICT no_capability'
check "treehouse_thread ops after the post" "$(op_count "$VOL_B" treehouse_thread)" "$((R3_THREAD_BEFORE + 1))"
pass

# --- R4 --------------------------------------------------------------------------------------
CURRENT=admission_unset_is_absent
R4=lattice-rehearsal-r4
run_ctr "$R4" "$NEW_IMG" "$VOL_B"
wait_boot "$R4"
logs_have "$R4" "Demo admission off." || fail "container log lacks 'Demo admission off.'"
check "POST /demo/admit" "$(code POST /demo/admit -H 'content-type: application/json' --data-binary "$ADMIT_BODY")" 404
check "POST /demo/slots/claim" "$(code POST /demo/slots/claim -H 'content-type: application/json' --data-binary '{}')" 404
check "GET /ws/slot/01" "$(code GET /ws/slot/01)" 404
check "admit port inside the container" \
  "$(docker exec "$R4" curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:4210/demo/admit || true)" 000
check "GET /readyz" "$(ready_code "$R4")" 204
if OUT="$(smoke "$R4" --no-post)"; then
  indent "$OUT"
  fail "the smoke passed with admission off"
fi
expect_lines "$OUT" '^DEMO_ADMIT_SMOKE_FAILED admit refused'
pass

# --- R5 --------------------------------------------------------------------------------------
CURRENT=bad_value_fails_off
R5=lattice-rehearsal-r5
run_ctr "$R5" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=yes -e DEMO_SLOTS=1
wait_boot "$R5"
logs_have "$R5" "DEMO_ADMISSION must be 0 or 1 (got 'yes'); demo admission stays off." ||
  fail "container log lacks the DEMO_ADMISSION warning"
logs_have "$R5" "Demo admission off." || fail "container log lacks 'Demo admission off.'"
check "GET /livez" "$(code GET /livez)" 200
check "POST /demo/admit" "$(code POST /demo/admit -H 'content-type: application/json' --data-binary "$ADMIT_BODY")" 404
# DEMO_SLOTS=1 without admission stays off (row 623).
logs_have "$R5" "DEMO_SLOTS=1 needs DEMO_ADMISSION=1; demo slots stay off." ||
  fail "container log lacks the DEMO_SLOTS warning"
check "POST /demo/slots/claim" "$(code POST /demo/slots/claim -H 'content-type: application/json' --data-binary '{}')" 404
pass

# --- R7 --------------------------------------------------------------------------------------
CURRENT=slots_on_claim_join_post
R7=lattice-rehearsal-r7
run_ctr "$R7" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=1 -e DEMO_SLOTS=1
wait_boot "$R7"
logs_have "$R7" "Demo slots ON" || fail "container log lacks 'Demo slots ON'"
logs_have "$R7" "Demo slot claim route ready" || fail "container log lacks 'Demo slot claim route ready'"
logs_have "$R7" "DEMO_SLOTS_READY 0/16" || fail "container log lacks 'DEMO_SLOTS_READY 0/16'"
SLOT_LIMITS="DEMO_SLOT_LIMITS ceiling=524288B/500 cutoff=262144B/250 pool_at_rest=8524800B pool_peak=17048576B"
check "full slot limits lines on the first boot" "$(logs_count "$R7" "$SLOT_LIMITS")" 1
check "GET /demo/slots/claim" "$(code GET /demo/slots/claim)" 405
check "GET /demo/slots/lease without a query" "$(code GET /demo/slots/lease)" 400
check "9 KiB POST /demo/slots/claim" \
  "$(code POST /demo/slots/claim -H 'content-type: application/json' --data-binary "$BIG_CLAIM")" 413
check "POST /demo/slots/claim with a malformed body" \
  "$(code POST /demo/slots/claim -H 'content-type: application/json' --data-binary '{"genesis":1}')" 400
hashes "$VOL_B" | grep -v ' slots/' >"$WORK/r7-before"
OUT="$(slot_smoke "$R7")" || { indent "$OUT"; fail "slot smoke exited non-zero"; }
indent "$OUT"
expect_lines "$OUT" '^CLAIMED space 01$' '^CLAIMED thread 02$' '^JOINED$' '^POSTED accepted ' \
  '^VERDICT honored$' '^STEWARD unauthenticated$' '^DEMO_SLOT_SMOKE_OK$'
hashes "$VOL_B" | grep -v ' slots/' >"$WORK/r7-after"
diff -q "$WORK/r7-before" "$WORK/r7-after" >/dev/null || fail "the slot smoke changed a main fixture file: $(diff "$WORK/r7-before" "$WORK/r7-after")"
check "slot files on the volume" "$(vol_sh "$VOL_B" "cd ${FIXTURE}/slots && ls" | tr '\n' ' ')" "claims.json slot_01 slot_02 "
slot_hashes "$VOL_B" >"$WORK/r7-slots"
# Claims and slot logs survive a restart byte for byte, and no claimed slot is reassigned.
docker stop -t 20 "$R7" >/dev/null
docker start "$R7" >/dev/null
wait_boot "$R7"
check "'DEMO_SLOTS_READY 2/16' lines after the restart" "$(logs_count "$R7" "DEMO_SLOTS_READY 2/16")" 1
check "full slot limits lines across both boots" "$(logs_count "$R7" "$SLOT_LIMITS")" 2
slot_hashes "$VOL_B" >"$WORK/r7-slots-restart"
diff -q "$WORK/r7-slots" "$WORK/r7-slots-restart" >/dev/null || fail "the restart changed a slot file: $(diff "$WORK/r7-slots" "$WORK/r7-slots-restart")"
OUT="$(slot_smoke "$R7")" || { indent "$OUT"; fail "slot smoke after restart exited non-zero"; }
indent "$OUT"
expect_lines "$OUT" '^CLAIMED space 03$' '^CLAIMED thread 04$' '^DEMO_SLOT_SMOKE_OK$'
pass

# --- R8 --------------------------------------------------------------------------------------
CURRENT=slots_unset_is_absent
R8=lattice-rehearsal-r8
run_ctr "$R8" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=1
wait_boot "$R8"
logs_have "$R8" "Demo slots off." || fail "container log lacks 'Demo slots off.'"
check "POST /demo/slots/claim" "$(code POST /demo/slots/claim -H 'content-type: application/json' --data-binary '{}')" 404
check "GET /demo/slots/lease" "$(code GET /demo/slots/lease)" 404
check "GET /ws/slot/01" "$(code GET /ws/slot/01)" 404
check "slot port inside the container" \
  "$(docker exec "$R8" curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:4221/carrier || true)" 000
check "GET /demo/admit" "$(code GET /demo/admit)" 405
pass

# --- R9 --------------------------------------------------------------------------------------
# The fixture check passes on the running fixture, and the prepare script runs a publication refresh
# in the image the way the entrypoint runs it: MIX_ENV=prod, `mix run --no-compile`, which loads
# every lattice_core module before it restores a log. The refresh runs on a copy so the running
# fixture is not republished; a new public origin makes it rewrite the endpoint files.
# First-run watch: the refresh starts the apps (no --no-start) inside the running R8 container; if the
# image sets PHX_SERVER the listeners could collide with the live ones.
CURRENT=fixture_check_and_publication_refresh
OUT="$(as_lattice "$R8" mix run --no-compile --no-start scripts/demo_fixture_check.exs --dir "$FIXTURE" --require-exports)" ||
  { indent "$OUT"; fail "the fixture check failed on the running fixture"; }
expect_lines "$OUT" '^DEMO_FIXTURE_CHECK OK$'
as_lattice "$R8" sh -c 'rm -rf /tmp/refresh-fixture /tmp/refresh-fixture.prepare.lock && cp -a /data/demo_ecosystem /tmp/refresh-fixture' ||
  fail "could not copy the fixture for the refresh"
OUT="$(as_lattice "$R8" mix run --no-compile scripts/demo_ecosystem_prepare.exs --dir /tmp/refresh-fixture \
  --export-demo-seeds --public-origin https://rehearsal.example 2>&1)" || { indent "$OUT"; fail "the publication refresh failed in the image"; }
indent "$OUT"
expect_lines "$OUT" 'Refreshed the endpoint and seed files'
check "refreshed routes naming the rehearsal origin" \
  "$(as_lattice "$R8" cat /tmp/refresh-fixture/demo-endpoints.json | jq '[.endpoints[].ws_url | select(startswith("wss://rehearsal.example/ws/"))] | length')" 5
OUT="$(as_lattice "$R8" mix run --no-compile --no-start scripts/demo_fixture_check.exs --dir /tmp/refresh-fixture --require-exports)" ||
  { indent "$OUT"; fail "the fixture check failed on the refreshed copy"; }
expect_lines "$OUT" '^DEMO_FIXTURE_CHECK OK$'
as_lattice "$R8" rm -rf /tmp/refresh-fixture /tmp/refresh-fixture.prepare.lock
pass

# --- R6 --------------------------------------------------------------------------------------
# Row 763: the old image on the regenerated volume. Read from 91f68015a, not run: its prepare script
# prints "already prepared" and does nothing when manifest.json and demo-endpoints.json exist, so it
# probably starts on the new fixture (its Caddyfile then has no steward route, so the starter's
# default persona does not load). Whether it starts or stops, it must not change a log, write a
# founder seed or serve one. This scenario asserts only that.
CURRENT=old_image_on_new_volume_serves_no_founder_seed
stop_running
vol_sh "$VOL_B" "test -f ${FIXTURE}/.prepared.json" || fail "volume B lost its marker"
hashes "$VOL_B" | grep ' logs/' >"$WORK/r6-before"
R6=lattice-rehearsal-r6
run_ctr "$R6" "$OLD_IMG" "$VOL_B" -e DEMO_ADMISSION=0
R6_DEADLINE=$((SECONDS + BOOT_TIMEOUT))
R6_STATE=""
while ((SECONDS < R6_DEADLINE)); do
  if [[ "$(code GET /livez)" == "200" ]]; then
    R6_STATE=up
    break
  fi
  R6_RUNNING="$(bounded 15 docker inspect -f '{{.State.Running}}' "$R6" 2>/dev/null)" || R6_RUNNING=""
  if [[ "$R6_RUNNING" == "false" ]]; then
    R6_STATE=stopped
    break
  fi
  sleep 2
done
[[ -n "$R6_STATE" ]] || fail "the old image neither came up nor stopped within ${BOOT_TIMEOUT}s"
echo "  | the old image ${R6_STATE} on the regenerated volume"
if [[ "$R6_STATE" == up ]]; then
  FOUNDER_BODY="$(curl -s --max-time 15 "${BASE}/demo-seed/founder" || true)"
  grep -q seedHex <<<"$FOUNDER_BODY" && fail "the old image served a seed at /demo-seed/founder"
fi
hashes "$VOL_B" | grep ' logs/' >"$WORK/r6-after"
diff -q "$WORK/r6-before" "$WORK/r6-after" >/dev/null || fail "the old image changed a log: $(diff "$WORK/r6-before" "$WORK/r6-after")"
check "founder seed files on the volume after the old image" \
  "$(vol_sh "$VOL_B" "ls ${FIXTURE}/identities ${FIXTURE}/public_seeds" | grep -c founder || true)" 0
vol_sh "$VOL_B" "test -f ${FIXTURE}/slots/claims.json" || fail "the volume lost its slots/"
# The new image still serves the volume afterwards.
R6B=lattice-rehearsal-r6b
run_ctr "$R6B" "$NEW_IMG" "$VOL_B" -e DEMO_ADMISSION=0
wait_boot "$R6B"
check "GET /demo-seed/founder" "$(code GET /demo-seed/founder)" 404
check "GET /demo-seed/steward" "$(code GET /demo-seed/steward)" 200
pass

stop_running
echo "REHEARSAL OK"
