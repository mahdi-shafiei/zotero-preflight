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

mkdir -p dist
xpi="dist/paper-reconciler-${version}.xpi"
rm -f "$xpi" "$xpi.sha256" dist/update.json

(cd plugin && zip -qr "../$xpi" . -x ".DS_Store" "*/.DS_Store")
sha256sum "$xpi" > "$xpi.sha256"
hash="$(cut -d ' ' -f1 "$xpi.sha256")"

ADDON_ID="$addon_id" \
VERSION="$version" \
UPDATE_LINK="${release_base}/v${version}/paper-reconciler-${version}.xpi" \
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

fs.writeFileSync('dist/update.json', `${JSON.stringify(updateManifest, null, 2)}\n`);
NODE

echo "$xpi"
