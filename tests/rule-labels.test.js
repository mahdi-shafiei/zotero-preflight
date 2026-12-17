const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, recordName } = require('../plugin/core/health');
const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
const { ITEM_TYPE_SCHEMA } = require('./helpers/item-type-schema');

// A rule is a category plus a label (commit 22f11f2): the preview groups rows by it, the scan caps
// by it (core/health.js makeCollector) and the progress window draws one bar per rule. So a label
// names a RULE, and a row names its record. Two labels broke that:
//
//   * the type correction interpolated itemLabel(), an object, and read
//     "Correct the item type of [object Object]" -- one rule only because every one stringified
//     alike, and the `|| key` fallback behind it could never run;
//   * the OpenAlex update put the item key in its label, so every record was a rule of its own,
//     with its own header in the preview and its own bar in the progress window.
//
// And the type correction's "Why" named each record by database key, which user-facing text must
// not do: a key is not a record a person can recognise.

const TITLE_A = 'Are Transformers Effective for Time Series Forecasting?';
const TITLE_B = 'Attention Is All You Need';

// Live-shaped, because Reconcile Duplicates runs on pane.getSelectedItems() and a plain snapshot
// forms no group (tests/duplicates.classified-plan.test.js says why).
function liveItem(key, itemType, fields) {
  const values = { date: '2022', year: '2022', url: '', extra: '', abstractNote: '', ...fields };
  return {
    key,
    libraryID: 1,
    id: key.charCodeAt(0) * 100 + key.charCodeAt(1),
    itemType,
    attachments: [],
    tags: [],
    getField: (field) => values[field] ?? '',
    getCreators: () => [{ lastName: 'Zeng', firstName: 'Ailing', creatorType: 'author' }],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
}

// Two wrongType groups: in each, a preprint DOI on a conferencePaper record.
const WRONG_TYPE_ITEMS = [
  liveItem('AAAAAAAA', 'preprint', { title: TITLE_A, DOI: '10.48550/arXiv.2205.13504' }),
  liveItem('BBBBBBBB', 'conferencePaper', { title: TITLE_A, DOI: '10.48550/arXiv.2205.13504' }),
  liveItem('CCCCCCCC', 'preprint', { title: TITLE_B, date: '2017', year: '2017', DOI: '10.48550/arXiv.1706.03762' }),
  liveItem('DDDDDDDD', 'conferencePaper', { title: TITLE_B, date: '2017', year: '2017', DOI: '10.48550/arXiv.1706.03762' })
];

const duplicatePlan = () => createDuplicateRepairPlan(WRONG_TYPE_ITEMS, {
  scope: { kind: 'selection', libraryID: 1 },
  itemTypeSchema: ITEM_TYPE_SCHEMA
});

const typeCorrections = (plan) => plan.actions.filter((action) => action.changes.some((change) => change.kind === 'setItemType'));

function openAlexRecord(key, title) {
  return {
    key,
    libraryID: 1,
    itemType: 'journalArticle',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => ({ title, date: '2012' })[field] || '',
    getCreators: () => []
  };
}

const OPENALEX_RECORDS = [
  openAlexRecord('EEEEEEEE', 'Hydrogen exchange rates in algae'),
  openAlexRecord('FFFFFFFF', 'Carbon fixation in diatoms')
];

// Each lookup answers with the record's own title, so both are offered an abstract to fill.
function openAlexPlan() {
  const answers = OPENALEX_RECORDS.map((record) => ({
    matchSource: 'title', title: record.getField('title'), DOI: `10.1000/${record.key.toLowerCase()}`, abstractNote: 'An abstract.'
  }));
  let next = 0;
  return createOpenAlexUpdateRepairPlan(OPENALEX_RECORDS, {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => answers[next++]
  });
}

// Snapshots in the shape the library scan hydrates, two records that trip many of its rules.
function snapshot(key, title, DOI) {
  return {
    key,
    id: key.charCodeAt(0),
    libraryID: 1,
    deleted: false,
    itemType: 'journalArticle',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => ({ title, date: '2019-03-01', DOI }[field] || ''),
    getTags: () => [{ tag: 'Inbox' }, { tag: 'inbox' }],
    getCollections: () => []
  };
}

const HEALTH_RECORDS = [
  snapshot('GGGGGGGG', 'Protein folding with deep networks', 'https://doi.org/10.1038/S41586-019-1923-7'),
  snapshot('HHHHHHHH', 'Single-cell atlas of the mouse brain', '')
];

const healthPlan = () => createHealthScan({ items: HEALTH_RECORDS, scope: { kind: 'selection', libraryID: 1 } });

const rulesOf = (plan) => createRepairPlanDialogModel(plan).sections
  .flatMap((section) => section.rules.map((rule) => ({ section: section.id, label: rule.label, rows: rule.actions.length })));

// ------------------------------------------------------------------ the two labels

test('every type correction is one rule, "Correct the item type", whichever record it is about', async () => {
  const corrections = typeCorrections(await duplicatePlan());
  assert.equal(corrections.length, 2, 'one correction per group');
  assert.deepEqual(corrections.map((action) => action.label), ['Correct the item type', 'Correct the item type']);
  const rules = rulesOf(await duplicatePlan()).filter((rule) => rule.section === 'apply');
  assert.deepEqual(rules, [{ section: 'apply', label: 'Correct the item type', rows: 2 }]);
});

test('every OpenAlex update is one rule, "Update metadata from OpenAlex", whichever record it is about', async () => {
  const plan = await openAlexPlan();
  assert.equal(plan.actions.length, 2, 'one update per record');
  assert.deepEqual(plan.actions.map((action) => action.label), ['Update metadata from OpenAlex', 'Update metadata from OpenAlex']);
  assert.deepEqual(rulesOf(plan), [{ section: 'apply', label: 'Update metadata from OpenAlex', rows: 2 }]);
});

// ------------------------------------------------------------------ the class

// The guard over every builder a user's command reaches: no label carries a record's key or title,
// or an object that was stringified. Rows name records; labels name rules.
test('no builder puts a record, or an object, into an action label', async () => {
  const cases = [
    ['duplicates', await duplicatePlan(), WRONG_TYPE_ITEMS.map((item) => [item.key, item.getField('title')])],
    ['OpenAlex', await openAlexPlan(), OPENALEX_RECORDS.map((item) => [item.key, item.getField('title')])],
    ['library scan', await healthPlan(), HEALTH_RECORDS.map((item) => [item.key, item.getField('title')])]
  ];
  for (const [builder, plan, records] of cases) {
    assert.ok(plan.actions.length > 0, `${builder}: the fixture must produce actions, or this proves nothing`);
    for (const action of plan.actions) {
      assert.equal(typeof action.label, 'string', `${builder}: ${action.id} has no string label`);
      assert.equal(action.label.includes('[object '), false, `${builder}: ${action.id} reads "${action.label}"`);
      for (const [key, title] of records) {
        assert.equal(action.label.includes(key), false, `${builder}: ${action.id} names record ${key} in "${action.label}"`);
        assert.equal(action.label.includes(title), false, `${builder}: ${action.id} names "${title}" in its label`);
      }
    }
  }
});

// ------------------------------------------------------------------ the Why

test('the type correction\'s Why names each record by title, year and type, never by key', async () => {
  const plan = await duplicatePlan();
  const details = plan.issues.filter((issue) => issue.evidence?.duplicateClass === 'wrongType').map((issue) => issue.detail);
  assert.equal(details.length, 2, JSON.stringify(plan.issues.map((issue) => issue.title)));
  assert.ok(details.some((detail) => detail.includes(`"${TITLE_A}" (2022): conferencePaper -> preprint`)), JSON.stringify(details));
  assert.ok(details.some((detail) => detail.includes(`"${TITLE_B}" (2017): conferencePaper -> preprint`)), JSON.stringify(details));
  for (const key of WRONG_TYPE_ITEMS.map((item) => item.key)) {
    assert.equal(details.some((detail) => detail.includes(key)), false, `a Why names ${key}: ${JSON.stringify(details)}`);
  }
});

// ------------------------------------------------------------------ the one formatter

test('recordName quotes the title and adds the year, and falls back when there is no title', () => {
  assert.equal(recordName({ title: TITLE_B, year: '2017' }, '1:CCCCCCCC'), `"${TITLE_B}" (2017)`);
  assert.equal(recordName({ title: TITLE_B, year: '' }, '1:CCCCCCCC'), `"${TITLE_B}"`);
  assert.equal(recordName({ title: '', year: '2017' }, '1:CCCCCCCC'), '1:CCCCCCCC');
  assert.equal(recordName(undefined, '1:CCCCCCCC'), '1:CCCCCCCC');
});
