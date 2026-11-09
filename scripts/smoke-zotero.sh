#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 10 executable for the smoke test}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to a disposable Zotero profile directory}"

if [[ ! -x "$ZOTERO_BIN" ]]; then
  echo "ZOTERO_BIN is not executable: $ZOTERO_BIN" >&2
  exit 1
fi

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

mkdir -p "$ZOTERO_PROFILE/extensions"
cp "$xpi" "$ZOTERO_PROFILE/extensions/paper-reconciler@example.com.xpi"
mkdir -p "$zotero_data_dir"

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
  // enables it. Without this the plugin records active=false in
  // extensions.json, never runs, and the smoke test can only ever fail.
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

timeout_seconds="${ZOTERO_SMOKE_TIMEOUT:-30}"
log_path="${ZOTERO_SMOKE_LOG:-$ZOTERO_PROFILE/paper-reconciler-zotero-smoke.log}"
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
