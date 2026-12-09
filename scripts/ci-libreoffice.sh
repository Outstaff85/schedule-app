#!/usr/bin/env bash
# LibreOffice for the Word templates' conversion (services/docx2pdf, docs/contracts.md → Word templates): already there
# on the PC after its first install; on a GitHub machine installed, its packages kept in ~/lo-debs (an apt mirror down
# to ~40 KB/s took the whole job, 2026-10-22). An apt mirror that stops answering hung it for 43 min (2026-12-08):
# each try is cut at 8 min, 3 tries. Prints debs=<n> into $GITHUB_OUTPUT. Two jobs at once wait for each other (flock).
set -euo pipefail
mkdir -p ~/lo-debs
(
  flock 9
  if ! which soffice; then
    sudo cp ~/lo-debs/*.deb /var/cache/apt/archives/ 2>/dev/null || true
    ok=
    for i in 1 2 3; do
      if sudo timeout 480 apt-get update -q && sudo timeout 480 apt-get install -y -q --no-install-recommends \
           -o Acquire::Retries=3 -o Acquire::http::Timeout=30 libreoffice-writer-nogui fonts-dejavu-core; then ok=1; break; fi
      echo "LibreOffice install try $i failed — again"; sleep 10
    done
    [ -n "$ok" ]
    cp /var/cache/apt/archives/*.deb ~/lo-debs/ 2>/dev/null || true
  fi
) 9>"$HOME/.lo.lock"
echo "debs=$(ls ~/lo-debs/*.deb 2>/dev/null | wc -l)" >> "${GITHUB_OUTPUT:-/dev/null}"
