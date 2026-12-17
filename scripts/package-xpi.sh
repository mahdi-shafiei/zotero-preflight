#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

for tool in node zip sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Required tool not found: $tool" >&2
    exit 1
  fi
done

version="$(node -p "require('./package.json').version")"
manifest_version="$(node -p "require('./plugin/manifest.json').version")"
addon_id="$(node -p "require('./plugin/manifest.json').applications.zotero.id")"
update_url="$(node -p "require('./plugin/manifest.json').applications.zotero.update_url")"
strict_min_version="$(node -p "require('./plugin/manifest.json').applications.zotero.strict_min_version")"
strict_max_version="$(node -p "require('./plugin/manifest.json').applications.zotero.strict_max_version")"
if [[ "$version" != "$manifest_version" ]]; then
  echo "package.json version ($version) does not match plugin/manifest.json version ($manifest_version)" >&2
  exit 1
fi
release_base="$(
  UPDATE_URL="$update_url" node <<'NODE'
const updateURL = process.env.UPDATE_URL;
const suffix = '/releases/latest/download/update.json';
if (!updateURL || !updateURL.endsWith(suffix)) {
  console.error(`Unsupported update_url: ${updateURL}`);
  process.exit(1);
}
console.log(`${updateURL.slice(0, -suffix.length)}/releases/download`);
NODE
)"

# The test suite builds into its own DIST_DIR so it never removes the gate's artifact.
dist_dir="${DIST_DIR:-dist}"
rm -rf "$dist_dir"
mkdir -p "$dist_dir"
xpi="${dist_dir}/zotero-preflight-${version}.xpi"
# zip runs from plugin/, so give it a resolved target rather than a "../" prefix, which
# silently breaks for any dist dir that is not repo-relative.
xpi_target="$(cd "$(dirname "$xpi")" && pwd)/$(basename "$xpi")"

(cd plugin && zip -qr "$xpi_target" . -x ".DS_Store" "*/.DS_Store")
# Hashed from inside the output directory, so the checksum names the XPI alone and
# `sha256sum -c` works wherever the two are downloaded side by side.
(cd "$dist_dir" && sha256sum "$(basename "$xpi")" > "$(basename "$xpi").sha256")
hash="$(cut -d ' ' -f1 "$xpi.sha256")"
# The same file under a name with no version in it, so a release always offers it at
# releases/latest/download/zotero-preflight.xpi -- the link the README gives. update.json keeps
# pointing at the versioned file, which never changes once released.
cp "$xpi" "${dist_dir}/zotero-preflight.xpi"

DIST_DIR="$dist_dir" \
ADDON_ID="$addon_id" \
VERSION="$version" \
UPDATE_LINK="${release_base}/v${version}/zotero-preflight-${version}.xpi" \
UPDATE_HASH="sha256:${hash}" \
STRICT_MIN_VERSION="$strict_min_version" \
STRICT_MAX_VERSION="$strict_max_version" \
node <<'NODE'
const fs = require('node:fs');

const updateManifest = {
  addons: {
    [process.env.ADDON_ID]: {
      updates: [
        {
          version: process.env.VERSION,
          update_link: process.env.UPDATE_LINK,
          update_hash: process.env.UPDATE_HASH,
          applications: {
            zotero: {
              strict_min_version: process.env.STRICT_MIN_VERSION,
              strict_max_version: process.env.STRICT_MAX_VERSION,
            },
          },
        },
      ],
    },
  },
};

fs.writeFileSync(`${process.env.DIST_DIR || 'dist'}/update.json`, `${JSON.stringify(updateManifest, null, 2)}\n`);
NODE

echo "$xpi"
