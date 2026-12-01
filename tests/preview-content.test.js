const test = require('node:test');
const assert = require('node:assert/strict');

const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
const { itemLabel, planRecordsFromItems, createHealthScan, createRepairPlan } = require('../plugin/core/health');

// The product rule is that nothing is written until a human has seen the preview. The preview
// showed the action's LABEL, the Zotero KEYS of the items, and the change's KIND:
//
//   [review] Merge duplicate records (1:AAAAAAAA, 1:BBBBBBBB) - mergeDuplicateItems
//   [review] Fill DOI from the item (1:AAAAAAAA) - setFields
//
// So for the most destructive thing this plugin does -- moving a record to the trash -- the user
// was told two eight-character keys and the word `mergeDuplicateItems`: not which record survives,
// not what either one is, and for a field write not which field or what value. A preview a human
// cannot read is not a preview, whatever it satisfies structurally.
//
// Almost all of it was already in the plan and thrown away. `plan.issues` carries every finding
// with a title, a detail and an evidence object, and createRepairPlanDialogModel built its groups
// from `plan.actions` alone and returned no issues at all. Each change carries its own payload --
// `fields`, `tags`, `line`, `collectionName`, `reason`, `survivor`/`mergeFrom`.
//
// The one thing genuinely absent was a human handle for a record: `itemRef` is `{key, libraryID}`
// and nothing else, so no title existed anywhere in the plan. Rather than hand the dialog a live
// Zotero -- it is passed one, so that was available -- the plan now carries a `records` map and
// the model stays a pure function of the plan. A plan should be readable on its own.

const item = (key, fields = {}) => ({
  key,
  libraryID: 1,
  itemType: fields.itemType || 'journalArticle',
  getField: (field) => `${({ title: 'Flux shifts in green algae', date: '2026-01-01', ...fields })[field] ?? ''}`
});

const ref = (key) => ({ key, libraryID: 1 });

function modelFor(changes, { records, issues = [], risk = 'review', itemRefs = [ref('A')] } = {}) {
  const plan = {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: issues.length, actionCount: 1, byCategory: {} },
    issues,
    actions: [{ id: 'act-1', category: 'metadata', risk, label: 'An action', itemRefs, changes }],
    records
  };
  return createRepairPlanDialogModel(plan).groups[0].actions[0];
}

const summaryFor = (changes, options) => modelFor(changes, options).changeSummary;

// ------------------------------------------------------------------ a record's human handle

test('itemLabel reads the fields that identify a record to a person', () => {
  assert.deepEqual(itemLabel(item('A')), { title: 'Flux shifts in green algae', year: '2026', itemType: 'journalArticle' });
  assert.deepEqual(itemLabel(item('B', { title: '', date: '' })), { title: '', year: '', itemType: 'journalArticle' });
});

test('planRecordsFromItems covers the refs the plan mentions, and only those', () => {
  const items = [item('A'), item('B', { title: 'Another paper' }), item('C', { title: 'Never mentioned' })];
  const plan = createRepairPlan({
    scope: { kind: 'selection', libraryID: 1 },
    actions: [{ id: 'x', changes: [{ kind: 'reportOnly', itemRef: ref('B') }], itemRefs: [ref('A')] }]
  });
  const records = planRecordsFromItems(items, plan);
  assert.deepEqual([...records.keys()].sort(), ['1:A', '1:B'], 'only what the plan names');
  assert.equal(records.get('1:A').title, 'Flux shifts in green algae');
  assert.equal(records.get('1:B').title, 'Another paper');
});

test("planRecordsFromItems reaches an item's attachments, which carry refs of their own", () => {
  const parent = { ...item('A'), attachments: [{ key: 'ATT1', libraryID: 1, title: 'paper.pdf' }] };
  const plan = createRepairPlan({
    scope: { kind: 'selection', libraryID: 1 },
    actions: [{ id: 'x', itemRefs: [ref('ATT1')], changes: [{ kind: 'mergeAttachmentMetadata', keep: ref('ATT1'), trash: [] }] }]
  });
  assert.equal(planRecordsFromItems([parent], plan).get('1:ATT1').title, 'paper.pdf');
});

// ------------------------------------------------------------------ the records, in the preview

test('a record is named by what it is, not by its Zotero key', () => {
  const records = new Map([['1:A', { title: 'Flux shifts in green algae', year: '2026' }]]);
  assert.equal(modelFor([{ kind: 'reportOnly', reason: 'x' }], { records }).refSummary, '"Flux shifts in green algae" (2026)');
});

test('CONTROL: a record with no label falls back to its key rather than showing nothing', () => {
  assert.equal(modelFor([{ kind: 'reportOnly', reason: 'x' }]).refSummary, '1:A');
  const records = new Map([['1:A', { title: '', year: '' }]]);
  assert.equal(modelFor([{ kind: 'reportOnly', reason: 'x' }], { records }).refSummary, '1:A');
});

// ------------------------------------------------------------------ the change, in the preview

test('a field write says which field and what value', () => {
  assert.equal(summaryFor([{ kind: 'setFields', fields: { DOI: '10.1000/a' } }]), 'set DOI to "10.1000/a"');
});

// `overwrite` is the difference between filling a blank and discarding what the user had, and it
// was invisible: both rendered as the word `setFields`.
test('a field write that replaces an existing value says so', () => {
  assert.equal(
    summaryFor([{ kind: 'setFields', fields: { title: 'Better title' }, overwrite: true }]),
    'replace title with "Better title"'
  );
});

test('several fields in one change are all named', () => {
  assert.equal(
    summaryFor([{ kind: 'setFields', fields: { DOI: '10.1000/a', url: 'https://example.org/x' } }]),
    'set DOI to "10.1000/a", set url to "https://example.org/x"'
  );
});

test('a creator write says how many names it writes, and whether it replaces', () => {
  assert.equal(summaryFor([{ kind: 'setCreators', creators: [1, 2, 3], overwrite: true }]), 'replace creators with 3 names');
  assert.equal(summaryFor([{ kind: 'setCreators', creators: [1] }]), 'set 1 creator');
});

// The destructive one. A key told the user nothing about which record they were about to lose.
test('a merge says which record survives and which are trashed', () => {
  const records = new Map([
    ['1:A', { title: 'Deep residual learning', year: '2016' }],
    ['1:B', { title: 'Deep residual learning for image recognition', year: '2015' }]
  ]);
  const summary = summaryFor([{ kind: 'mergeDuplicateItems', survivor: ref('A'), mergeFrom: [ref('B')], updates: {} }], { records });
  // Every merge redirects links and citations to the kept record (Zotero's merge-tracking relation).
  assert.equal(summary, 'keep "Deep residual learning" (2016); trash "Deep residual learning for image recognition" (2015); links and citations to the trashed record lead to the kept one');
});

test('a merge that also writes a field names that write too', () => {
  const records = new Map([['1:A', { title: 'A', year: '2016' }], ['1:B', { title: 'B', year: '2015' }]]);
  const summary = summaryFor(
    [{ kind: 'mergeDuplicateItems', survivor: ref('A'), mergeFrom: [ref('B')], updates: { DOI: '10.1/x' } }],
    { records }
  );
  assert.match(summary, /keep "A" \(2016\); trash "B" \(2015\); set DOI to "10\.1\/x"/);
});

test('an attachment merge says which file is kept and how many go', () => {
  const records = new Map([['1:ATT1', { title: 'paper.pdf' }], ['1:ATT2', { title: 'paper (1).pdf' }]]);
  assert.equal(
    summaryFor([{ kind: 'mergeAttachmentMetadata', keep: ref('ATT1'), trash: [ref('ATT2')] }], { records }),
    'keep attachment "paper.pdf"; trash "paper (1).pdf"'
  );
});

test('a tag change names the tags', () => {
  assert.equal(summaryFor([{ kind: 'addTags', tags: ['algae', 'flux'] }]), 'add tags: "algae", "flux"');
  assert.equal(summaryFor([{ kind: 'removeTags', tags: ['algae'] }]), 'remove tags: "algae"');
});

test('a collection name is shown as written', () => {
  assert.equal(summaryFor([{ kind: 'addToReviewCollection', collectionName: 'Needs Review' }]), 'add to collection "Needs Review", creating it if it does not exist');
});

test('a report carries its reason, which is the whole content of a report', () => {
  assert.equal(summaryFor([{ kind: 'reportOnly', reason: 'supplementary record of 10.1021/x' }]), 'supplementary record of 10.1021/x');
});

test('several changes in one action are all shown', () => {
  assert.equal(
    summaryFor([{ kind: 'removeTags', tags: ['Algae'] }, { kind: 'addTags', tags: ['algae'] }]),
    'remove tags: "Algae"; add tags: "algae"'
  );
});

// A renderer that threw, or printed "undefined", on a kind it did not know would be worse than the
// kind name it replaces. Two of the twelve allowed kinds are emitted by no planner today.
test('CONTROL: an unrecognised kind degrades to its name rather than throwing', () => {
  assert.equal(summaryFor([{ kind: 'trashItems', itemRef: ref('A') }]), 'trashItems');
  assert.equal(summaryFor([{ kind: 'reparentChildren' }]), 'reparentChildren');
  assert.equal(summaryFor([{}]), 'No changes');
  assert.equal(summaryFor([]), 'No changes');
});

// ------------------------------------------------------------------ the finding, in the preview

test("an action carries the findings that explain it, which the model used to drop", () => {
  const issues = [
    {
      id: 'issue-1',
      category: 'metadata',
      severity: 'warning',
      itemRefs: [ref('A')],
      title: 'DOI can be recovered',
      detail: 'The item has no DOI, but one appears in its url.',
      evidence: { field: 'DOI', recovered: '10.1038/s41586-025-08628-5', source: 'url' },
      actionIDs: ['act-1']
    },
    { id: 'issue-2', title: 'Not this action', detail: 'x', evidence: {}, actionIDs: ['other'] }
  ];
  const view = modelFor([{ kind: 'setFields', fields: { DOI: '10.1038/s41586-025-08628-5' } }], { issues });
  assert.equal(view.findings.length, 1, 'only the findings that name this action');
  assert.equal(view.findings[0].title, 'DOI can be recovered');
  assert.equal(view.findings[0].detail, 'The item has no DOI, but one appears in its url.');
  assert.match(view.findings[0].evidenceSummary, /recovered: 10\.1038\/s41586-025-08628-5/);
  assert.match(view.findings[0].evidenceSummary, /source: url/);
});

test('CONTROL: an action with no finding carries an empty list, not undefined', () => {
  assert.deepEqual(modelFor([{ kind: 'reportOnly', reason: 'x' }]).findings, []);
});

// ------------------------------------------------------------------ end to end through the scan

test('a real scan produces a plan whose records cover every ref it mentions', async () => {
  const plan = await createHealthScan({
    items: [
      {
        ...item('AAAAAAAA', { DOI: '', url: 'https://www.nature.com/articles/10.1038/s41586-025-08628-5' }),
        deleted: false,
        isRegularItem: () => true,
        isTopLevelItem: () => true,
        getTags: () => [],
        getCollections: () => []
      }
    ],
    scope: { kind: 'selection', libraryID: 1 }
  });

  const mentioned = new Set();
  for (const action of plan.actions) for (const r of action.itemRefs || []) mentioned.add(`${r.libraryID}:${r.key}`);
  assert.ok(mentioned.size > 0, 'the scan must have found something to preview');
  for (const key of mentioned) {
    assert.ok(plan.records?.get(key), `no label for ${key}, so the preview would show the key`);
  }

  const view = createRepairPlanDialogModel(plan).groups
    .flatMap((group) => group.actions)
    .find((action) => /recover/i.test(action.label) || /DOI/.test(action.changeSummary));
  assert.ok(view, JSON.stringify(createRepairPlanDialogModel(plan).groups));
  assert.match(view.refSummary, /Flux shifts in green algae/);
  assert.match(view.changeSummary, /set DOI to "10\.1038\/s41586-025-08628-5"/);
  assert.ok(view.findings.length > 0, 'the finding that explains it must travel with it');
});

// ------------------------------------------------------------- the standalone merge preview

const { previewMergePlans, mergePreviewLabels } = require('../plugin/modules/duplicates');

// Reconcile Duplicates does not use the repair-plan dialog; it shows this text through
// Services.prompt.confirm. It had the same defect in a shorter form: "Keep 1:AAAAAAAA; move
// 1:BBBBBBBB to trash; updates: DOI" -- the field NAME, and no way to tell the records apart.
test('the merge preview names both records and the values it will write', () => {
  const labels = mergePreviewLabels([
    item('AAAAAAAA', { title: 'Deep residual learning', date: '2016' }),
    item('BBBBBBBB', { title: 'Deep residual learning for image recognition', date: '2015' })
  ]);
  const text = previewMergePlans(
    [{ survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: { DOI: '10.1109/cvpr.2016.90' } }],
    labels
  );
  assert.match(text, /Keep "Deep residual learning" \(2016\)/);
  assert.match(text, /Move to trash: "Deep residual learning for image recognition" \(2015\)/);
  assert.match(text, /Writes: DOI = "10\.1109\/cvpr\.2016\.90"/);
});

test('CONTROL: with no labels the merge preview still works, on keys', () => {
  const text = previewMergePlans([{ survivor: ref('A'), mergeFrom: [ref('B')], updates: {} }]);
  assert.match(text, /Keep 1:A/);
  assert.match(text, /Move to trash: 1:B/);
  assert.match(text, /Writes: \(none\)/);
});

test('CONTROL: an empty plan list still says so', () => {
  assert.equal(previewMergePlans([]), 'No duplicate groups found.');
});
