const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('preferences expose planned safety and metadata controls', () => {
  const defaults = read('plugin/prefs.js');
  const pane = read('plugin/preferences.xhtml');
  const expectedPreferences = [
    'duplicateThreshold',
    'weightDoi',
    'weightArxivId',
    'weightTitle',
    'weightYear',
    'weightAbstract',
    'openAlexMailto',
    'openAlexApiKey',
    'scanScopeDefault',
    'requestTimeoutMs',
    'attachmentTextTimeoutMs',
    'scanBatchSize',
    'scanYieldEvery',
    'maxDuplicateBucketSize',
    'maxPreviewIssues',
    'maxPreviewActions',
    'showReplacementMetadata'
  ];

  for (const key of expectedPreferences) {
    assert.ok(defaults.includes(`extensions.paperReconciler.${key}`), `missing default for ${key}`);
    assert.ok(pane.includes(`extensions.paperReconciler.${key}`), `missing preference pane control for ${key}`);
  }
  assert.match(defaults, /extensions\.paperReconciler\.scanYieldEvery", 10\)/);
});

test('preferences pane is a Zotero 10 XHTML fragment with direct preference bindings', () => {
  const pane = read('plugin/preferences.xhtml');

  assert.equal(pane.startsWith('<?xml'), false, 'preference panes must be fragments, not XML documents');
  assert.doesNotMatch(pane, /<!DOCTYPE/i);
  assert.match(pane, /xmlns:html="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.match(pane, /<html:input\b[^>]*preference="extensions\.paperReconciler\.duplicateThreshold"/);
  assert.match(pane, /<html:input\b[^>]*type="checkbox"[^>]*preference="extensions\.paperReconciler\.showReplacementMetadata"/);
  assert.doesNotMatch(pane, /<textbox\b/);
});
