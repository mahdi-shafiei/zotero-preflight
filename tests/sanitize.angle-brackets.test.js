const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeFieldText } = require('../plugin/core/common');
const { groupDuplicates, fingerprintItem, similarityScore } = require('../plugin/core/duplicates');
const { normalizeComparisonText } = require('../plugin/core/common');

// The first sanitizer asked "is there a '>' later in the string", when the question is "is this
// a tag". Zotero itself answers it with a whitelist and records why, in
// utilities_internal.js:58-62: "Only this whitelist is stripped, so literal angle brackets in a
// value stay searchable." Scientific prose is full of literal angle brackets, so the greedy form
// deleted real content -- and in a tool whose contract is that it makes no unsafe writes, text
// that is deleted from both sides of a comparison is how two different records come to look
// identical.

const HEAD = 'Growth of the strain was assessed over twelve weeks in replicate bioreactors, and the increase reached significance at ';
const TAIL = ' in every run we performed across the full observation window of the study.';

test('an inequality survives sanitizing', () => {
  assert.equal(
    sanitizeFieldText('Results were significant at p<0.05 and n>30 overall'),
    'Results were significant at p<0.05 and n>30 overall'
  );
});

// A one- or two-character tag name is ambiguous with prose: '<b and c>' reads as a bold tag
// carrying attributes. Zotero's own regex resolves this by permitting no attributes on i/b/sub/
// sup, and that rule is what keeps this sentence intact.
test('a short tag name must close immediately to count as markup', () => {
  assert.equal(sanitizeFieldText('where a<b and c>d holds'), 'where a<b and c>d holds');
  assert.equal(sanitizeFieldText('<b>bold</b>'), 'bold');
  assert.equal(sanitizeFieldText('<i>italic</i>'), 'italic');
});

// The guard this change exists for. Two abstracts differing ONLY inside the span the greedy
// regex deleted scored 10 against a threshold of 10 and were proposed for a merge, across
// different titles and different years.
test('two abstracts differing only inside an angle-bracket span do not merge', () => {
  const a = { key: 'A', title: 'Strain growth assessment', year: '2026', abstractNote: `${HEAD}p<0.05 and n>30${TAIL}` };
  const b = { key: 'B', title: 'A wholly different paper', year: '1991', abstractNote: `${HEAD}p<0.99 and n>30${TAIL}` };
  assert.notEqual(a.abstractNote, b.abstractNote, 'fixture must differ');
  assert.notEqual(
    normalizeComparisonText(a.abstractNote),
    normalizeComparisonText(b.abstractNote),
    'a reported p-value is content, not markup'
  );
  assert.equal(similarityScore(fingerprintItem(a), fingerprintItem(b)), 0);
  assert.equal(groupDuplicates([a, b]).length, 0);
});

// CONTROL: the abstract weight must still be awarded when the abstracts really are identical,
// or the assertion above would pass for the wrong reason.
test('CONTROL: two records sharing one long abstract still merge', () => {
  const shared = `${HEAD}p<0.05 and n>30${TAIL}`;
  const a = { key: 'A', title: 'Strain growth assessment', year: '2026', abstractNote: shared };
  const b = { key: 'B', title: 'Strain growth assessment', year: '2026', abstractNote: shared };
  assert.equal(groupDuplicates([a, b]).length, 1);
});

test('a tag name outside the allowlist survives as text', () => {
  assert.equal(sanitizeFieldText('Title <script>alert(1)</script> here'), 'Title <script>alert(1)</script> here');
  assert.equal(sanitizeFieldText('a <nosuchtag> b'), 'a <nosuchtag> b');
});

// Europe PMC is the measured source of the markup, and its own vocabulary is JATS, so these
// names are plausible in records the sample did not cover. Omitting a name costs only a failed
// match; deleting content costs a false merge.
test('the JATS inline names are stripped like their HTML equivalents', () => {
  assert.equal(sanitizeFieldText('Flux in <italic>Chlamydomonas</italic> sp.'), 'Flux in Chlamydomonas sp.');
  assert.equal(sanitizeFieldText('<bold>Background</bold> rose'), 'Background rose');
  assert.equal(sanitizeFieldText('<sc>Dna</sc> repair'), 'Dna repair');
  assert.equal(sanitizeFieldText('<styled-content style-type="x">Text</styled-content> here'), 'Text here');
});

test('CONTROL: a short JATS-like name in prose is still left alone', () => {
  assert.equal(sanitizeFieldText('compare a<sc and b>c now'), 'compare a<sc and b>c now');
});

// An undecoded numeric reference is worse than markup: the comparison layer reduces it to its
// digits, so '&#8322;' arrives as the number 8211 or 8322 and fabricates content.
test('numeric character references are decoded, decimal and hex', () => {
  assert.equal(sanitizeFieldText('CO&#8322; uptake'), 'CO₂ uptake');
  assert.equal(sanitizeFieldText('25&#8211;30 C'), '25–30 C');
  assert.equal(sanitizeFieldText('25&#x2013;30 C'), '25–30 C');
  assert.equal(sanitizeFieldText('&#x3BC;M'), 'μM');
});

test('a malformed or unsafe numeric reference becomes a space, never an exception', () => {
  assert.equal(sanitizeFieldText('a&#55296;b'), 'a b');
  assert.equal(sanitizeFieldText('a&#1114112;b'), 'a b');
  assert.equal(sanitizeFieldText('a&#0;b'), 'a b');
  assert.equal(sanitizeFieldText('a&#;b'), 'a&#;b');
});

// The cited precedent's order is strip tags, unescape entities, drop illegal control
// characters. The third step was not implemented.
test('illegal control characters are dropped', () => {
  assert.equal(sanitizeFieldText('Title\u0000with\u0007control\u001fchars'), 'Title with control chars');
  assert.equal(sanitizeFieldText('page one\u000cpage two'), 'page one page two');
});

// Anything the table cannot decode is left exactly as it stands. sanitizeFieldText also feeds
// core/arxiv.js, whose output is written to the item with setField, so a value it cannot
// interpret must not be silently emptied.
test('an entity reference outside the table is left intact', () => {
  assert.equal(sanitizeFieldText('Growth at 25&ndash;30 C'), 'Growth at 25&ndash;30 C');
  assert.equal(sanitizeFieldText('5&mu;M solution'), '5&mu;M solution');
});
