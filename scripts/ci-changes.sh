#!/usr/bin/env bash
# Which parts of the Tests run a change needs (owner, 2026-12-09: no test that the change cannot touch; docs/tests.md →
# What runs). Reads the changed paths on stdin, one per line; prints web=, fn=, train= (true/false) for $GITHUB_OUTPUT.
#   web   — the site (src/, the pages, i18n/, og.css, the build): the build, the node checks, the browser tests
#   fn    — the server (functions/, functions-auth/, the rules, services/): the rules, functions and browser tests
#   train — the scanner's training on the PC (scripts/scan-train/): its Python tests (tests/auth/test_scan_train_*, run
#           only for train), the node mirrors of its code (phone parity, passport zone sex rule) and the browser
#           phone-parity check
#   fnimage — functions/ built on the Cloud Functions image (tests.yml's functions-image): only what that build or its
#           checks read — functions/, functions-auth/ (its lock installed and its main imported in a clean venv), the
#           builders' golden hashes and their self-check
# A path it does not know, the workflows, the CI's own scripts and the tests' own shared files: everything (never a test
# skipped by doubt). Only words, no test: docs/, *.md, archive/, .claude/ (but the scan-train skill's scripts are under
# scripts/). tests/ci/check.sh checks this mapping.
web=false fn=false train=false fnimage=false
all() { web=true fn=true train=true fnimage=true; }
while IFS= read -r f; do
  f="${f%$'\r'}"
  [ -z "$f" ] && continue
  case "$f" in
    # the two texts a training test reads (test_scan_train_mine: every gen command named, no Russian)
    docs/scan-training.md|.claude/skills/scan-train/*) train=true ;;
    docs/*|archive/*|.claude/*|*.md|LICENSE*) ;;
    scripts/scan-train/*|tests/auth/test_scan_train_*) train=true ;;
    # the server's files the training's tests read too: the feedback rules (test_scan_train_real, _publish), the site's
    # model version (test_scan_train_loop_deliver), Form 101's template (the scenes' page, test_scan_train_scene) — and the
    # requirements both parts' Python is made from (scripts/ci-venv.sh)
    functions/feedback.py|functions/scan_models_version.txt|functions/assets/form101/*|functions/requirements*|functions-auth/requirements*) fn=true; train=true ;;
    # read by tests/auth too: the ID sheet's Hebrew words (test_builder_determinism), the address data and its builder
    # (test_addresses), the migrations (test_migrate_*), the builders' self-check (and functions-image)
    i18n/he.json|addresses/*|scripts/addresses/*|src/lib/addresses.ts) web=true; fn=true ;;
    scripts/migrate/*|scripts/builder_selfcheck.py) fn=true ;;
    # the site's model version is also checked against the server's (test_scan_feedback); the training's tests read
    # both surfaces' versions, the lab's page and yunet_dyn.py, and tests/scan/'s parity fixtures
    scripts/scan/*) web=true; fn=true; train=true ;;
    scripts/scan-lab/*|scan-lab/*|tests/scan/*) web=true; train=true ;;
    functions/*|functions-auth/*|services/*|firestore.rules|storage.rules|firestore.indexes.json|tests/auth/*|tests/rules/*) fn=true ;;
    tests/e2e/*) web=true; fn=true ;;
    # the site's scanner mirrors the training's code (CLAUDE.md → Duplicated on purpose): both sides' checks
    src/scan/*|src/scan-process/*) web=true; train=true ;;
    tests/payroll/*|tests/accounting/*|tests/shared/*|tests/i18n/*|tests/icons/*|tests/design/*|tests/build/*) web=true ;;
    src/*|i18n/*|icons/*|scan/*|next/*|*.html|og.css|*.js|*.mjs|*.ts|*.json|*.css|public/*|scripts/*) web=true ;;
    *) all ;;
  esac
  # what the Cloud Functions image's build and its check read (functions-image)
  case "$f" in
    functions/*|functions-auth/*|tests/auth/builder_golden.json|scripts/builder_selfcheck.py) fnimage=true ;;
  esac
  # the CI itself (the workflows, its scripts, the PC's runner, its own check) and the shared config: everything
  case "$f" in
    .github/*|package.json|package-lock.json|firebase.json|tests/auth/conftest.py|tests/ci/*|scripts/ci-*|scripts/runner*) all ;;
  esac
done
echo "web=$web"
echo "fn=$fn"
echo "train=$train"
echo "fnimage=$fnimage"
