#!/usr/bin/env bash
# Mirror tripwire (README, "Patch shape"): a fork-owned copy of an upstream file names the
# upstream blob it mirrors in a line "Mirrors <path> @ <blob sha>". Warn for every copy whose
# upstream file has moved past that blob on <base>, so the change gets ported into the copy.
#
# Usage: fork-infra/check-mirrors.sh [<base>]   (default: the merge-base with upstream/main)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

BASE=${1:-$(git merge-base HEAD upstream/main)}
STALE=0
while read -r _ path _ blob; do
  now=$(git rev-parse -q --verify "$BASE:$path" || echo "")
  copies=$(git grep -l -F "Mirrors $path @ $blob" HEAD -- . ':!fork-infra' | sed 's/^HEAD://' | tr '\n' ' ')
  if [[ -z "$now" ]]; then
    echo "== WARNING: $path is gone on $(git rev-parse --short "$BASE"); its fork copy ($copies) mirrors nothing now."
    STALE=1
  elif [[ "$now" != "$blob" ]]; then
    echo "== WARNING: $path changed upstream (mirrored at ${blob:0:10}, now ${now:0:10})."
    echo "==   Port it: git diff $blob $now  ->  $copies; then set the new blob in the Mirrors line."
    STALE=1
  fi
done < <(git grep -h -o -E 'Mirrors [^ ]+ @ [0-9a-f]{40}' HEAD -- . ':!fork-infra' | sort -u || true)
if [[ $STALE -eq 0 ]]; then
  echo "== mirrors: every fork copy matches its upstream file on $(git rev-parse --short "$BASE")"
fi
