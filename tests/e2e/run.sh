#!/usr/bin/env bash
# One browser-test file (main.test.js, hr.test.js or scanner.test.js), run inside
# `firebase emulators:exec` (package.json, parallel.sh): serves dist/ (what Hosting
# serves, built by `npm run build` at the repo root; the repo itself when there is
# no dist/) on E2E_WEB_PORT (8765), starts server.py (the real functions-auth
# functions on the emulators, E2E_FN_PORT — 5055), waits until both listen, runs
# the file, stops both (also when it is stopped itself: a `timeout` leaves no server
# holding its port). PYTHON = a python with functions-auth/requirements.txt.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PY="${PYTHON:-python3}"
WEB_PORT="${E2E_WEB_PORT:-8765}" FN_PORT="${E2E_FN_PORT:-5055}"
# A fixed "today" for the seed and the browser: the latest Wednesday or
# Thursday from the 3rd of a month on, 12:00 UTC — yesterday is then a weekday
# of the same week and month, and the seed's punch 9 days back is still inside
# the app's live punch window (this month + the week before). Set E2E_NOW to
# override (parallel.sh sets it once for all its files).
export E2E_NOW="${E2E_NOW:-$(python3 -c "
from datetime import date, timedelta
d = date.today()
while not (d.weekday() in (2, 3) and d.day >= 3): d -= timedelta(days=1)
print(f'{d}T12:00:00Z')")}"
# `run.sh --now`: only that day (parallel.sh, the same for all its files)
[ "${1:-}" = --now ] && { echo "$E2E_NOW"; exit 0; }
echo "E2E_NOW=$E2E_NOW"
# parallel.sh held the emulators' Java heap (JAVA_TOOL_OPTIONS): the functions' own processes get the caller's setting back
if [ "${E2E_JAVA_TOOL_OPTIONS_WAS+set}" = set ]; then
  if [ -n "$E2E_JAVA_TOOL_OPTIONS_WAS" ]; then export JAVA_TOOL_OPTIONS="$E2E_JAVA_TOOL_OPTIONS_WAS"; else unset JAVA_TOOL_OPTIONS; fi
fi
LOG="$(mktemp)"
WEB="" SRV=""
stop() { [ -n "$WEB$SRV" ] && kill $WEB $SRV 2>/dev/null; WEB="" SRV=""; }
trap 'stop' EXIT
trap 'stop; exit 143' TERM INT
# a port that answers (a server started in the background really listening)
listens() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
WEBROOT="$ROOT"; [ -f "$ROOT/dist/schedule-manager.html" ] && WEBROOT="$ROOT/dist"
echo "serving $WEBROOT on :$WEB_PORT, the functions on :$FN_PORT"
python3 -m http.server "$WEB_PORT" --bind 127.0.0.1 --directory "$WEBROOT" >/dev/null 2>&1 &
WEB=$!
"$PY" "$HERE/server.py" > "$LOG" 2>&1 &
SRV=$!
for i in $(seq 1 120); do grep -q ready "$LOG" && break; kill -0 $SRV 2>/dev/null || break; sleep 0.5; done
if ! grep -q ready "$LOG"; then cat "$LOG"; exit 3; fi
for i in $(seq 1 60); do listens "$WEB_PORT" && listens "$FN_PORT" && break; sleep 0.25; done
listens "$WEB_PORT" || { echo "the site does not listen on :$WEB_PORT"; exit 3; }
listens "$FN_PORT" || { cat "$LOG"; echo "the functions do not listen on :$FN_PORT"; exit 3; }
node "$HERE/$1"; RC=$?
exit $RC
