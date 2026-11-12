const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, validateRepairPlan, extraLinesWithCitationKey } = require('../plugin/core/health');
const { applyRepairPlan } = require('../plugin/modules/health-runtime');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// A `Citation Key:` line in Extra is superseded once the native citationKey field holds a key:
// Zotero reads the field and never removes the line (Zotero.Utilities.Internal.extractExtraFields
// skips a field that already has a value). Two kinds of record carry such a line:
//
//   - the line repeats the field's key: redundant residue, 55 of the 109 records on the
//     maintainer's library copy that hold both;
//   - the line holds a malformed key the plugin is replacing: once the field takes the new key,
//     the old line would survive as a second, different key and be reported as a conflict.
//
// A line whose key differs from a well-formed field key is neither: which key the user's
// manuscripts cite is theirs to say, and that record stays report-only.
//
// The removal names its lines rather than writing a whole new Extra value, so the preview shows
// exactly what goes and the write is made against Extra as it is at apply time.

const ref = (key) => ({ key, libraryID: 1 });

const record = (key, fields = {}) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'journalArticle',
  deleted: false,
  title: `A distinct paper about subject ${key}`,
  date: '2024',
  DOI: `10.1/${key.toLowerCase()}`,
  publicationTitle: 'Journal',
  creators: [{ lastName: 'Smith', creatorType: 'author' }],
  extra: '',
  citationKey: '',
  tags: [],
  collections: [1],
  ...fields
});

async function scan(items) {
  return createHealthScan({ items, scope: { kind: 'selection', libraryID: 1 } });
}

const citationActions = (plan) => plan.actions.filter((action) => action.category === 'citationKeys');
const removals = (plan) => citationActions(plan)
  .flatMap((action) => action.changes)
  .filter((change) => change.kind === 'removeExtraLines');

// A live item as the runtime sees one: fields read and written through getField/setField.
function liveItem(snapshot, calls) {
  const fields = { ...snapshot };
  return {
    key: snapshot.key,
    libraryID: 1,
    fields,
    getField(field) { return fields[field] || ''; },
    setField(field, value) { calls.push(['setField', snapshot.key, field, value]); fields[field] = value; },
    save: async function save() { calls.push(['save', snapshot.key]); }
  };
}

async function applyAll(plan, items, calls = []) {
  const live = new Map(items.map((item) => [item.key, liveItem(item, calls)]));
  const selected = citationActions(plan)
    .filter((action) => !action.changes.every((change) => change.kind === 'reportOnly'))
    .map((action) => action.id);
  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: selected,
    runtime: {
      getItemByRef: (itemRef) => live.get(itemRef.key) || null,
      resolveField: (_item, field) => field,
      runTx: async (fn) => fn()
    }
  });
  return { summary, live, calls };
}

// ------------------------------------------------------------------ which lines are superseded

test('extraLinesWithCitationKey finds the lines holding a key, exactly as written', () => {
  const extra = 'PMID: 1\ncitation key:  smith2024\nCitation Key: smith2024\nCitation Key: jones2024';
  assert.deepEqual(extraLinesWithCitationKey(extra, 'smith2024'), ['citation key:  smith2024', 'Citation Key: smith2024']);
  assert.deepEqual(extraLinesWithCitationKey(extra, 'jones2024'), ['Citation Key: jones2024']);
});

test('CONTROL: extraLinesWithCitationKey finds nothing for a key Extra does not hold', () => {
  assert.deepEqual(extraLinesWithCitationKey('PMID: 1\nCitation Key: smith2024', 'Smith2024'), []);
  assert.deepEqual(extraLinesWithCitationKey('', 'smith2024'), []);
  assert.deepEqual(extraLinesWithCitationKey('Note: Citation Key: smith2024', 'smith2024'), [],
    'a key quoted inside another line is not a Citation Key line');
});

// ------------------------------------------------------------------ the redundant line

test('a line repeating the field key is offered for removal, and only that line', async () => {
  const plan = await scan([
    record('A', { citationKey: 'smith2024', extra: 'PMID: 1\nCitation Key: smith2024\ntex.note: kept' })
  ]);
  const [action] = citationActions(plan).filter((entry) => entry.changes.some((change) => change.kind === 'removeExtraLines'));
  assert.ok(action, 'the redundant line must be offered for removal');
  assert.equal(action.label, 'Remove redundant Citation Key line');
  assert.equal(action.risk, 'safe');
  assert.deepEqual(action.changes, [{ kind: 'removeExtraLines', itemRef: ref('A'), lines: ['Citation Key: smith2024'] }]);
  const issue = plan.issues.find((entry) => entry.actionIDs.includes(action.id));
  assert.equal(issue.title, 'Redundant citation key line');
  assert.equal(issue.severity, 'info');
  assert.deepEqual(issue.evidence, { citationKey: 'smith2024' });
});

test('every line repeating the field key is removed, while a line with a different key stays', async () => {
  const plan = await scan([
    record('A', { citationKey: 'smith2024', extra: 'Citation Key: smith2024\ncitation key: smith2024\nCitation Key: jones2024' })
  ]);
  assert.deepEqual(removals(plan).map((change) => change.lines), [['Citation Key: smith2024', 'citation key: smith2024']]);
});

test('CONTROL: a field key with no Extra line, and an Extra-only key, are offered no removal', async () => {
  const plan = await scan([
    record('A', { citationKey: 'smith2024' }),
    record('B', { extra: 'Citation Key: jones2024' })
  ]);
  assert.deepEqual(removals(plan), [], 'an Extra-only key is the record\'s only key, so it is not superseded');
});

test('a conflicting line is not removed: which key is right is the user\'s call', async () => {
  const plan = await scan([
    record('A', { citationKey: 'smith2024a', extra: 'Citation Key: smith2024' })
  ]);
  assert.deepEqual(removals(plan), []);
  const writes = citationActions(plan).flatMap((action) => action.changes).filter((change) => change.kind !== 'reportOnly');
  assert.deepEqual(writes, []);
});

// ------------------------------------------------------------------ the replaced malformed key

test('replacing a malformed Extra-only key also removes the line that held it', async () => {
  const plan = await scan([record('A', { extra: 'PMID: 1\nCitation Key: bad key!' })]);
  const action = citationActions(plan).find((entry) => entry.label === 'Add replacement citation key');
  assert.ok(action);
  assert.equal(action.changes.length, 2);
  const [write, removal] = action.changes;
  assert.equal(write.kind, 'setFields');
  assert.equal(write.overwrite, false);
  assert.match(write.fields.citationKey, /^[A-Za-z0-9:_-]+$/);
  assert.deepEqual(removal, { kind: 'removeExtraLines', itemRef: ref('A'), lines: ['Citation Key: bad key!'] });
});

test('replacing a malformed field key also removes an Extra line repeating it, in the same action', async () => {
  const plan = await scan([record('A', { citationKey: 'bad key!', extra: 'Citation Key: bad key!' })]);
  const action = citationActions(plan).find((entry) => entry.label === 'Add replacement citation key');
  assert.deepEqual(action.changes.map((change) => change.kind), ['setFields', 'removeExtraLines']);
  assert.equal(action.changes[0].overwrite, true);
  assert.equal(citationActions(plan).filter((entry) => entry.label === 'Remove redundant Citation Key line').length, 0,
    'a second action on the same line would fail once the first had removed it');
});

test('CONTROL: a malformed field key beside a different Extra key leaves the Extra line alone', async () => {
  const plan = await scan([record('A', { citationKey: 'bad key!', extra: 'Citation Key: smith2024' })]);
  assert.deepEqual(removals(plan), []);
});

// ------------------------------------------------------------------ applying it

test('applying the removals leaves one key per record and every other Extra line as it was', async () => {
  const items = [
    record('A', { citationKey: 'smith2024', extra: 'PMID: 1\nCitation Key: smith2024\ntex.note: kept' }),
    record('B', { extra: 'Citation Key: bad key!\nPMCID: PMC1' })
  ];
  const plan = await scan(items);
  validateRepairPlan(plan);
  const { summary, live } = await applyAll(plan, items);
  assert.equal(summary.failed, 0);
  assert.equal(live.get('A').fields.extra, 'PMID: 1\ntex.note: kept');
  assert.equal(live.get('A').fields.citationKey, 'smith2024');
  assert.equal(live.get('B').fields.extra, 'PMCID: PMC1');
  assert.match(live.get('B').fields.citationKey, /^[A-Za-z0-9:_-]+$/);

  const rescanned = await scan([...live.values()].map((item) => ({ ...record(item.key), ...item.fields })));
  const writes = citationActions(rescanned).flatMap((action) => action.changes).filter((change) => change.kind !== 'reportOnly');
  assert.deepEqual(writes, [], 'a second scan must find nothing left to write');
  assert.equal(rescanned.issues.filter((issue) => issue.category === 'citationKeys').length, 0);
});

test('the removal is made against Extra as it is when applied, keeping a later edit', async () => {
  const items = [record('A', { citationKey: 'smith2024', extra: 'Citation Key: smith2024' })];
  const plan = await scan(items);
  const calls = [];
  const live = liveItem(items[0], calls);
  live.fields.extra = 'Citation Key: smith2024\nAdded after the scan';
  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: removalActionIDs(plan),
    runtime: { getItemByRef: () => live, resolveField: (_item, field) => field, runTx: async (fn) => fn() }
  });
  assert.equal(summary.applied, 1);
  assert.equal(live.fields.extra, 'Added after the scan');
});

test('a line gone by the time of applying fails the action rather than reporting a write', async () => {
  const items = [record('A', { citationKey: 'smith2024', extra: 'Citation Key: smith2024' })];
  const plan = await scan(items);
  const calls = [];
  const live = liveItem(items[0], calls);
  live.fields.extra = 'Edited away';
  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: removalActionIDs(plan),
    runtime: { getItemByRef: () => live, resolveField: (_item, field) => field, runTx: async (fn) => fn() }
  });
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /Citation Key: smith2024/);
  assert.equal(live.fields.extra, 'Edited away');
  assert.deepEqual(calls.filter(([kind]) => kind === 'setField'), []);
});

test('a carriage return before the newline does not hide a line, and is kept on the lines that stay', async () => {
  const items = [record('A', { citationKey: 'smith2024', extra: 'PMID: 1\r\nCitation Key: smith2024\r\nPMCID: PMC1' })];
  const plan = await scan(items);
  assert.deepEqual(removals(plan).map((change) => change.lines), [['Citation Key: smith2024']]);
  const { live } = await applyAll(plan, items);
  assert.equal(live.get('A').fields.extra, 'PMID: 1\r\nPMCID: PMC1');
});

function removalActionIDs(plan) {
  return citationActions(plan)
    .filter((action) => action.changes.some((change) => change.kind === 'removeExtraLines'))
    .map((action) => action.id);
}

// ------------------------------------------------------------------ a malformed line beside a field key
//
// 0.2.0's "Add replacement citation key" filled the field for a malformed key held only in Extra
// and left the line, so those records read as two conflicting keys. A key outside the alphabet the
// plugin writes is one it has already judged unfit and replaced, so beside a well-formed field key
// the line is superseded, not a rival. On the maintainer's library copy no record is in this state
// today; two hold a malformed key only in Extra and would be after the 0.2.0 replacement, and their
// shapes are the two below.

const MEASURED_MALFORMED = ['corless2025-03-31t13:30:00+01:00AITakesStep', 'doi:10.1137/1.9781611973488.ch17'];

test('a malformed Extra key beside a well-formed field key is offered for removal', async () => {
  for (const malformed of MEASURED_MALFORMED) {
    const plan = await scan([record('A', { citationKey: 'corless2025', extra: `Citation Key: ${malformed}\nPMID: 1` })]);
    const action = citationActions(plan).find((entry) => entry.label === 'Remove malformed Citation Key line');
    assert.ok(action, `the line holding ${malformed} must be offered for removal`);
    assert.equal(action.risk, 'safe');
    assert.deepEqual(action.changes, [{ kind: 'removeExtraLines', itemRef: ref('A'), lines: [`Citation Key: ${malformed}`] }]);
    const issue = plan.issues.find((entry) => entry.actionIDs.includes(action.id));
    assert.equal(issue.title, 'Superseded malformed citation key line');
    assert.deepEqual(issue.evidence, { citationKey: 'corless2025', malformedKeys: [malformed] });
  }
});

test('a malformed Extra key beside a well-formed field key is not reported as a conflict', async () => {
  const plan = await scan([record('A', { citationKey: 'corless2025', extra: `Citation Key: ${MEASURED_MALFORMED[0]}` })]);
  assert.deepEqual(plan.issues.filter((issue) => /conflicting/i.test(issue.title)), []);
});

test('CONTROL: two well-formed keys still conflict and are offered no removal', async () => {
  const plan = await scan([record('A', { citationKey: 'smith2024a', extra: 'Citation Key: smith2024' })]);
  assert.equal(plan.issues.filter((issue) => /conflicting/i.test(issue.title)).length, 1);
  assert.deepEqual(removals(plan), []);
});

test('CONTROL: a malformed field key is left to its replacement, not offered this removal', async () => {
  const plan = await scan([record('A', { citationKey: 'bad key!', extra: 'Citation Key: other key!' })]);
  assert.equal(citationActions(plan).filter((entry) => entry.label === 'Remove malformed Citation Key line').length, 0);
});

test('every malformed line goes, and a redundant line beside them is offered by its own action', async () => {
  const items = [record('A', {
    citationKey: 'smith2024',
    extra: 'Citation Key: bad key!\nCitation Key: smith2024\nCitation Key: other key!\nPMID: 1'
  })];
  const plan = await scan(items);
  const byLabel = new Map(citationActions(plan).map((action) => [action.label, action]));
  assert.deepEqual(byLabel.get('Remove malformed Citation Key line').changes[0].lines,
    ['Citation Key: bad key!', 'Citation Key: other key!']);
  assert.deepEqual(byLabel.get('Remove redundant Citation Key line').changes[0].lines, ['Citation Key: smith2024']);
  const { summary, live } = await applyAll(plan, items);
  assert.equal(summary.failed, 0, 'two removals from one Extra must both apply, each against the live value');
  assert.equal(live.get('A').fields.extra, 'PMID: 1');
});

test('a record 0.2.0 rewrote is cleaned up by one scan and quiet on the next', async () => {
  // 0.2.0's replacement: the new key in the field, the malformed line left in Extra.
  const items = [record('A', { citationKey: 'corless2025AITakesStep', extra: `Citation Key: ${MEASURED_MALFORMED[0]}\nPMID: 1` })];
  const plan = await scan(items);
  const { summary, live } = await applyAll(plan, items);
  assert.equal(summary.failed, 0);
  assert.equal(live.get('A').fields.extra, 'PMID: 1');
  assert.equal(live.get('A').fields.citationKey, 'corless2025AITakesStep');
  const rescanned = await scan([...live.values()].map((item) => ({ ...record(item.key), ...item.fields })));
  assert.deepEqual(rescanned.issues.filter((issue) => issue.category === 'citationKeys'), []);
});

// ------------------------------------------------------------------ the plan boundary and preview

test('the plan boundary refuses a removal that names no lines', () => {
  const plan = {
    scope: { kind: 'selection' },
    actions: [{ id: 'x', itemRefs: [ref('A')], changes: [{ kind: 'removeExtraLines', itemRef: ref('A'), lines: [] }] }]
  };
  assert.throws(() => validateRepairPlan(plan), /removeExtraLines requires lines/);
  plan.actions[0].changes[0].lines = ['Citation Key: x', 3];
  assert.throws(() => validateRepairPlan(plan), /removeExtraLines requires lines/);
});

test('CONTROL: the plan boundary accepts a removal that names its lines', () => {
  assert.equal(validateRepairPlan({
    scope: { kind: 'selection' },
    actions: [{ id: 'x', itemRefs: [ref('A')], changes: [{ kind: 'removeExtraLines', itemRef: ref('A'), lines: ['Citation Key: x'] }] }]
  }), true);
});

test('the preview names the lines a removal takes out of Extra', () => {
  const model = createRepairPlanDialogModel({
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 0, actionCount: 1, byCategory: {} },
    issues: [],
    actions: [{
      id: 'act-1',
      category: 'citationKeys',
      risk: 'safe',
      label: 'Remove redundant Citation Key line',
      itemRefs: [ref('A')],
      changes: [{ kind: 'removeExtraLines', itemRef: ref('A'), lines: ['Citation Key: smith2024', 'citation key: smith2024'] }]
    }]
  });
  assert.equal(model.groups[0].actions[0].changeSummary,
    'remove "Citation Key: smith2024", "citation key: smith2024" from extra');
});
