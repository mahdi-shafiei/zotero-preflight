const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// The action cap was one budget for the whole plan, first come first served, and the scan runs its
// metadata rules first. Measured on the maintainer's library copy (184,802 records, 2026-11-11,
// rules as of 60be093): at the shipped caps a whole-library scan returned 5,000 actions, every one
// of them `metadata` -- first row and last row alike "Report missing DOI" -- with 0 merge offers and
// 207 applicable actions in the whole visible plan. Metadata's own 38,066 actions overflowed the cap
// before addDuplicateIssues pushed anything, so every duplicate rule in the product was unreachable
// from Scan Library, and raising the cap in Settings changed nothing.
//
// The cap is per rule now. A rule is a category plus a label; each keeps up to `maxActions`
// actions and up to `maxIssues` of the findings that explain them, and counts the rest. Every
// rule's total and shown count travel in the summary, so the preview can say "showing 5,000 of
// 14,286" rather than hiding what it left out.

const record = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'journalArticle',
  deleted: false,
  title: `A distinct paper about subject ${key}`,
  url: '',
  DOI: '',
  date: '2024',
  year: '2024',
  abstractNote: '',
  extra: '',
  creators: [{ lastName: `Author${key}`, firstName: 'A', creatorType: 'author' }],
  tags: [],
  collections: ['C1'],
  attachments: [{ key: `${key}PDF`, libraryID: 1, contentType: 'application/pdf', path: `${key}.pdf` }],
  ...fields
});

// Many records with nothing but a missing DOI: one report-only metadata row each.
const noisy = (count) => Array.from({ length: count }, (_, index) => record(`N${index}`, {}));

// Two records of one article, which the classifier accepts as a merge (the control pair of
// tests/health.duplicate-classification.test.js), and a DOI that only needs normalizing.
const mergeablePair = () => [
  record('M1', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp', creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }] }),
  record('M2', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp', creators: [{ lastName: 'Rosen', firstName: 'Yanay', creatorType: 'author' }] })
];
const normalizable = () => [record('D1', { DOI: 'https://doi.org/10.1000/ABC' })];

const library = () => [...noisy(40), ...normalizable(), ...mergeablePair()];

const isReportOnly = (action) => (action.changes || []).length > 0
  && action.changes.every((change) => change.kind === 'reportOnly');
const ruleOf = (action) => `${action.category} / ${action.label}`;
const merges = (plan) => plan.actions.filter((action) => action.changes.some((change) => change.kind === 'mergeDuplicateItems'));

test('CONTROL: uncapped, the fixture puts more report-only metadata rows ahead of the merge than the cap holds', async () => {
  const plan = await createHealthScan({ items: library(), options: { maxActions: 1e9, maxIssues: 1e9 } });
  const firstMerge = plan.actions.findIndex((action) => merges({ actions: [action] }).length);
  assert.ok(firstMerge > 12, `a whole-plan cap of 12 must fill before the merge arrives; it is action ${firstMerge}`);
  assert.equal(merges(plan).length, 1, 'the pair must form one merge offer, or the fixture is stale');
  assert.equal(plan.truncated, undefined);
});

test('a capped scan keeps the merge offer a later rule produced', async () => {
  const plan = await createHealthScan({ items: library(), options: { maxActions: 12, maxIssues: 12 } });

  assert.equal(merges(plan).length, 1);
  assert.equal(plan.truncated, true);
});

test('each rule lists up to the cap, and no rule is crowded out by another', async () => {
  const uncapped = await createHealthScan({ items: library(), options: { maxActions: 1e9, maxIssues: 1e9 } });
  const plan = await createHealthScan({ items: library(), options: { maxActions: 12, maxIssues: 1e9 } });

  const totals = new Map();
  for (const action of uncapped.actions) totals.set(ruleOf(action), (totals.get(ruleOf(action)) || 0) + 1);
  assert.ok([...totals.values()].some((total) => total > 12), 'the fixture needs a rule over the cap');
  assert.ok([...totals.values()].some((total) => total <= 12), 'and a rule under it');

  for (const [rule, total] of totals) {
    const shown = plan.actions.filter((action) => ruleOf(action) === rule).length;
    assert.equal(shown, Math.min(total, 12), `${rule}: ${shown} shown of ${total}`);
  }
});

test('the summary names every rule with its total and how many rows are shown', async () => {
  const plan = await createHealthScan({ items: library(), options: { maxActions: 12, maxIssues: 1e9 } });
  const uncapped = await createHealthScan({ items: library(), options: { maxActions: 1e9, maxIssues: 1e9 } });
  const rules = plan.summary.byRule;

  const expected = new Map();
  for (const action of uncapped.actions) expected.set(ruleOf(action), (expected.get(ruleOf(action)) || 0) + 1);
  assert.deepEqual(new Map(rules.map((rule) => [rule.rule, rule.total])), expected);

  for (const rule of rules) {
    const shown = plan.actions.filter((action) => ruleOf(action) === rule.rule).length;
    assert.equal(rule.shown, shown, `${rule.rule}: shown`);
    assert.equal(rule.reportOnly, plan.actions.filter((action) => ruleOf(action) === rule.rule).every(isReportOnly));
  }
  assert.equal(rules.reduce((sum, rule) => sum + rule.total, 0), plan.summary.totalActions);
});

test('every issue kept describes an action kept, and the issue cap holds per rule', async () => {
  const plan = await createHealthScan({ items: library(), options: { maxActions: 12, maxIssues: 3 } });
  const ruleOfID = new Map(plan.actions.map((action) => [action.id, ruleOf(action)]));

  const perRule = new Map();
  for (const issue of plan.issues) {
    const owner = (issue.actionIDs || []).map((id) => ruleOfID.get(id)).find(Boolean);
    assert.ok(owner, `issue ${issue.id} describes no kept action`);
    perRule.set(owner, (perRule.get(owner) || 0) + 1);
  }
  for (const [rule, count] of perRule) assert.ok(count <= 3, `${rule} kept ${count} findings`);

  const merge = merges(plan)[0];
  assert.ok(plan.issues.some((issue) => issue.actionIDs.includes(merge.id)), 'the merge keeps the finding that explains it');
});

test('CONTROL: under the cap the plan is exactly what it was, in the same order', async () => {
  const uncapped = await createHealthScan({ items: library(), options: { maxActions: 1e9, maxIssues: 1e9 } });
  const plan = await createHealthScan({ items: library() });

  assert.deepEqual(plan.actions.map((action) => action.id), uncapped.actions.map((action) => action.id));
  assert.deepEqual(plan.issues.map((issue) => issue.id), uncapped.issues.map((issue) => issue.id));
  assert.equal(plan.truncated, undefined);
});
