const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

// This asserted a hand-written list of preference names, which is the drift it should have been
// catching: three preferences were declared and bound in the pane while nothing read them, and one
// was read while being declared nowhere, and the list said nothing because it only ever checked
// the names someone remembered to add to it.
//
// The contract is derived now, in both directions:
//   every pref bound in the pane is declared;
//   every pref the code reads is declared;
//   every pref declared is either bound in the pane or read by the code -- nothing dead.

const PREF_PREFIX = 'extensions.paperReconciler.';

function declaredPrefs() {
  return new Set([...read('plugin/prefs.js').matchAll(/pref\("extensions\.paperReconciler\.([A-Za-z0-9]+)"/g)].map((m) => m[1]));
}

function panePrefs() {
  return new Set([...read('plugin/preferences.xhtml').matchAll(/preference="extensions\.paperReconciler\.([A-Za-z0-9]+)"/g)].map((m) => m[1]));
}

function readPrefs() {
  const source = read('plugin/bootstrap.js');
  return new Set([...source.matchAll(/get(?:Numeric|Boolean)?Pref\('([A-Za-z0-9]+)'/g)].map((m) => m[1]));
}

test('CONTROL: each sweep finds a preference known to be there', () => {
  assert.ok(declaredPrefs().has('duplicateThreshold'), [...declaredPrefs()].join(', '));
  assert.ok(panePrefs().has('duplicateThreshold'), [...panePrefs()].join(', '));
  assert.ok(readPrefs().has('duplicateThreshold'), [...readPrefs()].join(', '));
});

test('every preference the pane binds is declared', () => {
  const declared = declaredPrefs();
  const undeclared = [...panePrefs()].filter((key) => !declared.has(key));
  assert.deepEqual(undeclared, [], `bound in the pane with no default: ${undeclared.join(', ')}`);
});

test('every preference the code reads is declared', () => {
  const declared = declaredPrefs();
  const undeclared = [...readPrefs()].filter((key) => !declared.has(key));
  assert.deepEqual(undeclared, [], `read by bootstrap with no default: ${undeclared.join(', ')}`);
});

// The dead-preference defect, stated as a check: a preference nobody reads and nobody can set is a control
// that does nothing, and the pane is where a user goes to believe otherwise.
test('no preference is declared that nothing reads and nothing exposes', () => {
  const pane = panePrefs();
  const reads = readPrefs();
  const dead = [...declaredPrefs()].filter((key) => !pane.has(key) && !reads.has(key));
  assert.deepEqual(dead, [], `declared but neither read nor exposed: ${dead.join(', ')}`);
});

// The remaining direction, and the one that was found open: the three existing checks are subset
// relations, and `no preference is declared that nothing reads and nothing exposes` is an OR -- so
// a preference that is READ but absent from the pane satisfies every one of them. `arxivConcurrency`
// did exactly that: declared, read by onReconcileSelectedItems, and settable nowhere a user looks,
// while the comment justifying it said it "follows the scanBatchSize precedent" and scanBatchSize
// has a control.
//
// With this, the three sets are EQUAL rather than nested: every preference is declared, read, and
// settable. That is one invariant to remember instead of three subset rules, and it is the only
// form that keeps a tunable discoverable -- the pane is the product's only surface for one.
test('every declared preference is settable in the pane', () => {
  const pane = panePrefs();
  const hidden = [...declaredPrefs()].filter((key) => !pane.has(key));
  assert.deepEqual(hidden, [], `declared and read but not settable by a user: ${hidden.join(', ')}`);
});

test('a preference the pane offers is one the code actually consults', () => {
  const reads = readPrefs();
  const inert = [...panePrefs()].filter((key) => !reads.has(key));
  assert.deepEqual(inert, [], `offered in the pane but read by nothing: ${inert.join(', ')}`);
});

test('the declared defaults keep their documented values', () => {
  assert.match(read('plugin/prefs.js'), /extensions\.paperReconciler\.scanYieldEvery", 10\)/);
  assert.match(read('plugin/prefs.js'), /extensions\.paperReconciler\.arxivConcurrency", 1\)/);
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

// Derived, so the pane and the planner cannot drift: a radio the planner does not know would be read
// as the default (keptRecordPreference), silently, and a value the planner offers with no radio
// would be unreachable.
test('the kept-record choices in the pane are exactly the planner\'s preferences', () => {
  const { KEPT_RECORD_PREFERENCES, DEFAULT_KEPT_RECORD } = require('../plugin/core/duplicates');
  const pane = read('plugin/preferences.xhtml');
  const group = /<radiogroup\b[^>]*preference="extensions\.paperReconciler\.keptRecord"[^>]*>([\s\S]*?)<\/radiogroup>/.exec(pane);
  assert.ok(group, 'a radiogroup bound to keptRecord');
  const values = [...group[1].matchAll(/<radio\b[^>]*value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(values, [...KEPT_RECORD_PREFERENCES]);
  assert.match(read('plugin/prefs.js'), new RegExp(`extensions\\.paperReconciler\\.keptRecord", "${DEFAULT_KEPT_RECORD}"\\)`));
});

// The labels live once, in core (zoplicate's for its four values): each radio must name its value by
// that label, so the pane and the "why kept" sentence cannot call one choice two things.
test('each kept-record choice in the pane is labelled with the planner\'s name for it', () => {
  const { KEPT_RECORD_LABELS } = require('../plugin/core/duplicates');
  const pane = read('plugin/preferences.xhtml');
  const radios = [...pane.matchAll(/<radio\b[^>]*value="([^"]+)"[^>]*label="([^"]+)"/g)];
  assert.equal(radios.length, Object.keys(KEPT_RECORD_LABELS).length, 'one radio per preference');
  for (const [, value, label] of radios) {
    assert.ok(label.startsWith(KEPT_RECORD_LABELS[value]), `radio ${value} is labelled "${label}", not "${KEPT_RECORD_LABELS[value]}"`);
  }
});
