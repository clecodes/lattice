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
