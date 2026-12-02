const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups, joinOverlappingOffers } = require('../plugin/core/health');
const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { EVIDENCE_TIERS, DUPLICATE_CLASS_WORDING } = require('../plugin/core/duplicate-classes');

// The scan scores each bucket (a shared title, a shared DOI) on its own, so a record that sits in two
// buckets lands in two groups. Two merge offers over one record cannot both apply: measured on a
// library copy, accepting both trashed the record in the first and failed the second with
// "duplicate is already deleted", leaving the third record unmerged though it was ticked.
//
// The offers that share a record are joined into their connected component, as the scan already
// groups inside a bucket (core/duplicates.js groupDuplicates), as Reconcile Duplicates groups a
// selection, and as Zotero itself groups duplicates (one DisjointSetForest over its ISBN, DOI and
// title passes, xpcom/duplicates.js, 10.0.6). The component is then judged like any group.

// Three preprint records of one paper, the shape that failed: two share the title, two share the
// DOI (one of them with a version suffix), and the third pair shares neither.
const TITLE = 'BioToken and BioFM - Biologically-Informed Tokenization Enables Accurate and Efficient Genomic Foundation Models';
const DOI = '10.1101/2025.03.27.645711';
const AUTHORS = [
  { creatorType: 'author', firstName: 'Ana', lastName: 'Medina' },
  { creatorType: 'author', firstName: 'Bo', lastName: 'Lindqvist' }
];
const record = (key, fields) => ({
  key, id: key, libraryID: 1, deleted: false, itemType: 'preprint', url: '', extra: '', date: '', year: '', DOI: '',
  abstractNote: '', publicationTitle: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});
const THREE_VERSIONS = () => [
  record('CRJFAKE2', { title: TITLE, DOI, url: `https://doi.org/${DOI}`, date: '2025', year: '2025', creators: AUTHORS,
    abstractNote: 'Genomic variation underlies human phenotypic diversity and disease risk, and tokenization shapes what a model can learn from it.', dateAdded: '2025-04-01 12:00:00' }),
  record('N2VFAKE2', { title: TITLE.replace(' - ', '-'), url: `https://www.biorxiv.org/content/${DOI}.abstract`, date: '2025', year: '2025', creators: AUTHORS, dateAdded: '2025-09-01 12:00:00' }),
  record('G5IFAKE2', { title: 'BioFM (paper)', DOI: `${DOI}v2`, url: `https://www.biorxiv.org/content/${DOI}v2`, dateAdded: '2026-08-01 12:00:00' })
];

const shapes = (groups) => groups.map((group) => group.map((item) => item.key).sort().join(',')).sort();
const offers = (plan) => plan.actions.filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));
const offeredKeys = (action) => action.itemRefs.map((ref) => ref.key).sort();

test('CONTROL: the three versions form two groups that share one record', () => {
  assert.deepEqual(shapes(findDuplicateCandidateGroups(THREE_VERSIONS())), ['CRJFAKE2,G5IFAKE2', 'CRJFAKE2,N2VFAKE2']);
});

test('two offers sharing a record become one offer over all three records', async () => {
  const plan = await createHealthScan({ items: THREE_VERSIONS(), scope: { kind: 'collection', libraryID: 1 } });
  const merges = offers(plan);
  assert.equal(merges.length, 1, JSON.stringify(merges.map(offeredKeys)));
  assert.deepEqual(offeredKeys(merges[0]), ['CRJFAKE2', 'G5IFAKE2', 'N2VFAKE2']);
  assert.equal(merges[0].category, 'duplicates');
  assert.equal(merges[0].risk, 'review', 'no registrar was asked, so nothing can be safe');
});

test('the scan and Reconcile Duplicates offer the same records as one merge', async () => {
  const live = (item) => ({ ...item, getField: (field) => `${item[field] ?? ''}`, getCreators: () => item.creators, isRegularItem: () => true, isTopLevelItem: () => true });
  const reconcile = await createDuplicateRepairPlan(THREE_VERSIONS().map(live), { scope: { kind: 'selection', libraryID: 1 } });
  const scan = await createHealthScan({ items: THREE_VERSIONS(), scope: { kind: 'collection', libraryID: 1 } });
  assert.deepEqual(offers(scan).map(offeredKeys), offers(reconcile).map(offeredKeys));
});

// ------------------------------------------------------------------ the join itself

const ref = (key) => ({ key, libraryID: 1 });
const verdict = (kind, mergeable) => ({ kind, tier: EVIDENCE_TIERS.INFERRED, mergeable, members: [], typeChanges: [] });
const SAME = verdict('sameType', true);
const join = (groups, classifications, classify, alreadyOffered = new Set()) => joinOverlappingOffers(groups.map((keys) => keys.map(ref)), classifications, alreadyOffered, classify);
const keysOf = (group) => group.map((item) => item.key);

test('a chain of three groups joins into one, records in first-seen order', () => {
  const joined = join([['A', 'B'], ['B', 'C'], ['C', 'D']], [SAME, SAME, SAME], () => SAME);
  assert.equal(joined.groups.length, 4);
  assert.deepEqual(keysOf(joined.groups[3]), ['A', 'B', 'C', 'D']);
  assert.deepEqual([...joined.superseded].sort(), [0, 1, 2]);
  assert.deepEqual([...joined.overlapping], []);
});

test('groups that share nothing, and a group already inside another offer, are left alone', () => {
  const joined = join([['A', 'B'], ['C', 'D'], ['A', 'B', 'E']], [SAME, SAME, SAME], () => SAME, new Set([0]));
  assert.equal(joined.groups.length, 3);
  assert.deepEqual([...joined.superseded], []);
});

test('a group the classifier refuses is not joined to an offer', () => {
  const joined = join([['A', 'B'], ['B', 'S']], [SAME, verdict('distinctArtifact', false)], () => assert.fail('nothing to judge'));
  assert.equal(joined.groups.length, 2);
  assert.deepEqual([...joined.superseded], []);
});

test('a preprint beside its published version is an offer and joins like one', () => {
  const joined = join([['J1', 'J2'], ['J1', 'P1']], [SAME, verdict('preprintAndPublished', false)], () => verdict('preprintAndPublished', false));
  assert.deepEqual(keysOf(joined.groups[2]), ['J1', 'J2', 'P1']);
  assert.equal(joined.classifications[2].kind, 'preprintAndPublished');
  assert.deepEqual([...joined.superseded].sort(), [0, 1]);
});

test('a union the classifier refuses replaces its groups and is reported as overlapping', () => {
  const joined = join([['A', 'B'], ['B', 'C']], [SAME, SAME], () => verdict('distinctArtifact', false));
  assert.equal(joined.classifications[2].kind, 'distinctArtifact');
  assert.deepEqual([...joined.superseded].sort(), [0, 1]);
  assert.deepEqual([...joined.overlapping], [2]);
});

// A library holds a handful of copies of one work (MAX_DUPLICATE_SET_SIZE). The classifier
// refuses a larger group only when ONE value holds it together; a union chained through different
// keys has none, so the cap is applied here.
test('a union of more than ten records is never offered', () => {
  const groups = Array.from({ length: 10 }, (_, i) => [`R${i}`, `R${i + 1}`]);
  const joined = join(groups, groups.map(() => SAME), () => SAME);
  const union = joined.classifications.at(-1);
  assert.equal(keysOf(joined.groups.at(-1)).length, 11);
  assert.equal(union.mergeable, false);
  assert.equal(union.kind, 'oversizedUnion');
  assert.deepEqual([...joined.overlapping], [10]);
  assert.ok(Object.hasOwn(DUPLICATE_CLASS_WORDING, 'oversizedUnion'));
});

test('CONTROL: ten records chained together are still judged', () => {
  const groups = Array.from({ length: 9 }, (_, i) => [`R${i}`, `R${i + 1}`]);
  const joined = join(groups, groups.map(() => SAME), () => SAME);
  assert.equal(joined.classifications.at(-1).mergeable, true);
});

// ------------------------------------------------------------------ the scan, end to end

test('no record is in two merge offers', async () => {
  const plan = await createHealthScan({ items: THREE_VERSIONS(), scope: { kind: 'collection', libraryID: 1 } });
  const seen = new Map();
  for (const action of offers(plan)) {
    for (const key of offeredKeys(action)) {
      assert.equal(seen.has(key), false, `${key} is in ${seen.get(key)} and ${action.id}`);
      seen.set(key, action.id);
    }
  }
  assert.ok(seen.size > 0, 'CONTROL: there was an offer to check');
});
