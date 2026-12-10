#!/usr/bin/env bash
# Fails when a change touches clients/treehouse-mobile/ or docs/treehouse-mobile/ without also
# updating docs/treehouse-mobile/PROGRESS.md.
#
#   scripts/check_treehouse_mobile_progress.sh            # staged changes (use before committing)
#   scripts/check_treehouse_mobile_progress.sh --worktree # staged, unstaged and untracked changes
#   scripts/check_treehouse_mobile_progress.sh <range>    # each commit in a range, e.g. origin/main..HEAD
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
progress="docs/treehouse-mobile/PROGRESS.md"
watched='^(clients/treehouse-mobile/|docs/treehouse-mobile/)'
# The M0 scaffold commit predates PROGRESS.md. Range mode skips it and everything before it.
baseline="bd9ddcc550bfc75f08033443880d1bb27f099bbe"
# Exact commits that broke the same-commit rule on 2026-12-05 and were pushed before the check caught
# them; each is already logged by the PROGRESS entry named beside it, and rewriting them would break
# every branch merged on top. Add to this list only with the covering entry named; never a range.
exempt=(
  e501be7514d36ebc6441e97bc562fd5f85ef35eb # "merge main into row 624 (#271), and the confirming review's merge follow-ups"
  6502d0b6f715813b721ccc86bbe9927025a86f2e # "merge main into row 624 (#271), and the confirming review's merge follow-ups"
  5d9a08924b7f165fdf408ffcb19305fe53c35268 # "merge main and row 624 into row 632 (#272), and the confirming review's follow-ups"
  f8fcd81e6279f8c763574efac819f34a7d8b29f7 # "merge into row 625 (#274), one background flag"
  7e4a10be7f718c15b01a93430ebc1324d7f3c460 # "simulator pass 2 predates the merge with main (rows 632, 625)"
)

# Every diff below runs with --no-renames: with rename detection (a user's diff.renames, or -M) --name-only
# lists only a move's destination, so a file moved out of the watched tree would pass unseen.
check() { # $1 = label, stdin = NUL-delimited changed paths (-z, so Git never quotes a path)
  local path touches=0 logged=0
  while IFS= read -r -d '' path; do
    if [[ "$path" =~ $watched ]]; then touches=1; fi
    if [[ "$path" == "$progress" ]]; then logged=1; fi
  done
  if [[ "$touches" -eq 1 && "$logged" -eq 0 ]]; then
    echo "treehouse-mobile progress check: $1 changes the mobile client or its docs but not $progress" >&2
    return 1
  fi
}

case "${1:-}" in
  "")
    git diff --cached --no-renames --name-only -z | check "the staged change"
    ;;
  --worktree)
    { git diff --no-renames --name-only -z HEAD; git ls-files -z --others --exclude-standard; } | check "the working tree"
    ;;
  *)
    status=0
    exclude=()
    if git cat-file -e "$baseline^{commit}" 2>/dev/null; then exclude=("^$baseline"); fi
    # A separate assignment, so a failed enumeration (a missing ref) exits under set -e instead of
    # looping zero times. Merges are checked too: --remerge-diff lists only what the merge itself
    # changed against Git's automatic merge of its parents, so a clean merge lists nothing.
    commits="$(git rev-list "$1" ${exclude[@]+"${exclude[@]}"})"
    for commit in $commits; do
      if [[ " ${exempt[*]} " == *" $commit "* ]]; then continue; fi
      # --remerge-diff prints nothing for a merge of three or more parents, so such a merge could carry a mobile
      # change past this check. This repository merges two parents at a time; refuse the other shape outright.
      if [ "$(git rev-list --parents -n 1 "$commit" | wc -w)" -gt 3 ]; then
        echo "treehouse-mobile progress check: commit $(git log -1 --format='%h %s' "$commit") merges more than two parents, which this check cannot read" >&2
        status=1
        continue
      fi
      git diff-tree --remerge-diff --no-renames --no-commit-id --name-only -r -z "$commit" \
        | check "commit $(git log -1 --format='%h %s' "$commit")" || status=1
    done
    [ "$status" -eq 0 ] || exit "$status"
    ;;
esac
echo "treehouse-mobile progress check: ok"
