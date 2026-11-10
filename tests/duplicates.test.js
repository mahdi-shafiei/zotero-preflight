const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fingerprintItem,
  similarityScore,
  groupDuplicates,
  DEFAULT_DUPLICATE_THRESHOLD
} = require('../plugin/core/duplicates');
// The comparison normalizer lives in core/common: it is one function used by the scorer, the
// bucket keys and the PDF fingerprint, and no two core modules may export the same name.
const { normalizeComparisonText } = require('../plugin/core/common');

test('normalizeComparisonText lowercases and strips punctuation', () => {
  assert.equal(normalizeComparisonText('  A Study: On, AI!  '), 'a study on ai');
});

test('fingerprintItem normalizes all comparable fields', () => {
  const fp = fingerprintItem({
    title: 'Hello, World', DOI: ' 10.1/ABC ', year: '2024', arxivId: '2401.1',
    abstractNote: '  Same abstract. ', ISBN: ' 9780521431088 ',
    creators: [{ lastName: 'Zeng', firstName: 'Ailing', fieldMode: 0 }]
  });
  assert.deepEqual(fp, {
    title: 'hello world', doi: '10.1/abc', year: '2024', arxivId: '2401.1', abstract: 'same abstract',
    // Case-folded and trimmed, like `doi` -- the checksum-validating ISBN normalizer runs in
    // core/health.js's comparableFromItem, so the fingerprint must not claim to do it twice.
    isbn: '9780521431088',
    creators: ['zeng|a']
  });
});

test('similarityScore heavily weights DOI and arXiv match', () => {
  // The title needs three or more content words to earn its weight at all.
  const a = { doi: 'x', arxivId: 'a', title: 'a discriminating paper title', year: '2020' };
  const b = { doi: 'x', arxivId: 'a', title: 'a discriminating paper title', year: '2020' };
  assert.equal(similarityScore(a, b), 27);
});

test('groupDuplicates groups transitive matches', () => {
  const items = [
    { key: 'A', title: 'Same', DOI: '10.1/x', year: '2020', arxivId: '' },
    { key: 'B', title: 'Same', DOI: '10.1/x', year: '2021', arxivId: '' },
    { key: 'C', title: 'Same', DOI: '10.1/y', year: '2021', arxivId: '' }
  ];

  const groups = groupDuplicates(items, DEFAULT_DUPLICATE_THRESHOLD);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((i) => i.key).sort(), ['A', 'B']);
});

test('groupDuplicates supports custom threshold', () => {
  // Three or more content words, or the title earns no weight and the threshold is moot.
  const items = [
    { key: 'A', title: 'Same shared paper title', DOI: '', year: '2021', arxivId: '' },
    { key: 'B', title: 'Same shared paper title', DOI: '', year: '2022', arxivId: '' }
  ];

  const groups = groupDuplicates(items, 6);
  assert.equal(groups.length, 1);
});

test('groupDuplicates supports custom duplicate score weights', () => {
  const items = [
    { key: 'A', title: 'Same shared paper title', DOI: '', year: '2021', arxivId: '' },
    { key: 'B', title: 'Same shared paper title', DOI: '', year: '2022', arxivId: '' }
  ];

  assert.equal(groupDuplicates(items, { threshold: 7, weights: { title: 6 } }).length, 0);
  assert.equal(groupDuplicates(items, { threshold: 7, weights: { title: 8 } }).length, 1);
});

test('groupDuplicates can match records with the same abstract when other identifiers differ', () => {
  const abstract = 'This paper studies robust duplicate detection in large scientific libraries. '.repeat(3);
  const items = [
    { key: 'A', title: 'Draft title', DOI: '', year: '2021', arxivId: '', abstractNote: abstract },
    { key: 'B', title: 'Published title', DOI: '', year: '2024', arxivId: '', abstractNote: abstract.toUpperCase() }
  ];

  const groups = groupDuplicates(items);

  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['A', 'B']);
});
