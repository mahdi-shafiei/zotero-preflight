const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeText,
  fingerprintItem,
  similarityScore,
  groupDuplicates,
  DEFAULT_DUPLICATE_THRESHOLD
} = require('../plugin/core/duplicates');

test('normalizeText lowercases and strips punctuation', () => {
  assert.equal(normalizeText('  A Study: On, AI!  '), 'a study on ai');
});

test('fingerprintItem normalizes all comparable fields', () => {
  const fp = fingerprintItem({ title: 'Hello, World', DOI: ' 10.1/ABC ', year: '2024', arxivId: '2401.1' });
  assert.deepEqual(fp, { title: 'hello world', doi: '10.1/abc', year: '2024', arxivId: '2401.1' });
});

test('similarityScore heavily weights DOI and arXiv match', () => {
  const a = { doi: 'x', arxivId: 'a', title: 't', year: '2020' };
  const b = { doi: 'x', arxivId: 'a', title: 't', year: '2020' };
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
  const items = [
    { key: 'A', title: 'Same title', DOI: '', year: '2021', arxivId: '' },
    { key: 'B', title: 'Same title', DOI: '', year: '2022', arxivId: '' }
  ];

  const groups = groupDuplicates(items, 6);
  assert.equal(groups.length, 1);
});
