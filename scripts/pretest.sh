#!/usr/bin/env bash
# The tests before a push (owner, 2026-12-10; docs/tests.md → Before a push): the same parts the PR's run would pick
# (scripts/ci-changes.sh), the same steps as tests.yml, in the PC's WSL with the runners' own tools (node 20, Java 21,
# Python 3.12, LibreOffice, the kept venv, the browser) — so a red check shows here, not after the push. Started from
# Windows by scripts/pretest.ps1, which hands over the commit, the uncommitted change (as git sees it: LF, not the
# checkout's CRLF) and the changed paths. Runs as the user `runner`, under the CI jobs' own locks (~/.ci-*.lock): a CI
# job and this never share the emulator ports.
#   pretest.sh <src repo in WSL> <commit> <patch> <untracked list> <changed list> [parts…]
#   parts: auto (default: what the change needs) | web fn train | e2e=main,hr (only those browser files) | golden | slot=<name>
#   golden — the builders' golden hashes worked out here (Python 3.12, as CI) and written into the Windows checkout's
#            tests/auth/builder_golden.json (a new Form 101 template or builder version: no CI round for them)
set -uo pipefail
SRC="$1" HEAD_SHA="$2" PATCH="$3" UNTRACKED="$4" CHANGED="$5"; shift 5
# slot=<name> among the parts: its own clone and logs (several pretests at once — the e2e and server parts still wait for
# each other under the CI's locks)
slot=main; for a in "$@"; do case "$a" in slot=*) slot="${a#slot=}" ;; esac; done
W="$HOME/pretest/$slot/schedule-app" LOGS="$HOME/pretest/$slot/logs"
T="$HOME/actions-runner/_work/_tool"
last() { ls -d $1 2>/dev/null | sort -V | tail -1; }
NODE="$(last "$T/node/20*/x64/bin")" JDK="$(last "$T/Java_Temurin-Hotspot_jdk/21*/x64")" PY="$(last "$T/Python/3.12*/x64")"
[ -n "$NODE" ] && [ -n "$JDK" ] && [ -n "$PY" ] || { echo "the runners' tools are missing under $T (one CI run on the PC puts them there)"; exit 2; }
export PATH="$NODE:$JDK/bin:$PY/bin:$PATH" JAVA_HOME="$JDK" TZ=UTC CI=1
export LD_LIBRARY_PATH="$PY/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
mkdir -p "$W" "$LOGS"; rm -f "$LOGS"/*.log

# ---------- the code: the commit, then the uncommitted change on it ----------
# the Windows checkout is owned by another user for WSL's git: trusted once in the runner user's own git config
for d in "$SRC" "$SRC/.git"; do git config --global --get-all safe.directory | grep -qxF "$d" || git config --global --add safe.directory "$d"; done
G() { git "$@"; }
[ -d "$W/.git" ] || G clone -q "$SRC" "$W" || exit 2
cd "$W"
G fetch -q "$SRC" "$HEAD_SHA" && G reset -q --hard "$HEAD_SHA" || exit 2
# what an earlier run left (not the installed packages, the venvs and the browsers: kept, as on the runners)
G clean -fdxq -e node_modules -e '/tests/e2e/build' -e '/tests/rules/node_modules'
if [ -s "$PATCH" ]; then G apply --whitespace=nowarn "$PATCH" || { echo "the uncommitted change does not apply"; exit 2; }; fi
if [ -s "$UNTRACKED" ]; then
  tr -d '\r' < "$UNTRACKED" | rsync -a --files-from=- "$SRC/" "$W/"
  tr -d '\r' < "$UNTRACKED" | grep '\.sh$' | while read -r f; do sed -i 's/\r$//' "$f"; done
fi

# ---------- which parts ----------
web=false fn=false train=false e2e_only="" golden=false
want="${*:-auto}"
for a in $want; do
  case "$a" in
    auto) eval "$(tr -d '\r' < "$CHANGED" | bash scripts/ci-changes.sh)" ;;
    web) web=true ;; fn) fn=true ;; train) train=true ;; all) web=true fn=true train=true ;;
    e2e=*) e2e_only="${a#e2e=}" ;;
    golden) golden=true ;;
    slot=*) ;;
    *) echo "unknown part: $a"; exit 2 ;;
  esac
done
echo "parts: web=$web fn=$fn train=$train${e2e_only:+ e2e=$e2e_only}$($golden && echo ' golden')"

# a lock file's packages installed once per lock (as the runners keep theirs)
npm_once() {  # npm_once <dir> <ci|install>
  local mark="$1/node_modules/.pretest-$(cat "$1"/package-lock.json "$1"/package.json 2>/dev/null | sha256sum | cut -c1-16)"
  [ -f "$mark" ] && return 0
  (cd "$1" && npm "$2" --no-audit --no-fund --prefer-offline >/dev/null) && touch "$mark"
}
venv() { PYTHON="$(bash scripts/ci-venv.sh | sed -n 's/^python: //p')/bin/python"; export PYTHON; }

run() {  # run <name> <command…>: its output in $LOGS/<name>.log, its result in $LOGS/<name>.status
  local n="$1"; shift
  echo "… $n"
  if ( "$@" ) >"$LOGS/$n.log" 2>&1; then echo ok > "$LOGS/$n.status"; else echo FAIL > "$LOGS/$n.status"; fi
  echo "  $n: $(cat "$LOGS/$n.status")"
}

s_ci() { bash tests/ci/check.sh; }
s_web() {
  set -e
  node tests/i18n/check.js; node tests/icons/check.js; node tests/design/check.js
  for f in tests/e2e/*.js; do node --check "$f"; done
  npm_once . ci; npm run build; node tests/build/check.js
  for t in tests/payroll/compare tests/accounting/compare tests/scan/compare tests/scan/corners tests/scan/engine tests/scan/runtime \
           tests/scan/session tests/scan/files tests/scan/phone_parity tests/scan/mrz-sex tests/scan/turn tests/scan/quad-edit \
           tests/scan/back tests/scan/scan-read; do node "$t.test.mjs"; done
}
s_rules() {
  set -e; cd tests/rules
  export TMPDIR="$HOME/pretest/$slot/tmp-rules"; mkdir -p "$TMPDIR"
  npm_once . install
  exec 9>"$HOME/.ci-rules.lock"; flock 9
  { bash ../../scripts/ci-emulators.sh rules 18080 19099 19199
    npx firebase emulators:exec --config ../../firebase.ci-rules.json --only firestore,storage --project demo-schedule "node --test rules.test.mjs"; } 9>&-
}
s_functions() {
  set -e; venv; cd tests/rules
  export TMPDIR="$HOME/pretest/$slot/tmp-fn" SCAN_TRAIN_FULL=1; mkdir -p "$TMPDIR"
  npm_once . install
  exec 9>"$HOME/.ci-fn.lock"; flock 9
  bash ../../scripts/ci-emulators.sh fn 28080 29099 29199 9>&-
  local train_tests other="true"
  train_tests="$(echo ../auth/test_scan_train_*.py)"
  $fn && other="$PYTHON -m pytest $(ls ../auth/test_*.py | grep -v /test_scan_train_ | tr -s '[:space:]' ' ') -q"
  npx firebase emulators:exec --config ../../firebase.ci-fn.json --only firestore,auth --project demo-schedule "$PYTHON -m pytest $train_tests -q -n 4 && $other" 9>&-
}
s_e2e() {
  set -e; venv
  [ -d dist ] || { npm_once . ci; npm run build; }
  cd tests/e2e
  export TMPDIR="$HOME/pretest/$slot/tmp-e2e"; mkdir -p "$TMPDIR"
  npm_once . ci
  exec 9>"$HOME/.ci-e2e.lock"; flock 9
  {
    npx playwright install chromium >/dev/null
    if [ -n "$e2e_only" ]; then
      npm run build
      for f in ${e2e_only//,/ }; do
        case "$f" in
          next) timeout -k 1m 25m npm run test:next ;;
          phone) timeout -k 1m 25m npm run test:phone ;;
          *) timeout -k 1m 25m npm run "test:$f" ;;
        esac
      done
    elif $web || $fn; then timeout -k 1m 25m npm test
    else timeout -k 1m 25m bash -c 'npm run build && npm run test:phone'; fi
  } 9>&-
}
s_golden() {
  set -e; venv
  "$PYTHON" - "$SRC/tests/auth/builder_golden.json" <<'PY'
import json, sys
sys.path.insert(0, "tests/auth"); sys.path.insert(0, "functions")
import test_builder_determinism as t
now = json.loads(t._golden_now())
p = sys.argv[1]
with open(p, "w", encoding="utf-8", newline="\n") as f:
    f.write(json.dumps(now, indent=2, sort_keys=True) + "\n")
print("written:", p, {v: len(h) for v, h in now["builders"].items()})
PY
}

# the server's two parts in the background (their own ports and locks), the site and the browser tests meanwhile
run ci s_ci
$golden && run golden s_golden
bg=()
if $fn; then run rules s_rules & bg+=($!); fi
if $fn || $train; then run functions s_functions & bg+=($!); fi
if $web || $train; then run web s_web; fi
if $web || $fn || $train || [ -n "$e2e_only" ]; then run e2e s_e2e; fi
for p in "${bg[@]}"; do wait "$p"; done

# the summary: each part, and the failing lines of a red one
red=0
for n in ci golden rules functions web e2e; do
  [ -f "$LOGS/$n.status" ] || continue
  st="$(cat "$LOGS/$n.status")"
  echo "== $n: $st  ($LOGS/$n.log)"
  if [ "$st" != ok ]; then
    red=1
    grep -E '^(FAIL |FAILED )| FAILED |^E +[A-Za-z]*Error|error TS[0-9]|Timeout [0-9]+ms|Error:' "$LOGS/$n.log" | head -20 | cut -c1-300
    grep -qE '^(FAIL |FAILED )| FAILED |^E +[A-Za-z]*Error|error TS[0-9]|Timeout [0-9]+ms|Error:' "$LOGS/$n.log" || tail -15 "$LOGS/$n.log" | cut -c1-300
  fi
done
exit $red
