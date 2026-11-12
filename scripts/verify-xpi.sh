#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

version="$(node -p "require('./package.json').version")"
dist_dir="${DIST_DIR:-dist}"
xpi="${1:-${dist_dir}/paper-reconciler-${version}.xpi}"
checksum="${xpi}.sha256"
fixed_xpi="${dist_dir}/paper-reconciler.xpi"
update_manifest="${dist_dir}/update.json"

# A bare `test -f` exits 1 with no output, which reads as a broken gate rather than a
# missing build. Name the file and the step that produces it.
require_build_artifact() {
  if [[ ! -f "$1" ]]; then
    echo "Missing build artifact: $1" >&2
    echo "Run 'npm run package:xpi' first; 'npm test' does not leave one behind." >&2
    exit 1
  fi
}

require_build_artifact "$xpi"
require_build_artifact "$checksum"
require_build_artifact "$fixed_xpi"
require_build_artifact "$update_manifest"

archive_list="$(unzip -l "$xpi")"
required_files=(
  manifest.json
  bootstrap.js
  prefs.js
  preferences.xhtml
  locale/en-US/paper-reconciler.ftl
  icons/paper-reconciler.svg
  chrome/content/run-progress.xhtml
  chrome/content/repair-plan-dialog.xhtml
  chrome/content/repair-plan-dialog.css
  chrome/content/run-progress.css
  chrome/content/dialog-tree.css
  chrome/content/dialog-tree.js
  core/health.js
  core/item-types.js
  core/duplicate-classes.js
  modules/health-runtime.js
  modules/dialog-utils.js
  modules/run-progress.js
  modules/notice-batcher.js
  modules/notice-delivery.js
  modules/repair-plan-dialog.js
  modules/disposable-run.js
  modules/e2e-driver.js
  modules/bench-driver.js
)
# A bare grep here ended the script at the first missing file under `set -e`, with no output.
# Name every missing file, so a packaging rule that drops several shows them all in one run.
missing_count=0
for required_file in "${required_files[@]}"; do
  if ! grep -E "[[:space:]]${required_file//./\\.}$" <<<"$archive_list" >/dev/null; then
    echo "XPI is missing required file: $required_file" >&2
    missing_count=$((missing_count + 1))
  fi
done
if [[ "$missing_count" -gt 0 ]]; then
  exit 1
fi
if grep -E '[[:space:]]plugin/manifest\.json$|[[:space:]]tests/' <<<"$archive_list" >/dev/null; then
  echo "XPI contains files outside plugin root layout" >&2
  exit 1
fi

actual_hash="$(sha256sum "$xpi" | cut -d ' ' -f1)"
recorded_hash="$(cut -d ' ' -f1 "$checksum")"
if [[ "$actual_hash" != "$recorded_hash" ]]; then
  echo "XPI checksum mismatch for $xpi" >&2
  echo "  recorded: $recorded_hash" >&2
  echo "  actual:   $actual_hash" >&2
  exit 1
fi

# The fixed-name download must be the release build itself, not merely a file of the same name.
fixed_hash="$(sha256sum "$fixed_xpi" | cut -d ' ' -f1)"
if [[ "$fixed_hash" != "$actual_hash" ]]; then
  echo "$fixed_xpi is not the same file as $xpi" >&2
  echo "  $xpi: $actual_hash" >&2
  echo "  $fixed_xpi: $fixed_hash" >&2
  exit 1
fi

DIST_DIR="$dist_dir" UPDATE_HASH="sha256:${actual_hash}" node <<'NODE'
const fs = require('node:fs');
const manifest = require('./plugin/manifest.json');
const updateManifest = JSON.parse(fs.readFileSync(`${process.env.DIST_DIR || 'dist'}/update.json`, 'utf8'));
const updates = updateManifest.addons?.[manifest.applications.zotero.id]?.updates || [];
if (updates.length !== 1) throw new Error('expected exactly one update entry');
if (updates[0].update_hash !== process.env.UPDATE_HASH) {
  throw new Error(`update_hash mismatch: ${updates[0].update_hash}`);
}
NODE
