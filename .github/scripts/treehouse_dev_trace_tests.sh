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

status=0
grep -rnE -- "(^|[^A-Za-z0-9_])(crate|treehouse_tauri_shell)::" "${shared[@]}" |
  grep -vE -- "(crate|treehouse_tauri_shell)::(catalog_eval|signature)([^A-Za-z0-9_]|$)" >&2 || status=$?
if [ "$status" -ne 1 ]; then
  echo "the skipped catalog evaluator tests now use another module; run them in this variant too" >&2
  exit 1
fi

# The skip filter matches any part of a test path, and Cargo also finds tests/<name>/main.rs.
if [ "$(find src -name "*catalog_eval*")" != src/catalog_eval ] || [ -n "$(find tests -name main.rs)" ]; then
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
