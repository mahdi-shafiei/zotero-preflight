const test = require('node:test');
const assert = require('node:assert/strict');

const manifest = require('../plugin/manifest.json');

test('manifest targets Zotero 9 plugin runtime', () => {
  assert.equal(manifest.applications.zotero.strict_min_version, '9.0');
  assert.equal(manifest.applications.zotero.strict_max_version, '9.*');
});

test('manifest points Zotero at the GitHub update manifest', () => {
  assert.equal(
    manifest.applications.zotero.update_url,
    'https://github.com/mahdi-shafiei/paper-reconciler/releases/latest/download/update.json',
  );
});
