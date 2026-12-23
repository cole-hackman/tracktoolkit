#!/bin/bash
# The one entry point for the pre-merge checks: CI (.github/workflows/verify.yml)
# and the Stop hook both run this. It runs the same four steps as `npm run verify`
# in package.json (keep the two in step; the order differs), but carries on past a failure so that
# every broken check is named at once.
set -u
cd "$(dirname "$0")/.." || exit 2
fail=()

[ -d node_modules ] || npm ci || { echo "scripts/check.sh: npm ci failed"; exit 1; }
[ -d frontend-UI/node_modules ] || npm --prefix frontend-UI ci || { echo "scripts/check.sh: frontend npm ci failed"; exit 1; }

npm run lint:server   || fail+=("server lint (npm run lint:server)")
npm run lint:frontend || fail+=("frontend types and lint (npm run lint:frontend)")
npm run contrast      || fail+=("colour contrast gate (npm run contrast)")
# Last, so that a test failure is in the log tail the Stop hook shows.
npm test              || fail+=("server tests (npm test)")

if [ "${#fail[@]}" -gt 0 ]; then
  echo "scripts/check.sh FAILED:"
  printf ' - %s\n' "${fail[@]}"
  exit 1
fi
echo "scripts/check.sh: all checks passed"
