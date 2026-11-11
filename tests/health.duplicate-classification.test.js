const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups } = require('../plugin/core/health');
const { classifyDuplicateGroup } = require('../plugin/core/duplicate-classes');

// The health scan built a `mergeDuplicateItems` action for EVERY group it formed and never
// asked `classifyDuplicateGroup` whether the group was mergeable -- the question the standalone
// Reconcile Duplicates command has always asked before offering a merge. Two commands, one
// library, opposite answers.
//
// Measured on the library copy at `7e539d1`: of 6,999 groups the scan turned into merge offers,
// 5,746 covering 12,346 records were groups the classifier calls NOT mergeable. The worst held
// 124 records with 121 distinct titles -- theses and webpages carrying one database's
// 116-character boilerplate abstract, which `isDiscriminatingAbstract` accepts, and whose
// similarity score against a completely different title is exactly the threshold of 10. The scan
// offered it as one action: keep one record, trash 123.
//
// The fixture below is that shape at the smallest size that reproduces it: more records than a
// duplicate set can hold, each with its own title, sharing one abstract.

// Long enough to be discriminating, and the same on every record -- which is the defect being
// modelled, not an accident of the fixture.
const VENDOR_BLURB = 'Explore millions of resources from scholarly journals, books, newspapers, videos and more, on the digital platform.';

const thesis = (key, title) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'thesis',
  deleted: false,
  title,
  url: '',
  DOI: '',
  date: '2024',
  year: '2024',
  abstractNote: VENDOR_BLURB,
  extra: '',
  creators: [],
  tags: [],
  collections: [],
  attachments: []
});

// Twelve, because MAX_DUPLICATE_SET_SIZE is 10 and the rule fires on more records than a duplicate
// set can hold. Each title is its own work.
const DEFECT_GROUP = () => [
  thesis('T01', 'Constraints on the combinatorics of biochemical function'),
  thesis('T02', 'Mechanistic modeling for cell free expression systems'),
  thesis('T03', 'Cell state dependent strategies for resolving ligand receptor processes'),
  thesis('T04', 'Deep learning methods for time series normality modeling'),
  thesis('T05', 'Structural determinants of transcriptional bursting in mammals'),
  thesis('T06', 'Statistical inference for high dimensional genomic measurement'),
  thesis('T07', 'Computational design of thermostable enzyme variants'),
  thesis('T08', 'Spatial organization of chromatin during early development'),
  thesis('T09', 'Robust optimization under uncertainty in energy networks'),
  thesis('T10', 'Microbial community assembly in engineered bioreactors'),
  thesis('T11', 'Learning representations of molecular conformational space'),
  thesis('T12', 'Kinetic proofreading in receptor mediated signal transduction')
];

// The control case: two records of one paper, which must still be offered as a merge.
const MERGEABLE_PAIR = () => [
  {
    key: 'M1',
    id: 'M1',
    libraryID: 1,
    itemType: 'journalArticle',
    deleted: false,
    title: 'Universal cell embeddings for comparative transcriptomics',
    url: '',
    DOI: '10.1000/ucomp',
    date: '2024',
    year: '2024',
    abstractNote: '',
    extra: '',
    creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }],
    tags: [],
    collections: [],
    attachments: []
  },
  {
    key: 'M2',
    id: 'M2',
    libraryID: 1,
    itemType: 'journalArticle',
    deleted: false,
    title: 'Universal cell embeddings for comparative transcriptomics',
    url: '',
    DOI: '10.1000/ucomp',
    date: '2024',
    year: '2024',
    abstractNote: '',
    extra: '',
    creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }],
    tags: [],
    collections: [],
    attachments: []
  }
];

const mergeActions = (plan) => (plan.actions || [])
  .filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));

const refKeys = (action) => (action.itemRefs || []).map((ref) => ref.key).sort();

// The fixture is an instrument. If the scan stops forming one group over these twelve, every
// assertion below passes while measuring nothing.
test('CONTROL: the fixture forms one group of twelve, and the classifier refuses it', () => {
  const groups = findDuplicateCandidateGroups(DEFECT_GROUP());

  assert.equal(groups.length, 1, 'the twelve must form exactly one group, or the fixture is stale');
  assert.equal(groups[0].length, 12);

  const classified = classifyDuplicateGroup(groups[0]);
  assert.equal(classified.kind, 'dataDefect');
  assert.equal(classified.mergeable, false);
  assert.equal(classified.sharedKey.field, 'abstractNote');
});

test('CONTROL: the mergeable pair is one group the classifier accepts', () => {
  const groups = findDuplicateCandidateGroups(MERGEABLE_PAIR());

  assert.equal(groups.length, 1);
  assert.equal(classifyDuplicateGroup(groups[0]).mergeable, true);
});

test('the health scan does not offer to merge a group the classifier calls a data defect', async () => {
  const plan = await createHealthScan({ items: DEFECT_GROUP() });

  const offered = mergeActions(plan);
  assert.deepEqual(
    offered.map(refKeys),
    [],
    'a merge of twelve distinct theses is the destructive write the data-defect rule exists to prevent'
  );
});

test('a group it will not merge is still reported, so the user is not left blind', async () => {
  const plan = await createHealthScan({ items: DEFECT_GROUP() });

  const duplicateActions = (plan.actions || []).filter((action) => action.category === 'duplicates');
  assert.equal(duplicateActions.length, 1);
  assert.ok(
    (duplicateActions[0].changes || []).every((change) => change.kind === 'reportOnly'),
    'the action must be report-only, which applyRepairPlan skips rather than applies'
  );

  const duplicateIssues = (plan.issues || []).filter((issue) => issue.category === 'duplicates');
  assert.equal(duplicateIssues.length, 1);
  assert.equal(duplicateIssues[0].itemRefs.length, 12);
});

test('it still offers the merge for a group the classifier accepts', async () => {
  const plan = await createHealthScan({ items: MERGEABLE_PAIR() });

  const offered = mergeActions(plan);
  assert.equal(offered.length, 1);
  assert.deepEqual(refKeys(offered[0]), ['M1', 'M2']);
});

// The contract, stated over a mixed scan rather than over either fixture alone: a merge offer and
// the classifier's verdict are the same decision, so they can never disagree.
test('every merge the scan offers is over a group the classifier calls mergeable', async () => {
  const items = [...DEFECT_GROUP(), ...MERGEABLE_PAIR()];
  const plan = await createHealthScan({ items });
  const byKey = new Map(items.map((item) => [item.key, item]));

  const offered = mergeActions(plan);
  assert.ok(offered.length > 0, 'a scan offering no merge at all would satisfy this vacuously');

  for (const action of offered) {
    const group = refKeys(action).map((key) => byKey.get(key));
    assert.ok(group.every(Boolean), `every ref must resolve: ${refKeys(action).join(',')}`);
    assert.equal(
      classifyDuplicateGroup(group).mergeable,
      true,
      `offered a merge over a group classified ${classifyDuplicateGroup(group).kind}: ${refKeys(action).join(',')}`
    );
  }
});
