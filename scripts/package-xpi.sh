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
if [[ "$version" != "$manifest_version" ]]; then
  echo "package.json version ($version) does not match plugin/manifest.json version ($manifest_version)" >&2
  exit 1
fi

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

# verify-xpi.sh writes update.json again with the same module and compares the two.
node scripts/lib/update-manifest.js "$hash" > "${dist_dir}/update.json"

echo "$xpi"
