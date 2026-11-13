const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');
const { zoteroNotifier, idleScheduler } = require('./helpers/zotero-notifier');

// The host side of notice batching: bootstrap's repair runtime hands out
// Zotero notifier queues and delivers held ones, against the notifier model in
// tests/helpers/zotero-notifier.js. What a real Zotero does with all this is the e2e leg's question.

async function deliveryRuntime({ idleScript = [] } = {}) {
  const context = makeBootstrapContext();
  const Notifier = zoteroNotifier();
  const idle = idleScheduler(Notifier, idleScript);
  context.Zotero.Notifier = Notifier;
  context.requestIdleCallback = idle.requestIdleCallback;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  return { runtime: context.PaperReconciler.repairApplyRuntime(() => null), Notifier, idle };
}

const simple = ({ event, type, ids }) => `${event} ${type} ${ids.join(',')}`;

// Listeners that take main-thread time, as Zotero's do: a commit holding one item notice costs
// `itemMs`, any other `mergedMs`. Busy waits, because bootstrap times deliveries with the real clock.
function withListenerCost(Notifier, { itemMs = 0, mergedMs = 0 } = {}) {
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    const list = [].concat(queues);
    const oneItem = list.length === 1 && Object.keys(list[0]._queue).join() === 'item'
      && Object.values(list[0]._queue.item).every((entry) => entry.ids.length === 1);
    const until = Date.now() + (oneItem ? itemMs : mergedMs);
    while (Date.now() < until) { /* the listener's work */ }
    return commit(list);
  };
}

function itemQueue(runtime, Notifier, ids) {
  const queue = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', ids, null, queue);
  return queue;
}

test('a delivery reaches Zotero in its commit order, item changes one at a time and the rest merged', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change1 = runtime.createNotifierQueue();
  Notifier.queue('add', 'collection', [5], null, change1);
  Notifier.queue('modify', 'item', [1], null, change1);
  Notifier.queue('add', 'collection-item', ['5-1'], null, change1);
  const change2 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [2], null, change2);
  Notifier.queue('add', 'collection-item', ['5-2'], null, change2);
  Notifier.queue('add', 'item-tag', ['2-9'], null, change2);

  await runtime.deliverNotices([change1, change2], 'k');

  assert.deepEqual(Notifier.triggers.map(simple), [
    'add collection 5',
    'modify item 1',
    'modify item 2',
    'add collection-item 5-1,5-2',
    'add item-tag 2-9'
  ]);
});

// A type change saves with notifierData {skipRenameFile: true}, which Zotero's auto-rename observer
// reads off the item's extraData (renameFiles.mjs:224) -- lose it and a file on disk is renamed
// that the preview never offered. Delivered one at a time, each item keeps its own data; an item
// two changes named is heard once, where Zotero's merged commit would put it (its first change) and
// with the data it would keep (the last change's). Event-level options belong to a queue entry,
// so every item of that change carries them (notifier.js:233-240); an item carries the options of
// each change that named it and of no other -- they only ever ask Zotero to do less.
test('each item keeps its own extra data and its changes\' options, and is heard once', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change1 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [1], { 1: { skipRenameFile: true } }, change1);
  Notifier.queue('modify', 'item', [3], { 3: { changed: { title: 'Old' } }, skipAutoSync: true }, change1);
  const change2 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [2], null, change2);
  Notifier.queue('modify', 'item', [3], { 3: { changed: { DOI: '10.1/old' } } }, change2);

  await runtime.deliverNotices([change1, change2], 'k');

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 3', 'modify item 2']);
  const dataOf = (id) => Notifier.triggers.find((trigger) => trigger.ids[0] === id).data;
  assert.deepEqual(dataOf(1), { 1: { skipRenameFile: true }, skipAutoSync: true }, 'its change\'s option covers it');
  assert.deepEqual(
    dataOf(3),
    { 3: { changed: { DOI: '10.1/old' } }, skipAutoSync: true },
    'the last change\'s data, as a merged commit keeps it, and the option of the first change that named it'
  );
  // Zotero's own commit stores an empty object under a lone id (notifier.js:244-246), so {} is all
  // item 2 may carry: no option borrowed from the other change.
  assert.deepEqual(dataOf(2), { 2: {} }, 'no data or option invented for an item whose change had none');
});

// One-item deliveries yield to the UI between them: each waits for an idle period of
// its own, so input and painting get every gap. Three items: three periods, one item in each.
test('each one-item delivery waits for an idle period of its own', async () => {
  const { runtime, Notifier, idle } = await deliveryRuntime();
  await runtime.deliverNotices([itemQueue(runtime, Notifier, [1]), itemQueue(runtime, Notifier, [2, 3])], 'k');

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(idle.periods.map((period) => period.triggersBefore), [0, 1, 2], 'one item heard per idle period');
  assert.ok(idle.periods.every((period) => period.timeout === 100), 'each asks to be run within RAIL\'s 100 ms');
});

// The room a period must have is what the last one-item delivery took. Item 1 takes ~20 ms; a
// period with 5 ms left is passed over, one with 30 ms is used, and one that timed out is used
// whatever it has left -- progress on a window that never idles.
test('an idle period too short for the last item is passed over, unless it timed out', async () => {
  const { runtime, Notifier, idle } = await deliveryRuntime({
    idleScript: [
      { timeRemaining: 50, didTimeout: false },
      { timeRemaining: 5, didTimeout: false },
      { timeRemaining: 30, didTimeout: false },
      { timeRemaining: 0, didTimeout: true }
    ]
  });
  withListenerCost(Notifier, { itemMs: 20 });

  await runtime.deliverNotices([itemQueue(runtime, Notifier, [1, 2, 3])], 'k');

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(idle.periods.map((period) => period.triggersBefore), [0, 1, 1, 2], 'the 5 ms period delivered nothing');
});

// Only the merged part is shared by a batch, so only it may time the next batch: three
// items at ~20 ms each and merged notices at ~30 ms report ~30 ms, not ~90.
test('a delivery reports the cost of its merged part alone, and its one-item deliveries apart', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  withListenerCost(Notifier, { itemMs: 20, mergedMs: 30 });
  const change = itemQueue(runtime, Notifier, [1, 2, 3]);
  Notifier.queue('add', 'collection-item', ['5-1', '5-2', '5-3'], null, change);

  const reported = await runtime.deliverNotices([change], 'k');

  assert.equal(reported.items, 3);
  assert.ok(reported.mergedMs >= 28 && reported.mergedMs < 55, `merged part reported as ${reported.mergedMs} ms`);
  assert.ok(reported.longestItemMs >= 18, `longest item reported as ${reported.longestItemMs} ms`);
});

test('a Zotero without notifier queues, or a scope without requestIdleCallback, notifies at each commit', async () => {
  const context = makeBootstrapContext();
  context.Zotero.Notifier = zoteroNotifier();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  const runtime = context.PaperReconciler.repairApplyRuntime(() => null);
  assert.equal(runtime.createNotifierQueue, undefined, 'no requestIdleCallback: no queues');
  assert.equal(runtime.deliverNotices, undefined);
});

test('the event-level options a change was queued with travel with each of its items', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [1], { 1: { skipRenameFile: true }, skipAutoSync: true }, change);

  await runtime.deliverNotices([change], 'first');

  assert.deepEqual(Notifier.triggers[0].data, { 1: { skipRenameFile: true }, skipAutoSync: true });
});
