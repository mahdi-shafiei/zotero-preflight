const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
const { minimalQualifyingCombinations, summarizeScoreRoutes } = require('../plugin/preferences.js');

const DEFAULTS = Object.freeze({ doi: 10, arxivId: 9, title: 6, year: 2, abstract: 10 });

// The pane tells a user what their numbers mean. Everything it computes has to be the arithmetic
// the scorer actually does -- `similarityScore` adds one weight per matching signal and compares
// the sum to the threshold (core/duplicates.js) -- and everything it cannot compute has to stay
// prose, because the rest of the rule is not a function of these six numbers:
//
//   * title and abstract score only when long enough to discriminate;
//   * an abstract-only match is withheld when the titles and identifiers contradict;
//   * a title-and-creator match groups a pair the score never reaches.
//
// A pane that silently ignored those would be confidently wrong at the default values.

test('the combinations reported are the MINIMAL ones that reach the threshold', () => {
  const { combinations } = minimalQualifyingCombinations(DEFAULTS, 10);
  const asKeys = combinations.map((entry) => entry.keys.join('+')).sort();
  // doi 10 and abstract 10 each reach it alone. arxivId 9 does not, but arxivId+year is 11 and
  // arxivId+title is 15, and neither contains a qualifying subset. title+year is 8 and does not.
  assert.deepEqual(asKeys, ['abstract', 'arxivId+title', 'arxivId+year', 'doi']);
});

test('a combination containing a qualifying one is not reported', () => {
  const { combinations } = minimalQualifyingCombinations(DEFAULTS, 10);
  const reported = combinations.map((entry) => entry.keys.join('+'));
  assert.equal(reported.includes('abstract+title'), false, 'abstract alone already qualifies');
  assert.equal(reported.includes('doi+year'), false, 'doi alone already qualifies');
});

test('each reported combination carries the score the scorer would give it', () => {
  const { combinations } = minimalQualifyingCombinations(DEFAULTS, 10);
  for (const { keys, score } of combinations) {
    assert.equal(score, keys.reduce((total, key) => total + DEFAULTS[key], 0));
    assert.ok(score >= 10, `${keys.join('+')} scored ${score}`);
  }
});

test('raising the threshold past every combination reports that nothing qualifies', () => {
  const total = Object.values(DEFAULTS).reduce((a, b) => a + b, 0);
  const result = minimalQualifyingCombinations(DEFAULTS, total + 1);
  assert.deepEqual(result.combinations, []);
  assert.equal(result.nothingQualifies, true);
});

test('a threshold of zero is reported as every pair qualifying, not as an empty list', () => {
  const result = minimalQualifyingCombinations(DEFAULTS, 0);
  assert.equal(result.everyPairQualifies, true);
  assert.deepEqual(result.combinations, []);
});

test('a weight of zero never appears in a reported combination', () => {
  const weights = { ...DEFAULTS, year: 0 };
  const { combinations } = minimalQualifyingCombinations(weights, 10);
  for (const { keys } of combinations) {
    assert.equal(keys.includes('year'), false, `${keys.join('+')} includes a zero weight`);
  }
});

test('the summary names the signals in words, with their scores', () => {
  const summary = summarizeScoreRoutes(DEFAULTS, 10);
  assert.match(summary, /DOI/);
  assert.match(summary, /arXiv ID \+ Year \(11\)/);
  assert.doesNotMatch(summary, /undefined|NaN/);
});

test('CONTROL: the summary changes when a weight changes', () => {
  const before = summarizeScoreRoutes(DEFAULTS, 10);
  const after = summarizeScoreRoutes({ ...DEFAULTS, year: 5 }, 10);
  assert.notEqual(before, after);
});

test('non-numeric input is treated as zero rather than producing NaN', () => {
  const summary = summarizeScoreRoutes({ ...DEFAULTS, title: 'abc' }, 10);
  assert.doesNotMatch(summary, /NaN/);
});

// ---- the pane's shape -------------------------------------------------------------------------

const pane = () => read('plugin/preferences.xhtml');
const css = () => read('plugin/preferences.css');

test('every setting in a grid carries a hint', () => {
  const markup = pane();
  // The replacement-metadata checkbox is deliberately exempt: its label already carries the
  // explanation inline, and it is not in a grid.
  const rows = [...markup.matchAll(/<html:input id="([a-z-]+)"[^>]*preference="[^"]+"\/>\s*\n(\s*<html:div class="pr-hint">)?/g)];
  const missing = rows.filter(([, , hint]) => !hint).map(([, id]) => id);
  assert.deepEqual(missing, ['paper-reconciler-show-replacements'], `settings with no hint: ${missing.join(', ')}`);
});

test('every hint names the preference whose default it shows', () => {
  const hints = [...pane().matchAll(/data-pr-default="([A-Za-z0-9]+)"/g)].map((m) => m[1]);
  const declared = new Set([...read('plugin/prefs.js').matchAll(/pref\("extensions\.paperReconciler\.([A-Za-z0-9]+)"/g)].map((m) => m[1]));
  const unknown = hints.filter((name) => !declared.has(name));
  assert.deepEqual(unknown, [], `hint shows a default for an undeclared preference: ${unknown.join(', ')}`);
  assert.ok(hints.length > 10, `only ${hints.length} hints found, so the sweep is broken`);
});

test('each section offers an explain toggle and a restore button', () => {
  const sections = pane().split('<groupbox>').slice(1);
  assert.equal(sections.length, 4, 'Duplicate Detection, Merging, OpenAlex, Scan Limits');
  for (const section of sections) {
    assert.equal((section.match(/data-pr-explain/g) || []).length, 1);
    assert.equal((section.match(/data-pr-restore/g) || []).length, 1);
  }
});

// Derived rather than listed: a preference added to prefs.js and the pane but forgotten here would
// be a "Restore defaults" that silently leaves one field alone.
test('the restore buttons between them cover every declared preference', () => {
  const restorable = new Set(
    [...pane().matchAll(/data-pr-restore="([^"]+)"/g)].flatMap((m) => m[1].trim().split(/\s+/))
  );
  const declared = [...read('plugin/prefs.js').matchAll(/pref\("extensions\.paperReconciler\.([A-Za-z0-9]+)"/g)].map((m) => m[1]);
  const uncovered = declared.filter((name) => !restorable.has(name));
  assert.deepEqual(uncovered, [], `declared but not restorable: ${uncovered.join(', ')}`);
});

test('the pane calls into the window-scope object its script publishes', () => {
  assert.match(pane(), /onload="PaperReconcilerPreferences\.init\(\)"/);
  assert.match(read('plugin/preferences.js'), /root\.PaperReconcilerPreferences\s*=/);
});

test('the pane carries no inline styles, so the stylesheet is the only source', () => {
  assert.doesNotMatch(pane(), /\sstyle="/);
});

// Zotero injects a pane's stylesheets as processing instructions on the SETTINGS DOCUMENT, so an
// unscoped rule here restyles Zotero's own panes and every other plugin's.
test('every CSS rule is scoped to this pane', () => {
  const selectors = css()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('}')
    .map((block) => block.split('{')[0].trim())
    .filter(Boolean)
    .flatMap((group) => group.split(',').map((one) => one.trim()))
    .filter(Boolean);
  assert.ok(selectors.length > 5, `only ${selectors.length} selectors parsed, so the sweep is broken`);
  const unscoped = selectors.filter((selector) => !selector.startsWith('#paper-reconciler-preferences'));
  assert.deepEqual(unscoped, [], `unscoped selectors would leak into other panes: ${unscoped.join(' | ')}`);
});

// ---- the defaults, which have always lived in two places --------------------------------------

// prefs.js is what a user's profile gets; core/duplicates.js carries the same numbers as the
// fallback the code uses when no options are passed. Nothing pinned them together, so they could
// drift silently and the pane would then explain one set while scans used the other.
test('the scoring defaults in prefs.js and core/duplicates.js agree', () => {
  const prefs = Object.fromEntries(
    [...read('plugin/prefs.js').matchAll(/pref\("extensions\.paperReconciler\.(weight[A-Za-z]+|duplicateThreshold)", (\d+)\)/g)]
      .map((m) => [m[1], Number(m[2])])
  );
  const core = read('plugin/core/duplicates.js');
  const weights = Object.fromEntries(
    [...core.match(/const WEIGHTS = Object\.freeze\(\{([^}]*)\}\)/)[1].matchAll(/(\w+):\s*(\d+)/g)]
      .map((m) => [m[1], Number(m[2])])
  );
  const coreThreshold = Number(core.match(/const DEFAULT_DUPLICATE_THRESHOLD = (\d+)/)[1]);

  assert.ok(Object.keys(weights).length === 5, `parsed ${Object.keys(weights).length} core weights`);
  assert.equal(prefs.duplicateThreshold, coreThreshold);
  assert.equal(prefs.weightDoi, weights.doi);
  assert.equal(prefs.weightArxivId, weights.arxivId);
  assert.equal(prefs.weightTitle, weights.title);
  assert.equal(prefs.weightYear, weights.year);
  assert.equal(prefs.weightAbstract, weights.abstract);
});
