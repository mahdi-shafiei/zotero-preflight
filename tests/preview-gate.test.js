const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// THE PRODUCT RULE, AND THE ONLY TEST THAT HOLDS IT.
//
// This repository exists because the plugin does not make unsafe automatic writes: "nothing is
// written until a human has seen the preview". The entire mechanism is one line in
// `applyRepairPlan`:
//
//     const selected = selectedActionIDs.map((id) => actions.get(id)).filter(Boolean);
//
// Every write in the product goes through it, and it was held by NOTHING. Measured in an audit: replacing
// that line with `[...actions.values()]` -- apply every action in the plan whatever the user ticked
// -- left all 885 tests passing. An instrumented probe over the whole suite then showed why: of 42
// applyRepairPlan calls, 42 passed `selectedActionIDs.length === plan.actions.length` (39 at 1/1,
// two at 2/2, one at 12/12). Not one exercised partial selection, so the filter was untestable by
// construction and the break could not be noticed.
//
// A later change made partial selection the normal case in the UI -- a dismiss tick and a restore tick per row
// -- so the gap widened exactly as the mechanism started to matter. On the measured library a
// broken filter turns one Apply into 1,164 attempted merges and 1,114 type changes.
//
// Every test below therefore selects a STRICT SUBSET. A test here that selects everything is
// measuring nothing, which is the whole finding.

function makeItem(key, calls, fields = {}) {
  return {
    key,
    libraryID: 1,
    fields: { ...fields },
    tags: [],
    creators: [],
    getField(field) { return this.fields[field] || ''; },
    setField(field, value) { calls.push(['setField', key, field, value]); this.fields[field] = value; },
    setCreators(creators) { calls.push(['setCreators', key, creators]); this.creators = creators; },
    addTag(tag) { calls.push(['addTag', key, tag]); },
    removeTag(tag) { calls.push(['removeTag', key, tag]); },
    save: async function save() { calls.push(['save', key]); },
    saveTx: async () => { throw new Error('saveTx must not be used'); },
    eraseTx: async () => { throw new Error('eraseTx must not be used'); }
  };
}

const writeAction = (id, key, fields) => ({
  id,
  category: 'metadata',
  risk: 'safe',
  label: `Update ${key}`,
  itemRefs: [{ key, libraryID: 1 }],
  changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields }]
});

const reportAction = (id, key) => ({
  id,
  category: 'metadata',
  risk: 'safe',
  label: `Report ${key}`,
  itemRefs: [{ key, libraryID: 1 }],
  changes: [{ kind: 'reportOnly', itemRef: { key, libraryID: 1 }, reason: 'reported' }]
});

const planOf = (actions) => ({
  id: 'scan-1',
  scope: { kind: 'selection', libraryID: 1, itemCount: actions.length },
  summary: { issueCount: actions.length, actionCount: actions.length, byCategory: { metadata: actions.length } },
  issues: [],
  actions
});

function harness(items, calls, staged = []) {
  return {
    getItemByRef: (ref) => items.get(ref.key) || null,
    resolveField: (_item, field) => field,
    runTx: async (fn) => { await fn(); },
    stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
  };
}

// ------------------------------------------------------------------ the gate itself

test('an action in the plan but NOT selected is never applied', async () => {
  const calls = [];
  const items = new Map([['A', makeItem('A', calls)], ['B', makeItem('B', calls)]]);
  const plan = planOf([
    writeAction('keep-A', 'A', { DOI: '10.1000/a' }),
    writeAction('skip-B', 'B', { DOI: '10.1000/b' })
  ]);

  const summary = await applyRepairPlan({ plan, selectedActionIDs: ['keep-A'], runtime: harness(items, calls) });

  // The item the user did not tick must carry no evidence of a write at all -- not a setField, and
  // not a save, because a save commits every dirty field on a Zotero item rather than the planned
  // ones.
  assert.equal(calls.some((c) => c[1] === 'B'), false, `B was written: ${JSON.stringify(calls)}`);
  assert.equal(items.get('B').fields.DOI, undefined, 'the unselected item was modified');
  assert.deepEqual(calls.filter((c) => c[0] === 'setField'), [['setField', 'A', 'DOI', '10.1000/a']]);
  assert.equal(summary.applied, 1);
  assert.deepEqual(summary.results.map((r) => r.actionID), ['keep-A'], 'only the selected action is reported on');
});

test('the undo entry counts only the items actually written', async () => {
  const calls = [];
  const staged = [];
  const items = new Map([['A', makeItem('A', calls)], ['B', makeItem('B', calls)]]);
  const plan = planOf([
    writeAction('keep-A', 'A', { DOI: '10.1000/a' }),
    writeAction('skip-B', 'B', { DOI: '10.1000/b' })
  ]);

  await applyRepairPlan({ plan, selectedActionIDs: ['keep-A'], runtime: harness(items, calls, staged) });

  // The applied action DOES get an undo -- that is right. What the gate guarantees is the COUNT:
  // the undo must describe the one item that was written, never the two the plan proposed. This is
  // a sharper probe than asserting nothing is staged, because a broken filter shows up here as
  // `count: 2` even if every other assertion were somehow satisfied.
  assert.deepEqual(staged, [['paper-reconciler-undo-repair-metadata', { count: 1 }]]);
});

test('selecting nothing writes nothing, whatever the plan proposes', async () => {
  const calls = [];
  const items = new Map([['A', makeItem('A', calls)], ['B', makeItem('B', calls)]]);
  const plan = planOf([
    writeAction('a', 'A', { DOI: '10.1000/a' }),
    writeAction('b', 'B', { DOI: '10.1000/b' })
  ]);

  const summary = await applyRepairPlan({ plan, selectedActionIDs: [], runtime: harness(items, calls) });

  assert.deepEqual(calls, [], 'a write happened with an empty selection');
  assert.equal(summary.applied, 0);
});

test('a report-only action beside a write is not applied just because the write was', async () => {
  const calls = [];
  const items = new Map([['A', makeItem('A', calls)], ['B', makeItem('B', calls)]]);
  const plan = planOf([writeAction('write-A', 'A', { DOI: '10.1000/a' }), reportAction('report-B', 'B')]);

  const summary = await applyRepairPlan({ plan, selectedActionIDs: ['write-A'], runtime: harness(items, calls) });

  assert.deepEqual(summary.results.map((r) => r.actionID), ['write-A']);
  assert.equal(summary.skipped, 0, 'an unselected report-only action is not a skip -- it was never in scope');
});

test('one unselected action among many leaves every other item untouched', async () => {
  const calls = [];
  const keys = ['A', 'B', 'C', 'D', 'E'];
  const items = new Map(keys.map((k) => [k, makeItem(k, calls)]));
  const plan = planOf(keys.map((k) => writeAction(`w-${k}`, k, { DOI: `10.1000/${k.toLowerCase()}` })));

  const summary = await applyRepairPlan({ plan, selectedActionIDs: ['w-B', 'w-D'], runtime: harness(items, calls) });

  assert.deepEqual([...new Set(calls.map((c) => c[1]))].sort(), ['B', 'D']);
  assert.equal(summary.applied, 2);
  for (const k of ['A', 'C', 'E']) assert.equal(items.get(k).fields.DOI, undefined, `${k} was written`);
});

// ------------------------------------------------------------------ controls

// Without this the tests above could pass against a filter that applies NOTHING, which would be a
// different defect wearing the same green.
test('CONTROL: selecting every action does apply every action', async () => {
  const calls = [];
  const items = new Map([['A', makeItem('A', calls)], ['B', makeItem('B', calls)]]);
  const plan = planOf([
    writeAction('a', 'A', { DOI: '10.1000/a' }),
    writeAction('b', 'B', { DOI: '10.1000/b' })
  ]);

  const summary = await applyRepairPlan({ plan, selectedActionIDs: ['a', 'b'], runtime: harness(items, calls) });

  assert.equal(summary.applied, 2);
  assert.equal(items.get('A').fields.DOI, '10.1000/a');
  assert.equal(items.get('B').fields.DOI, '10.1000/b');
});

test('CONTROL: an id the plan does not contain is counted, not applied', async () => {
  const calls = [];
  const items = new Map([['A', makeItem('A', calls)]]);
  const plan = planOf([writeAction('a', 'A', { DOI: '10.1000/a' })]);

  const summary = await applyRepairPlan({ plan, selectedActionIDs: ['a', 'never-existed'], runtime: harness(items, calls) });

  assert.equal(summary.applied, 1);
  assert.equal(summary.skipped, 1, 'an id with no action behind it is a skip, so the count still adds up');
});
