#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
# shellcheck source=scripts/lib/disposable-zotero.sh
source scripts/lib/disposable-zotero.sh

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 10 executable for the e2e test}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to an empty disposable paper-reconciler-e2e profile directory}"

pr_prepare_disposable_profile paper-reconciler-e2e

timeout_seconds="${ZOTERO_E2E_TIMEOUT:-45}"
log_path="${ZOTERO_E2E_LOG:-$ZOTERO_PROFILE/paper-reconciler-zotero-e2e.log}"
result_path="${PAPER_RECONCILER_E2E_RESULT:-$ZOTERO_PROFILE/paper-reconciler-zotero-e2e-result.json}"

export PAPER_RECONCILER_E2E=1
export PAPER_RECONCILER_E2E_PROFILE="$ZOTERO_PROFILE"
export PAPER_RECONCILER_E2E_DATA_DIR="$zotero_data_dir"
export PAPER_RECONCILER_E2E_RESULT="$result_path"

# PAPER_RECONCILER_E2E_RESULT may name a file outside the empty profile, where an earlier run's
# passing result can still sit. Removed before the launch, so the result read below is this one's.
rm -f -- "$result_path"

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

if [[ ! -f "$result_path" ]]; then
  echo "Paper Reconciler E2E result was not written: $result_path" >&2
  tail -100 "$log_path" >&2 || true
  exit 1
fi

RESULT_PATH="$result_path" node <<'NODE'
const fs = require('node:fs');
const { legsNotRun } = require('./plugin/modules/e2e-driver.js');
const result = JSON.parse(fs.readFileSync(process.env.RESULT_PATH, 'utf8'));
if (result.ok !== true) {
  console.error(JSON.stringify(result, null, 2));
  process.exit(1);
}
// A leg the node fakes cannot run passes its own verdict there, so `ok` alone says nothing about
// it. This is the check that insists on every leg in the host. The driver names the legs from the
// same sections that build the result, so a new leg is insisted on here without being listed here.
const notRun = legsNotRun(result);
if (notRun.length > 0) {
  console.error(`Legs that did not run in full in this Zotero, so their checks were never made:\n  ${notRun.join('\n  ')}`);
  process.exit(1);
}
// The preview leg's own measurements, printed so a failure says which control and by how much.
const preview = result.previewDialog;
if (preview.assessment?.ok !== true) {
  console.error(`The preview dialog leg failed:\n  ${(preview.assessment?.failures || ['no assessment']).join('\n  ')}`);
  console.error(JSON.stringify(preview.measurement || {}, null, 2));
  process.exit(1);
}
NODE

if [[ "$status" -eq 124 ]]; then
  echo "Zotero e2e launch reached the bounded timeout (${timeout_seconds}s) after writing a passing result."
fi

echo "Zotero e2e test passed with disposable profile $ZOTERO_PROFILE and data dir $zotero_data_dir."
