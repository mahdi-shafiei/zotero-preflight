const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');
const { zoteroNotifier, idleScheduler } = require('./helpers/zotero-notifier');
const { MAX_IDLE_BUDGET_MS } = require('../plugin/modules/notice-delivery');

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
// `itemMs`, any other `mergedMs`. Busy waits, because bootstrap times deliveries with the real
// clock -- so `itemMs` is a FLOOR on what the delivery is measured to cost, never the value.
// `itemCosts` records what each one-item commit actually took, which is what the schedule's
// decisions are made against; an assertion that needs the exact figure belongs in
// tests/notice-delivery.schedule.test.js, where the clock is injected.
function withListenerCost(Notifier, { itemMs = 0, mergedMs = 0 } = {}) {
  const itemCosts = [];
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    const list = [].concat(queues);
    const oneItem = list.length === 1 && Object.keys(list[0]._queue).join() === 'item'
      && Object.values(list[0]._queue.item).every((entry) => entry.ids.length === 1);
    const started = Date.now();
    const until = started + (oneItem ? itemMs : mergedMs);
    while (Date.now() < until) { /* the listener's work */ }
    const result = await commit(list);
    if (oneItem) itemCosts.push(Date.now() - started);
    return result;
  };
  return { itemCosts };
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

// The room a period must have is what the last one-item delivery took, so through bootstrap --
// where the clock is Date.now and a listener cost is a busy wait -- the threshold is whatever the
// machine measured, not the 20 ms asked for.
//
// This test used to assert the whole schedule, [0, 1, 1, 2], which needed the measured cost to
// land in (5, 30]: above 5 so the 5 ms period is passed over, at most 30 so the 30 ms one is used.
// The lower bound holds by construction; the upper bound is a wall-clock race, and it was lost
// once at a load average of 27, when a 20 ms busy wait overshot 30 and the 30 ms period was
// passed over too. The window was not widened: the exact schedule moved to
// tests/notice-delivery.schedule.test.js, which injects the clock, and what is asserted here are
// the parts that hold at ANY measured cost.
test('an idle period too short for the last item is passed over, unless it timed out', async () => {
  const { runtime, Notifier, idle } = await deliveryRuntime({
    // Expressed against the cap, not its value: this script had 50/5/30 in it, chosen when the cap
    // was 50, and lowering the cap to 5 made the "too short" period room enough -- so the script
    // ran out before its timeout and the test failed on an assertion about the timeout.
    idleScript: [
      { timeRemaining: MAX_IDLE_BUDGET_MS * 2, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS - 1, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS * 2, didTimeout: false },
      { timeRemaining: 0, didTimeout: true }
    ]
  });
  const { itemCosts } = withListenerCost(Notifier, { itemMs: MAX_IDLE_BUDGET_MS * 4 });

  await runtime.deliverNotices([itemQueue(runtime, Notifier, [1, 2, 3])], 'k');

  // Progress, whatever the schedule did: every item is delivered, once, in order.
  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.ok(itemCosts.length === 3 && itemCosts.every((cost) => cost >= 20), `one-item costs were ${itemCosts}`);

  // The period under the cap is passed over at any measured cost: room is clamped to the cap, and
  // this period offers less than that. The only part of the old sequence that did not depend on
  // the machine.
  const tooShort = idle.periods.findIndex((period) => period.timeRemaining === MAX_IDLE_BUDGET_MS - 1);
  assert.ok(tooShort > 0, 'the scripted under-the-cap period should have been reached');
  assert.equal(
    idle.periods[tooShort].triggersBefore,
    idle.periods[tooShort - 1].triggersBefore + 1,
    'it delivered nothing: the count before it is the one before it plus the first delivery'
  );

  // A period that timed out delivers whatever room it reports -- progress on a window that never
  // idles. Independent of the clock.
  const timedOut = idle.periods.filter((period) => period.didTimeout);
  assert.equal(timedOut.length, 1, 'the scripted timeout should have been reached');
  assert.equal(
    Notifier.triggers.length,
    timedOut[0].triggersBefore + 1,
    'the timed-out period delivered the last item'
  );

  // And nothing was delivered in a period that had less room than the delivery before it cost.
  let room = 0;
  let delivered = 0;
  for (const period of idle.periods) {
    const deliveredHere = period.triggersBefore > delivered;
    if (deliveredHere) {
      assert.ok(
        period.didTimeout || period.timeRemaining >= room,
        `a period with ${period.timeRemaining} ms delivered although the last item cost ${room} ms`
      );
      room = Math.min(itemCosts[period.triggersBefore - 1] ?? room, MAX_IDLE_BUDGET_MS);
      delivered = period.triggersBefore;
    }
  }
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
