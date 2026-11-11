const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createHealthScan,
  findDuplicateCandidateGroups,
  duplicateBucketKeys,
  overFrequentIdentityBuckets
} = require('../plugin/core/health');
const { MAX_DUPLICATE_SET_SIZE } = require('../plugin/core/duplicate-classes');

// An earlier review's first proposal, the half later narrowed away: an identifier or abstract shared by implausibly many
// records identifies none of them, so it is not a bucket key. An earlier change shipped the verdict half of that
// one concept -- a group held together by such a value is a data defect -- and a later change made the health
// scan honour it. This is the other call site: the group is not formed at all, and the key is
// reported in its own right.
//
// The bound is MAX_DUPLICATE_SET_SIZE, the same decision the data-defect verdict already states: a library holds a
// handful of copies of one work, not eleven. One number, one belief, two call sites.
//
// Scope is identity claims only -- DOI, arXiv id and abstract, the three values `sharedKeyOf`
// weighs. A title is not one: it carries 6 against a threshold of 10, so a shared title cannot
// group records by itself and an over-frequent title is not the same statement.
//
// Measured on the library copy at `b4d80ec`: 7 buckets qualify, the largest an abstract on 124
// records with 121 distinct titles. Removing them costs **0** merge offers -- 1,253 before and
// after -- and creates no group that was not there before.

const SHARED_ABSTRACT = 'Explore millions of resources from scholarly journals, books, newspapers, videos and more, on the digital platform.';

const record = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'thesis',
  deleted: false,
  title: '',
  url: '',
  DOI: '',
  date: '2024',
  year: '2024',
  abstractNote: '',
  extra: '',
  creators: [],
  tags: [],
  collections: [],
  attachments: [],
  ...fields
});

const sharingAbstract = (n, startAt = 1) => Array.from({ length: n }, (_, i) => record(`A${startAt + i}`, {
  title: `Distinct dissertation number ${startAt + i} on an unrelated subject`,
  abstractNote: SHARED_ABSTRACT
}));

const sharingDoi = (n, doi) => Array.from({ length: n }, (_, i) => record(`D${i + 1}`, {
  itemType: 'journalArticle',
  title: `Distinct article number ${i + 1} about an unrelated subject`,
  DOI: doi
}));

const keysOf = (group) => group.map((item) => item.key).sort();

test('CONTROL: the fixtures really share one bucket key, and the bound is the one the data-defect verdict states', () => {
  assert.equal(MAX_DUPLICATE_SET_SIZE, 10);

  const abstracts = sharingAbstract(11);
  const abstractKeys = abstracts.map((item) => duplicateBucketKeys(item).find((key) => key.startsWith('abstract:')));
  assert.equal(new Set(abstractKeys).size, 1, 'all eleven must land in one abstract bucket');
  assert.ok(abstractKeys[0], 'the abstract must be discriminating, or this fixture tests nothing');

  const dois = sharingDoi(11, '10.1000/shared');
  const doiKeys = dois.map((item) => duplicateBucketKeys(item).find((key) => key.startsWith('doi:')));
  assert.equal(new Set(doiKeys).size, 1);
});

test('CONTROL: ten records sharing one value still group -- the bound is a bound, not a ban', () => {
  const groups = findDuplicateCandidateGroups(sharingDoi(10, '10.1000/ten'));

  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 10);
});

test('a value carried by more records than a duplicate set can hold forms no group', () => {
  assert.deepEqual(findDuplicateCandidateGroups(sharingAbstract(11)).map(keysOf), []);
  assert.deepEqual(findDuplicateCandidateGroups(sharingDoi(11, '10.1000/shared')).map(keysOf), []);
});

test('the over-frequent key is reported, naming the field and the count', async () => {
  const plan = await createHealthScan({ items: sharingAbstract(11) });

  const duplicateActions = (plan.actions || []).filter((action) => action.category === 'duplicates');
  assert.equal(duplicateActions.length, 1);
  assert.ok(
    (duplicateActions[0].changes || []).every((change) => change.kind === 'reportOnly'),
    'report-only, so applyRepairPlan skips it rather than writing anything'
  );
  assert.equal(duplicateActions[0].itemRefs.length, 11);

  const issue = (plan.issues || []).find((candidate) => candidate.category === 'duplicates');
  assert.ok(issue, 'the finding must survive, or the guard hides the defect it found');
  assert.equal(issue.evidence.field, 'abstractNote');
  assert.equal(issue.evidence.count, 11);
});

test('a real duplicate inside that cohort still groups, through a key that is not over-frequent', () => {
  const crowd = sharingAbstract(11);
  // Two records of one dissertation, carrying the same boilerplate abstract as the crowd.
  const twinTitle = 'Kinetic proofreading in receptor mediated signal transduction';
  const twins = [
    record('T1', { title: twinTitle, abstractNote: SHARED_ABSTRACT }),
    record('T2', { title: twinTitle, abstractNote: SHARED_ABSTRACT })
  ];

  const groups = findDuplicateCandidateGroups([...crowd, ...twins]);

  assert.deepEqual(groups.map(keysOf), [['T1', 'T2']]);
});

test('a title is not an identity claim, so an over-frequent title bucket is left alone', () => {
  const sharedTitle = 'Annual report of the institute for advanced study';
  const crowd = Array.from({ length: 12 }, (_, i) => record(`R${i + 1}`, {
    itemType: 'report',
    title: sharedTitle,
    date: `${2000 + i}`,
    year: `${2000 + i}`
  }));
  // Two of them are the same report, and say so with a DOI no one else carries.
  crowd[0].DOI = '10.1000/annual';
  crowd[1].DOI = '10.1000/annual';
  crowd[1].date = crowd[0].date;
  crowd[1].year = crowd[0].year;

  const groups = findDuplicateCandidateGroups(crowd);

  assert.deepEqual(groups.map(keysOf), [['R1', 'R2']], 'the pair inside a 12-record title bucket must survive');
});

test('the helper names every over-frequent bucket and nothing else', () => {
  // Three records sharing a DOI are a plausible duplicate set, so that key must NOT be reported.
  const small = Array.from({ length: 3 }, (_, i) => record(`S${i + 1}`, {
    itemType: 'journalArticle',
    title: `A small duplicate set, record number ${i + 1}`,
    DOI: '10.1000/small'
  }));
  const items = [...sharingAbstract(11), ...sharingDoi(11, '10.1000/shared'), ...small];

  const reported = overFrequentIdentityBuckets(items);
  const fields = reported.map((entry) => entry.field).sort();

  assert.deepEqual(fields, ['DOI', 'abstractNote']);
  for (const entry of reported) {
    assert.equal(entry.count, 11);
    assert.equal(entry.items.length, 11);
  }
});
