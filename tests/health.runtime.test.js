const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan, runBoundedTasks } = require('../plugin/modules/health-runtime');

// A merge change as the planners build it (core/health.js, modules/duplicates.js): its plan, with
// the plan's fields also on the change, where the preview reads them.
const mergeChange = (survivor, mergeFrom, updates = {}) => ({
  kind: 'mergeDuplicateItems', survivor, mergeFrom, updates, plan: { survivor, mergeFrom, updates }
});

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

// The host capabilities a previewed PDF merge is applied with (bootstrap repairApplyRuntime): both
// copies still read as the same file, and moving a copy's children succeeds.
const pdfMergeHost = {
  attachmentFingerprint: async () => 'text:same-file',
  moveAttachmentChildren: async () => {}
};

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
    // The plan lists no file renames, so none is made, and none is left unmade
    // (tests/apply-file-renames.test.js).
    renamedFiles: 0,
    renamesNotMade: [],
    // Nobody pressed Stop, and nothing failed to be put back.
    stopped: false,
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

  // Every real runtime can put a failed change's items back; without that the apply stops at the
  // failure instead of continuing (tests/apply-rollback.test.js), so the runtime here offers it.
  const putBack = [];
  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['bad', 'good'],
    runtime: {
      getItemByRef: (ref) => ({ BAD: bad, GOOD: good }[ref.key]),
      runTx: async (fn) => fn(),
      discardUnsavedChanges: async (items) => { putBack.push(...items.map((item) => item.key)); }
    }
  });

  assert.deepEqual(putBack, ['BAD'], 'only the failed action\'s item is put back');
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

test('applyRepairPlan stages one undo action per applied action inside that action transaction', async () => {
  const calls = [];
  const items = { A: makeItem('A', calls), B: makeItem('B', calls), C: makeItem('C', calls) };
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 },
    summary: { issueCount: 2, actionCount: 2, byCategory: { metadata: 1, attachments: 1 } },
    issues: [],
    actions: [
      {
        id: 'one-item',
        category: 'metadata',
        risk: 'safe',
        label: 'Normalize DOI',
        itemRefs: [{ key: 'A', libraryID: 1 }],
        changes: [{ kind: 'setFields', itemRef: { key: 'A', libraryID: 1 }, fields: { DOI: '10.1/a' } }]
      },
      {
        id: 'two-items',
        category: 'attachments',
        risk: 'review',
        label: 'Trash standalone attachments',
        itemRefs: [{ key: 'B', libraryID: 1 }, { key: 'C', libraryID: 1 }],
        changes: [{ kind: 'trashItems', itemRefs: [{ key: 'B', libraryID: 1 }, { key: 'C', libraryID: 1 }] }]
      }
    ]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['one-item', 'two-items'],
    runtime: {
      getItemByRef: (ref) => items[ref.key] || null,
      resolveField: (_item, field) => field,
      runTx: async (fn) => {
        calls.push(['tx:start']);
        await fn();
        calls.push(['tx:end']);
      },
      stageUndoAction: (action, actionArgs) => calls.push(['stage', action, actionArgs])
    }
  });

  assert.equal(summary.applied, 2);
  // Each transaction commits one undo entry, so the label is staged once per
  // transaction, between that transaction's start and end, counting the items it wrote.
  assert.deepEqual(calls.filter((call) => call[0] !== 'setField' && call[0] !== 'save'), [
    ['tx:start'],
    ['stage', 'paper-reconciler-undo-repair-metadata', { count: 1 }],
    ['tx:end'],
    ['tx:start'],
    ['stage', 'paper-reconciler-undo-repair-metadata', { count: 2 }],
    ['tx:end']
  ]);
});

test('applyRepairPlan stages no undo action for an action that failed to write', async () => {
  const staged = [];
  const calls = [];
  const bad = makeItem('BAD', calls);
  bad.save = async () => { throw new Error('database locked'); };
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{
      id: 'bad',
      category: 'metadata',
      risk: 'safe',
      label: 'Bad write',
      itemRefs: [{ key: 'BAD', libraryID: 1 }],
      changes: [{ kind: 'setFields', itemRef: { key: 'BAD', libraryID: 1 }, fields: { DOI: '10.bad' } }]
    }]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['bad'],
    runtime: {
      getItemByRef: () => bad,
      runTx: async (fn) => fn(),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  assert.equal(summary.failed, 1);
  assert.deepEqual(staged, []);
});

test('applyRepairPlan stages no undo action for report-only actions', async () => {
  const staged = [];
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{
      id: 'report',
      category: 'metadata',
      risk: 'safe',
      label: 'Report missing DOI',
      itemRefs: [{ key: 'A', libraryID: 1 }],
      changes: [{ kind: 'reportOnly', itemRef: { key: 'A', libraryID: 1 }, reason: 'missing DOI' }]
    }]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['report'],
    runtime: {
      getItemByRef: () => null,
      runTx: async (fn) => fn(),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  assert.equal(summary.skipped, 1);
  assert.deepEqual(staged, []);
});

// applyRepairPlan opens the action's transaction, so it is the one place that knows a delegated
// merge is nested inside it. The merge must be handed a runTx that joins, not the runtime's own:
// Zotero's executeTransaction waits for any open transaction (db.js:453), so a second one opened
// from inside the first waits on itself. Inferring "nested" from Zotero.DB.inTransaction() is not
// an option either -- that is true for Zotero's own background transactions too (db.js:589).
test('applyRepairPlan opens one transaction per action and a delegated merge joins it', async () => {
  const opened = [];
  const ranInside = [];
  let open = null;
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 4 },
    summary: { issueCount: 2, actionCount: 2, byCategory: { duplicates: 2 } },
    issues: [],
    actions: ['1', '2'].map((suffix) => ({
      id: `duplicates-${suffix}`,
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: [{ key: `A${suffix}`, libraryID: 1 }, { key: `B${suffix}`, libraryID: 1 }],
      changes: [mergeChange({ key: `A${suffix}`, libraryID: 1 }, [{ key: `B${suffix}`, libraryID: 1 }])]
    }))
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['duplicates-1', 'duplicates-2'],
    runtime: {
      getItemByRef: () => null,
      runTx: async (fn) => {
        assert.equal(open, null, 'runtime.runTx must never be called from inside its own transaction');
        open = `tx${opened.length + 1}`;
        opened.push(open);
        try { return await fn(); } finally { open = null; }
      },
      applyMergePlans: async (_plans, runtime) => {
        await runtime.runTx(async () => { ranInside.push(open); });
        return { savedItemCount: 2 };
      }
    }
  });

  assert.equal(summary.failed, 0, JSON.stringify(summary.results));
  assert.deepEqual(opened, ['tx1', 'tx2']);
  assert.deepEqual(ranInside, ['tx1', 'tx2'], 'each merge must run inside its own action\'s transaction');
});

// Once a nested runTx joins the open transaction instead of opening its own, a duplicates
// action and the merge it delegates share one transaction, and therefore one undo entry.
// Zotero's stageAction is last-call-wins, so whatever this path stages last is the label the
// user sees. An action that merges duplicates has to read as a duplicate merge even when it
// also rewrites attachment metadata, and the count has to cover every item the entry restores.
test('applyRepairPlan labels a merge that also writes attachments as a duplicate merge', async () => {
  const staged = [];
  const keep = makeItem('PDFKEEP', []);
  const trash = makeItem('PDFTRASH', []);
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'duplicates-1',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
      changes: [
        mergeChange({ key: 'A', libraryID: 1 }, [{ key: 'B', libraryID: 1 }, { key: 'C', libraryID: 1 }]),
        {
          kind: 'mergeAttachmentMetadata',
          keep: { key: 'PDFKEEP', libraryID: 1 },
          trash: [{ key: 'PDFTRASH', libraryID: 1 }]
        }
      ]
    }]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['duplicates-1'],
    runtime: {
      getItemByRef: (ref) => ({ PDFKEEP: keep, PDFTRASH: trash }[ref.key] || null),
      ...pdfMergeHost,
      runTx: async (fn) => fn(),
      // Mirrors the real applyMergePlans: it stages its own label in this same
      // transaction and reports how many items it wrote.
      applyMergePlans: async (_plans, runtime) => {
        runtime.stageUndoAction?.('paper-reconciler-undo-merge-duplicates', { count: 3 });
        return { savedItemCount: 3 };
      },
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  assert.equal(summary.applied, 1);
  // 3 merged records plus the kept and trashed PDF attachments.
  assert.deepEqual(staged.at(-1), ['paper-reconciler-undo-merge-duplicates', { count: 5 }]);
  assert.ok(
    !staged.some(([action]) => action === 'paper-reconciler-undo-repair-metadata'),
    'a duplicates action must never be labelled as a metadata repair'
  );
});

test('applyRepairPlan keeps the merge label for a merge-only action', async () => {
  const staged = [];
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'duplicates-1',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
      changes: [mergeChange({ key: 'A', libraryID: 1 }, [{ key: 'B', libraryID: 1 }])]
    }]
  };

  await applyRepairPlan({
    plan,
    selectedActionIDs: ['duplicates-1'],
    runtime: {
      getItemByRef: () => null,
      runTx: async (fn) => fn(),
      applyMergePlans: async (_plans, runtime) => {
        runtime.stageUndoAction?.('paper-reconciler-undo-merge-duplicates', { count: 2 });
        return { savedItemCount: 2 };
      },
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  assert.deepEqual(staged.at(-1), ['paper-reconciler-undo-merge-duplicates', { count: 2 }]);
});

// Replaces an earlier test that asserted this path stages nothing at all. That asserted the
// mechanism rather than the contract: the contract is that the entry is labelled as a merge and
// never as a repair, which is what the two tests above pin. This one keeps the remaining part of
// the old assertion that still matters -- a runtime whose applyMergePlans reports no count must
// not produce a repair label either.
test('applyRepairPlan does not invent a repair label when a merge reports no count', async () => {
  const staged = [];
  const mergeCalls = [];
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'merge',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicates',
      itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
      changes: [mergeChange({ key: 'A', libraryID: 1 }, [{ key: 'B', libraryID: 1 }])]
    }]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['merge'],
    runtime: {
      getItemByRef: () => null,
      runTx: async (fn) => fn(),
      applyMergePlans: async (plans) => mergeCalls.push(plans.length),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  assert.equal(summary.applied, 1);
  assert.deepEqual(mergeCalls, [1]);
  // applyMergePlans opens its own transaction and stages its own merge label there;
  // a metadata label staged here as well would mislabel the entry.
  assert.deepEqual(staged, []);
});

test('applyRepairPlan applies normally when the runtime exposes no stageUndoAction', async () => {
  const calls = [];
  const item = makeItem('A', calls, { title: 'Old' });
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{
      id: 'metadata-A',
      category: 'metadata',
      risk: 'safe',
      label: 'Update metadata',
      itemRefs: [{ key: 'A', libraryID: 1 }],
      changes: [{ kind: 'setFields', itemRef: { key: 'A', libraryID: 1 }, fields: { DOI: '10.1000/x' } }]
    }]
  };

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: ['metadata-A'],
    runtime: {
      getItemByRef: () => item,
      resolveField: (_item, field) => field,
      runTx: async (fn) => fn()
    }
  });

  assert.equal(summary.applied, 1);
  assert.equal(summary.failed, 0);
  assert.equal(item.fields.DOI, '10.1000/x');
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

// Finding 1: applyRepairPlan read the merge message id off another module via `root`, which
// resolved only because bootstrap's scripts array happens to load duplicates-runtime first.
// If it were ever undefined, staging it would overwrite the label applyMergePlans had already
// staged in the same transaction, and Zotero discards an entry whose action is falsy -- so a
// merge would lose its undo entry silently. health-runtime now owns the id.
test('health-runtime owns the merge action id it stages and agrees with the duplicates runtime', () => {
  const healthRuntimeApi = require('../plugin/modules/health-runtime');
  const duplicatesRuntimeApi = require('../plugin/modules/duplicates-runtime');

  assert.equal(typeof healthRuntimeApi.UNDO_ACTION_MERGE_DUPLICATES, 'string');
  assert.ok(healthRuntimeApi.UNDO_ACTION_MERGE_DUPLICATES.length > 0);
  assert.equal(
    healthRuntimeApi.UNDO_ACTION_MERGE_DUPLICATES,
    duplicatesRuntimeApi.UNDO_ACTION_MERGE_DUPLICATES,
    'the two modules must stage the same id; a drift would label one path wrongly'
  );
});

// Finding 2: the count summed `touched.size` and the merge's own count, but a duplicates action
// carries a mergeAttachmentMetadata change alongside the merge whenever the group has
// content-equivalent PDFs, and both paths write those same attachments. Summing counted them
// twice, so the label overstated how many items the entry restores.
test('applyRepairPlan counts items written by both the merge and its sibling change only once', async () => {
  const staged = [];
  const keep = makeItem('PDFKEEP', []);
  const trash = makeItem('PDFTRASH', []);
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'duplicates-1',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
      changes: [
        mergeChange({ key: 'A', libraryID: 1 }, [{ key: 'B', libraryID: 1 }]),
        {
          kind: 'mergeAttachmentMetadata',
          keep: { key: 'PDFKEEP', libraryID: 1 },
          trash: [{ key: 'PDFTRASH', libraryID: 1 }]
        }
      ]
    }]
  };

  await applyRepairPlan({
    plan,
    selectedActionIDs: ['duplicates-1'],
    runtime: {
      getItemByRef: (ref) => ({ PDFKEEP: keep, PDFTRASH: trash }[ref.key] || null),
      ...pdfMergeHost,
      runTx: async (fn) => fn(),
      // The real applyMergePlans writes the survivor, the duplicate, and -- via its own PDF
      // dedupe -- the same two attachments the sibling change touches.
      applyMergePlans: async () => ({
        savedItemCount: 4,
        savedItemKeys: ['1:A', '1:B', '1:PDFKEEP', '1:PDFTRASH']
      }),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  // Four distinct items were written, not 4 + 2.
  assert.deepEqual(staged.at(-1), ['paper-reconciler-undo-merge-duplicates', { count: 4 }]);
});

test('applyRepairPlan falls back to the reported count when a merge reports no item keys', async () => {
  const staged = [];
  const keep = makeItem('PDFKEEP', []);
  const plan = {
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'duplicates-1',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: [{ key: 'A', libraryID: 1 }],
      changes: [
        mergeChange({ key: 'A', libraryID: 1 }, [{ key: 'B', libraryID: 1 }]),
        { kind: 'mergeAttachmentMetadata', keep: { key: 'PDFKEEP', libraryID: 1 }, trash: [] }
      ]
    }]
  };

  await applyRepairPlan({
    plan,
    selectedActionIDs: ['duplicates-1'],
    runtime: {
      getItemByRef: () => keep,
      ...pdfMergeHost,
      runTx: async (fn) => fn(),
      applyMergePlans: async () => ({ savedItemCount: 2 }),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }
  });

  // No keys to compare, so the two cannot be de-duplicated; 2 merged plus the kept attachment.
  assert.deepEqual(staged.at(-1), ['paper-reconciler-undo-merge-duplicates', { count: 3 }]);
});

// Every planner builds a merge change with its plan (core/health.js, modules/duplicates.js), and
// the appliers read only that plan; a merge change without one is refused at the plan boundary,
// before anything is written, rather than read some other way.
test('a merge change without its plan is refused before anything is written', async () => {
  const saved = [];
  const plan = {
    id: 'flat-merge',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    issues: [],
    actions: [{
      id: 'merge-1', category: 'duplicates', risk: 'review', label: 'Merge duplicate records',
      itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
      changes: [{ kind: 'mergeDuplicateItems', survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }]
    }]
  };
  await assert.rejects(
    applyRepairPlan({ plan, selectedActionIDs: ['merge-1'], runtime: { getItemByRef: () => null, applyMergePlans: async (plans) => { saved.push(plans); return { merged: 1 }; } } }),
    /mergeDuplicateItems requires its plan in action merge-1/
  );
  assert.deepEqual(saved, []);
});
