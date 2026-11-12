#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
# shellcheck source=scripts/lib/disposable-zotero.sh
source scripts/lib/disposable-zotero.sh

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 10 executable for the smoke test}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to an empty disposable paper-reconciler-smoke profile directory}"

pr_prepare_disposable_profile paper-reconciler-smoke

timeout_seconds="${ZOTERO_SMOKE_TIMEOUT:-30}"
log_path="${ZOTERO_SMOKE_LOG:-$ZOTERO_PROFILE/paper-reconciler-zotero-smoke.log}"

set +e
timeout "$timeout_seconds" "${runner[@]}" \
  -profile "$ZOTERO_PROFILE" \
  -ZoteroDebugText \
  >"$log_path" 2>&1
status=$?
set -e

if [[ "$status" -ne 0 && "$status" -ne 124 ]]; then
  tail -100 "$log_path" >&2 || true
  exit "$status"
fi

if ! grep -q "Paper Reconciler started" "$log_path"; then
  echo "Paper Reconciler startup marker not found in Zotero debug log: $log_path" >&2
  tail -100 "$log_path" >&2 || true
  exit 1
fi

# Startup succeeding has never been evidence that anything works: the module-scope defect left
# this marker in the log while every command threw on first use. The plugin now reports its own
# wiring, so the absence of that report is an assertion this test can honestly make -- it seeds
# no items and drives no command, so it cannot check anything further.
if grep -q "Paper Reconciler wiring check failed" "$log_path"; then
  echo "Paper Reconciler reported a startup wiring failure: $log_path" >&2
  grep -n "Paper Reconciler wiring" "$log_path" >&2 || true
  exit 1
fi

if [[ "$status" -eq 124 ]]; then
  echo "Zotero smoke launch reached the bounded timeout (${timeout_seconds}s)."
fi

echo "Zotero smoke test passed with disposable profile $ZOTERO_PROFILE and data dir $zotero_data_dir."
