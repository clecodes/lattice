#!/usr/bin/env bash
# Run one download command with a fixed number of attempts, a time limit on each, and a backoff.
#
#   retry_download.sh LABEL ATTEMPTS LIMIT_SECONDS command [args...]
#
# Only for commands that fetch and can safely run again. Never wrap a build or a test: a retry would
# hide its failure. scripts/tests/ci_download_retries.mjs holds the list of wrapped commands.
#
# Worst case in seconds: ATTEMPTS * (LIMIT + 10) + 15 * ATTEMPTS * (ATTEMPTS - 1) / 2. Keep the
# calling step's timeout above that. Ubuntu runners only (coreutils `timeout`).
set -euo pipefail

if [ "$#" -lt 4 ] || ! [[ $2 =~ ^[1-9][0-9]*$ && $3 =~ ^[1-9][0-9]*$ ]]; then
  echo "usage: retry_download.sh LABEL ATTEMPTS LIMIT_SECONDS command [args...]" >&2
  exit 64
fi
label=$1
attempts=$2
limit=$3
shift 3
if [ "$*" = sudo ]; then
  echo "retry_download.sh: sudo needs a command after it" >&2
  exit 64
fi

# `timeout` goes inside `sudo`: an unprivileged timeout cannot signal the root process.
if [ "$1" = sudo ]; then
  shift
  command=(sudo timeout -k 10 "$limit" "$@")
else
  command=(timeout -k 10 "$limit" "$@")
fi

attempt=1
while :; do
  status=0
  "${command[@]}" || status=$?
  [ "$status" -eq 0 ] && exit 0
  echo "::warning::$label: attempt $attempt of $attempts failed (exit $status)"
  if [ "$attempt" -ge "$attempts" ]; then
    echo "::error::$label: gave up after $attempts attempts (last exit $status)"
    exit "$status"
  fi
  sleep $((15 * attempt))
  attempt=$((attempt + 1))
done
