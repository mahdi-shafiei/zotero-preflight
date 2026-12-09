const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// A host whose notices behave as Zotero's do. A save queues a `modify` notice for its
// item: into the queue the save is handed (`notifierQueue`, item.js:1679, 10.0.6) if any, or else
// into the transaction's own queue, which fires at commit and is dropped at rollback (zotero.js:543-545).
// `heard` is what the UI has been told, in order; a held queue reaches it only when delivered.
function noticeHost() {
  const heard = [];
  const stored = new Map();
  let transactionQueue = null;
  let nextQueue = 0;
  const host = {
    heard,
    stored,
    item(key) {
      return {
        key,
        libraryID: 1,
        fields: {},
        setField(field, value) { this.fields[field] = value; },
        getField(field) { return this.fields[field] ?? ''; },
        async save(options = {}) {
          if (!transactionQueue) throw new Error('save() outside a transaction');
          if (this.fields.fail) throw new Error(`refused saving ${key}`);
          stored.set(key, { ...this.fields });
          const notice = { event: 'modify', type: 'item', id: key };
          (options.notifierQueue ? options.notifierQueue.notices : transactionQueue).push(notice);
        }
      };
    },
    async runTx(fn) {
      transactionQueue = [];
      try {
        const result = await fn();
        heard.push(...transactionQueue.map((notice) => notice.id));
        return result;
      } finally {
        transactionQueue = null;
      }
    },
    createNotifierQueue() {
      nextQueue += 1;
      return { id: `queue-${nextQueue}`, notices: [], get size() { return this.notices.length; } };
    },
    async deliverNotices(queues) {
      for (const queue of queues) heard.push(...queue.notices.map((notice) => notice.id));
    }
  };
  return host;
}

function plan(keys) {
  return {
    id: 'scan-notices',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: keys.length, byCategory: { metadata: keys.length } },
    issues: [],
    actions: keys.map((key) => ({
      id: `fix-${key}`,
      category: 'metadata',
      risk: 'safe',
      label: `Fix ${key}`,
      itemRefs: [{ key, libraryID: 1 }],
      changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields: { DOI: `10.1/${key}` } }]
    }))
  };
}

function runtimeFor(host, items, extra = {}) {
  return {
    getItemByRef: (ref) => items.get(ref.key) || null,
    moveRelations: async () => {},
    runTx: (fn) => host.runTx(fn),
    discardUnsavedChanges: async () => {},
    createNotifierQueue: () => host.createNotifierQueue(),
    deliverNotices: (queues, trigger) => host.deliverNotices(queues, trigger),
    ...extra
  };
}

function failingPlan() {
  const ref = (key) => ({ key, libraryID: 1 });
  return {
    id: 'scan-notices-failing',
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 },
    summary: { issueCount: 0, actionCount: 2, byCategory: { metadata: 2 } },
    issues: [],
    actions: [
      {
        id: 'saves-A-then-fails-on-B',
        category: 'metadata',
        risk: 'safe',
        label: 'Fails part way',
        itemRefs: [ref('A'), ref('B')],
        changes: [
          { kind: 'setFields', itemRef: ref('A'), fields: { DOI: '10.1/A' } },
          { kind: 'setFields', itemRef: ref('B'), fields: { fail: true } }
        ]
      },
      {
        id: 'fixes-C',
        category: 'metadata',
        risk: 'safe',
        label: 'Fix C',
        itemRefs: [ref('C')],
        changes: [{ kind: 'setFields', itemRef: ref('C'), fields: { DOI: '10.1/C' } }]
      }
    ]
  };
}

// A fake clock: each change's work takes 10 ms and each delivery 100 ms. Nothing reads it to
// schedule anything any more -- the delivery is at the end either way -- but `onNoticeDelivery`
// reports a delivery's cost from it, and the benchmark reads that.
function clockedRuntime(host, items, extra = {}) {
  let time = 0;
  const deliveries = [];
  const runtime = runtimeFor(host, items, {
    now: () => time,
    onNoticeDelivery: (delivery) => deliveries.push(delivery),
    ...extra
  });
  const runTx = runtime.runTx;
  runtime.runTx = async (fn) => { time += 10; return runTx(fn); };
  const deliver = runtime.deliverNotices;
  runtime.deliverNotices = async (queues, trigger) => { time += 100; return deliver(queues, trigger); };
  return { runtime, deliveries };
}

test('changes are heard when the apply ends, never at their own commit, and every one of them', async () => {
  const host = noticeHost();
  const keys = ['A', 'B', 'C'];
  const items = new Map(keys.map((key) => [key, host.item(key)]));
  const { runtime, deliveries } = clockedRuntime(host, items);
  const heardAtEachCommit = [];
  const runTx = runtime.runTx;
  runtime.runTx = async (fn) => {
    const result = await runTx(fn);
    heardAtEachCommit.push([...host.heard]);
    return result;
  };

  const summary = await applyRepairPlan({ plan: plan(keys), selectedActionIDs: keys.map((key) => `fix-${key}`), runtime });

  assert.equal(summary.applied, 3);
  // Nothing at all during the apply: the first change used to be delivered at once, and three
  // versions of that schedule each cost one full re-sort of the items list per item announced.
  assert.deepEqual(heardAtEachCommit, [[], [], []], 'every change was held past its own commit');
  assert.deepEqual(deliveries.map(({ trigger, changes }) => [trigger, changes]), [['final', 3]]);
  assert.deepEqual(host.heard, ['A', 'B', 'C'], 'every change was heard once the apply ended, in order');
});

// A merge saves through the duplicates runtime, not applyAction's loop; its notices must join the
// change's queue like any other save, or they fire at its commit, ahead of earlier changes' held ones.
test('a merge\'s saves are held in its change\'s queue like any other save', async () => {
  const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');
  const host = noticeHost();
  const items = new Map(['S', 'D'].map((key, index) => {
    const item = host.item(key);
    Object.assign(item, { id: index + 1, isRegularItem: () => true, isTopLevelItem: () => true, getNotes: () => [], getAttachments: () => [] });
    return [key, item];
  }));
  const { runtime } = clockedRuntime(host, items, { applyMergePlans: (plans, mergeRuntime) => applyMergePlans(plans, mergeRuntime) });
  const firedAtCommit = [];
  const runTx = runtime.runTx;
  runtime.runTx = async (fn) => {
    const before = host.heard.length;
    const result = await runTx(fn);
    firedAtCommit.push(host.heard.length - before);
    return result;
  };
  const ref = (key) => ({ key, libraryID: 1 });
  const mergePlan = {
    id: 'scan-merge',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 0, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'merge-D-into-S',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge',
      itemRefs: [ref('S'), ref('D')],
      changes: [{ kind: 'mergeDuplicateItems', plan: { survivor: ref('S'), mergeFrom: [ref('D')], updates: { DOI: '10.1/D' } } }]
    }]
  };

  const summary = await applyRepairPlan({ plan: mergePlan, selectedActionIDs: ['merge-D-into-S'], runtime });

  assert.equal(summary.applied, 1, summary.results.map((result) => result.error).join('; '));
  assert.deepEqual(firedAtCommit, [0], 'nothing fired at the merge\'s own commit');
  assert.deepEqual(host.heard, ['S', 'D'], 'both records were heard when the change was delivered');
});

// The yield before the third change throws, ending the apply early. A and B were committed: the UI
// must still be told, or it shows a library the database no longer matches.
test('an apply that ends early still delivers every committed change', async () => {
  const host = noticeHost();
  const keys = ['A', 'B', 'C'];
  const items = new Map(keys.map((key) => [key, host.item(key)]));
  const { runtime } = clockedRuntime(host, items, {
    yieldEvery: 1,
    onYield: async (index) => { if (index === 2) throw new Error('window closed'); }
  });

  await assert.rejects(
    () => applyRepairPlan({ plan: plan(keys), selectedActionIDs: keys.map((key) => `fix-${key}`), runtime }),
    /window closed/
  );
  assert.deepEqual(host.heard, ['A', 'B']);
});

// The property batching must keep: batching moves when the UI hears, and nothing else. For
// random plans over five records, where some changes make a record refuse its save, the results,
// the stored library and the order changes are heard in are the same with notice batching as
// without it -- where each commit notifies, as it always did.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function randomPlan(random) {
  const keys = ['A', 'B', 'C', 'D', 'E'];
  const pick = () => keys[Math.floor(random() * keys.length)];
  const count = 1 + Math.floor(random() * 12);
  const actions = Array.from({ length: count }, (_, index) => {
    const touched = [...new Set([pick(), ...(random() < 0.4 ? [pick()] : [])])];
    return {
      id: `action-${index}`,
      category: 'metadata',
      risk: 'safe',
      label: `Action ${index}`,
      itemRefs: touched.map((key) => ({ key, libraryID: 1 })),
      changes: touched.map((key) => ({
        kind: 'setFields',
        itemRef: { key, libraryID: 1 },
        fields: random() < 0.15 ? { fail: true } : { DOI: `10.1/${key}-${index}` }
      }))
    };
  });
  return {
    id: 'scan-random',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

async function applyOnce(randomPlanValue, { batched }) {
  const host = noticeHost();
  const items = new Map(['A', 'B', 'C', 'D', 'E'].map((key) => [key, host.item(key)]));
  const runtime = batched
    ? clockedRuntime(host, items).runtime
    : { getItemByRef: (ref) => items.get(ref.key) || null, moveRelations: async () => {}, runTx: (fn) => host.runTx(fn), discardUnsavedChanges: async () => {} };
  // The undo entry each change stages, in order: batching must leave one per change, unchanged.
  const undo = [];
  runtime.stageUndoAction = (action, args) => undo.push(`${action}:${args?.count}`);
  const summary = await applyRepairPlan({ plan: randomPlanValue, selectedActionIDs: randomPlanValue.actions.map((action) => action.id), runtime });
  return {
    statuses: summary.results.map((result) => `${result.actionID}:${result.status}`),
    stored: [...host.stored.entries()].sort(),
    heard: host.heard,
    undo
  };
}

test('with and without notice batching, random plans give the same results, library and order heard', async () => {
  const random = seededRandom(20261113);
  let roundsWithFailures = 0;
  let roundsWithSeveralHeard = 0;
  for (let round = 0; round < 300; round += 1) {
    const randomPlanValue = randomPlan(random);
    const unbatched = await applyOnce(randomPlanValue, { batched: false });
    const batched = await applyOnce(randomPlanValue, { batched: true });
    assert.deepEqual(batched, unbatched, `round ${round}: ${JSON.stringify(randomPlanValue.actions.map((action) => action.changes))}`);
    if (unbatched.statuses.some((status) => status.endsWith(':failed'))) roundsWithFailures += 1;
    if (unbatched.heard.length > 2) roundsWithSeveralHeard += 1;
  }
  // The corpus has to contain what the property is about, or a pass says nothing.
  assert.ok(roundsWithFailures >= 50, `only ${roundsWithFailures} rounds had a failing change`);
  assert.ok(roundsWithSeveralHeard >= 100, `only ${roundsWithSeveralHeard} rounds held more than one change`);
});

// Zotero's listeners query through the one connection the apply writes on, and reads do not wait
// for an open transaction (db.js:622-656, 10.0.6): a notice delivered while a change's transaction
// is open lets the UI read that change before it commits -- or rolls back. So every
// delivery happens between transactions, and the next change waits for it.
test('no notice is delivered while one of the apply\'s transactions is open', async () => {
  const host = noticeHost();
  const keys = Array.from({ length: 30 }, (_, index) => `K${index}`);
  const items = new Map(keys.map((key) => [key, host.item(key)]));
  let open = false;
  const deliveredInside = [];
  // Cheap deliveries, so the rule delivers often: 10 ms of work against a 1 ms delivery.
  let time = 0;
  const runtime = runtimeFor(host, items, {
    now: () => time,
    moveRelations: async () => {},
    runTx: async (fn) => {
      open = true;
      time += 10;
      try { return await host.runTx(fn); } finally { open = false; }
    },
    deliverNotices: async (queues) => {
      if (open) deliveredInside.push(queues.length);
      // A delivery that awaits, as Zotero's listeners do, gives a wrongly overlapping change its chance.
      await new Promise((resolve) => setImmediate(resolve));
      time += 1;
      await host.deliverNotices(queues);
      if (open) deliveredInside.push(queues.length);
    }
  });

  const summary = await applyRepairPlan({ plan: plan(keys), selectedActionIDs: keys.map((key) => `fix-${key}`), runtime });

  assert.equal(summary.applied, keys.length);
  assert.deepEqual(deliveredInside, []);
  assert.deepEqual(host.heard, keys);
});

// The failed change saved A before B refused, and its transaction rolled back: the UI must not be
// told A changed. Its queue goes with the transaction, as sync drops a failed object's queue.
test('a failed change\'s notices are never heard, even for a record it saved before failing', async () => {
  const host = noticeHost();
  const items = new Map(['A', 'B', 'C'].map((key) => [key, host.item(key)]));
  const { runtime } = clockedRuntime(host, items);

  const summary = await applyRepairPlan({ plan: failingPlan(), selectedActionIDs: ['saves-A-then-fails-on-B', 'fixes-C'], runtime });

  assert.deepEqual(summary.results.map((result) => result.status), ['failed', 'applied']);
  assert.deepEqual(host.heard, ['C']);
});

// A merge that keeps dropped values writes a note on the kept record, saved once on the change's
// queue and staged for Undo (duplicates-runtime.js saveMergeNote): it is heard in the apply's one
// delivery with the rest of the merge, and a merge that fails is not heard at all.
function noteMergeFixture({ failAfterNote = false } = {}) {
  const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');
  const host = noticeHost();
  const items = new Map(['S', 'D'].map((key, index) => {
    const item = host.item(key);
    Object.assign(item, { id: index + 1, isRegularItem: () => true, isTopLevelItem: () => true, getNotes: () => [], getAttachments: () => [] });
    return [key, item];
  }));
  if (failAfterNote) items.get('D').fields.fail = true;
  const staged = [];
  const { runtime, deliveries } = clockedRuntime(host, items, {
    applyMergePlans: (plans, mergeRuntime) => applyMergePlans(plans, mergeRuntime),
    buildMergeNote: () => host.item('N'),
    stageUndoOfCreation: (item) => staged.push(item.key)
  });
  const ref = (key) => ({ key, libraryID: 1 });
  const mergePlan = {
    id: 'scan-merge-note',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 0, actionCount: 1, byCategory: { duplicates: 1 } },
    issues: [],
    actions: [{
      id: 'merge-D-into-S',
      category: 'duplicates',
      risk: 'review',
      label: 'Merge',
      itemRefs: [ref('S'), ref('D')],
      changes: [{
        kind: 'mergeDuplicateItems',
        plan: { survivor: ref('S'), mergeFrom: [ref('D')], updates: {}, carry: { droppedValues: [{ field: 'url', value: 'https://example.org/x', from: ref('D') }] } }
      }]
    }]
  };
  return { host, runtime, deliveries, mergePlan, staged };
}

test('a merge note is heard in the apply\'s one delivery, with the rest of the merge', async () => {
  const { host, runtime, deliveries, mergePlan, staged } = noteMergeFixture();
  const summary = await applyRepairPlan({ plan: mergePlan, selectedActionIDs: ['merge-D-into-S'], runtime });
  assert.equal(summary.applied, 1, summary.results.map((result) => result.error).join('; '));
  assert.deepEqual(deliveries.map(({ trigger, changes }) => [trigger, changes]), [['final', 1]]);
  assert.deepEqual(host.heard, ['S', 'N', 'D']);
  assert.deepEqual(staged, ['N']);
});

test('a merge that fails after its note is saved is not heard at all, note included', async () => {
  const { host, runtime, deliveries, mergePlan } = noteMergeFixture({ failAfterNote: true });
  const summary = await applyRepairPlan({ plan: mergePlan, selectedActionIDs: ['merge-D-into-S'], runtime });
  assert.equal(summary.failed, 1);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(host.heard, []);
});
