#!/usr/bin/env bash
# The CI's own checks (docs/tests.md → What runs), run first by tests.yml's `changes` job:
#   1. scripts/ci-changes.sh maps each path to the parts whose tests read it (a path the server's tests read never runs
#      the site's alone, the CI's own scripts run everything);
#   2. the emulator steps take their machine-wide lock (two runs on the PC's runners never share the ports) and the
#      functions step has its own TMPDIR;
#   3. tests/e2e has its lock file in git, installed by `npm ci`, with the firebase-tools of tests/rules.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail=0
bad() { echo "FAIL: $*"; fail=1; }

# ---------- 1. the paths ----------
expect() {  # expect <path> <web> <fn> <train>
  got="$(printf '%s\n' "$1" | bash "$ROOT/scripts/ci-changes.sh" | tr '\n' ' ')"
  want="web=$2 fn=$3 train=$4 "
  [ "$got" = "$want" ] || bad "$1 → $got (want $want)"
}
expect docs/tests.md                         false false false
expect src/manager/Today.tsx                 true  false false
expect functions/main.py                     false true  false
expect scripts/scan-train/loop.py            false false true
expect src/scan/engine/readers.ts            true  false true
expect tests/e2e/main.test.js                true  true  false
# read by tests/auth (the ID sheet's words, addresses, migrations, the builders' self-check)
expect i18n/he.json                          true  true  false
expect i18n/ru.json                          true  false false
expect addresses/cities.json                 true  true  false
expect scripts/addresses/build.py            true  true  false
expect src/lib/addresses.ts                  true  true  false
expect scripts/migrate/unsigned_docs.py      false true  false
expect scripts/builder_selfcheck.py          false true  false
# read by the training's tests (and the site's version by test_scan_feedback)
expect scripts/scan/models-version           true  true  true
expect scripts/scan-lab/models-version       true  false true
expect tests/scan/phone_parity.json          true  false true
# the CI itself: everything
expect scripts/ci-emulators.sh               true  true  true
expect scripts/ci-venv.sh                    true  true  true
expect scripts/runner.ps1                    true  true  true
expect scripts/runner-start.sh               true  true  true
expect tests/ci/check.sh                     true  true  true
expect .github/workflows/tests.yml           true  true  true
expect some/unknown/path                     true  true  true
# a Windows line ending in the list changes nothing
got="$(printf 'functions/main.py\r\n' | bash "$ROOT/scripts/ci-changes.sh" | tr '\n' ' ')"
[ "$got" = "web=false fn=true train=false " ] || bad "CRLF path → $got"

# ---------- 2. the locks ----------
WF="$ROOT/.github/workflows/tests.yml"
for lock in rules fn e2e; do
  grep -q "exec 9>\"\$HOME/.ci-$lock.lock\"; flock 9" "$WF" || bad "tests.yml: no machine-wide lock ~/.ci-$lock.lock"
done
# every emulator start runs with the lock's descriptor closed (an emulator left behind never keeps the lock)
n_exec="$(grep -c 'emulators:exec' "$WF")"; n_closed="$(grep -c '9>&-' "$WF")"
[ "$n_closed" -ge 3 ] || bad "tests.yml: the lock's descriptor is not closed for the commands ($n_closed)"
[ "$n_exec" -ge 2 ] || bad "tests.yml: emulator steps not found ($n_exec)"
[ "$(grep -c 'export TMPDIR="$RUNNER_TEMP/tmp"' "$WF")" -ge 3 ] || bad "tests.yml: rules, functions and e2e need their own TMPDIR"

# ---------- 3. the e2e lock file ----------
fbv() { awk '/"node_modules\/firebase-tools": \{/{f=1} f && /"version":/{gsub(/[",]/,"",$2); print $2; exit}' "$1"; }
E2E_LOCK="$ROOT/tests/e2e/package-lock.json"
if [ ! -f "$E2E_LOCK" ]; then bad "tests/e2e/package-lock.json missing"
else
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$ROOT" ls-files --error-unmatch tests/e2e/package-lock.json >/dev/null 2>&1 || bad "tests/e2e/package-lock.json not in git"
  fi
  a="$(fbv "$E2E_LOCK")"; b="$(fbv "$ROOT/tests/rules/package-lock.json")"
  [ -n "$a" ] && [ "$a" = "$b" ] || bad "firebase-tools: tests/e2e $a, tests/rules $b"
  # made for every platform: the Linux runners' esbuild is in it
  grep -q '"node_modules/@esbuild/linux-x64"' "$E2E_LOCK" || bad "tests/e2e/package-lock.json lacks @esbuild/linux-x64"
fi
grep -q '^package-lock.json' "$ROOT/tests/e2e/.gitignore" && bad "tests/e2e/.gitignore ignores the lock file"
awk '/^  e2e:/{f=1} /^  functions-image:/{f=0} f' "$WF" | grep -A12 'working-directory: tests/e2e' | grep -q 'npm ci ' \
  || bad "tests.yml: the browser tests do not install with npm ci"

[ "$fail" = 0 ] && echo "CI checks: ok"
exit "$fail"
