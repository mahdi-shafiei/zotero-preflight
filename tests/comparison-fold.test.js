const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeComparisonText, sanitizeFieldText } = require('../plugin/core/common');
const { groupDuplicates } = require('../plugin/core/duplicates');

// Ported from Zotero's own Zotero.Utilities.Internal.normalizeForSearch
// (chrome/content/zotero/xpcom/utilities_internal.js:83). Its job there is that a search for
// "seance" finds "séance" and "x2" finds "x²"; the same folding is what lets this plugin see one
// record as a duplicate of another when a translator stored a precomposed accent and the
// publisher stored a combining one.
//
// Only the steps that change THIS pipeline's output are ported, and that was measured rather
// than assumed. NFKD buys four of the pairs below, stripping combining marks one more, and the
// non-decomposing letter map another four. Zotero's quote and dash folds buy nothing here and are
// deliberately not ported: this pipeline's last stage reduces everything outside [a-z0-9] to a
// space, so a curly quote and a straight one, and an en dash and a hyphen, already compare equal.
// Its NFC recompose is likewise inert, since no non-ASCII character survives that reduction.

test('a combining accent matches its precomposed form', () => {
  assert.equal(normalizeComparisonText('Séance studies'), normalizeComparisonText('Séance studies'));
});

test('an accented letter matches its unaccented form', () => {
  assert.equal(normalizeComparisonText('Séance studies'), 'seance studies');
  assert.equal(normalizeComparisonText('Martínez and González'), 'martinez and gonzalez');
});

test('a superscript or subscript digit matches the plain digit', () => {
  assert.equal(normalizeComparisonText('x² scaling'), 'x2 scaling');
  assert.equal(normalizeComparisonText('CO₂ fixation'), 'co2 fixation');
});

// NFKD leaves these in a non-ASCII form, so Zotero carries an explicit map. Without it they are
// dropped by the reduction and the word loses a letter: 'Søren' would become 's ren'.
test('the letters NFKD cannot decompose are mapped, not dropped', () => {
  assert.equal(normalizeComparisonText('Søren work'), 'soren work');
  assert.equal(normalizeComparisonText('Straße map'), 'strasse map');
  assert.equal(normalizeComparisonText('Encyclopædia entry'), 'encyclopaedia entry');
  assert.equal(normalizeComparisonText('Łódź city'), 'lodz city');
  assert.equal(normalizeComparisonText('Iık study'), 'iik study');
  assert.equal(normalizeComparisonText('Ður and Þor'), 'dur and thor');
});

test('a vulgar fraction decomposes to its digits', () => {
  assert.equal(normalizeComparisonText('Half ½ dose'), normalizeComparisonText('Half 1/2 dose'));
});

test('CONTROL: two genuinely different words still differ', () => {
  assert.notEqual(normalizeComparisonText('Seance studies'), normalizeComparisonText('Science studies'));
  assert.notEqual(normalizeComparisonText('Søren work'), normalizeComparisonText('Soren play'));
});

test('CONTROL: unaccented text is unchanged', () => {
  const plain = 'Flux shifts in Chlamydomonas reinhardtii under N limitation';
  assert.equal(normalizeComparisonText(plain), plain.toLowerCase());
});

// The fold belongs to the comparison layer ONLY. sanitizeFieldText also feeds core/arxiv.js,
// whose result is written to the item with setField, so folding there would store 'Seance' where
// the record says 'Séance' -- silently rewriting a user's metadata.
test('sanitizeFieldText does not fold, because it feeds a write path', () => {
  assert.equal(sanitizeFieldText('Séance studies'), 'Séance studies');
  assert.equal(sanitizeFieldText('CO₂ fixation'), 'CO₂ fixation');
  assert.equal(sanitizeFieldText('Straße map'), 'Straße map');
});

// What the widening buys, at the level that matters: a record whose title and abstract carry
// accents now groups with the twin that does not.
test('an accented record groups with its unaccented twin', () => {
  const abstract = 'Nitrogen assimilation was mapped across twelve weeks of growth in replicate bioreactors under controlled light.';
  const a = { key: 'A', title: 'Flux shifts in Chlamydomonas reinhardtii', year: '2026', abstractNote: `Méthodes: ${abstract}` };
  const b = { key: 'B', title: 'Flux shifts in Chlamydomonas reinhardtii', year: '2026', abstractNote: `Methodes: ${abstract}` };
  assert.equal(groupDuplicates([a, b]).length, 1);
});

// The accepted cost, pinned as a decision rather than discovered later: folding accents makes two
// words that differ only by an accent compare equal, and a few such pairs are genuinely different
// words. Zotero accepts the same trade for its search. It cannot produce a merge on its own -- the
// title weight is 6 against a threshold of 10 -- so a second signal must also agree.
test('a word differing only by an accent now compares equal, and that alone cannot merge', () => {
  assert.equal(normalizeComparisonText('resumé'), normalizeComparisonText('resume'));
  const a = { key: 'A', title: 'A resumé of findings', year: '2026' };
  const b = { key: 'B', title: 'A resume of findings', year: '1998' };
  assert.equal(groupDuplicates([a, b]).length, 0);
});
