const test = require('node:test');
const assert = require('node:assert/strict');

const { duplicateBucketKeys, findDuplicateCandidateGroups } = require('../plugin/core/health');

// A bucket key decides which pairs get compared at all. duplicateBucketKeys emitted the
// `title-year:` key whenever the RAW title was non-empty, but built the key from the NORMALIZED
// title -- a guard on one value controlling the use of another. The correct pattern is already in
// this file twice: the abstract key guards on isDiscriminatingAbstract(normalizedAbstract), and
// the near-duplicate tag path guards on `if (near)` -- both on the normalized value they then use.
//
// No merge could come of the mismatch, because similarityScore guards the title weight on
// `a.title && b.title` before the discriminating-title floor is even consulted, so a title that
// normalizes to nothing contributes nothing whatever the weights are set to. The cost was that
// unrelated records were scored against each other pairwise, and that a bucket which can never
// yield a group counted against maxBucketSize.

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

// These fixtures were originally non-Latin titles, because the comparison key kept only [a-z0-9]
// and every such title normalized away. That was itself a defect and is now fixed: letters of
// every script are kept, so non-Latin text is keyed like any other. The contract this test exists
// for is unchanged -- a key is emitted only for a value that can contribute -- so the fixtures
// here are texts that genuinely normalize to nothing, and the non-Latin case moved below.
test('a title that normalizes to nothing produces no title-year bucket key', () => {
  for (const title of ['---', ' ', '!!! ???', '—–‒', '   ']) {
    assert.deepEqual(
      titleYearKeys(snapshot('BBBBBBBB', title)),
      [],
      `a title normalizing to '' must not be keyed: ${JSON.stringify(title)}`
    );
  }
});

test('unrelated non-Latin records are keyed distinctly, not into one shared bucket', () => {
  const items = [
    snapshot('AAAAAAAA', '氢气交换的速率'),
    snapshot('BBBBBBBB', '水素交換速度'),
    snapshot('CCCCCCCC', 'Скорость обмена')
  ];
  const keys = items.map((item) => titleYearKeys(item)).flat();
  assert.equal(keys.length, 3, 'each record is keyed on its own title');
  assert.equal(new Set(keys).size, 3, 'and the three keys are distinct, so no shared bucket');
  assert.equal(findDuplicateCandidateGroups(items).length, 0, 'and still no candidate group');
});

// The floors fail safe for a script they cannot measure, and that is a property worth pinning
// rather than leaving to chance.
test('CONTROL: an empty title cannot earn the title weight at any weight setting', () => {
  const { similarityScore, fingerprintItem, WEIGHTS } = require('../plugin/core/duplicates');
  const a = fingerprintItem({ title: '---', year: '2026' });
  const b = fingerprintItem({ title: '!!!', year: '2026' });
  assert.equal(a.title, '');
  assert.equal(a.title, b.title, 'both normalize to the same empty string');
  assert.equal(similarityScore(a, b), WEIGHTS.year);
  assert.equal(similarityScore(a, b, { ...WEIGHTS, title: 50 }), WEIGHTS.year);
});
