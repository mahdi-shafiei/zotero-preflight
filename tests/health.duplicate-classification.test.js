const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups } = require('../plugin/core/health');
const { classifyDuplicateGroup, duplicateClassWording } = require('../plugin/core/duplicate-classes');

// The health scan built a `mergeDuplicateItems` action for EVERY group it formed and never
// asked `classifyDuplicateGroup` whether the group was mergeable -- the question the standalone
// Reconcile Duplicates command has always asked before offering a merge. Two commands, one
// library, opposite answers.
//
// Measured on the library copy at `7e539d1`: of 6,999 groups the scan turned into merge offers,
// 5,746 covering 12,346 records were groups the classifier calls NOT mergeable.
//
// THE FIXTURE CHANGED, and the reason is worth more than the fixture. It was twelve theses sharing
// one database's boilerplate abstract -- the real 124-record case, at the smallest size that
// reproduced it. The over-frequent-value guard then stopped that group forming at all: a value carried by
// more records than a duplicate set can hold is no longer a bucket key, so the shape this file
// used to build is now unreachable, and the CONTROL below said so by failing. That route is
// asserted in tests/over-frequent-key.test.js now. What this file holds is the rule that survives
// it -- a group the classifier refuses is never offered as a merge -- so the fixture moved to a
// kind the scan still forms: a preprint beside its published record.
//
// AND MOVED AGAIN (2026-12-01): a preprint beside its published version is now offered, as a
// Merges offer that keeps the published record (decided: a new category, split into safe and
// review), so it no longer stands for a refused group. The fixture is a software record beside its
// paper, `distinctArtifact`, which no tier of evidence turns into a merge
// (core/duplicate-classes.js classifyMixedTypes). The preprint pair stays in the mixed scan below,
// so the Merges half of the contract is checked too.

const SHARED_DOI = '10.1000/chromatin-organization';

const record = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'journalArticle',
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

// A paper and its code, sharing the paper's DOI: two artifacts of one work, never one record.
const REFUSED_PAIR = () => [
  record('R1', {
    itemType: 'computerProgram',
    title: 'Spatial organization of chromatin during early development',
    url: 'https://github.com/example/chromatin-organization',
    DOI: SHARED_DOI
  }),
  record('R2', {
    title: 'Spatial organization of chromatin during early development',
    DOI: SHARED_DOI
  })
];

// One work, entered twice: the preprint and the published article, carrying the registrar's DOI.
const PREPRINT_PAIR = () => [
  record('P1', { itemType: 'preprint', title: 'Spatial organization of chromatin in the early embryo', DOI: '10.1000/chromatin-embryo' }),
  record('P2', { title: 'Spatial organization of chromatin in the early embryo', DOI: '10.1000/chromatin-embryo' })
];

// The control case: two records of one article, which must still be offered as a merge.
const MERGEABLE_PAIR = () => [
  record('M1', {
    title: 'Universal cell embeddings for comparative transcriptomics',
    DOI: '10.1000/ucomp',
    creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }]
  }),
  record('M2', {
    title: 'Universal cell embeddings for comparative transcriptomics',
    DOI: '10.1000/ucomp',
    creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }]
  })
];

const mergeActions = (plan) => (plan.actions || [])
  .filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));

const refKeys = (action) => (action.itemRefs || []).map((ref) => ref.key).sort();

// The fixtures are instruments. If the scan stops forming one group over either pair, every
// assertion below passes while measuring nothing.
test('CONTROL: the refused pair forms one group the classifier will not merge', () => {
  const groups = findDuplicateCandidateGroups(REFUSED_PAIR());

  assert.equal(groups.length, 1, 'the pair must form one group, or the fixture is stale');

  const classified = classifyDuplicateGroup(groups[0]);
  assert.equal(classified.kind, 'distinctArtifact');
  assert.equal(classified.mergeable, false);
});

test('CONTROL: the mergeable pair is one group the classifier accepts', () => {
  const groups = findDuplicateCandidateGroups(MERGEABLE_PAIR());

  assert.equal(groups.length, 1);
  assert.equal(classifyDuplicateGroup(groups[0]).mergeable, true);
});

test('the health scan does not offer to merge a group the classifier refuses', async () => {
  const plan = await createHealthScan({ items: REFUSED_PAIR() });

  assert.deepEqual(
    mergeActions(plan).map(refKeys),
    [],
    'the classifier refusing the group and the scan offering the merge is the disagreement this guards'
  );
});

test('a group it will not merge is still reported, so the user is not left blind', async () => {
  const plan = await createHealthScan({ items: REFUSED_PAIR() });

  const duplicateActions = (plan.actions || []).filter((action) => action.category === 'duplicates');
  assert.equal(duplicateActions.length, 1);
  assert.ok(
    (duplicateActions[0].changes || []).every((change) => change.kind === 'reportOnly'),
    'the action must be report-only, which applyRepairPlan skips rather than applies'
  );

  const duplicateIssues = (plan.issues || []).filter((issue) => issue.category === 'duplicates');
  assert.equal(duplicateIssues.length, 1);
  assert.equal(duplicateIssues[0].itemRefs.length, 2);
});

test('it still offers the merge for a group the classifier accepts', async () => {
  const plan = await createHealthScan({ items: MERGEABLE_PAIR() });

  const offered = mergeActions(plan);
  assert.equal(offered.length, 1);
  assert.deepEqual(refKeys(offered[0]), ['M1', 'M2']);
});

// The contract, stated over a mixed scan rather than over any fixture alone: a merge offer and
// the classifier's verdict are the same decision, so they can never disagree. A Duplicates offer is
// over a group the classifier calls mergeable; a Merges offer over a preprint beside its published
// version; a refused group gets neither.
test('every merge the scan offers is over a group the classifier offers that merge for', async () => {
  const items = [...REFUSED_PAIR(), ...MERGEABLE_PAIR(), ...PREPRINT_PAIR()];
  const plan = await createHealthScan({ items });
  const byKey = new Map(items.map((item) => [item.key, item]));

  const offered = mergeActions(plan);
  assert.deepEqual(offered.map((action) => action.category).sort(), ['duplicates', 'merges'], 'one offer of each kind, or the check is vacuous');

  for (const action of offered) {
    const group = refKeys(action).map((key) => byKey.get(key));
    assert.ok(group.every(Boolean), `every ref must resolve: ${refKeys(action).join(',')}`);
    const classified = classifyDuplicateGroup(group);
    const allowed = action.category === 'merges' ? classified.kind === 'preprintAndPublished' : classified.mergeable;
    assert.ok(allowed, `offered a ${action.category} merge over a group classified ${classified.kind}: ${refKeys(action).join(',')}`);
  }
});

// The refused group's row is read by a person, so it says what the group is in words. It used to
// say "preprintAndPublished; not offered as a merge": the classifier's internal kind, printed into
// the preview, while the Reconcile Duplicates command worded the same verdict for people. Both now
// read one table, and the kind stays in the evidence for whoever wants the machine name.
test('a refused group is reported in plain words, with the class kept in the evidence', async () => {
  const plan = await createHealthScan({ items: REFUSED_PAIR() });
  const wording = duplicateClassWording('distinctArtifact');

  const action = (plan.actions || []).find((entry) => entry.category === 'duplicates');
  const issue = (plan.issues || []).find((entry) => entry.category === 'duplicates');
  assert.ok(action && issue, 'the CONTROL above guarantees the refused pair is reported');

  const { reason } = action.changes[0];
  assert.equal(reason, `${wording.title.toLowerCase()}; not offered as a merge`);
  assert.ok(issue.detail.includes(wording.why), issue.detail);
  for (const text of [reason, issue.detail]) {
    assert.ok(!text.includes('distinctArtifact'), `the machine name reached the preview: "${text}"`);
  }

  assert.equal(issue.evidence.duplicateClass, 'distinctArtifact');
});
