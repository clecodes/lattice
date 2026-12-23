#!/usr/bin/env bash
# Run the Treehouse native tests that the `treehouse-dev-trace` feature can affect.
#
# The ordinary CI variant runs the whole suite. The catalog evaluator tests in it take over an hour on
# a hosted runner, because they drive real Node and BEAM peers, and the feature changes none of that
# code. This variant therefore skips them, and refuses to run if that ever stops being true: a mention
# of the feature in the evaluator, in the signature module it uses, or in its tests fails the job.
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

targets=()
for file in tests/*.rs; do
  name="$(basename "$file" .rs)"
  case "$name" in
    catalog_eval_*) ;;
    *) targets+=(--test "$name") ;;
  esac
done

cargo test --locked --features "$feature" --lib --bins "${targets[@]}" -- --skip catalog_eval::
cargo test --locked --features "$feature" --doc
