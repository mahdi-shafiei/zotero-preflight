const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createHealthScan,
  createRepairPlan,
  mergeOffersInsideAnother,
  validateRepairPlan
} = require('../plugin/core/health');

// Paths in the scan and the plan boundary that no other test reached. Each states what the code is
// documented to do, so a refactor that changed one would fail here rather than pass unseen.

const findingTitles = (plan, category) => plan.issues.filter((issue) => issue.category === category).map((issue) => issue.title);

test('a live item that says it is not a regular item is not judged as a record', async () => {
  const notRegular = { key: 'NOTE1', libraryID: 1, itemType: 'journalArticle', isRegularItem: () => false };
  const notTopLevel = { key: 'CHILD1', libraryID: 1, itemType: 'journalArticle', isTopLevelItem: () => false };

  for (const item of [notRegular, notTopLevel]) {
    const plan = await createHealthScan({ items: [item] });
    assert.deepEqual(findingTitles(plan, 'metadata'), [], item.key);
  }
});

test('CONTROL: the same record answering that it is regular and top-level is judged', async () => {
  const item = { key: 'REG1', libraryID: 1, itemType: 'journalArticle', isRegularItem: () => true, isTopLevelItem: () => true };
  const plan = await createHealthScan({ items: [item] });
  assert.ok(findingTitles(plan, 'metadata').includes('Missing title'));
});

test('a supplementary record whose DOI names no parent is reported without one', async () => {
  const item = { key: 'SUPP1', libraryID: 1, itemType: 'journalArticle', title: 'Supplementary material for a study', date: '2020' };
  const plan = await createHealthScan({ items: [item] });
  const action = plan.actions.find((candidate) => candidate.id === 'metadata-supplementary-record-1:SUPP1');
  const issue = plan.issues.find((candidate) => candidate.id === 'issue-metadata-supplementary-record-1:SUPP1');

  assert.equal(action.changes[0].reason, 'supplementary record; excluded from duplicate merging');
  assert.deepEqual(issue.evidence, { DOI: '' });
  assert.ok(!('parentDOI' in issue.evidence));
});

test('the plan boundary names what is missing from a malformed plan', () => {
  assert.throws(() => validateRepairPlan(null), /repair plan is required/);
  assert.throws(() => validateRepairPlan('plan'), /repair plan is required/);
  assert.throws(() => validateRepairPlan({ scope: {} }), /repair plan requires scope\.kind/);
  assert.throws(
    () => validateRepairPlan({ scope: { kind: 'selection' }, actions: [{ itemRefs: [], changes: [] }] }),
    /repair action requires id/
  );
});

test('CONTROL: a plan built without a scope gets the selection scope', () => {
  const plan = createRepairPlan({ id: 'p' });
  assert.deepEqual(plan.scope, { kind: 'selection', libraryID: null, itemCount: 0 });
});

const ref = (key) => ({ key, libraryID: 1 });

test('an offer is collapsed only when a larger mergeable offer holds every one of its records', () => {
  assert.deepEqual([...mergeOffersInsideAnother([[ref('A'), ref('B')], [ref('A'), ref('B'), ref('C')]], [true, true])], [0]);
});

test('CONTROL: two offers that overlap without either holding the other both stand', () => {
  assert.deepEqual([...mergeOffersInsideAnother([[ref('A'), ref('B')], [ref('B'), ref('C'), ref('D')]], [true, true])], []);
  assert.deepEqual([...mergeOffersInsideAnother([[ref('B'), ref('A')], [ref('A'), ref('C'), ref('D')]], [true, true])], []);
});

test('CONTROL: an offer inside one that is not mergeable is not collapsed', () => {
  assert.deepEqual([...mergeOffersInsideAnother([[ref('A'), ref('B')], [ref('A'), ref('B'), ref('C')]], [true, false])], []);
  assert.deepEqual([...mergeOffersInsideAnother([[], [ref('A')]], [true, true])], []);
});
