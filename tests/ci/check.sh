#!/usr/bin/env bash
# The CI's own checks (docs/tests.md → What runs), run first by tests.yml's `changes` job:
#   1. scripts/ci-changes.sh maps each path to the parts whose tests read it (a path the server's tests read never runs
#      the site's alone, the CI's own scripts run everything);
#   2. the emulator steps take their machine-wide lock (two runs on the PC's runners never share the ports) and the
#      functions step has its own TMPDIR;
#   3. tests/e2e has its lock file in git, installed by `npm ci`, with the firebase-tools of tests/rules;
#   4. the functions tests (scripts/ci-functions-tests.sh, run by tests.yml and pretest.sh): the training's only for
#      train, the server's under the emulators — every file that reaches them marked `emulator` and run in one process,
#      the rest on xdist workers beside it — neither part hidden behind the other.
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail=0
bad() { echo "FAIL: $*"; fail=1; }

# ---------- 1. the paths ----------
expect() {  # expect <path> <web> <fn> <train>
  got="$(printf '%s\n' "$1" | bash "$ROOT/scripts/ci-changes.sh" | grep -v '^fnimage=' | tr '\n' ' ')"
  want="web=$2 fn=$3 train=$4 "
  [ "$got" = "$want" ] || bad "$1 → $got (want $want)"
}
image() {  # image <path> <fnimage>: the Cloud Functions image's build (functions-image) only for what it reads
  got="$(printf '%s\n' "$1" | bash "$ROOT/scripts/ci-changes.sh" | sed -n 's/^fnimage=//p')"
  [ "$got" = "$2" ] || bad "$1 → fnimage=$got (want $2)"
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
expect tests/shared/undo.test.mjs           true  false false
expect tests/i18n/load-race.test.mjs        true  false false
expect addresses/cities.json                 true  true  false
expect scripts/addresses/build.py            true  true  false
expect src/lib/addresses.ts                  true  true  false
expect scripts/migrate/unsigned_docs.py      false true  false
expect scripts/builder_selfcheck.py          false true  false
# read by the training's tests (and the site's version by test_scan_feedback)
expect scripts/scan/models-version           true  true  true
expect scripts/scan-lab/models-version       true  false true
expect tests/scan/phone_parity.json          true  false true
# read by the training's tests too (and their Python's requirements): both
expect functions/feedback.py                 false true  true
expect functions/scan_models_version.txt     false true  true
expect functions/assets/form101/v1.pdf       false true  true
expect functions/requirements.lock           false true  true
expect functions-auth/requirements.txt       false true  true
expect functions-auth/requirements.lock      false true  true
expect functions/assets/heebo-hebrew.ttf     false true  false
expect tests/auth/test_core.py               false true  false
expect tests/auth/test_scan_train_real.py    false false true
# the two texts a training test reads
expect docs/scan-training.md                 false false true
expect .claude/skills/scan-train/SKILL.md    false false true
expect .claude/settings.json                 false false false
# the CI itself: everything
expect scripts/ci-emulators.sh               true  true  true
expect scripts/ci-venv.sh                    true  true  true
expect scripts/ci-functions-tests.sh         true  true  true
expect scripts/runner.ps1                    true  true  true
expect scripts/runner-start.sh               true  true  true
expect tests/ci/check.sh                     true  true  true
expect .github/workflows/tests.yml           true  true  true
expect some/unknown/path                     true  true  true
image functions/main.py                      true
image functions/builders/form101_b5.py       true
image functions/requirements.lock            true
image functions-auth/requirements.lock       true
image tests/auth/builder_golden.json         true
image scripts/builder_selfcheck.py           true
image functions-auth/portal.py               true
image functions-auth/ai_prompts.json         true
image services/docx2pdf/convert.py          false
image firestore.rules                        false
image tests/auth/test_core.py                false
image src/manager/Today.tsx                  false
image .github/workflows/tests.yml            true
image scripts/ci-venv.sh                     true
image some/unknown/path                      true
# a Windows line ending in the list changes nothing
got="$(printf 'functions/main.py\r\n' | bash "$ROOT/scripts/ci-changes.sh" | tr '\n' ' ')"
[ "$got" = "web=false fn=true train=false fnimage=true " ] || bad "CRLF path → $got"

# ---------- 2. the locks ----------
WF="$ROOT/.github/workflows/tests.yml"
for lock in rules fn e2e; do
  grep -q "exec 9>\"\$HOME/.ci-$lock.lock\"; flock 9" "$WF" || bad "tests.yml: no machine-wide lock ~/.ci-$lock.lock"
done
# every emulator start runs with the lock's descriptor closed (an emulator left behind never keeps the lock)
n_exec="$(cat "$WF" "$ROOT/scripts/ci-functions-tests.sh" | grep -c 'emulators:exec')"; n_closed="$(grep -c '9>&-' "$WF")"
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

# ---------- 4. the functions tests ----------
FT="$ROOT/scripts/ci-functions-tests.sh"
# tests.yml's functions job and pretest.sh both run the one script, under the fn lock, with the train and fn flags
FN_JOB="$(awk '/^  functions:/{f=1} /^  e2e:/{f=0} f' "$WF")"
printf '%s\n' "$FN_JOB" | grep -q 'exec 9>"$HOME/.ci-fn.lock"; flock 9' || bad "tests.yml: the functions job does not take ~/.ci-fn.lock"
printf '%s\n' "$FN_JOB" | grep -qF 'ci-functions-tests.sh "${{ needs.changes.outputs.train }}" "${{ needs.changes.outputs.fn }}" 9>&-' \
  || bad "tests.yml: the functions job does not run scripts/ci-functions-tests.sh with the train and fn flags"
PRE_FN="$(awk '/^s_functions\(\) \{/{f=1} f; f && /^\}/{exit}' "$ROOT/scripts/pretest.sh")"
printf '%s\n' "$PRE_FN" | grep -qF 'ci-functions-tests.sh "$train" "$fn" 9>&-' || bad "pretest.sh: s_functions does not run scripts/ci-functions-tests.sh"
if [ ! -f "$FT" ]; then bad "scripts/ci-functions-tests.sh missing"
else
  # the training's checks only when train is on; the server's only when fn is, under the emulators
  grep -A1 -F 'if [ "$train" = true ]; then' "$FT" | grep -q 'pytest ../auth/test_scan_train_\*.py' || bad "ci-functions-tests.sh: the training's checks do not run only for train"
  grep -A2 -F 'if [ "$fn" = true ]; then' "$FT" | grep -q 'emulators:exec' || bad "ci-functions-tests.sh: the server's checks do not run only for fn, under the emulators"
  # the emulator files in one process, the rest on workers, never the emulator files on workers
  grep -E 'pytest .*-m emulator( |$)' "$FT" | grep -qv -- ' -n ' || bad "ci-functions-tests.sh: the emulator files not in one process"
  grep -E 'pytest .*-m "not emulator"' "$FT" | grep -q -- ' -n [0-9]' || bad "ci-functions-tests.sh: the other server files not on workers"
  grep -q -- '--dist loadgroup' "$FT" && bad "ci-functions-tests.sh: --dist loadgroup groups nothing under pytest 9 (tests/auth/conftest.py)"
  # a red part never hides the other (no `a && b` between two runs)
  grep -E 'pytest' "$FT" | grep -q '&&' && bad "ci-functions-tests.sh: one part's failure hides the other (&&)"
fi
# every file that reaches the emulators is marked `emulator` (else it runs beside another and they wipe each other)
EMU='(from|import) test_core|_clear\(|firestore\.client\(|_EMULATOR_HOST|identitytoolkit'
MARK='^pytestmark = pytest\.mark\.emulator\b'
n_emu=0
for f in "$ROOT"/tests/auth/test_*.py; do
  grep -qE "$EMU" "$f" || continue
  case "$f" in
    */test_scan_train_*) bad "${f#$ROOT/}: a training test reaches the emulators (it runs without them)"; continue ;;
  esac
  n_emu=$((n_emu + 1))
  grep -qE "$MARK" "$f" || bad "${f#$ROOT/}: reaches the emulators but is not marked pytest.mark.emulator"
done
# the control: the files known to reach them are found (the search above is never empty)
[ "$n_emu" -ge 6 ] || bad "only $n_emu files reach the emulators (test_core, test_portal, test_hours, test_weather, test_ai, test_migrate_docs_inventory at least)"
for f in test_core test_portal test_hours test_weather test_ai test_migrate_docs_inventory; do
  grep -qE "$EMU" "$ROOT/tests/auth/$f.py" || bad "tests/auth/$f.py: the emulator search no longer finds it"
done
# and no other file is marked (it would only slow the run)
for f in "$ROOT"/tests/auth/test_*.py; do
  grep -qE "$MARK" "$f" && ! grep -qE "$EMU" "$f" && bad "${f#$ROOT/}: marked emulator without reaching the emulators"
done

# ---------- 5. the browser tests at once ----------
# tests.yml's e2e job and pretest.sh run tests/e2e/parallel.sh under the e2e lock
E2E_JOB="$(awk '/^  e2e:/{f=1} /^  functions-image:/{f=0} f' "$WF")"
printf '%s\n' "$E2E_JOB" | grep -q 'timeout -k 1m 25m bash parallel.sh$' || bad "tests.yml: the browser tests do not run tests/e2e/parallel.sh"
printf '%s\n' "$E2E_JOB" | grep -q 'npm test' && bad "tests.yml: the browser tests run npm test (one file after another), not parallel.sh"
PRE_E2E="$(awk '/^s_e2e\(\) \{/{f=1} f; f && /^\}/{exit}' "$ROOT/scripts/pretest.sh")"
printf '%s\n' "$PRE_E2E" | grep -q 'exec 9>"$HOME/.ci-e2e.lock"; flock 9' || bad "pretest.sh: s_e2e does not take ~/.ci-e2e.lock"
[ "$(printf '%s\n' "$PRE_E2E" | grep -c 'bash parallel.sh')" -ge 3 ] || bad "pretest.sh: s_e2e does not run tests/e2e/parallel.sh in every case"
PAR="$ROOT/tests/e2e/parallel.sh"
if [ ! -f "$PAR" ]; then bad "tests/e2e/parallel.sh missing"
else
  # each slot: its own emulator config (its ports), its own TMPDIR (the Storage emulator's files, the hub's locator)
  grep -qF 'ci-emulators.sh" "e2e-$k"' "$PAR" || bad "parallel.sh: the slots do not get their own emulator ports"
  grep -qF 'export TMPDIR="$TMP0/e2e-$k"' "$PAR" || bad "parallel.sh: the slots do not get their own TMPDIR"
  grep -qF -- '--config "$ROOT/firebase.ci-e2e-$k.json"' "$PAR" || bad "parallel.sh: the emulators do not start on the slot's config"
  # at most two sets of emulators at once (memory): main alone, hr and scanner one after the other
  grep -q '^line main & ' "$PAR" && grep -q '^line hr scanner & ' "$PAR" || bad "parallel.sh: more than two sets of emulators at once"
fi
# no port written in a browser-test file: every one from tests/e2e/ports.js (a fixed port would reach another slot's
# server, or a pattern on a port would match nothing — an empty check)
for f in main.test.js hr.test.js scanner.test.js audit.js next.test.js; do
  hits="$(grep -nE '127\.0\.0\.1:[0-9]{4}|:(8080|9099|9199|5055|8765|8766)\b' "$ROOT/tests/e2e/$f" | grep -vE '^[0-9]+: *//' | head -3 | cut -c1-160)"
  [ -z "$hits" ] || bad "tests/e2e/$f: a port written in the file, not from ports.js: $hits"
done
# the control: the search finds a written port (the check above is never empty)
printf "const BASE = 'http://127.0.0.1:8765/';\n" | grep -qE '127\.0\.0\.1:[0-9]{4}|:(8080|9099|9199|5055|8765|8766)\b' || bad "the port search finds nothing"
# the page takes the emulators' ports from localStorage fsEmulatorPorts, the usual ones without it
grep -q "localStorage.getItem('fsEmulatorPorts')" "$ROOT/src/lib/firestore-backend.ts" || bad "firestore-backend.ts: no fsEmulatorPorts"

# ---------- 6. the deploys in order ----------
# each deploy workflow in its own concurrency group, never cancelled half-way: two quick merges deploy one after the
# other, in the order they started (docs/backend.md → Deploys)
for w in deploy deploy-functions deploy-rules; do
  DW="$ROOT/.github/workflows/$w.yml"
  top="$(awk '/^jobs:/{exit} 1' "$DW")"
  printf '%s\n' "$top" | grep -qE '^concurrency:' || bad "$w.yml: no workflow-level concurrency group"
  printf '%s\n' "$top" | grep -qE "^  group: $w(-hosting)?$" || bad "$w.yml: its concurrency group is not its own"
  printf '%s\n' "$top" | grep -qE '^  cancel-in-progress: false$' || bad "$w.yml: a deploy under way may be cancelled"
done

# ---------- 7. the functions deploy's installs ----------
# a job limit of its own (GitHub's is 6 h); pip's cache restored before the first install; LibreOffice through the
# shared script (its apt tries cut), and every install step with its own limit (docs/backend.md → Deploys)
DF="$ROOT/.github/workflows/deploy-functions.yml"
awk '/^  deploy:/{f=1} f && /^    steps:/{exit} f' "$DF" | grep -qE '^    timeout-minutes: [0-9]+' || bad "deploy-functions.yml: the job has no timeout-minutes"
line_of() { grep -nF -- "$1" "$DF" | head -1 | cut -d: -f1; }
c="$(line_of 'path: ~/.cache/pip')"; v="$(line_of 'python -m venv venv')"
[ -n "$c" ] && [ -n "$v" ] && [ "$c" -lt "$v" ] || bad "deploy-functions.yml: pip's cache is not restored before the first venv install"
grep -q 'run: bash scripts/ci-libreoffice.sh' "$DF" || bad "deploy-functions.yml: LibreOffice not installed by scripts/ci-libreoffice.sh"
grep -q 'apt-get' "$DF" && bad "deploy-functions.yml: an apt-get of its own (no time limit) instead of scripts/ci-libreoffice.sh"
# each install step (a venv, the Firebase CLI, LibreOffice, the test venv) carries its own timeout-minutes
for name in 'Build functions venv' 'Build functions-auth venv' 'Firebase CLI' "LibreOffice (the Word templates' test)" 'Test the functions on the emulators'; do
  awk -v n="      - name: $name" 'index($0, n) == 1 {f=1; next} f && /^      - /{exit} f' "$DF" | grep -qE '^        timeout-minutes: [0-9]+' \
    || bad "deploy-functions.yml: the step \"$name\" has no timeout-minutes (or is missing)"
done
# LibreOffice's step outlasts the script's worst case (3 tries × (update + install) × 8 min); its cache follows the
# script and the runner's image
lo="$(awk -v n="      - name: LibreOffice (the Word templates' test)" 'index($0, n) == 1 {f=1; next} f && /^      - /{exit} f' "$DF" | sed -nE 's/^        timeout-minutes: ([0-9]+).*/\1/p')"
[ -n "$lo" ] && [ "$lo" -gt 48 ] || bad "deploy-functions.yml: LibreOffice's timeout-minutes ($lo) below the script's worst case (48 min)"
grep -qF "path: ~/lo-debs" "$DF" || bad "deploy-functions.yml: LibreOffice's packages not cached"
grep -E '^ +key: lo-debs-' "$DF" | grep -qF "hashFiles('scripts/ci-libreoffice.sh')" || bad "deploy-functions.yml: the lo-debs cache key does not follow the script"
grep -E '^ +key: lo-debs-' "$DF" | grep -qF 'steps.image.outputs.id' || bad "deploy-functions.yml: the lo-debs cache key does not follow the runner's image"

# ---------- 8. the site's node checks, the image's build, the GitHub machines' caches ----------
# tests.yml's web job and pretest.sh run the one list (scripts/ci-node-checks.sh, four at a time); every node check of
# the site is on it (a new *.test.mjs left off it would never run)
NC="$ROOT/scripts/ci-node-checks.sh"
WEB_JOB="$(awk '/^  web:/{f=1} /^  rules:/{f=0} f' "$WF")"
printf '%s\n' "$WEB_JOB" | grep -q 'run: bash scripts/ci-node-checks.sh' || bad "tests.yml: the web job does not run scripts/ci-node-checks.sh"
PRE_WEB="$(awk '/^s_web\(\) \{/{f=1} f; f && /^\}/{exit}' "$ROOT/scripts/pretest.sh")"
printf '%s\n' "$PRE_WEB" | grep -q 'bash scripts/ci-node-checks.sh' || bad "pretest.sh: s_web does not run scripts/ci-node-checks.sh"
grep -q 'xargs -P "${JOBS:-4}"' "$NC" || bad "ci-node-checks.sh: the checks do not run four at a time"
for f in $(cd "$ROOT" && find tests -name '*.test.mjs' -not -path '*/node_modules/*' -not -path 'tests/rules/*' -not -path 'tests/build/*' | sort); do
  grep -qxF "  $f" "$NC" || bad "ci-node-checks.sh: $f is not on the list"
done
# functions-image only for what its build reads (scripts/ci-changes.sh → fnimage), pip's downloads kept
IMG_JOB="$(awk '/^  functions-image:/{f=1} f' "$WF")"
printf '%s\n' "$IMG_JOB" | grep -q "if: needs.changes.outputs.fnimage == 'true'" || bad "tests.yml: functions-image does not run on fnimage"
printf '%s\n' "$IMG_JOB" | grep -q 'cache: pip' || bad "tests.yml: functions-image keeps no pip cache"
grep -q 'fnimage: ${{ steps.c.outputs.fnimage }}' "$WF" || bad "tests.yml: the changes job does not output fnimage"
# the e2e job builds dist/ only (the web job is the type gate)
printf '%s\n' "$E2E_JOB" | grep -q 'npm run build:dist' || bad "tests.yml: the e2e job does not build with npm run build:dist"
printf '%s\n' "$E2E_JOB" | grep -qE 'npm run build$' && bad "tests.yml: the e2e job runs the full npm run build (tsc twice in a PR)"
# every cache of a GitHub machine only there (the PC keeps its own, never uploads them)
n_cache="$(grep -c 'uses: actions/cache@v4' "$WF")"; n_hosted="$(grep -B2 'uses: actions/cache@v4' "$WF" | grep -c "if: runner.environment == 'github-hosted'")"
[ "$n_cache" -ge 6 ] && [ "$n_cache" = "$n_hosted" ] || bad "tests.yml: $n_cache caches, $n_hosted of them only on a GitHub machine"
n_npm="$(grep -c "cache: \${{ runner.environment == 'github-hosted' && 'npm' || '' }}" "$WF")"
[ "$n_npm" -ge 4 ] || bad "tests.yml: npm's cache not kept on a GitHub machine in every job that installs ($n_npm)"
for p in '~/.ci-venvs' '~/lo-debs' '~/.cache/ms-playwright' '~/.cache/firebase/emulators'; do
  grep -qF "path: $p" "$WF" || bad "tests.yml: no cache of $p for a GitHub machine"
done

[ "$fail" = 0 ] && echo "CI checks: ok"
exit "$fail"
