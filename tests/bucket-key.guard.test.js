const test = require('node:test');
const assert = require('node:assert/strict');

const { duplicateBucketKeys, findDuplicateCandidateGroups } = require('../plugin/core/health');

// A bucket key decides which pairs get compared at all. duplicateBucketKeys emitted the
// `title-year:` key whenever the RAW title was non-empty, but built the key from the NORMALIZED
// title -- a guard on one value controlling the use of another. The comparison key keeps only
// [a-z0-9], so every title written in a non-Latin script normalizes to the empty string, and every
// such item in a given year landed in one shared bucket keyed `title-year::<year>`.
//
// No merge could come of it: similarityScore guards the title weight on `a.title && b.title`
// before it ever reaches the discriminating-word floor, so an empty title contributes nothing
// whatever the weights are set to. The cost is that unrelated records are scored against each
// other pairwise, and that a bucket which can never yield a group counts against maxBucketSize.
//
// The correct pattern is already in this file twice: the abstract key guards on
// isDiscriminatingAbstract(normalizedAbstract), and the near-duplicate tag path guards on
// `if (near)` -- both on the normalized value they go on to use.

const snapshot = (key, title, date = '2026-01-01') => ({
  key,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({ title, date }[field] || ''),
  getTags: () => [],
  getCollections: () => []
});

const titleYearKeys = (item) => duplicateBucketKeys(item).filter((key) => key.startsWith('title-year:'));

test('CONTROL: a Latin title still produces a title-year bucket key', () => {
  const keys = titleYearKeys(snapshot('AAAAAAAA', 'Hydrogen exchange rates in algae'));
  assert.deepEqual(keys, ['title-year:hydrogen exchange rates in algae:2026']);
});

test('a title that normalizes to nothing produces no title-year bucket key', () => {
  for (const title of [
    '氢气交换的速率',
    'Скорость обмена',
    'معدل التبادل',
    '---',
    ' '
  ]) {
    assert.deepEqual(
      titleYearKeys(snapshot('BBBBBBBB', title)),
      [],
      `a title normalizing to '' must not be keyed: ${JSON.stringify(title)}`
    );
  }
});

test('unrelated non-Latin records no longer share one bucket', () => {
  const items = [
    snapshot('AAAAAAAA', '氢气交换的速率'),
    snapshot('BBBBBBBB', '水素交換速度'),
    snapshot('CCCCCCCC', 'Скорость обмена')
  ];
  const shared = items.map((item) => titleYearKeys(item)).flat();
  assert.deepEqual(shared, [], 'no title-year key at all, so no shared bucket');
  assert.equal(findDuplicateCandidateGroups(items).length, 0);
});

// The floors fail safe for a script they cannot measure, and that is a property worth pinning
// rather than leaving to chance: a title in a script without word separators is one "word" under
// the three-content-word floor, so it never earns the title weight even if it is keyed.
test('CONTROL: an empty title cannot earn the title weight at any weight setting', () => {
  const { similarityScore, fingerprintItem, WEIGHTS } = require('../plugin/core/duplicates');
  const a = fingerprintItem({ title: '氢气交换的速率', year: '2026' });
  const b = fingerprintItem({ title: '水素交換速度', year: '2026' });
  assert.equal(a.title, '');
  assert.equal(a.title, b.title, 'both normalize to the same empty string');
  assert.equal(similarityScore(a, b), WEIGHTS.year);
  assert.equal(similarityScore(a, b, { ...WEIGHTS, title: 50 }), WEIGHTS.year);
});
