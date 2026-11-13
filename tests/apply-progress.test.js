const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// What an apply tells the progress window, and how it stops when asked. The runtime is
// told as each change starts and as it finishes, with its result; a stop request is read between
// changes, so the change in progress always completes with its own transaction and undo entry.
function item(key, calls) {
  return {
    key,
    libraryID: 1,
    fields: {},
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] || ''; },
    async save() { calls.push(['save', key]); }
  };
}

function plan(keys) {
  return {
    id: 'scan-progress',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: keys.length + 1, byCategory: { metadata: keys.length } },
    issues: [],
    actions: [
      ...keys.map((key) => ({
        id: `fix-${key}`,
        category: 'metadata',
        risk: 'safe',
        label: 'Normalize DOI',
        itemRefs: [{ key, libraryID: 1 }],
        changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields: { DOI: `10.1/${key}` } }]
      })),
      { id: 'report-only', category: 'metadata', risk: 'review', label: 'Report', itemRefs: [], changes: [{ kind: 'reportOnly' }] }
    ]
  };
}

function runtimeFor(items, calls, extra = {}) {
  return {
    getItemByRef: (ref) => items.get(ref.key) || null,
    runTx: async (fn) => { calls.push(['tx']); return fn(); },
    discardUnsavedChanges: async () => {},
    ...extra
  };
}

test('the window is told as each change starts and finishes, with its result, in order', async () => {
  const calls = [];
  const items = new Map(['A', 'B'].map((key) => [key, item(key, calls)]));
  const told = [];
  const testPlan = plan(['A', 'MISSING', 'B']);

  await applyRepairPlan({
    plan: testPlan,
    selectedActionIDs: testPlan.actions.map((action) => action.id),
    runtime: runtimeFor(items, calls, { reportProgress: (event) => told.push([event.phase, event.action.id, event.result?.status ?? null]) })
  });

  assert.deepEqual(told, [
    ['started', 'fix-A', null],
    ['finished', 'fix-A', 'applied'],
    ['started', 'fix-MISSING', null],
    ['finished', 'fix-MISSING', 'failed'],
    ['started', 'fix-B', null],
    ['finished', 'fix-B', 'applied'],
    ['started', 'report-only', null],
    ['finished', 'report-only', 'skipped']
  ]);
});

// "Stop after this change": asked while A runs, A still completes with its own save;
// nothing after it starts, and what was left is counted as not applied -- skipped, never failed.
test('a stop asked for during a change lets it finish, and skips every change after it', async () => {
  const calls = [];
  const items = new Map(['A', 'B', 'C'].map((key) => [key, item(key, calls)]));
  let stop = false;
  const testPlan = plan(['A', 'B', 'C']);

  const summary = await applyRepairPlan({
    plan: testPlan,
    selectedActionIDs: ['fix-A', 'fix-B', 'fix-C'],
    runtime: runtimeFor(items, calls, {
      reportProgress: (event) => { if (event.phase === 'started' && event.action.id === 'fix-A') stop = true; },
      isStopRequested: () => stop
    })
  });

  assert.deepEqual(summary.results.map((result) => result.status), ['applied', 'skipped', 'skipped']);
  assert.deepEqual([summary.applied, summary.skipped, summary.failed], [1, 2, 0]);
  for (const result of summary.results.slice(1)) assert.match(result.reason, /stopped/);
  assert.deepEqual(calls.filter((call) => call[0] === 'save'), [['save', 'A']], 'only A was written');
});
