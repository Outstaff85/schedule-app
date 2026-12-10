#!/usr/bin/env bash
# The functions tests (tests/auth), one copy for tests.yml's functions job and scripts/pretest.sh (docs/tests.md → What
# runs). The caller holds ~/.ci-fn.lock (the emulator ports below are machine-wide) and sets PYTHON.
#   ci-functions-tests.sh <train true|false> <fn true|false>
#   train — the scanner-training checks (test_scan_train_*: no emulator, no server code, the heaviest) on 4 workers
#   fn    — every other file under the emulators (firebase.ci-fn.json): the files marked `pytestmark = pytest.mark.emulator`
#           (they reach the shared emulators and wipe them: tests/auth/conftest.py) in one process, in order, and at
#           the same time the rest on 3 workers (pytest-xdist)
# A red part never hides the other: each runs and shows its result; the exit is red if either is.
#   ci-functions-tests.sh --server   — the fn part's own two runs, inside emulators:exec
set -uo pipefail
cd "$(dirname "$0")/../tests/rules"

if [ "${1:-}" = --server ]; then
  server_tests="$(ls ../auth/test_*.py | grep -v /test_scan_train_ | tr -s '[:space:]' ' ')"
  out="$(mktemp -d)"
  # no cache: two pytest processes in one folder at once
  "$PYTHON" -m pytest $server_tests -q -p no:cacheprovider -m emulator >"$out/emulator.log" 2>&1 & emu=$!
  "$PYTHON" -m pytest $server_tests -q -p no:cacheprovider -m "not emulator" -n 3 >"$out/rest.log" 2>&1 & rest=$!
  wait "$emu"; s_emu=$?
  wait "$rest"; s_rest=$?
  echo "===== the files that reach the emulators (one process)"; cat "$out/emulator.log"
  echo "===== every other file (3 workers)"; cat "$out/rest.log"
  rm -rf "$out"
  [ "$s_emu" = 0 ] || echo "::error::the server's checks that reach the emulators failed"
  [ "$s_rest" = 0 ] || echo "::error::the server's other checks failed"
  [ "$s_emu" = 0 ] && [ "$s_rest" = 0 ]
  exit
fi

train="${1:?train true|false}" fn="${2:?fn true|false}"
red=0
if [ "$train" = true ]; then
  "$PYTHON" -m pytest ../auth/test_scan_train_*.py -q -n 4 || { echo "::error::the scanner-training checks failed"; red=1; }
fi
if [ "$fn" = true ]; then
  bash ../../scripts/ci-emulators.sh fn 28080 29099 29199 || exit 1
  npx firebase emulators:exec --config ../../firebase.ci-fn.json --only firestore,auth --project demo-schedule \
    "bash ../../scripts/ci-functions-tests.sh --server" || red=1
fi
exit "$red"
