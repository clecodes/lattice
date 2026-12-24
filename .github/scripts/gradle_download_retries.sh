#!/usr/bin/env bash
# Give Gradle more patience with a repository that answers 429 or 5xx, or drops a connection. Its
# default is three tries from one second; this is six from two seconds, about a minute per request.
# Only network requests are retried: a failed compile, lint or test is not rerun.
#
# These go to the Gradle user home, which overrides the committed gradle.properties files. The
# `org.gradle.internal` names are undocumented, so check them when a Gradle wrapper is upgraded.
set -euo pipefail

home="${GRADLE_USER_HOME:-$HOME/.gradle}"
mkdir -p "$home"
file="$home/gradle.properties"
# A last line without a newline would swallow the first appended one.
if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then
  echo >> "$file"
fi
printf 'systemProp.org.gradle.internal.%s\n' \
  repository.max.tentatives=6 \
  repository.initial.backoff=2000 \
  network.retry.max.attempts=6 \
  network.retry.initial.backOff=2000 \
  http.connectionTimeout=30000 \
  http.socketTimeout=30000 >> "$file"
