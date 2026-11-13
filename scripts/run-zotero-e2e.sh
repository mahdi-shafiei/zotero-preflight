#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 10 executable for the e2e test}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to an empty disposable Paper Reconciler profile directory}"

if [[ ! -x "$ZOTERO_BIN" ]]; then
  echo "ZOTERO_BIN is not executable: $ZOTERO_BIN" >&2
  exit 1
fi

profile_name="$(basename "$ZOTERO_PROFILE")"
case "$profile_name" in
  paper-reconciler-e2e.*|paper-reconciler-e2e-*) ;;
  *)
    echo "ZOTERO_PROFILE must be a disposable paper-reconciler-e2e profile: $ZOTERO_PROFILE" >&2
    exit 1
    ;;
esac

mkdir -p "$ZOTERO_PROFILE"
if find "$ZOTERO_PROFILE" -mindepth 1 -maxdepth 1 | grep -q .; then
  echo "ZOTERO_PROFILE must be an empty disposable profile: $ZOTERO_PROFILE" >&2
  exit 1
fi

zotero_data_dir="${ZOTERO_DATA_DIR:-$ZOTERO_PROFILE/zotero-data}"
case "$zotero_data_dir" in
  "$ZOTERO_PROFILE"/*) ;;
  *)
    echo "ZOTERO_DATA_DIR must live inside the disposable ZOTERO_PROFILE" >&2
    exit 1
    ;;
esac

version="$(node -p "require('./package.json').version")"
xpi="dist/paper-reconciler-${version}.xpi"
# Always rebuild. This was `if [[ ! -f "$xpi" ]]`, so any run that followed an earlier build
# installed whatever was built last -- the leg exercised an artefact that need not contain the
# source under test, and still exited 0. Measured on 2026-11-09: with a marker line added to
# plugin/core/arxiv.js and no prior `npm run package:xpi`, the XPI this script installed contained
# zero occurrences of it. Every run before this was honest only because `npm run package:xpi`
# happened to precede it, which is an ordering habit rather than a property of the script.
#
# The gate's corpus here is the packaged artefact, so the artefact has to be built from the tree
# the run is about. Rebuilding also keeps the .sha256 and update.json that package-xpi.sh writes in
# step with it, which is what verify-xpi.sh checks.
bash scripts/package-xpi.sh >/dev/null

mkdir -p "$ZOTERO_PROFILE/extensions" "$zotero_data_dir"
cp "$xpi" "$ZOTERO_PROFILE/extensions/paper-reconciler@example.com.xpi"

PROFILE="$ZOTERO_PROFILE" DATA_DIR="$zotero_data_dir" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const profile = process.env.PROFILE;
const dataDir = process.env.DATA_DIR;
const prefs = [
  `user_pref("extensions.zotero.dataDir", ${JSON.stringify(dataDir)});`,
  'user_pref("extensions.zotero.useDataDir", true);',
  'user_pref("extensions.zotero.firstRun2", false);',
  'user_pref("extensions.zotero.debug.log", true);',
  'user_pref("extensions.zotero.debug.store", true);',
  // Zotero 10 ships extensions.autoDisableScopes=15, which installs a plugin
  // dropped into <profile>/extensions but leaves it inactive until a human
  // enables it. Without this the plugin never runs and the driver cannot work.
  'user_pref("extensions.autoDisableScopes", 0);',
  // Zotero bundles the LibreOffice connector and installs it from initIntegration() on startup.
  // A disposable profile has no extensions.zoteroOpenOfficeIntegration.lastAttemptedVersion, so
  // word-processor-plugin-installer.mjs reads every run as "a new version since the last attempt",
  // which sets failSilently=false and puts an "Installation Failed" dialog on whatever display
  // this is launched against. Worse, it is not confined to the disposable profile: unopkg writes
  // to the user's own ~/.config/libreoffice, and runs in quick succession contend for its lock.
  // None of it exercises this plugin.
  'user_pref("extensions.zoteroOpenOfficeIntegration.skipInstallation", true);',
];
fs.writeFileSync(path.join(profile, 'user.js'), `${prefs.join('\n')}\n`);
NODE

timeout_seconds="${ZOTERO_E2E_TIMEOUT:-45}"
log_path="${ZOTERO_E2E_LOG:-$ZOTERO_PROFILE/paper-reconciler-zotero-e2e.log}"
result_path="${PAPER_RECONCILER_E2E_RESULT:-$ZOTERO_PROFILE/paper-reconciler-zotero-e2e-result.json}"
# Headless whenever Xvfb is available. This was gated on `-z "${DISPLAY:-}"`, so on any machine
# with a desktop -- which is every machine a person runs this on -- a disposable-profile Zotero
# opened real windows on their display for the length of the run: measured at 7 windows on :1
# during one 30-second smoke. Nothing in either leg looks at a rendered window; they read the
# debug log and the result file, so the display was only ever a side effect, and one that steals
# focus and can surface a first-run dialog over whatever the person is doing.
#
# xvfb-run defaults to `-screen 0 1280x1024x24` on this distribution, which is depth enough for
# Gecko, so no server arguments are passed.
runner=("$ZOTERO_BIN")
if command -v xvfb-run >/dev/null 2>&1; then
  runner=(xvfb-run -a "$ZOTERO_BIN")
else
  # Said out loud rather than silently inherited: without Xvfb the run still works, on whatever
  # display it has, and the person should know a window is about to appear.
  echo "xvfb-run not found; Zotero will run on ${DISPLAY:-the current display}" >&2
fi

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
// The notice leg fails open in the node tests too, and is the only check that a real
// Zotero.Notifier.Queue holds the structure notice batching reads, and that the UI hears each
// changed record once, alone, and never inside one of the apply's transactions.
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
NODE

if [[ "$status" -eq 124 ]]; then
  echo "Zotero e2e launch reached the bounded timeout (${timeout_seconds}s) after writing a passing result."
fi

echo "Zotero e2e test passed with disposable profile $ZOTERO_PROFILE and data dir $zotero_data_dir."
