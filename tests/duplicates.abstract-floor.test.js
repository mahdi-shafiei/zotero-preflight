const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MIN_DISCRIMINATING_ABSTRACT_LENGTH,
  isDiscriminatingAbstract,
  similarityScore,
  fingerprintItem,
  WEIGHTS
} = require('../plugin/core/duplicates');

const FLOOR = MIN_DISCRIMINATING_ABSTRACT_LENGTH;
const abstractOf = (length) => 'a'.repeat(length);

// The abstract weight is 10 -- the same as a DOI match, and on its own enough to reach the
// default threshold. It had no length floor, while the title weight has required three
// content words since the port from the maintainer's earlier DOI pipeline. Two items sharing a
// 32-character abstract therefore merged on that alone. The floor reuses the number
// core/health.js already used to decide when an abstract is a reliable identity signal.
test('isDiscriminatingAbstract refuses an abstract below the floor', () => {
  assert.equal(isDiscriminatingAbstract(abstractOf(FLOOR - 1)), false);
  assert.equal(isDiscriminatingAbstract(''), false);
  assert.equal(isDiscriminatingAbstract('Nitrogen assimilation was mapped.'), false);
});

test('isDiscriminatingAbstract accepts an abstract at the floor', () => {
  assert.equal(isDiscriminatingAbstract(abstractOf(FLOOR)), true);
  assert.equal(isDiscriminatingAbstract(abstractOf(FLOOR + 1)), true);
});

test('similarityScore withholds the abstract weight below the floor', () => {
  const short = abstractOf(FLOOR - 1);
  const a = fingerprintItem({ title: 'T', abstractNote: short });
  const b = fingerprintItem({ title: 'T', abstractNote: short });
  assert.equal(a.abstract, b.abstract, 'fixture must have identical abstracts');
  assert.equal(similarityScore(a, b), 0);
});

test('similarityScore awards the abstract weight at the floor', () => {
  const long = abstractOf(FLOOR);
  const a = fingerprintItem({ title: 'T', abstractNote: long });
  const b = fingerprintItem({ title: 'T', abstractNote: long });
  assert.equal(similarityScore(a, b), WEIGHTS.abstract);
});

// The weights are user-tunable through preferences, so the floor must be a property of the
// evidence rather than of the configured weight: raising the weight cannot buy discrimination
// a 32-character abstract does not have.
test('a custom abstract weight does not bypass the floor', () => {
  const short = abstractOf(FLOOR - 1);
  const a = fingerprintItem({ title: 'T', abstractNote: short });
  const b = fingerprintItem({ title: 'T', abstractNote: short });
  assert.equal(similarityScore(a, b, { ...WEIGHTS, abstract: 50 }), 0);
});

test('the floor leaves the other weights untouched', () => {
  const a = fingerprintItem({ title: 'T', DOI: '10.1/x', year: '2026', abstractNote: 'short' });
  const b = fingerprintItem({ title: 'T', DOI: '10.1/x', year: '2026', abstractNote: 'short' });
  assert.equal(similarityScore(a, b), WEIGHTS.doi + WEIGHTS.year);
});
