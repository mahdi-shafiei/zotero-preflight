#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

version="$(node -p "require('./package.json').version")"
xpi="${1:-dist/paper-reconciler-${version}.xpi}"
checksum="${xpi}.sha256"
update_manifest="dist/update.json"

test -f "$xpi"
test -f "$checksum"
test -f "$update_manifest"

archive_list="$(unzip -l "$xpi")"
required_files=(
  manifest.json
  bootstrap.js
  prefs.js
  preferences.xhtml
  locale/en-US/paper-reconciler.ftl
  icons/paper-reconciler.svg
  chrome/content/progress-dialog.xhtml
  chrome/content/repair-plan-dialog.xhtml
  core/health.js
  modules/health-runtime.js
  modules/dialog-utils.js
  modules/progress-dialog.js
  modules/repair-plan-dialog.js
  modules/e2e-driver.js
)
for required_file in "${required_files[@]}"; do
  grep -E "[[:space:]]${required_file//./\\.}$" <<<"$archive_list" >/dev/null
done
if grep -E '[[:space:]]plugin/manifest\.json$|[[:space:]]tests/' <<<"$archive_list" >/dev/null; then
  echo "XPI contains files outside plugin root layout" >&2
  exit 1
fi

actual_hash="$(sha256sum "$xpi" | cut -d ' ' -f1)"
recorded_hash="$(cut -d ' ' -f1 "$checksum")"
test "$actual_hash" = "$recorded_hash"

UPDATE_HASH="sha256:${actual_hash}" node <<'NODE'
const fs = require('node:fs');
const manifest = require('./plugin/manifest.json');
const updateManifest = JSON.parse(fs.readFileSync('dist/update.json', 'utf8'));
const updates = updateManifest.addons?.[manifest.applications.zotero.id]?.updates || [];
if (updates.length !== 1) throw new Error('expected exactly one update entry');
if (updates[0].update_hash !== process.env.UPDATE_HASH) {
  throw new Error(`update_hash mismatch: ${updates[0].update_hash}`);
}
NODE
