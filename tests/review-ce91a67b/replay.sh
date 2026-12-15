#!/usr/bin/env bash
# bash /absolute/path/to/replay.sh /tmp/git-archive-of-head /tmp/empty-output-folder
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
work=$(mktemp -d /tmp/uran-replay.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home/.config" "$work/tree"
cp -R "$src/." "$work/tree/"
cd "$work/tree"
export URAN_CASE_ROOT="$work"
export HOME="$work/home" USERPROFILE="$work/home" XDG_CONFIG_HOME="$work/home/.config"
export GIT_CONFIG_GLOBAL="$work/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1
touch "$GIT_CONFIG_GLOBAL"
unset CLERK_OFF CLERK_RECALL CLERK_RECALL_BUDGET_MS CLERK_SCRIPTS CLERK_TEST_NO_SQLITE
rc=0
for mode in cases rebuild; do
  rebuild=0
  if [ "$mode" = rebuild ]; then rebuild=1; fi
  REBUILD=$rebuild node "$here/cases.cjs" > "$out/$mode.jsonl"
  python3 "$here/assess.py" "$out/$mode.jsonl" > "$out/$mode.score" || rc=1
  echo "$mode"; cat "$out/$mode.score"
done
exit "$rc"
