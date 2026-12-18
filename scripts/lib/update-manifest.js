'use strict';

/**
 * The update manifest (update.json) that Zotero reads from the plugin's `update_url`, written from
 * plugin/manifest.json and the SHA-256 of the versioned XPI. The build writes it with this module
 * and the verifier writes it again with this module and compares the two byte for byte, so every
 * field a release publishes comes from the tagged tree rather than from the artifact.
 *
 *   node scripts/lib/update-manifest.js <sha256-hex>    # prints update.json
 */

const fs = require('node:fs');
const path = require('node:path');

// update_url points at the newest release's update.json; each entry's download link points at
// one release by its tag, so an installed copy is offered the exact file it was hashed against.
const LATEST_UPDATE_SUFFIX = '/releases/latest/download/update.json';
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The text of update.json offering `manifest`'s version, downloaded from its release by tag.
 *
 * @param {object} manifest the parsed plugin/manifest.json
 * @param {string} hash the SHA-256 of the versioned XPI, as 64 lowercase hex digits
 * @returns {string} the file's content, two-space indented with a final newline
 */
function updateManifestText(manifest, hash) {
  if (!SHA256_HEX.test(hash)) throw new Error(`Not a SHA-256 hex digest: ${hash}`);
  const zotero = manifest.applications.zotero;
  const updateURL = zotero.update_url;
  if (typeof updateURL !== 'string' || !updateURL.endsWith(LATEST_UPDATE_SUFFIX)) {
    throw new Error(`Unsupported update_url: ${updateURL}`);
  }
  const releases = `${updateURL.slice(0, -LATEST_UPDATE_SUFFIX.length)}/releases/download`;
  const { version } = manifest;
  const entry = {
    version,
    update_link: `${releases}/v${version}/zotero-preflight-${version}.xpi`,
    update_hash: `sha256:${hash}`,
    applications: {
      zotero: {
        strict_min_version: zotero.strict_min_version,
        strict_max_version: zotero.strict_max_version,
      },
    },
  };
  return `${JSON.stringify({ addons: { [zotero.id]: { updates: [entry] } } }, null, 2)}\n`;
}

if (require.main === module) {
  const manifestPath = path.join(__dirname, '..', '..', 'plugin', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  process.stdout.write(updateManifestText(manifest, process.argv[2] || ''));
}

module.exports = { updateManifestText };
