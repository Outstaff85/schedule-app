#!/usr/bin/env bash
# The browser tests, several files at once on one machine (docs/tests.md → Browser tests; `npm run test:parallel`, the
# CI's e2e job and scripts/pretest.sh): three lines side by side, each file in its own order inside its line —
#   slot 0: main                     — its own emulators, site and functions on 21xxx
#   slot 1: hr → scanner             — the same on 22xxx
#   slot 2: next → phone             — no emulators (/next's own server on 23766; phone parity needs no port)
# so at most two sets of emulators run at a time (the PC's WSL has 12 GB for its three runners). Each emulator file runs
# in its own `firebase emulators:exec` on its slot's ports (scripts/ci-emulators.sh e2e-<slot>; the page is told them
# in localStorage fsEmulatorPorts, the tests read them from ports.js), with its own TMPDIR (the Storage emulator's files
# and the emulator hub's locator live there: two slots in one would delete each other's) and its own E2E_OUT (out/<file>).
# Every file runs, also after another failed; a file's output is kept in out/logs/<file>.log and printed whole once all
# are done, in a fixed order (no two files' lines mixed in the CI log); the result is red when any file is.
#   parallel.sh                 — every file: next phone main hr scanner
#   parallel.sh main hr         — only those (each keeps its slot)
# Meant to run under the machine's ~/.ci-e2e.lock (tests.yml, pretest.sh): before it starts it stops whatever still holds
# a slot's port (an earlier run's leftover — under the lock nothing else may hold them).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$HERE"
OUT="$HERE/out" LOGS="$HERE/out/logs"
ALL="next phone main hr scanner"
want="${*:-$ALL}"
for n in $want; do case " $ALL " in *" $n "*) ;; *) echo "unknown browser-test file: $n (one of: $ALL)"; exit 2 ;; esac; done
has() { case " $want " in *" $1 "*) return 0 ;; esac; return 1; }
slot_of() { case "$1" in main) echo 0 ;; hr|scanner) echo 1 ;; next|phone) echo 2 ;; esac; }
file_of() { case "$1" in phone) echo phone-parity.test.js ;; *) echo "$1.test.js" ;; esac; }
emu() { case "$1" in main|hr|scanner) return 0 ;; esac; return 1; }
base() { echo $((21000 + 1000 * $1)); }   # slot k: 2k000 + 80 firestore (hub +1, logging +2, websocket +3), +99 auth,
                                           # +199 storage, +55 functions, +765 site, +766 /next — below Linux's ephemeral
                                           # ports (32768+), away from the rules' (18/19xxx) and functions' (28/29xxx)

# ---------- before the start: the slots' ports free ----------
slot_ports() { local B; B="$(base "$1")"; echo $((B+80)) $((B+81)) $((B+82)) $((B+83)) $((B+99)) $((B+199)) $((B+55)) $((B+765)) $((B+766)); }
free_ports() {
  command -v fuser >/dev/null || { echo "(no fuser here: the slots' ports are not checked)"; return 0; }
  local p held
  for p in "$@"; do
    held="$(fuser -n tcp "$p" 2>/dev/null | tr -s ' ' | sed 's/^ //')"
    [ -n "$held" ] || continue
    echo "port $p still held by an earlier run (pid $held): stopped"
    fuser -s -k -TERM -n tcp "$p"; sleep 1; fuser -s -k -KILL -n tcp "$p"
  done
}
free_ports $(slot_ports 0) $(slot_ports 1) $(slot_ports 2)

# ---------- once for all: the bundle, "today", the emulators' configs ----------
mkdir -p "$LOGS"; rm -f "$LOGS"/*.log "$LOGS"/*.status
npm run build || exit 1
E2E_NOW="$(bash "$HERE/run.sh" --now)" || exit 1
export E2E_NOW
echo "E2E_NOW=$E2E_NOW"
TMP0="${TMPDIR:-/tmp}"
for k in 0 1; do
  B="$(base "$k")"
  bash "$ROOT/scripts/ci-emulators.sh" "e2e-$k" $((B+80)) $((B+99)) $((B+199)) || exit 1
done
# the emulators' Java heap held to 768 MB (two sets at once beside the PC's other jobs); run.sh gives the functions'
# own processes (LibreOffice) the caller's setting back
export E2E_JAVA_TOOL_OPTIONS_WAS="${JAVA_TOOL_OPTIONS-}"
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Xmx768m"

# ---------- one file: its slot's ports, TMPDIR and output ----------
run_file() {  # run_file <name>: its log in $LOGS/<name>.log, "<ok|FAIL> <seconds>" in $LOGS/<name>.status
  local n="$1" k B t0 rc
  k="$(slot_of "$n")"; B="$(base "$k")"; t0="$(date +%s)"
  (
    export TMPDIR="$TMP0/e2e-$k" E2E_OUT="$OUT/$n"
    mkdir -p "$TMPDIR" "$E2E_OUT"
    export E2E_FS_PORT=$((B+80)) E2E_AUTH_PORT=$((B+99)) E2E_ST_PORT=$((B+199)) E2E_FN_PORT=$((B+55)) E2E_WEB_PORT=$((B+765)) E2E_NEXT_PORT=$((B+766))
    if emu "$n"; then
      npx firebase emulators:exec --config "$ROOT/firebase.ci-e2e-$k.json" --only firestore,auth,storage --project demo-schedule "bash run.sh $(file_of "$n")"
    else
      node "$(file_of "$n")"
    fi
  ) > "$LOGS/$n.log" 2>&1
  rc=$?
  echo "$([ "$rc" = 0 ] && echo ok || echo FAIL) $(( $(date +%s) - t0 ))" > "$LOGS/$n.status"
  echo "  $n: $(cat "$LOGS/$n.status")s"
}
line() { local n; for n in "$@"; do has "$n" && run_file "$n"; done; return 0; }

# ---------- a stop (the caller's timeout): what each file did so far ----------
pids=()
stopped() {
  echo "stopped before the end — the last lines of each file:"
  kill "${pids[@]}" 2>/dev/null
  local n
  for n in $ALL; do has "$n" && [ -f "$LOGS/$n.log" ] && { echo "----- $n (unfinished?) -----"; tail -n 60 "$LOGS/$n.log"; }; done
  exit 124
}
trap stopped TERM INT

T0="$(date +%s)"
echo "browser tests at once: $want"
line main & pids+=($!)
line hr scanner & pids+=($!)
line next phone & pids+=($!)
wait "${pids[@]}"
trap - TERM INT

# ---------- each file's output, in a fixed order; the result ----------
red=0
for n in $ALL; do
  has "$n" || continue
  st="$(cat "$LOGS/$n.status" 2>/dev/null || echo 'FAIL ?')"
  [ "${st%% *}" = ok ] || red=1
  echo
  echo "================ $n: ${st%% *} (${st#* }s) ================"
  cat "$LOGS/$n.log"
done
echo
echo "browser tests: $([ "$red" = 0 ] && echo ok || echo FAIL) in $(( $(date +%s) - T0 ))s —$(for n in $ALL; do has "$n" && printf ' %s %s' "$n" "$(cat "$LOGS/$n.status" 2>/dev/null)"; done)"
exit "$red"
