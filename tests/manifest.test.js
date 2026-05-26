const test = require('node:test');
const assert = require('node:assert/strict');

const manifest = require('../plugin/manifest.json');

test('manifest targets Zotero 9 plugin runtime', () => {
  assert.equal(manifest.applications.zotero.strict_min_version, '9.0');
});
