const test = require('node:test');
const assert = require('node:assert/strict');

const { enrichArxivMetadata } = require('../plugin/modules/arxiv');
const { findDuplicateGroups, buildMergePlans, zoteroItemToComparable } = require('../plugin/modules/duplicates');

// Found while tracing what wiring arXiv's published DOI into the comparison would touch, and it is
// why that change could not land before this.
//
// The arXiv enrichment ran `item.setField(field, value)` for every field it resolved, on the live
// Zotero item, BEFORE any preview existed. Reconcile Duplicates then showed a merge preview listing
// only `plan.updates`, and on acceptance applyMergePlans called saveInsideTransaction(survivor) --
// which commits every dirty field on the item, not only the planned ones. So registry-derived
// title, DOI, year and abstract were written to the user's library behind a preview that never
// mentioned them, and `assertSafeUpdateFields` -- which gates `plan.updates` -- never saw them.
// Declining the merge was no safer: the item stayed dirty in Zotero's object cache, so any later
// save of it from anywhere in Zotero would have committed them.
//
// That is the product rule itself: nothing is written until a human has seen the preview. Adding
// arXiv's <arxiv:doi> to the parser would have widened exactly that unpreviewed write.
//
// The fix is to say what the enrichment is for. It exists to improve duplicate DETECTION, so it
// feeds the comparable and nothing else: `findDuplicateGroups` takes the registry's answer as a
// separate input, `plan.updates` stays derived from the library's own fields, and the only way a
// registry value reaches an item is through the health scan's previewed "DOI can be recovered"
// finding. An overlay object delegating to the item would have passed the same tests while
// leaving a reader unable to tell which values came from the registry -- which is the one
// distinction the product rule turns on.

function liveItem(fields = {}, calls = []) {
  return {
    key: fields.key || 'AAAAAAAA',
    libraryID: 1,
    itemType: 'journalArticle',
    deleted: false,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => `${fields[field] ?? ''}`,
    setField: (field, value) => calls.push(['setField', field, value]),
    save: async () => calls.push(['save']),
    saveTx: async () => calls.push(['saveTx']),
    calls
  };
}

const resolvers = (arxiv) => ({
  fetchArxiv: async () => arxiv,
  fetchCrossref: async () => null,
  fetchOpenAlex: async () => null
});

test('the enrichment writes nothing to the item', async () => {
  const calls = [];
  const item = liveItem({ title: '', url: 'https://arxiv.org/abs/0704.0001' }, calls);
  await enrichArxivMetadata(item, resolvers({
    title: 'Partial Wave Analysis',
    abstractNote: 'An abstract long enough to be worth comparing on.',
    arxivId: '0704.0001',
    DOI: '10.1103/physrevd.76.013009'
  }));
  assert.deepEqual(calls, [], `the item must not be touched, saw ${JSON.stringify(calls)}`);
});

test('the enrichment returns what it resolved, rather than an item', async () => {
  const item = liveItem({ title: '', url: 'https://arxiv.org/abs/0704.0001' });
  const metadata = await enrichArxivMetadata(item, resolvers({
    title: 'Partial Wave Analysis',
    arxivId: '0704.0001',
    DOI: '10.1103/physrevd.76.013009'
  }));
  assert.equal(metadata.title, 'Partial Wave Analysis');
  assert.equal(metadata.DOI, '10.1103/physrevd.76.013009');
  assert.equal(typeof metadata.getField, 'undefined', 'it is metadata, not an item');
});

// Measured while writing this: enrichMetadataFromResolvers is mergeNonBlank(current, incoming),
// whose INCOMING side wins. So the old setField path did not merely add fields -- it replaced a
// curated title, DOI and year with arXiv's, in the library, behind the preview. The precedence
// decision now has exactly one owner, the comparable builder, and it fills blanks only.
test('the library keeps the last word on a field it already fills', () => {
  const item = liveItem({ key: 'AAAAAAAA', title: 'The title the user curated' });
  const enrichment = new Map([['1:AAAAAAAA', { title: 'arXiv v1 title', DOI: '10.1109/cvpr.2016.90' }]]);
  const comparable = zoteroItemToComparable(item, null, enrichment.get('1:AAAAAAAA'));
  assert.equal(comparable.title, 'The title the user curated', 'a curated title is not overruled');
  assert.equal(comparable.DOI, '10.1109/cvpr.2016.90', 'a blank the registry can fill is filled');
});

// The capability the enrichment exists for: two records the library cannot tell apart, which the
// registry can. Without the enrichment these score title 6 + year 2 = 8, under the threshold of 10.
const pair = () => [
  liveItem({ key: 'AAAAAAAA', title: 'Deep residual learning for image recognition', date: '2015' }),
  { ...liveItem({ key: 'BBBBBBBB', title: 'Deep residual learning for image recognition', date: '2015' }), key: 'BBBBBBBB' }
];

test('CONTROL: without the registry the pair does not reach the merge threshold', () => {
  assert.equal(findDuplicateGroups(pair()).length, 0);
});

test('a DOI only the registry knows is enough to group the pair', () => {
  const items = pair();
  const enrichment = new Map([
    ['1:AAAAAAAA', { DOI: '10.1109/cvpr.2016.90' }],
    ['1:BBBBBBBB', { DOI: '10.1109/cvpr.2016.90' }]
  ]);
  const groups = findDuplicateGroups(items, { enrichment });
  assert.equal(groups.length, 1, 'the registry DOI must reach the comparison');
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['AAAAAAAA', 'BBBBBBBB']);
});

// The guard that keeps the detection widening from becoming a write.
test('a registry value never reaches the merge plan as an update', () => {
  const items = pair();
  const enrichment = new Map([
    ['1:AAAAAAAA', { DOI: '10.1109/cvpr.2016.90', abstractNote: 'From arXiv, not from the library.' }],
    ['1:BBBBBBBB', { DOI: '10.1109/cvpr.2016.90' }]
  ]);
  const groups = findDuplicateGroups(items, { enrichment });
  const [plan] = buildMergePlans(groups);
  const updates = JSON.stringify(plan.updates || {});
  assert.ok(!updates.includes('10.1109/cvpr.2016.90'), `a registry DOI must not be planned as a write: ${updates}`);
  assert.ok(!updates.includes('From arXiv'), `a registry abstract must not be planned as a write: ${updates}`);
});

test('CONTROL: an item with no entry in the enrichment is still compared', () => {
  const items = pair();
  const enrichment = new Map([['1:AAAAAAAA', { DOI: '10.1109/cvpr.2016.90' }]]);
  const groups = findDuplicateGroups(items, { enrichment });
  assert.equal(groups.length, 0, 'one side knowing the DOI is not agreement');
  assert.equal(findDuplicateGroups(items, { enrichment: null }).length, 0, 'a null enrichment is simply no enrichment');
});
