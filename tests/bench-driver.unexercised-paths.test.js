const test = require('node:test');
const assert = require('node:assert/strict');

const {
  measureViewSortCost,
  instrumentNoticeObservers,
  measureLibraryScan,
  runDisposableBench,
  startDisposableBench
} = require('../plugin/modules/bench-driver');
const { runningIn } = require('./helpers/disposable-host');

// Paths through the benchmark driver that the other bench tests never take, each reachable from a
// node fake. They pin what these branches return before the functions holding them are split.

function steppedClock() {
  return { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
}

// A notifier with the queue path the probe commits through, and nothing else.
function queueNotifier() {
  function Queue() { this._queue = {}; this.size = 0; }
  return {
    Queue,
    queue(event, type, ids, extraData, queue) {
      queue._queue.item = { [event]: { ids: [...ids], data: {} } };
      queue.size += 1;
    },
    async commit() {}
  };
}

function probeHost({ provider, view = {} }) {
  const itemsView = { rowProvider: provider, ...view };
  return {
    Zotero: {
      getMainWindow: () => ({ ZoteroPane: { itemsView } }),
      Notifier: queueNotifier()
    }
  };
}

// --- the sort probe's refusals --------------------------------------------------------------

test('the sort probe refuses a view whose rows nothing exposes, and says so', async () => {
  const clock = steppedClock();
  const host = probeHost({ provider: { rowCount: 10, _sort() {} } });
  const out = await measureViewSortCost(host, { now: clock.now.bind(clock), sizes: [1], repeats: 1, at: 'here' });
  assert.deepEqual(out, { at: 'here', measured: false, reason: 'the items view does not expose its rows' });
});

test('the sort probe refuses an empty view the same way, rather than naming no rows', async () => {
  const clock = steppedClock();
  const host = probeHost({ provider: { rowCount: 0, getRow: () => null, _sort() {} } });
  const out = await measureViewSortCost(host, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.deepEqual(out, { at: 'unstated', measured: false, reason: 'the items view does not expose its rows' });
});

test('the sort probe refuses a view whose rows are all children, which no notice would name', async () => {
  const clock = steppedClock();
  const host = probeHost({
    provider: { rowCount: 4, getRow: (index) => ({ ref: { id: index + 1, isTopLevelItem: () => false } }), _sort() {} }
  });
  const out = await measureViewSortCost(host, { now: clock.now.bind(clock), sizes: [2], repeats: 1 });
  assert.deepEqual(out, { at: 'unstated', measured: false, reason: 'the items view held no top-level rows to name' });
});

test('the sort probe reads rows through the view when its provider has no getRow', async () => {
  const clock = steppedClock();
  const named = [];
  const host = probeHost({
    provider: { rowCount: 6, _sort() {} },
    view: { getRow: (index) => ({ ref: { id: 100 + index } }) }
  });
  host.Zotero.Notifier.commit = async (queues) => {
    for (const queue of queues) named.push(...queue._queue.item.modify.ids);
  };
  const out = await measureViewSortCost(host, {
    now: clock.now.bind(clock), sizes: [3], repeats: 1, shapes: [{ name: 'all', build: (Notifier, ids) => {
      const queue = new Notifier.Queue();
      Notifier.queue('modify', 'item', ids, {}, queue);
      return [queue];
    } }]
  });
  assert.equal(out.measured, true);
  assert.equal(out.sortField, null, 'a view without getSortField states no column');
  assert.deepEqual(out.rows.map((row) => [row.size, row.available, row.repeatsUsed]), [[3, 3, 1]]);
  // A ref with no isTopLevelItem counts as top-level; ids are spread across the rows by step 2.
  assert.deepEqual(named, [100, 102, 104, 100, 102, 104]);
});

// --- the observer instrument --------------------------------------------------------------------

test('an observer whose lookup throws is named missing, and the others are still reached', async () => {
  const clock = steppedClock();
  const reached = { notify: async () => {} };
  const observers = [
    { name: 'broken', at: () => { throw new Error('no window'); } },
    { name: 'reached', at: () => reached }
  ];
  const probe = instrumentNoticeObservers({ Zotero: {} }, { now: clock.now.bind(clock), observers });
  assert.equal(probe.available, true);
  assert.deepEqual(probe.found, ['reached']);
  assert.deepEqual(probe.missing, ['broken']);
  await reached.notify('modify', 'item', 7);
  await reached.notify('modify', 'item');
  assert.deepEqual(probe.read().calls.map((call) => call.ids), [1, 0], 'a single id counts 1, none counts 0');
  assert.deepEqual(probe.stop(), { observers: { reached: { name: 'reached', calls: 2, ms: 0 } } });
});

test('CONTROL: with every lookup throwing, the observer instrument reports itself unavailable', () => {
  const probe = instrumentNoticeObservers({ Zotero: {} }, {
    now: () => 0,
    observers: [{ name: 'broken', at: () => { throw new Error('no window'); } }]
  });
  assert.equal(probe.available, false);
  assert.deepEqual(probe.missing, ['broken']);
  assert.equal(probe.read(), null);
  assert.deepEqual(probe.stop(), { observers: null });
});

// --- a measured scan's preview ---------------------------------------------------------------

function scanPlugin(preview) {
  let time = 0;
  const now = () => time;
  const plan = { summary: { byRule: [] }, actions: [{ id: 'a0' }] };
  return {
    now,
    context: {
      readHealthOptions: () => ({}),
      collectCurrentLibraryItemIDs: async () => { time += 1; return [1, 2]; },
      hydrateHealthItemIDs: async (ids) => ({ snapshots: ids.map((id) => ({ id })), itemByRef: new Map() }),
      PaperReconcilerCore: { createHealthScan: async () => plan },
      partitionForPreview: async (scanned) => ({ plan: scanned }),
      openPreviewThenCancel: async () => preview
    }
  };
}

test('a scan whose preview opened and was not cancelled is marked invalid, and says why', async () => {
  const { context, now } = scanPlugin({ ran: true, cancelled: false, loadedAfterMs: 3 });
  const run = await measureLibraryScan(context, { libraryID: 1, now, memory: null });
  assert.equal(run.valid, false);
  assert.equal(run.invalidReason, 'the preview was not cancelled');
  assert.equal(run.previewCancelled, false);
  assert.equal(run.previewLoadedMs, 3);
  assert.equal(run.memory, null, 'no reader, no readings: never an empty list');
  // No text or file methods on the plugin, so neither half of hydration was measured.
  assert.equal(run.hydration.otherMs, null);
});

test('CONTROL: a preview that never ran does not mark the scan invalid', async () => {
  const { context, now } = scanPlugin({ ran: false, cancelled: false });
  const run = await measureLibraryScan(context, { libraryID: 1, now, memory: null });
  assert.equal(run.valid, true);
  assert.equal(run.invalidReason, '');
  assert.equal(run.previewLoadedMs, null);
});

// --- the run ----------------------------------------------------------------------------------

function benchHost({ actions = 2, itemsView: viewOverrides = {}, document = {} } = {}) {
  let time = 0;
  const calls = [];
  const plan = {
    summary: { byRule: [] },
    actions: Array.from({ length: actions }, (_, i) => ({ id: `a${i}`, category: 'metadata', label: 'x' }))
  };
  const context = {
    readHealthOptions: () => ({}),
    collectCurrentLibraryItemIDs: async () => { calls.push('ids'); time += 1; return [1, 2, 3]; },
    hydrateHealthItemIDs: async (ids) => ({ snapshots: ids.map((id) => ({ id })), itemByRef: new Map() }),
    PaperReconcilerCore: { createHealthScan: async () => plan },
    partitionForPreview: async (scanned) => ({ plan: scanned }),
    openPreviewThenCancel: async () => ({ ran: true, cancelled: true, loadedAfterMs: 1 }),
    createRepairPlanDialogModel: (p) => ({ groups: [{ actions: p.actions.map((a) => ({ id: a.id, selectedByDefault: true })) }] }),
    getMappedItem: () => null,
    repairApplyRuntime: () => ({ runTx: (fn) => fn() }),
    applyRepairPlan: async ({ selectedActionIDs, runtime }) => {
      for (const _id of selectedActionIDs) await runtime.runTx(async () => {});
      return { applied: selectedActionIDs.length, skipped: 0, failed: 0, results: selectedActionIDs.map((actionID) => ({ actionID, status: 'applied' })) };
    }
  };
  const itemsView = {
    collectionTreeRows: [{ id: 'L1' }],
    waitForLoad: async () => {},
    ...viewOverrides
  };
  const win = {
    ZoteroPane: { onCollectionSelected: async () => {}, itemsView },
    document: { readyState: 'complete', ...document },
    performance: { now: () => performance.now() },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id)
  };
  const host = { context, calls, quit: false, written: {} };
  context.Zotero = {
    ...runningIn('/tmp/paper-reconciler-bench.u'),
    Libraries: { userLibraryID: 1, get: () => ({ waitForDataLoad: async () => {} }) },
    getMainWindow: () => win,
    Utilities: { Internal: { quit: () => { host.quit = true; } } },
    Fulltext: {
      getAttachmentExtractionQueueCount: async () => 0,
      getAttachmentIndexQueueCount: async () => 0,
      getNoteIndexQueueCount: async () => 0
    }
  };
  host.env = (env) => ({
    PAPER_RECONCILER_BENCH_PROFILE: '/tmp/paper-reconciler-bench.u',
    PAPER_RECONCILER_BENCH_DATA_DIR: '/tmp/paper-reconciler-bench.u/zotero-data',
    PAPER_RECONCILER_BENCH_RESULT: '/tmp/paper-reconciler-bench.u/measure.json',
    PAPER_RECONCILER_BENCH_SETTLE_MS: '1',
    PAPER_RECONCILER_BENCH_WARM_RUNS: '0',
    ...env
  });
  host.options = (env) => ({
    env: host.env(env),
    controlTuning: { idleMs: 30, busyMs: 60, intervalMs: 5 },
    writeTextFile: async (path, text) => { host.written[path] = text; }
  });
  host.run = (env) => runDisposableBench(context, host.options(env));
  return host;
}

const PROGRESS = '/tmp/paper-reconciler-bench.u/measure.progress';
const stepsOf = (text) => text.trim().split('\n').map((line) => line.split(/\s{2,}/).at(-1));

test('a run with no result path is refused before it waits for any window', async () => {
  const host = benchHost();
  let asked = false;
  host.context.Zotero.getMainWindow = () => { asked = true; return null; };
  await assert.rejects(host.run({ PAPER_RECONCILER_BENCH_RESULT: '' }), /^Error: PAPER_RECONCILER_BENCH_RESULT is required$/);
  assert.equal(asked, false);
});

test('a sort-probe run takes the probe before the scans and after them, and says where each was', async () => {
  // No rowProvider, so each probe refuses; what is pinned is that both run, where, and in order.
  const host = benchHost();
  const result = await host.run({ PAPER_RECONCILER_BENCH_SORT_PROBE: '1', PAPER_RECONCILER_BENCH_PROGRESS: PROGRESS });
  assert.deepEqual(result.sortCost, [
    { at: 'before the scans', measured: false, reason: 'no items view with a sort to probe' },
    { at: 'after the scans', measured: false, reason: 'no items view with a sort to probe' }
  ]);
  const steps = stepsOf(host.written[PROGRESS]);
  const control = steps.lastIndexOf('sampler control');
  assert.deepEqual(steps.slice(control, control + 3), ['sampler control', 'sort cost by notice size (cold)', 'cold ids']);
  assert.equal(steps[steps.indexOf('cold done') + 1], 'sort cost by notice size (warm)');
});

test('CONTROL: a run without the sort probe reports its sort cost as null, not as an empty list', async () => {
  const host = benchHost();
  const result = await host.run({});
  assert.equal(result.sortCost, null);
});

test('the run reads the row count off the provider when the view has none, and the window focus', async () => {
  const host = benchHost({
    itemsView: { rowProvider: { rowCount: 77 } },
    document: { hasFocus: () => true, visibilityState: 'visible' }
  });
  const result = await host.run({});
  assert.equal(result.itemsViewRowCount, 77);
  assert.equal(result.itemsViewSortField, null);
  assert.deepEqual(result.windowFocus, { hasFocus: true, visibilityState: 'visible' });
});

test('CONTROL: a window with no focus method or visibility reports both as null', async () => {
  const host = benchHost();
  const result = await host.run({});
  assert.equal(result.itemsViewRowCount, null);
  assert.deepEqual(result.windowFocus, { hasFocus: null, visibilityState: null });
});

test('an apply run notes its first and last change, and skips the ones between inside ten seconds', async () => {
  const host = benchHost({ actions: 4 });
  const result = await host.run({ PAPER_RECONCILER_BENCH_APPLY: '1', PAPER_RECONCILER_BENCH_PROGRESS: PROGRESS });
  assert.equal(result.apply.selected, 4);
  assert.equal(result.apply.selectionKind, 'default');
  const steps = stepsOf(host.written[PROGRESS]);
  assert.deepEqual(steps.filter((step) => step.startsWith('apply')), ['apply', 'apply 1 of 4 changes', 'apply 4 of 4 changes']);
});

test('an apply run with named rules applies exactly those, split on semicolons', async () => {
  const host = benchHost({ actions: 3 });
  const result = await host.run({ PAPER_RECONCILER_BENCH_APPLY: '1', PAPER_RECONCILER_BENCH_APPLY_RULES: ' metadata / x ; ;other' });
  assert.equal(result.apply.selectionKind, 'named rules');
  assert.equal(result.apply.selected, 3);
});

test('a seed-mode run with no size is refused with the variable named', async () => {
  const host = benchHost();
  await assert.rejects(host.run({ PAPER_RECONCILER_BENCH_MODE: 'seed' }), /PAPER_RECONCILER_BENCH_SIZE must be a positive integer/);
});

// --- starting it --------------------------------------------------------------------------------

function scheduledFailure(host, env) {
  let job = null;
  const options = { ...host.options(env), setTimeout: (fn) => { job = fn; } };
  assert.equal(startDisposableBench(host.context, options), true);
  return { job: () => job(), options };
}

test('a scheduled run that throws writes its error as the result and quits Zotero', async () => {
  const host = benchHost();
  const { job } = scheduledFailure(host, { PAPER_RECONCILER_BENCH: '1', PAPER_RECONCILER_BENCH_RESULT: '' });
  // No result path: the throw is the missing variable, and there is nowhere to write it.
  await job();
  assert.deepEqual(host.written, {});
  assert.equal(host.quit, true);

  const other = benchHost();
  const second = scheduledFailure(other, { PAPER_RECONCILER_BENCH: '1', PAPER_RECONCILER_BENCH_PROFILE: '/home/me/profile' });
  await second.job();
  const written = JSON.parse(other.written['/tmp/paper-reconciler-bench.u/measure.json']);
  assert.equal(written.ok, false);
  assert.match(written.error, /disposable/);
  assert.equal(other.quit, true);
});

test('CONTROL: a scheduled run that throws, told not to quit, leaves Zotero running', async () => {
  const host = benchHost();
  const { job } = scheduledFailure(host, {
    PAPER_RECONCILER_BENCH: '1', PAPER_RECONCILER_BENCH_PROFILE: '/home/me/profile', PAPER_RECONCILER_BENCH_QUIT: '0'
  });
  await job();
  assert.equal(host.quit, false);
  assert.equal(JSON.parse(host.written['/tmp/paper-reconciler-bench.u/measure.json']).ok, false);
});

test('CONTROL: a failing result write does not replace the run\'s own failure with another throw', async () => {
  const host = benchHost();
  let job = null;
  const options = {
    ...host.options({ PAPER_RECONCILER_BENCH: '1', PAPER_RECONCILER_BENCH_PROFILE: '/home/me/profile' }),
    writeTextFile: async () => { throw new Error('disk full'); },
    setTimeout: (fn) => { job = fn; }
  };
  startDisposableBench(host.context, options);
  await job();
  assert.equal(host.quit, true);
});
