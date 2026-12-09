#!/usr/bin/env bash
# Which parts of the Tests run a change needs (owner, 2026-12-09: no test that the change cannot touch; docs/tests.md →
# What runs). Reads the changed paths on stdin, one per line; prints web=, fn=, train= (true/false) for $GITHUB_OUTPUT.
#   web   — the site (src/, the pages, i18n/, og.css, the build): the build, the node checks, the browser tests
#   fn    — the server (functions/, functions-auth/, the rules, services/): the rules, functions and browser tests
#   train — the scanner's training on the PC (scripts/scan-train/): its Python tests, the node mirrors of its code
#           (phone parity, passport zone sex rule) and the browser phone-parity check
# A path it does not know, the workflows and the tests' own shared files: everything (never a test skipped by doubt).
# Only words, no test: docs/, *.md, archive/, .claude/ (but the scan-train skill's scripts are under scripts/).
web=false fn=false train=false
all() { web=true fn=true train=true; }
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    docs/*|archive/*|.claude/*|*.md|LICENSE*) ;;
    scripts/scan-train/*|tests/auth/test_scan_train_*) train=true ;;
    scripts/scan/*|scripts/scan-lab/*|scripts/addresses/*) web=true ;;
    functions/*|functions-auth/*|services/*|firestore.rules|storage.rules|firestore.indexes.json|tests/auth/*|tests/rules/*) fn=true ;;
    tests/e2e/*) web=true; fn=true ;;
    src/scan/*|src/scan-process/*) web=true; train=true ;;
    tests/scan/*|tests/payroll/*|tests/accounting/*|tests/i18n/*|tests/icons/*|tests/design/*|tests/build/*) web=true ;;
    src/*|i18n/*|icons/*|addresses/*|scan/*|scan-lab/*|next/*|*.html|og.css|*.js|*.mjs|*.ts|*.json|*.css|public/*|scripts/*) web=true ;;
    *) all ;;
  esac
  # the site's scanner mirrors the training's code (CLAUDE.md → Duplicated on purpose): src/scan/ runs both sides' checks
  case "$f" in .github/*|package.json|package-lock.json|firebase.json|tests/auth/conftest.py|scripts/ci-changes.sh) all ;; esac
done
echo "web=$web"
echo "fn=$fn"
echo "train=$train"
