const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan, runBoundedTasks } = require('../plugin/modules/health-runtime');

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
    addTag(tag) { calls.push(['addTag', key, tag]); this.tags.push(tag); },
    removeTag(tag) { calls.push(['removeTag', key, tag]); this.tags = this.tags.filter((existing) => existing !== tag); },
    save: async function save() { calls.push(['save', key, Boolean(this.deleted)]); },
    saveTx: async () => { throw new Error('saveTx must not be used'); },
    eraseTx: async () => { throw new Error('eraseTx must not be used'); }
  };
}

test('applyRepairPlan applies selected write actions inside transactions and uses save', async () => {
  const calls = [];
  let inTx = false;
  const item = makeItem('A', calls, { title: 'Old' });
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [
      {
        id: 'metadata-A',
        category: 'metadata',
        risk: 'safe',
        label: 'Update metadata',
        itemRefs: [{ key: 'A', libraryID: 1 }],
        changes: [
          { kind: 'setFields', itemRef: { key: 'A', libraryID: 1 }, fields: { DOI: '10.1000/x' } },
          { kind: 'setCreators', itemRef: { key: 'A', libraryID: 1 }, creators: [{ lastName: 'Lovelace', creatorType: 'author' }] }
        ]
      }
    ]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['metadata-A'],
    runtime: {
      getItemByRef: (ref) => (ref.key === 'A' ? item : null),
      resolveField: (_item, field) => field,
      runTx: async (fn) => {
        assert.equal(inTx, false);
        inTx = true;
        calls.push(['tx:start']);
        await fn();
        calls.push(['tx:end']);
        inTx = false;
      }
    }
  });

  assert.deepEqual(calls, [
    ['tx:start'],
    ['setField', 'A', 'DOI', '10.1000/x'],
    ['setCreators', 'A', [{ lastName: 'Lovelace', creatorType: 'author' }]],
    ['save', 'A', false],
    ['tx:end']
  ]);
  assert.deepEqual(summary, {
    applied: 1,
    skipped: 0,
    failed: 0,
    results: [{ actionID: 'metadata-A', status: 'applied', appliedChanges: 2 }]
  });
});

test('applyRepairPlan isolates per-action failures and continues later actions', async () => {
  const calls = [];
  const good = makeItem('GOOD', calls);
  const bad = makeItem('BAD', calls);
  bad.save = async () => { throw new Error('database locked'); };
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 2, actionCount: 2, byCategory: { metadata: 2 } },
    issues: [],
    actions: [
      {
        id: 'bad',
        category: 'metadata',
        risk: 'safe',
        label: 'Bad write',
        itemRefs: [{ key: 'BAD', libraryID: 1 }],
        changes: [{ kind: 'setFields', itemRef: { key: 'BAD', libraryID: 1 }, fields: { DOI: '10.bad' } }]
      },
      {
        id: 'good',
        category: 'metadata',
        risk: 'safe',
        label: 'Good write',
        itemRefs: [{ key: 'GOOD', libraryID: 1 }],
        changes: [{ kind: 'setFields', itemRef: { key: 'GOOD', libraryID: 1 }, fields: { DOI: '10.good' } }]
      }
    ]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['bad', 'good'],
    runtime: {
      getItemByRef: (ref) => ({ BAD: bad, GOOD: good }[ref.key]),
      runTx: async (fn) => fn()
    }
  });

  assert.equal(summary.applied, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.results[0].status, 'failed');
  assert.match(summary.results[0].error, /database locked/);
  assert.equal(summary.results[1].status, 'applied');
});

test('runBoundedTasks honors concurrency and cancellation', async () => {
  let running = 0;
  let maxRunning = 0;
  const cancelState = { cancelled: false };
  const results = await runBoundedTasks([1, 2, 3, 4], async (value) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    if (value === 2) cancelState.cancelled = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return value * 2;
  }, {
    concurrency: 2,
    isCancelled: () => cancelState.cancelled
  });

  assert.equal(maxRunning <= 2, true);
  assert.equal(results.length < 4, true);
  assert.ok(results.some((result) => result.status === 'cancelled'));
});

test('runBoundedTasks yields during long batches', async () => {
  let yieldCount = 0;
  const results = await runBoundedTasks(Array.from({ length: 25 }, (_, index) => index), async (value) => value, {
    concurrency: 3,
    yieldEvery: 5,
    onYield: async () => { yieldCount += 1; }
  });

  assert.equal(results.length, 25);
  assert.equal(yieldCount >= 5, true);
});

// Applying a plan opens one transaction per action. With no yield between them a large plan
// runs as hundreds of back-to-back transactions and the UI never gets a turn.
test('applying a plan yields between actions', async () => {
  const { applyRepairPlan } = require('../plugin/modules/health-runtime');
  const yields = [];
  const actions = Array.from({ length: 12 }, (_, index) => ({
    id: `metadata-${index}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Normalize DOI',
    itemRefs: [{ key: `K${index}`, libraryID: 1 }],
    changes: [{ kind: 'setFields', itemRef: { key: `K${index}`, libraryID: 1 }, fields: { DOI: '10.1/x' }, overwrite: true }]
  }));

  const summary = await applyRepairPlan({
    plan: {
      id: 'scan-yield',
      scope: { kind: 'library', libraryID: 1, itemCount: 12 },
      summary: { issueCount: 12, actionCount: 12, byCategory: { metadata: 12 } },
      actions
    },
    selectedActionIDs: actions.map((action) => action.id),
    runtime: {
      getItemByRef: (ref) => ({ key: ref.key, libraryID: 1, setField() {}, save: async () => {} }),
      yieldEvery: 4,
      onYield: (index, phase) => yields.push(phase)
    }
  });

  assert.equal(summary.failed, 0);
  assert.ok(yields.length >= 2, `expected the apply loop to yield; it yielded ${yields.length} times`);
  assert.deepEqual([...new Set(yields)], ['apply']);
});
