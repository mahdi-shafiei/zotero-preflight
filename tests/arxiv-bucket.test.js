const test = require('node:test');
const assert = require('node:assert/strict');

const health = require('../plugin/core/health');
const duplicatesModule = require('../plugin/modules/duplicates');
const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// A defect found by controlling a zero: `arxiv:` returned 0 distinct bucket keys over a
// library where 53,482 records carry an arxiv.org URL.
//
// `comparableFromItem(item, { extractArxivId })` takes the reader as an INJECTED option and falls
// back to `item.arxivId` when it is absent. The two commands diverged on that:
//
//   standalone duplicates   modules/duplicates.js passes root.extractArxivId   -> sees the id
//   health scan             duplicateBucketKeys -> comparableFromItem(item)    -> did not
//                           addDuplicateIssues  -> mergeGroupEntry(entry)      -> did not
//
// and `zoteroItemToHealthSnapshot` built url, DOI and extra but no `arxivId`, so the fallback found
// nothing either. The result: the `arxiv:` bucket key was unreachable in the health scan, and
// `similarityScore`'s arxivId term -- weight 9 against a threshold of 10 -- was always 0 there.
//
// Measured cost on the library copy at `08fb641`: 6,845 groups before the field, 6,999 after. 159
// gained, 0 genuinely lost (4 absorbed whole into a larger group, 1 split across several), coverage
// 13,411 -> 13,627 records. Of the 159, 90 are mergeable; the other 69 are report-only.
//
// This read 7,302 / 462 / 14,232 / 95 / 367 until arXiv ids written in prose stopped being read
// as a record's own, measured on the same library before prose-derived ids were dropped. The instrument, and why "before" is this
// tree minus one line rather than an earlier commit, is beside the field itself in
// plugin/bootstrap.js -- stated once there rather than twice, since a figure copied into two files
// is a figure that will be corrected in one.

// A health snapshot: a plain object, exactly the shape bootstrap builds. No getField.
const snapshot = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'preprint',
  deleted: false,
  title: '',
  url: '',
  DOI: '',
  date: '2026',
  year: '2026',
  abstractNote: '',
  extra: '',
  creators: [],
  tags: [],
  collections: [],
  attachments: [],
  ...fields
});

// The pair the defect made invisible: one arXiv deposit captured twice under different titles, one
// copy carrying the registrar's DOI and one not. Nothing else can group it -- the titles differ, so
// the title route cannot, and only one side has a DOI, so the DOI bucket cannot either.
const RETITLED_PAIR = () => [
  snapshot('AAAAAAAA', {
    title: 'DynaPPI: dynamic trajectories of protein-complex formation',
    url: 'https://arxiv.org/abs/2608.10435',
    arxivId: '2608.10435'
  }),
  snapshot('BBBBBBBB', {
    title: 'DynaPPI: A Large-scale Dynamic Protein Dataset for AI-driven Advances',
    url: 'https://arxiv.org/abs/2608.10435',
    DOI: '10.48550/arXiv.2608.10435',
    arxivId: '2608.10435'
  })
];

test('a shared arXiv id gives the health scan a bucket key', () => {
  const [left] = RETITLED_PAIR();
  const keys = health.duplicateBucketKeys(left);
  assert.ok(
    keys.includes('arxiv:2608.10435'),
    `no arxiv: key among ${JSON.stringify(keys)} -- the bucket this line builds was unreachable`
  );
});

test('CONTROL: without the id on the snapshot there is no such key, which is what shipped', () => {
  const [left] = RETITLED_PAIR();
  const blind = { ...left, arxivId: '' };
  assert.equal(
    health.duplicateBucketKeys(blind).some((key) => key.startsWith('arxiv:')),
    false,
    'the defect must be reproducible, or this file is testing nothing'
  );
});

test('the health scan groups a retitled pair that shares only an arXiv id', () => {
  const groups = health.findDuplicateCandidateGroups(RETITLED_PAIR());
  assert.equal(groups.length, 1, 'the pair must reach one group');
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['AAAAAAAA', 'BBBBBBBB']);
});

test('CONTROL: the same pair with the id withheld is not grouped at all', () => {
  const blind = RETITLED_PAIR().map((item) => ({ ...item, arxivId: '' }));
  assert.deepEqual(
    health.findDuplicateCandidateGroups(blind),
    [],
    'nothing else can group them: the titles differ and only one side has a DOI'
  );
});

// The contract the defect actually broke. Two commands over one library disagreeing is a class
// of defect fixed elsewhere too, so the fix is stated as agreement rather than as a bucket key.
test('both commands now see the same arXiv id, which is the disagreement that was the defect', () => {
  const live = (one) => ({
    ...one,
    deleted: false,
    getField: (field) => `${one[field] ?? ''}`,
    getCreators: () => one.creators,
    getAttachments: () => [],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  });
  const pair = RETITLED_PAIR();

  // The standalone command reads live items through the host's reader.
  const standalone = duplicatesModule.findDuplicateGroups(pair.map(live));
  assert.equal(standalone.length, 1, 'the standalone command always found this pair');

  // The health scan reads snapshots, and now finds it too.
  const scan = health.findDuplicateCandidateGroups(pair);
  assert.equal(scan.length, 1, 'and the scan must agree');
  assert.deepEqual(
    scan[0].map((item) => item.key).sort(),
    standalone[0].map((item) => item.key).sort(),
    'over the same records'
  );
});

// The snapshot is where the id has to come from: it is derivable from two fields the snapshot
// already carries, which is why this is one field rather than a new lookup.
test('the snapshot carries the arXiv id its own url already contains', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const item = {
    key: 'AAAAAAAA',
    libraryID: 1,
    itemTypeID: 38,
    itemType: 'preprint',
    getField: (field) => ({ url: 'https://arxiv.org/abs/2608.10435', title: 'DynaPPI' }[field] || ''),
    getAttachments: () => []
  };
  const built = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(built.arxivId, '2608.10435');
});

test('the snapshot reads the id out of extra when the url does not carry one', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const item = {
    key: 'BBBBBBBB',
    libraryID: 1,
    itemTypeID: 38,
    itemType: 'preprint',
    getField: (field) => ({ extra: 'arXiv:2306.15006', title: 'DNABERT-2' }[field] || ''),
    getAttachments: () => []
  };
  const built = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(built.arxivId, '2306.15006');
});

test('an item with no arXiv identifier anywhere gets an empty string, not undefined', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const item = {
    key: 'CCCCCCCC',
    libraryID: 1,
    itemTypeID: 11,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'An ordinary article', url: 'https://example.org/x' }[field] || ''),
    getAttachments: () => []
  };
  const built = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(built.arxivId, '', 'the empty string is the answer "this record has no arXiv id"');
});
