const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups } = require('../plugin/core/health');
const { classifyDuplicateGroup } = require('../plugin/core/duplicate-classes');

// A finding that survived review. A record sits in several buckets, `findDuplicateCandidateGroups`
// dedupes on an EXACT signature, and `{A,B}` and `{A,B,C}` have different signatures -- so both
// survive and the preview offers two merges over overlapping records.
//
// Reproduced end to end on three bioRxiv records of *Universal Cell Embeddings*: accepting both
// applies the first and fails the second with `duplicate is already deleted`, and in the other
// apply order -- `applyRepairPlan` applies in the order the user ticked, not the plan's -- the
// smaller merge succeeds and the third record is left behind. No data is lost either way, because
// `assertRegularTopLevelItem` refuses a deleted item, but the preview offered something that
// cannot succeed.
//
// SCOPE, and the retraction below is why it is this narrow. Only the pair where BOTH groups are mergeable is
// collapsed: the superset merge already does everything the subset would. A mergeable subset whose
// superset is NOT mergeable is left exactly as it is -- 89 of those on the library copy, and most
// are right, a same-type pair inside a three-record group that mixes a preprint with its published
// version. A review filed two of them as a finding and then retracted it after reading the records:
// they were two copies of one thesis inside a 124-record data defect, and suppressing them would
// have deleted a real merge.
//
// Measured on the library copy at `7facd90`: 11 offers collapse out of 1,253, and records covered
// by more than one remaining offer fall from 31 to 10. Those 10 are two offers that overlap
// without either containing the other, which this rule does not reach and does not claim to.

const ABSTRACT = 'A foundation model for atomistic simulation that we train on a large corpus of molecular dynamics trajectories and evaluate on drug design tasks.';
const TITLE = 'A foundation model for accurate atomistic simulations in drug design';

const record = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'preprint',
  deleted: false,
  title: '',
  url: '',
  DOI: '',
  date: '2025',
  year: '2025',
  abstractNote: '',
  extra: '',
  creators: [],
  tags: [],
  collections: [],
  attachments: [],
  ...fields
});

// Three versions of one preprint, the shape the library actually holds: two share a title, all
// three share an abstract, and each carries its own version DOI. The title bucket forms {V1,V2}
// and the abstract bucket forms {V1,V2,V3}.
const NESTED_VERSIONS = () => [
  record('V1', { title: TITLE, DOI: '10.26434/chemrxiv-2025-abcde', abstractNote: ABSTRACT }),
  record('V2', { title: TITLE, DOI: '10.26434/chemrxiv-2025-abcde-v2', abstractNote: ABSTRACT }),
  record('V3', { title: `${TITLE} with extended benchmarks`, DOI: '10.26434/chemrxiv-2025-abcde-v3', abstractNote: ABSTRACT })
];

// The cohort this scope protects: a same-type pair inside a group that also holds a distinct artifact,
// so the superset is report-only and the pair must keep its own merge offer.
const PAIR_INSIDE_A_REPORT = () => [
  record('P1', { itemType: 'journalArticle', title: 'Complex valued Kolmogorov Arnold networks', DOI: '10.1000/cvkan', abstractNote: ABSTRACT }),
  record('P2', { itemType: 'journalArticle', title: 'Complex valued Kolmogorov Arnold networks', DOI: '10.1000/cvkan-published', abstractNote: ABSTRACT }),
  record('P3', { itemType: 'computerProgram', title: 'Complex valued Kolmogorov Arnold networks, reference implementation', abstractNote: ABSTRACT })
];

const mergeActions = (plan) => (plan.actions || [])
  .filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));

const refKeys = (action) => (action.itemRefs || []).map((ref) => ref.key).sort();

// The fixtures are instruments: if the scan stops forming the nested pair, every assertion below
// passes while measuring nothing.
test('CONTROL: the versions form a nested pair of groups, both mergeable', () => {
  const groups = findDuplicateCandidateGroups(NESTED_VERSIONS());
  const shapes = groups.map((group) => group.map((item) => item.key).sort().join(','));

  assert.deepEqual(shapes.sort(), ['V1,V2', 'V1,V2,V3'], 'the nesting is the defect; without it this file tests nothing');
  for (const group of groups) {
    assert.equal(classifyDuplicateGroup(group).mergeable, true, 'both groups must be mergeable, or the scope is different');
  }
});

test('CONTROL: the protected cohort is a mergeable pair inside a group that is not', () => {
  const groups = findDuplicateCandidateGroups(PAIR_INSIDE_A_REPORT());
  const byShape = new Map(groups.map((group) => [group.map((item) => item.key).sort().join(','), classifyDuplicateGroup(group)]));

  assert.equal(byShape.get('P1,P2')?.mergeable, true);
  assert.equal(byShape.get('P1,P2,P3')?.mergeable, false);
});

test('the preview offers one merge over the nested records, not two', async () => {
  const plan = await createHealthScan({ items: NESTED_VERSIONS() });

  assert.deepEqual(
    mergeActions(plan).map(refKeys),
    [['V1', 'V2', 'V3']],
    'the subset offer is redundant: the superset merge already carries both of its records'
  );
});

test('no record is covered by two merge offers at once', async () => {
  const plan = await createHealthScan({ items: NESTED_VERSIONS() });

  const seen = new Map();
  for (const action of mergeActions(plan)) {
    for (const key of refKeys(action)) {
      seen.set(key, (seen.get(key) || 0) + 1);
    }
  }
  const twice = [...seen].filter(([, count]) => count > 1).map(([key]) => key);
  assert.deepEqual(twice, [], 'a record in two merge offers means one of them must fail when both are accepted');
});

test('a mergeable pair inside a group that is NOT mergeable keeps its offer', async () => {
  const plan = await createHealthScan({ items: PAIR_INSIDE_A_REPORT() });

  assert.deepEqual(
    mergeActions(plan).map(refKeys),
    [['P1', 'P2']],
    'collapsing this one would delete a real merge, which is why the rule asks that both be mergeable'
  );
});

test('a group that is nobody’s subset is untouched', async () => {
  const pair = [
    record('S1', { title: 'Spatial transcriptomics of the developing cortex', DOI: '10.1000/spatial' }),
    record('S2', { title: 'Spatial transcriptomics of the developing cortex', DOI: '10.1000/spatial' })
  ];

  const plan = await createHealthScan({ items: pair });

  assert.deepEqual(mergeActions(plan).map(refKeys), [['S1', 'S2']]);
});
