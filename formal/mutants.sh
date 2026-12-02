#!/usr/bin/env bash
# Plants one fault at a time in the reduction model and checks the corpus
# catches it. Slow (one rebuild per fault), so it is not part of check.sh.
# Faults marked "equivalent" cannot change any result the reducer can reach;
# the script fails if one of those is caught, or if any other survives.
set -euo pipefail
cd "$(dirname "$0")/lean"

model=LatticeFormal/Reduce/Model.lean
orig=$(mktemp)
cp "$model" "$orig"
trap 'cp "$orig" "$model"; rm -f "$orig"; lake build reduce_oracle >/dev/null 2>&1 || true' EXIT

bad=0
mutant() { # expectation, name, old text, new text
  python3 - "$model" "$3" "$4" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path).read()
assert old in text, "pattern missing: " + old
open(path, "w").write(text.replace(old, new, 1))
PY
  if ! lake build reduce_oracle >/dev/null 2>&1; then
    echo "BUILD FAILED  $2"; bad=1
  elif .lake/build/bin/reduce_oracle ../vectors/reduce_v1.json >/dev/null 2>&1; then
    if [ "$1" = equivalent ]; then echo "equivalent    $2"; else echo "SURVIVED      $2"; bad=1; fi
  else
    if [ "$1" = equivalent ]; then echo "UNEXPECTEDLY CAUGHT  $2"; bad=1; else echo "caught        $2"; fi
  fi
  cp "$orig" "$model"
}

mutant caught "height does not grow along a dependency" \
  "| some _ => heightF f n d + 1).foldl" "| some _ => heightF f n d).foldl"
mutant caught "an absent dependency adds height" \
  "        | none => 0
        | some _ => heightF f n d + 1" \
  "        | none => 1
        | some _ => heightF f n d + 1"
mutant caught "quarantine ignored" "op.command && !quarantined op.id" "op.command"
mutant caught "frontier ignored" \
  "| some frontier => ops.filter fun op => inScope (find ops) ops.length frontier op.id" "| some _ => ops"
mutant caught "a remove never sees adds in its own operation" \
  "|| (add.2.1 == rem.2.1 && decide (add.2.2 < rem.2.2))" "|| false"
mutant caught "a remove sees later adds in its own operation" "decide (add.2.2 < rem.2.2)" "true"
mutant caught "a remove never sees ancestor adds" "(ancF c.f c.n add.2.1 rem.2.1 ||" "(false ||"
mutant caught "element ids never indexed" \
  "if insertCount field op == 1 then (op.id, none) else (op.id, some index)" "(op.id, none)"
mutant caught "element ids always indexed" \
  "if insertCount field op == 1 then (op.id, none) else (op.id, some index)" "(op.id, some index)"
mutant caught "deletes ignored" "    | .delete t => t == target" "    | .delete _ => false"
mutant caught "edits ignored" "| .edit t v => if t == target then" "| .edit t v => if false then"
mutant caught "first write in an operation wins" \
  "match (fieldEffects field op).getLast? with" "match (fieldEffects field op).head? with"
mutant caught "first edit in an operation wins" "    | _ => none).getLast?" "    | _ => none).head?"
mutant caught "edits ordered without height" \
  "| .edit t v => if t == target then some (c.height op.id, op.id, 0, v)" \
  "| .edit t v => if t == target then some (0, op.id, 0, v)"
mutant caught "inserts ordered without height" \
  "| .insert v => some (c.height op.id, op.id, e.2, v)" "| .insert v => some (0, op.id, e.2, v)"
mutant caught "writes ordered without height" \
  "| some (.write v, _) => some (c.height op.id, op.id, 0, v)" "| some (.write v, _) => some (0, op.id, 0, v)"

# Valid effects never put an add in a list field or an insert in a set field,
# and set tags are not shown, so the count's treatment of adds is unobservable.
mutant equivalent "adds not counted towards indexed ids" \
  "  | .insert _ => true
  | .add _ => true" \
  "  | .insert _ => true
  | .add _ => false"
# An absent operation has no dependencies, so nothing is reached through it.
mutant equivalent "ancestry walks through absent dependencies" \
  "(f d).isSome && (d == a || ancF f n a d)" "(d == a || ancF f n a d)"
mutant equivalent "absent frontier ids are seeds" \
  "(f s).isSome && (s == id || ancF f n id s)" "(s == id || ancF f n id s)"

exit $bad
