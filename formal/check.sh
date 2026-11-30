#!/usr/bin/env bash
# Builds the Lean model, audits the axioms behind every listed theorem, and
# replays the BEAM corpus through the model. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/lean"

EXPECTED_THEOREMS=19

lake build

# The proved core must not contain escape hatches.
if grep -rnE '\bsorry\b|native_decide|implemented_by|\bunsafe\b|\bpartial\b|^axiom\b' LatticeFormal/ \
    | grep -v 'LatticeFormal/Audit.lean'; then
  echo "formal: escape hatch found in the proved core" >&2
  exit 1
fi

audit=$(lake env lean LatticeFormal/Audit.lean | tr '\n' ' ')
reported=$(grep -oE "depends on axioms: \[[^]]*\]|does not depend on any axioms" <<<"$audit" | wc -l | tr -d ' ')
if [ "$reported" != "$EXPECTED_THEOREMS" ]; then
  echo "formal: expected $EXPECTED_THEOREMS audited theorems, got $reported" >&2
  exit 1
fi
unexpected=$(grep -oE "depends on axioms: \[[^]]*\]" <<<"$audit" \
  | sed -E 's/.*\[(.*)\]/\1/' | tr ',' '\n' | tr -d ' ' \
  | grep -vxE 'propext|Classical\.choice|Quot\.sound' || true)
if [ -n "$unexpected" ]; then
  echo "formal: unexpected axioms: $unexpected" >&2
  exit 1
fi
echo "formal: $reported theorems audited, standard axioms only"

.lake/build/bin/oracle ../vectors/canonical_v1.json

# Negative control: the oracle must notice a corpus that disagrees with the model.
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
sed 's/"bytes": "a241620242616101"/"bytes": "a242616101416202"/' ../vectors/canonical_v1.json > "$tmp"
if cmp -s "$tmp" ../vectors/canonical_v1.json; then
  echo "formal: negative control did not change the corpus" >&2
  exit 1
fi
if .lake/build/bin/oracle "$tmp" >/dev/null 2>&1; then
  echo "formal: oracle accepted a corrupted corpus" >&2
  exit 1
fi
echo "formal: negative control rejected"
