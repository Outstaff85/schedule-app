#!/usr/bin/env bash
# The tests' Python (docs/tests.md → The runner on the PC): one venv per set of requirements, kept between runs in
# ~/.ci-venvs/<hash> (on the PC; a GitHub machine starts empty and builds it), made once even when two jobs ask at the
# same time (flock); a venv not marked whole is made again. Prints PYTHON=<its python> into $GITHUB_ENV.
# deploy-functions.yml's test venv holds only the first three pip calls' packages (less pytest-xdist and the OpenCV / onnx
# extras): it runs tests/auth before deploying without the scanner's training checks (test_scan_train_*), so a package
# a server test needs goes into both lists
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
key="$( (python -V; cat "$ROOT/functions/requirements.lock" "$ROOT/functions-auth/requirements.lock" "$ROOT/scripts/scan-train/requirements-synth.txt" "$0") | sha256sum | cut -c1-16)"
base="$HOME/.ci-venvs"; venv="$base/$key"
mkdir -p "$base"
(
  flock 9
  if [ ! -f "$venv/.whole" ]; then   # none yet, or a make that was stopped half-way: made again
    rm -rf "$venv"
    python -m venv "$venv"
    # each lock alone in its own pip call: with hashes, pip refuses anything else in the same call without one
    # (functions-auth's lock holds the packages both share at functions/'s versions: tests/auth/test_auth_lock.py)
    "$venv/bin/pip" install -q -r "$ROOT/functions/requirements.lock"
    "$venv/bin/pip" install -q -r "$ROOT/functions-auth/requirements.lock"
    "$venv/bin/pip" install -q pytest pytest-xdist flask opencv-python-headless onnx
    # the scanner's training checks: CPU torch first (PyPI's is the CUDA build), then the rest, pinned as requirements-synth.txt
    "$venv/bin/pip" install -q torch torchvision --index-url https://download.pytorch.org/whl/cpu
    "$venv/bin/pip" install -q onnxruntime timm onnx2torch albumentations==2.0.8 albucore==0.0.24
    touch "$venv/.whole"
  fi
  touch "$venv"   # in use now: never among the old ones dropped below
  # older venvs (other requirements) are dropped, the newest three kept
  ls -1dt "$base"/*/ 2>/dev/null | tail -n +4 | xargs -r rm -rf
) 9>"$base/.lock"
[ -f "$venv/.whole" ] || { echo "the venv $venv is not whole"; exit 1; }
echo "PYTHON=$venv/bin/python" >> "${GITHUB_ENV:-/dev/null}"
echo "python: $venv"
