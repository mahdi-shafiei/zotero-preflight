const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = require('../plugin/manifest.json');
const pkg = require('../package.json');
const repoRoot = path.resolve(__dirname, '..');

test('package and manifest versions match for Zotero upgrades', () => {
  assert.equal(manifest.version, pkg.version);
});

test('manifest targets Zotero 10 plugin runtime', () => {
  assert.equal(manifest.applications.zotero.strict_min_version, '10.0');
  assert.equal(manifest.applications.zotero.strict_max_version, '10.0.*');
});

test('manifest points Zotero at the GitHub update manifest', () => {
  assert.equal(
    manifest.applications.zotero.update_url,
    'https://github.com/mahdi-shafiei/paper-reconciler/releases/latest/download/update.json',
  );
});

test('manifest exposes representative add-on metadata and bundled icons', () => {
  assert.match(manifest.description, /preview-first/i);
  assert.match(manifest.description, /Zotero/i);
  assert.match(manifest.description, /OpenAlex/i);
  assert.match(manifest.description, /duplicate/i);
  assert.match(manifest.description, /library hygiene/i);
  assert.equal(manifest.icons['48'], 'icons/paper-reconciler.svg');
  assert.equal(manifest.icons['96'], 'icons/paper-reconciler.svg');
  assert.equal(fs.existsSync(path.join(repoRoot, 'plugin', manifest.icons['48'])), true);
});

test('bundled icon uses a search-and-verify mark without arrow glyphs', () => {
  const icon = fs.readFileSync(path.join(repoRoot, 'plugin', manifest.icons['48']), 'utf8');

  assert.match(icon, /id="paper-stack"/);
  assert.match(icon, /id="search-lens"/);
  assert.match(icon, /id="verification-check"/);
  assert.doesNotMatch(icon, /marker-end=/);
  assert.doesNotMatch(icon, /arrow/i);
});
