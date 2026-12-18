#!/usr/bin/env bash
# The site's node checks (docs/tests.md → What runs), four at a time: tests.yml's web job and scripts/pretest.sh run
# this one list. Each check's output goes to its own log, printed whole once all are done, in the list's order (no two
# checks' lines mixed); every check runs, also after another failed; the result is red when any is.
#   bash scripts/ci-node-checks.sh            — every check
#   JOBS=1 bash scripts/ci-node-checks.sh     — one at a time
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
CHECKS=(
  tests/payroll/compare.test.mjs
  tests/accounting/compare.test.mjs
  tests/scan/compare.test.mjs
  tests/scan/corners.test.mjs
  tests/scan/engine.test.mjs
  tests/scan/runtime.test.mjs
  tests/scan/session.test.mjs
  tests/scan/files.test.mjs
  tests/scan/feedback-queue.test.mjs
  tests/scan/store.test.mjs
  tests/scan/phone_parity.test.mjs
  tests/scan/mrz-sex.test.mjs
  tests/scan/mrz-visa.test.mjs
  tests/scan/turn.test.mjs
  tests/scan/quad-edit.test.mjs
  tests/scan/back.test.mjs
  tests/scan/scan-read.test.mjs
  tests/shared/undo.test.mjs
  tests/shared/supplier-data.test.mjs
  tests/i18n/load-race.test.mjs
  tests/manager/minor-perf.test.mjs
  tests/data/punch-cache.test.mjs
  tests/data/log-cache.test.mjs
  tests/data/telemetry.test.mjs
)
LOGS="$(mktemp -d "${TMPDIR:-/tmp}/node-checks.XXXXXX")"
one() {  # one <check>: its log and "<ok|FAIL> <seconds>" beside it
  local f="$1" n t0 rc
  n="$(echo "$f" | tr '/' '_')"; t0="$(date +%s)"
  node "$f" > "$LOGS/$n.log" 2>&1; rc=$?
  echo "$([ "$rc" = 0 ] && echo ok || echo FAIL) $(( $(date +%s) - t0 ))" > "$LOGS/$n.status"
  echo "  $f: $(cat "$LOGS/$n.status")s"
}
export -f one; export LOGS
printf '%s\n' "${CHECKS[@]}" | xargs -P "${JOBS:-4}" -I{} bash -c 'one "$1"' _ {}
red=0
for f in "${CHECKS[@]}"; do
  n="$(echo "$f" | tr '/' '_')"
  st="$(cat "$LOGS/$n.status" 2>/dev/null || echo 'FAIL ?')"
  [ "${st%% *}" = ok ] || red=1
  echo; echo "================ $f: ${st%% *} (${st#* }s) ================"
  cat "$LOGS/$n.log" 2>/dev/null
  [ "${st%% *}" = ok ] || echo "${GITHUB_ACTIONS:+::error::}$f failed"
done
rm -rf "$LOGS"
exit "$red"
