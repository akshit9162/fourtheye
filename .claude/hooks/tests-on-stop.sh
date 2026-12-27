#!/bin/sh
# Stop hook: Claude can't finish while the tests fail.
# Runs them only when the tested files changed since the last run, and blocks once per
# failing state, so a failure Claude was told not to fix can't trap it in a loop.
cat >/dev/null
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
state=$(git rev-parse --git-path stop-hook-tests) || exit 0
now=$(git ls-files -co --exclude-standard src test listeners docs package.json |
  while IFS= read -r f; do [ -f "$f" ] && echo "$f" && git hash-object "$f"; done | git hash-object --stdin)
[ "$(cat "$state" 2>/dev/null)" = "$now" ] && exit 0

if out=$(npm test 2>&1); then
  echo "$now" >"$state"
  exit 0
fi
echo "$now" >"$state"
{
  echo "npm test fails. Fix the cause, or say plainly in your answer that the tests fail and why."
  echo "$out" | sed -n '/failing tests:/,$p' | head -60
} >&2
exit 2
