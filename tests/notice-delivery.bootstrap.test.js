const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');
const { zoteroNotifier } = require('./helpers/zotero-notifier');

// The host side of notice batching: bootstrap's repair runtime hands out Zotero
// notifier queues and delivers the held ones as ONE commit, against the notifier model in
// tests/helpers/zotero-notifier.js. What a real Zotero does with all this is the e2e leg's
// question.
//
// This file used to assert a split -- `item` `add` and `modify` delivered one id per commit, each
// in its own idle period, with the rest merged. Three versions of that schedule were measured on a
// 184,918-row library and every one paid a full re-sort of the list per item announced: 366.9 s of
// sorting for 7,147 changes, against ~2.0 s for one commit naming all of them.

async function deliveryRuntime() {
  const context = makeBootstrapContext();
  const Notifier = zoteroNotifier();
  context.Zotero.Notifier = Notifier;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return { runtime: context.PaperReconciler.repairApplyRuntime(() => null), Notifier };
}

const simple = ({ event, type, ids }) => `${event} ${type} ${ids.join(',')}`;

/** Listeners that take main-thread time, as Zotero's do: a busy wait, so `costMs` is a floor. */
function withListenerCost(Notifier, { costMs = 0 } = {}) {
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    const until = Date.now() + costMs;
    while (Date.now() < until) { /* the listener's work */ }
    return commit([].concat(queues));
  };
}

function itemQueue(runtime, Notifier, ids) {
  const queue = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', ids, null, queue);
  return queue;
}

test('a whole batch reaches Zotero as one commit, in the host\'s own order', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change1 = runtime.createNotifierQueue();
  Notifier.queue('add', 'collection', [5], null, change1);
  Notifier.queue('modify', 'item', [1], null, change1);
  Notifier.queue('add', 'collection-item', ['5-1'], null, change1);
  const change2 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [2], null, change2);
  Notifier.queue('add', 'collection-item', ['5-2'], null, change2);
  Notifier.queue('add', 'item-tag', ['2-9'], null, change2);

  await runtime.deliverNotices([change1, change2], 'final');

  // One notice per type and event, naming every item at once -- `modify item 1,2` where the split
  // produced `modify item 1` and `modify item 2`. The order is Zotero's own
  // (notifier.js:382-383), applied by its commit rather than re-implemented here.
  assert.deepEqual(Notifier.triggers.map(simple), [
    'add collection 5',
    'modify item 1,2',
    'add collection-item 5-1,5-2',
    'add item-tag 2-9'
  ]);
});

// A type change saves with notifierData {skipRenameFile: true}, which Zotero's auto-rename observer
// reads off the item's extraData (renameFiles.mjs:224) -- lose it and a file on disk is renamed
// that the preview never offered. In one merged notice each item keeps its own entry, keyed by id,
// and an item two changes named keeps the later change's data, which is what Zotero's own merge
// does (notifier.js:214-252).
test('each item keeps its own extra data through the merge, and is named once', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change1 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [1], { 1: { skipRenameFile: true } }, change1);
  Notifier.queue('modify', 'item', [3], { 3: { changed: { title: 'Old' } } }, change1);
  const change2 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [2], null, change2);
  Notifier.queue('modify', 'item', [3], { 3: { changed: { DOI: '10.1/old' } } }, change2);

  await runtime.deliverNotices([change1, change2], 'final');

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1,3,2'], 'each id once, in change order');
  const { data } = Notifier.triggers[0];
  assert.deepEqual(data[1], { skipRenameFile: true });
  assert.deepEqual(data[3], { changed: { DOI: '10.1/old' } }, 'the later change\'s data, as a merged commit keeps it');
  // Absent, not an empty object: a change queued with no extra data stores none, which is what
  // Zotero's own merge does (notifier.js:244-246 only writes a key when extraData is given). The
  // split used to synthesize `{}` per item, because it rebuilt each queue itself.
  assert.equal(data[2], undefined, 'nothing invented for an item whose change carried none');
});

// Event-level options are lifted to the top of a notice's data (notifier.js:233-240), so in one
// merged commit a change's option covers every item in it. That is what Zotero's own bulk commits
// do, and these two options only ever ask Zotero to do LESS -- skip the auto-sync, or delay it --
// so covering an item that did not ask for it costs that item a later sync, not a wrong write.
// Under the old split each item carried only its own change's options.
test('an event-level option covers the merged notice it is part of', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  const change1 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [1], { 1: { skipRenameFile: true }, skipAutoSync: true }, change1);
  const change2 = runtime.createNotifierQueue();
  Notifier.queue('modify', 'item', [2], null, change2);

  await runtime.deliverNotices([change1, change2], 'final');

  const { data } = Notifier.triggers[0];
  assert.equal(data.skipAutoSync, true);
  assert.deepEqual(data[1], { skipRenameFile: true }, 'per-item data stays per item');
  assert.deepEqual(data[2], {});
});

test('the delivery reports its one commit and what it cost', async () => {
  const { runtime, Notifier } = await deliveryRuntime();
  withListenerCost(Notifier, { costMs: 30 });
  const change = itemQueue(runtime, Notifier, [1, 2, 3]);
  Notifier.queue('add', 'collection-item', ['5-1', '5-2', '5-3'], null, change);

  const reported = await runtime.deliverNotices([change], 'final');

  assert.equal(reported.commits, 1);
  // A floor, not a value: bootstrap times deliveries with the real clock, so the listener's busy
  // wait is the least this can read. The exact figure is asserted where the clock is injected,
  // in tests/notice-delivery.test.js.
  assert.ok(reported.mergedMs >= 28, `the commit reported as ${reported.mergedMs} ms`);
});

test('a Zotero without notifier queues notifies at each commit, as it always did', async () => {
  const context = makeBootstrapContext();
  // A Notifier with no Queue: the capability check must refuse it rather than wire a runtime that
  // cannot hold anything.
  const Notifier = zoteroNotifier();
  delete Notifier.Queue;
  context.Zotero.Notifier = Notifier;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const runtime = context.PaperReconciler.repairApplyRuntime(() => null);
  assert.equal(runtime.createNotifierQueue, undefined, 'no queue type: no queues');
  assert.equal(runtime.deliverNotices, undefined);
});

test('CONTROL: a Zotero that does have the queue path gets the batching runtime', async () => {
  // The refusal above is only evidence if the same wiring accepts a host that can hold notices.
  const { runtime } = await deliveryRuntime();
  assert.equal(typeof runtime.createNotifierQueue, 'function');
  assert.equal(typeof runtime.deliverNotices, 'function');
});
