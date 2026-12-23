#!/usr/bin/env bash
# Run the Treehouse native tests that the `treehouse-dev-trace` feature can affect.
#
# The ordinary CI variant runs the whole suite. The catalog evaluator tests in it take over an hour on
# a hosted runner, because they drive real Node and BEAM peers, and the feature changes none of that
# code. This variant therefore skips them, and refuses to run if that ever stops being true: the job
# fails if the evaluator, the signature module it uses, or their tests mention the feature or use any
# other module of this crate.
# Integration targets are listed from the directory, so a new test file runs here without an edit.
set -euo pipefail
cd "$(dirname "$0")/../../clients/treehouse-tauri-shell/src-tauri"
feature=treehouse-dev-trace

shared=(src/catalog_eval src/signature.rs tests/catalog_eval_*.rs tests/support)
for path in "${shared[@]}"; do
  [ -e "$path" ] || { echo "$path is missing; update $0" >&2; exit 1; }
done
# grep exits 1 for "no match" and 2 for an error; only 1 may continue.
status=0
grep -rn -- "$feature" "${shared[@]}" >&2 || status=$?
if [ "$status" -ne 1 ]; then
  echo "the skipped catalog evaluator tests may now depend on $feature; run them in this variant too" >&2
  exit 1
fi

# Every reference to a crate module, one per line. The evaluator always has some, so an empty list or a
# read error stops here (pipefail is on and no exit status is ignored).
references="$(grep -rhoE -- "(crate|treehouse_tauri_shell)::[A-Za-z0-9_{*]+" "${shared[@]}" | sort -u)"
others="$(sed -E "/^(crate|treehouse_tauri_shell)::(catalog_eval|signature)$/d" <<< "$references")"
# The evaluator could also reach a sibling module through super::.
for file in src/*; do
  module="$(basename "$file" .rs)"
  case "$module" in
    catalog_eval | signature | lib | main) continue ;;
  esac
  status=0
  found="$(grep -rnE -- "super::(\{[^}]*)?$module([^A-Za-z0-9_]|$)" "${shared[@]}")" || status=$?
  [ "$status" -le 1 ] || exit "$status"
  others="$others$found"
done
if [ -n "$others" ]; then
  echo "$others" >&2
  echo "the skipped catalog evaluator tests now use another module; run them in this variant too" >&2
  exit 1
fi

# The skip filter matches any part of a test path, and Cargo also finds tests/<name>/main.rs.
modules="$(grep -rhE -- "mod [A-Za-z0-9_]*catalog_eval" src)"
if [ "$modules" != "pub mod catalog_eval;" ] && [ "$modules" != "mod catalog_eval;" ] ||
  [ -n "$(find tests -name main.rs)" ]; then
  echo "a new module or test layout is not covered by the selection below; update $0" >&2
  exit 1
fi

targets=()
for file in tests/*.rs; do
  name="$(basename "$file" .rs)"
  case "$name" in
    catalog_eval_*) ;;
    *) targets+=(--test "$name") ;;
  esac
done

cargo test --locked --features "$feature" --lib -- --skip catalog_eval::
cargo test --locked --features "$feature" --bins "${targets[@]}"
cargo test --locked --features "$feature" --doc
