const test = require('node:test');
const assert = require('node:assert/strict');

const { comparableFromItem } = require('../plugin/core/health');
const { findDuplicateGroups } = require('../plugin/modules/duplicates');
const { fingerprintItem } = require('../plugin/core/duplicates');

// The title route reads creators and an ISBN off the comparable, and the comparable did not carry
// either. Without this the route is reachable only from a test -- an earlier defect exactly: a
// capability with no caller, which reads from the outside as the evidence never being there.

const creator = (lastName, firstName = '', fieldMode = 0) => ({ lastName, firstName, fieldMode, creatorType: 'author' });

// A live Zotero item answers through getField and getCreators; a scan snapshot carries plain
// properties. comparableFromItem has always had to serve both, so both are driven here.
const liveItem = (key, fields = {}, creators = []) => {
  const values = {
    title: 'A self adaptive weighting scheme for physics informed networks',
    DOI: '', ISBN: '', date: '2022', year: '2022', abstractNote: '', url: '', extra: '',
    ...fields
  };
  return {
    key,
    libraryID: 1,
    itemType: fields.itemType || 'journalArticle',
    getField: (name) => values[name] ?? '',
    getCreators: () => creators,
    getAttachments: () => [],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
};

test('the comparable carries the creators a live item reports', () => {
  const comparable = comparableFromItem(liveItem('AAAAAAAA', {}, [creator('Zeng', 'Ailing')]));
  // The host's own creator records, passed through rather than reshaped: fieldMode is what says
  // whether there is an initial to take, and a projection here would be a second place to get
  // that wrong. Asserted on the fields the key is built from, not on the whole object.
  assert.equal(comparable.creators.length, 1);
  assert.equal(comparable.creators[0].lastName, 'Zeng');
  assert.equal(comparable.creators[0].firstName, 'Ailing');
  assert.equal(comparable.creators[0].fieldMode, 0);
  assert.deepEqual(fingerprintItem(comparable).creators, ['zeng|a']);
});

test('the comparable carries the ISBN, normalized once, and only ever read as a veto', () => {
  // Normalized HERE, by the checksum-validating normalizer core/health.js already had, exactly as
  // the DOI is. core/duplicates.js only case-folds, so two spellings of one ISBN compare equal
  // because of this line and not because of a second normalizer over there.
  assert.equal(comparableFromItem(liveItem('AAAAAAAA', { ISBN: '978-0-521-43108-8' })).ISBN, '9780521431088');
  assert.equal(comparableFromItem(liveItem('BBBBBBBB', { ISBN: '9780521431088' })).ISBN, '9780521431088');
  assert.equal(fingerprintItem({ ISBN: ' 9780521431088 ' }).isbn, '9780521431088', 'case-folded and trimmed only');
});

// Two editions of one book share a title and an author; their ISBNs are what keep them apart,
// and that only works if both sides normalize to the same string.
//
// Every check digit below was computed independently of this repository's normalizer, which
// VALIDATES a checksum and returns '' for an ISBN that fails it. The first draft of this test
// used an invented 978-3-540-12179-1, whose real check digit is 4; it normalized to '', so there
// was no second ISBN to conflict with and the pair grouped. An invalid fixture here does not fail
// loudly -- it silently removes the veto the test is about.
test('two spellings of one ISBN do not veto, two different ISBNs do', () => {
  const author = [creator('Gromov', 'Mikhail')];
  const title = 'Metric structures for Riemannian and non Riemannian spaces';
  const same = findDuplicateGroups([
    liveItem('AAAAAAAA', { title, ISBN: '978-0-8176-4582-3' }, author),
    liveItem('BBBBBBBB', { title, ISBN: '9780817645823' }, author)
  ]);
  assert.equal(same.length, 1, 'one book, two spellings of its ISBN');
  const different = findDuplicateGroups([
    liveItem('CCCCCCCC', { title, ISBN: '978-0-8176-4582-3' }, author),
    liveItem('DDDDDDDD', { title, ISBN: '978-3-540-12179-4' }, author)
  ]);
  assert.deepEqual(different, [], 'two editions stay two records');
});

// A snapshot has no getCreators, and core/health.js:371 already reads creators the same duck-typed
// way for patents, so the fallback is the established one rather than a new convention.
test('a snapshot carrying plain creators works the same way', () => {
  const comparable = comparableFromItem({
    key: 'B', libraryID: 1, title: 'T', creators: [creator('Chen', 'Bo')]
  });
  assert.deepEqual(fingerprintItem(comparable).creators, ['chen|b']);
});

test('CONTROL: an item with no creators yields an empty list, never undefined', () => {
  assert.deepEqual(comparableFromItem(liveItem('AAAAAAAA')).creators, []);
  assert.deepEqual(fingerprintItem({}).creators, []);
  assert.equal(fingerprintItem({}).isbn, '');
});

// ------------------------------------------------------------------ the command's own path

test('two title-matched records with an agreeing creator now reach the grouper', () => {
  const groups = findDuplicateGroups([
    liveItem('AAAAAAAA', { DOI: '10.48550/arXiv.2503.09427', itemType: 'preprint' }, [creator('Zeng', 'Ailing')]),
    liveItem('BBBBBBBB', { DOI: '10.1145/3770855.3819031' }, [creator('Zeng', 'Ailing'), creator('Li', 'Wei')])
  ]);
  assert.equal(groups.length, 1, 'a preprint beside its published record, which Zotero rejects');
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['AAAAAAAA', 'BBBBBBBB']);
});

test('CONTROL: the same two records with no creator in common reach nothing', () => {
  const groups = findDuplicateGroups([
    liveItem('AAAAAAAA', { DOI: '10.48550/arXiv.2503.09427', itemType: 'preprint' }, [creator('Zeng', 'Ailing')]),
    liveItem('BBBBBBBB', { DOI: '10.1145/3770855.3819031' }, [creator('Chen', 'Bo')])
  ]);
  assert.deepEqual(groups, []);
});

test('CONTROL: two different papers by one author, each with its own published DOI, stay apart', () => {
  const groups = findDuplicateGroups([
    liveItem('AAAAAAAA', { DOI: '10.1109/TCAD.2025.3531776' }, [creator('Zeng', 'Ailing')]),
    liveItem('BBBBBBBB', { DOI: '10.1145/3626184.3633321' }, [creator('Zeng', 'Ailing')])
  ]);
  assert.deepEqual(groups, [], 'two publications, whatever the title says');
});

// ------------------------------------------------------------------ the scan has to reach it too

// The health scan does not compare every pair: it buckets first, and its title bucket was keyed
// `title-year:<title>:<year>`. So it only ever considered a title-matched pair whose years were
// EXACTLY equal -- which excludes the whole class this route was built for, since a preprint and
// its publication are routinely a year or more apart (227 measured pairs more than one year
// apart, and the year veto deliberately exempts them). The route would have been reachable from
// Reconcile Duplicates, which compares the selection pairwise, and dead in the scan.
const { findDuplicateCandidateGroups, duplicateBucketKeys } = require('../plugin/core/health');

test('the scan buckets a title-matched pair whose years differ', () => {
  const author = [creator('Zeng', 'Ailing')];
  const title = 'A self adaptive weighting scheme for physics informed networks';
  const groups = findDuplicateCandidateGroups([
    liveItem('AAAAAAAA', { title, date: '2024', year: '2024', DOI: '10.48550/arXiv.2403.13187', itemType: 'preprint' }, author),
    liveItem('BBBBBBBB', { title, date: '2026', year: '2026', DOI: '10.1038/s42256-024-00975-8' }, author)
  ]);
  assert.equal(groups.length, 1, 'a preprint and its publication, two years apart');
});

test('a title bucket exists, and it does not depend on the year', () => {
  const keys = duplicateBucketKeys(liveItem('AAAAAAAA', { title: 'Nitrogen assimilation in algae', date: '2024', year: '2024' }));
  assert.ok(keys.some((key) => key.startsWith('title:')), `no title bucket in ${JSON.stringify(keys)}`);
});

// The reason a title-only bucket is affordable, measured on the library copy: of 177,516 distinct
// normalized titles, 6,649 are held by more than one item and the largest such bucket holds 17.
// `maxBucketSize` (500) still guards the pathological case, and a bucket over it is skipped.
test('CONTROL: a title too generic to discriminate earns no bucket, so it cannot form one', () => {
  for (const title of ['Preface', 'Editorial', '']) {
    const keys = duplicateBucketKeys(liveItem('AAAAAAAA', { title, date: '2024', year: '2024' }));
    assert.equal(keys.some((key) => key.startsWith('title:')), false, title || '(blank)');
  }
});

test('CONTROL: the scan still refuses a title-matched pair with no creator in common', () => {
  const title = 'A self adaptive weighting scheme for physics informed networks';
  const groups = findDuplicateCandidateGroups([
    liveItem('AAAAAAAA', { title, date: '2024', year: '2024' }, [creator('Zeng', 'Ailing')]),
    liveItem('BBBBBBBB', { title, date: '2026', year: '2026' }, [creator('Okafor', 'Ngozi')])
  ]);
  assert.deepEqual(groups, []);
});
