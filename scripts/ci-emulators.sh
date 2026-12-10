#!/usr/bin/env bash
# A copy of firebase.json with the emulators on their own ports (docs/tests.md → What runs): the rules and the
# functions tests run at the same time as the browser tests on the PC's runners, and the browser tests run their files
# side by side, each slot on its own set (tests/e2e/parallel.sh: e2e-<k>; the page is told them in localStorage
# fsEmulatorPorts). Usage: ci-emulators.sh <name> <firestore> <auth> <storage>
# → firebase.ci-<name>.json at the repo's root (the rules files resolve from there); the tests reach the emulators by
# the *_EMULATOR_HOST variables firebase emulators:exec sets.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python3 - "$ROOT" "$@" <<'PY'
import json, sys, pathlib
root, name, fs, auth, st = sys.argv[1], sys.argv[2], *map(int, sys.argv[3:6])
c = json.loads(pathlib.Path(root, "firebase.json").read_text())
c["emulators"] = {**c.get("emulators", {}), "firestore": {"port": fs, "websocketPort": fs + 3}, "auth": {"port": auth}, "storage": {"port": st},
                  "hub": {"port": fs + 1}, "logging": {"port": fs + 2}, "ui": {"enabled": False}}
pathlib.Path(root, f"firebase.ci-{name}.json").write_text(json.dumps(c, indent=2))
print(f"firebase.ci-{name}.json: firestore {fs}, auth {auth}, storage {st}")
PY
