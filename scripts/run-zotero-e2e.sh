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
const result = JSON.parse(fs.readFileSync(process.env.RESULT_PATH, 'utf8'));
if (result.ok !== true) {
  console.error(JSON.stringify(result, null, 2));
  process.exit(1);
}
// The preview leg opens the repair-plan dialog and measures it. The driver lets it fail open where
// there is no dialog route, because its node tests have none -- so this is the check that insists
// on it in the host, where a leg that did not run would otherwise read as a pass.
const preview = result.previewDialog;
if (!preview || preview.ran !== true) {
  console.error('The preview dialog leg did not run: the repair-plan preview was never opened.');
  process.exit(1);
}
if (preview.assessment?.ok !== true) {
  console.error(`The preview dialog leg failed:\n  ${(preview.assessment?.failures || ['no assessment']).join('\n  ')}`);
  console.error(JSON.stringify(preview.measurement || {}, null, 2));
  process.exit(1);
}
// The review-collection leg fails open in the node tests for the same reason, and is the only
// check that a collection created inside an action's transaction holds the item afterwards.
const review = result.reviewCollection?.outcome;
if (!review || review.ran !== true) {
  console.error('The review-collection leg did not run: no item was filed through the host.');
  process.exit(1);
}
// The only check that Zotero honours skipDateModifiedUpdate on a filing save: the node fakes cannot
// read stored dates, so the driver's verdict fails open there and the script insists here.
if (review.datesReadable !== true) {
  console.error('The review-collection leg did not read the filed items\' stored Date Modified.');
  process.exit(1);
}
// The rollback leg fails open in the node tests too, and is the only check that Zotero's reload
// and change-flag clearing really put a live item back after a failed repair.
const rollback = result.rollback?.outcome;
if (!rollback || rollback.ran !== true) {
  console.error(`The rollback leg did not run: ${rollback?.reason || 'no result'}.`);
  process.exit(1);
}
// The notice leg fails open in the node tests too, and is the only check that a real Zotero hears
// a whole apply as ONE notice naming every changed record, in change order, and never inside one
// of the apply's transactions.
const notices = result.noticeBatching?.outcome;
if (!notices || notices.ran !== true) {
  console.error(`The notice-batching leg did not run: ${notices?.reason || 'no result'}.`);
  process.exit(1);
}
// The apply-progress leg fails open in the node tests too, and is the only check that the
// progress window really opens over Zotero, draws the apply, and stops it when asked.
const applyProgress = result.applyProgress?.outcome;
if (!applyProgress || applyProgress.ran !== true) {
  console.error(`The apply-progress leg did not run: ${applyProgress?.reason || 'no result'}.`);
  process.exit(1);
}
// The scan-progress leg fails open in the node tests too, and is the only check that a scan's
// progress window opens over Zotero and that its Stop ends the scan before any preview.
const scanProgress = result.scanProgress?.outcome;
if (!scanProgress || scanProgress.ran !== true) {
  console.error(`The scan-progress leg did not run: ${scanProgress?.reason || 'no result'}.`);
  process.exit(1);
}
// The PDF-merge leg fails open in the node tests too, and is the only check that a merge of records
// holding the same PDF keeps exactly the previewed copy and moves its annotations in a real Zotero.
const pdfMerge = result.pdfMerge?.outcome;
if (!pdfMerge || pdfMerge.ran !== true) {
  console.error(`The PDF-merge leg did not run: ${pdfMerge?.reason || 'no result'}.`);
  process.exit(1);
}
// The attachment-size leg fails open in the node tests too, and is the only check that bootstrap
// reaches IOUtils from the plugin's scope and that a snapshot carries a stored file's real size.
const attachmentSize = result.attachmentSize?.outcome;
if (!attachmentSize || attachmentSize.ran !== true) {
  console.error(`The attachment-size leg did not run: ${attachmentSize?.reason || 'no result'}.`);
  process.exit(1);
}
// The wait for Zotero's own Extra-field migration has nothing to wait for in node, so this is where
// it is insisted on: without it, a migration landing after the seeding rewrites the seeded citation
// keys between preview and apply, and the citation-key leg fails on timing alone.
const extraMigration = result.extraMigration;
if (!extraMigration || extraMigration.ran !== true) {
  console.error(`The Extra-field migration wait did not run: ${extraMigration?.reason || 'no result'}.`);
  process.exit(1);
}
// The record-merge leg fails open in the node tests too, and is the only check that a merge carries
// the trashed record's tags, collections, date added, relations and notes in a real Zotero.
const recordMerge = result.recordMerge?.outcome;
if (!recordMerge || recordMerge.ran !== true) {
  console.error(`The record-merge leg did not run: ${recordMerge?.reason || 'no result'}.`);
  process.exit(1);
}
// The cross-type merge leg fails open in the node tests too, and is the only check that a preprint
// merged into its published version keeps the published record's type and DOI in a real Zotero.
const crossTypeMerge = result.crossTypeMerge?.outcome;
if (!crossTypeMerge || crossTypeMerge.ran !== true) {
  console.error(`The cross-type merge leg did not run: ${crossTypeMerge?.reason || 'no result'}.`);
  process.exit(1);
}
// The file-rename leg fails open in the node tests too, and is the only check that a plugin apply
// leaves a record's metadata-named PDF alone while Zotero's own rename observer is armed.
const fileRename = result.fileRename?.outcome;
if (!fileRename || fileRename.ran !== true) {
  console.error(`The file-rename leg did not run: ${fileRename?.reason || 'no result'}.`);
  process.exit(1);
}
// The listed-rename leg fails open in the node tests too, and is the only check that a rename the
// preview lists is made with Zotero's own rename, and taken back by Zotero's Undo, in a real Zotero.
const listedRename = result.listedRename?.outcome;
if (!listedRename || listedRename.ran !== true) {
  console.error(`The listed-rename leg did not run: ${listedRename?.reason || 'no result'}.`);
  process.exit(1);
}
// The title-and-creator leg's scan half skips in the node fakes, which have no snapshot builder, and
// is the only check that the scan's snapshot names a real creator type and groups on the title route.
const titleCreator = result.titleCreator?.outcome;
if (!titleCreator || titleCreator.scanRan !== true) {
  console.error("The title-and-creator leg never read its pair through the scan's snapshot.");
  process.exit(1);
}
// The Settings leg fails open in the node tests too, and is the only check that the Merging
// section's choice is bound to its preference, and restored, in a real Zotero.
const preferencesPane = result.preferencesPane?.outcome;
if (!preferencesPane || preferencesPane.ran !== true) {
  console.error(`The Settings leg did not run: ${preferencesPane?.reason || 'no result'}.`);
  process.exit(1);
}
NODE

if [[ "$status" -eq 124 ]]; then
  echo "Zotero e2e launch reached the bounded timeout (${timeout_seconds}s) after writing a passing result."
fi

echo "Zotero e2e test passed with disposable profile $ZOTERO_PROFILE and data dir $zotero_data_dir."
