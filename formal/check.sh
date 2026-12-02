#!/usr/bin/env bash
# Builds the Lean model, audits the axioms behind every listed theorem, and
# replays the BEAM corpus through the model. Exits non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/lean"

EXPECTED_THEOREMS=32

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
# The refusal must be the byte mismatch on the edited case, not a read, parse or
# process failure that also exits non-zero.
set +e
control=$(.lake/build/bin/oracle "$tmp" 2>&1)
control_status=$?
set -e
if [ "$control_status" -eq 0 ]; then
  echo "formal: oracle accepted a corrupted corpus" >&2
  exit 1
fi
if [ "$control_status" -ne 1 ] \
    || ! grep -q 'hand/map_keys_length_prefix_order' <<<"$control" \
    || ! grep -qE 'canonical oracle: [0-9]+ cases, 1 failures$' <<<"$control"; then
  echo "formal: negative control failed for another reason (exit $control_status):" >&2
  echo "$control" >&2
  exit 1
fi
echo "formal: canonical negative control rejected"

.lake/build/bin/reduce_oracle ../vectors/reduce_v1.json

# Same control for reduction: swap the winner of the first hand case.
sed 's/"expect": {"title": "66726f6d2d62"/"expect": {"title": "66726f6d2d61"/' ../vectors/reduce_v1.json > "$tmp"
if cmp -s "$tmp" ../vectors/reduce_v1.json; then
  echo "formal: reduce negative control did not change the corpus" >&2
  exit 1
fi
set +e
control=$(.lake/build/bin/reduce_oracle "$tmp" 2>&1)
control_status=$?
set -e
if [ "$control_status" -ne 1 ] \
    || ! grep -q 'concurrent writes: the greater id wins: title differs' <<<"$control" \
    || ! grep -qE 'reduce oracle: [0-9]+ cases, 1 failures$' <<<"$control"; then
  echo "formal: reduce negative control failed for another reason (exit $control_status):" >&2
  echo "$control" >&2
  exit 1
fi
echo "formal: reduce negative control rejected"

.lake/build/bin/authority_oracle ../vectors/authority_v1.json

# Same control for the judge: lift the quarantine of the losing transfer in the first case.
sed 's/"reasons": \[\["op001","not_holder"\],\["op004","double_transfer"\]\]/"reasons": [["op001","not_holder"]]/' \
  ../vectors/authority_v1.json > "$tmp"
if cmp -s "$tmp" ../vectors/authority_v1.json; then
  echo "formal: authority negative control did not change the corpus" >&2
  exit 1
fi
set +e
control=$(.lake/build/bin/authority_oracle "$tmp" 2>&1)
control_status=$?
set -e
if [ "$control_status" -ne 1 ] \
    || ! grep -q 'the first in canonical order wins (first id lower): verdict on op004' <<<"$control" \
    || ! grep -qE 'authority oracle: [0-9]+ cases, 1 failures$' <<<"$control"; then
  echo "formal: authority negative control failed for another reason (exit $control_status):" >&2
  echo "$control" >&2
  exit 1
fi
echo "formal: authority negative control rejected"
