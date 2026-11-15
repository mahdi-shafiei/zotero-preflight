const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeDelivery } = require('../plugin/modules/notice-delivery');
const { zoteroNotifier, idleScheduler } = require('../tests/helpers/zotero-notifier');

// Which idle period a one-item notice is delivered in, with the clock under the test's control.
//
// `createNoticeDelivery` takes `now` as a host dependency precisely so this is decidable: `room`
// is `Math.min(itemMs, MAX_IDLE_BUDGET_MS)` where `itemMs` is the MEASURED cost of the previous
// one-item delivery, so a test that simulates that cost with a busy wait on the real clock is
// asserting against a number the machine decides. The bootstrap-level test used to do exactly
// that -- a 20 ms busy wait compared against a scripted 30 ms period -- and it failed once under
// a load average of 27 when the wait overshot 30 and the 30 ms period was passed over too. The
// schedule is pinned here instead, where 20 means 20.

/** A delivery whose one-item commits cost exactly `costMs` on a clock only this test advances. */
function delivery({ idleScript = [], costMs = 20 } = {}) {
  const Notifier = zoteroNotifier();
  const idle = idleScheduler(Notifier, idleScript);
  let clock = 1_000;
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    const list = [].concat(queues);
    const oneItem = list.length === 1
      && Object.keys(list[0]._queue).join() === 'item'
      && Object.values(list[0]._queue.item).every((entry) => entry.ids.length === 1);
    clock += oneItem ? costMs : 0;
    return commit(list);
  };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback: idle.requestIdleCallback, now: () => clock });
  return { api, Notifier, idle };
}

function itemQueue(api, Notifier, ids) {
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', ids, null, queue);
  return queue;
}

const simple = ({ event, type, ids }) => `${event} ${type} ${ids.join(',')}`;

test('CONTROL: with room in every period, each item is delivered in its own', async () => {
  const { api, Notifier, idle } = delivery({ idleScript: [] });
  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);
  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(idle.periods.map((period) => period.triggersBefore), [0, 1, 2]);
});

test('a period with less room than the last delivery took is passed over; one with more is used', async () => {
  const { api, Notifier, idle } = delivery({
    costMs: 20,
    idleScript: [
      { timeRemaining: 50, didTimeout: false }, // room is 0 before the first delivery
      { timeRemaining: 5, didTimeout: false },  // 5 < 20: passed over
      { timeRemaining: 30, didTimeout: false }, // 30 >= 20: used
      { timeRemaining: 0, didTimeout: true }    // timed out: used whatever it has
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 1, 2],
    'the 5 ms period delivered nothing'
  );
  assert.ok(idle.periods.every((period) => period.timeout === 100), 'each asks to be run within RAIL\'s 100 ms');
});

// The comparison is `>=`, so a period holding exactly the room needed is enough. Asserted because
// a `>` would be invisible at every other value and would stall a window whose periods happen to
// be exactly as long as a delivery costs.
test('a period holding exactly the room needed is used', async () => {
  const { api, Notifier, idle } = delivery({
    costMs: 20,
    idleScript: [
      { timeRemaining: 50, didTimeout: false },
      { timeRemaining: 20, didTimeout: false },
      { timeRemaining: 19, didTimeout: false },
      { timeRemaining: 20, didTimeout: false }
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 2, 2],
    'exactly 20 is enough for a 20 ms delivery; 19 is not'
  );
});

// A delivery slower than RAIL's chunk budget must not demand more than that budget, or one slow
// commit stops every later one until a period offers more room than the API ever promises --
// requestIdleCallback caps timeRemaining at 50 ms.
test('a delivery slower than the budget still asks for only the budget', async () => {
  const { api, Notifier, idle } = delivery({
    costMs: 500,
    idleScript: [
      { timeRemaining: 50, didTimeout: false },
      { timeRemaining: 50, didTimeout: false },
      { timeRemaining: 49, didTimeout: false },
      { timeRemaining: 50, didTimeout: false }
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(Notifier.triggers.length, 3, 'a 500 ms delivery must not stall the rest');
  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 2, 2],
    'room is capped at the 50 ms budget, so a full period is enough and 49 is not'
  );
});

test('the reported longest one-item cost is the measured one', async () => {
  const { api, Notifier } = delivery({ costMs: 20 });
  const result = await api.deliver([itemQueue(api, Notifier, [1, 2])]);
  assert.equal(result.items, 2);
  assert.equal(result.longestItemMs, 20);
});

// The refused real-library leg of 2026-11-14 reported 20 deliveries costing 752.5 s between them,
// of which the merged commits were 0 ms and the longest one-item commits summed to 21.4 s: 97% of
// the time was in neither field, so it sat in the one place a delivery does not time, the await on
// an idle period. Inferring the dominant term by subtraction is not measuring it.
test('a delivery reports the time it spent waiting for idle periods, not only its commits', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  // Every idle request costs wall clock before the callback arrives -- a window that is not idling.
  const requestIdleCallback = (callback) => {
    clock += 250;
    setImmediate(() => callback({ timeRemaining: () => 50, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 20; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', [1, 2], null, queue);

  const reported = await api.deliver([queue]);
  assert.equal(reported.items, 2, 'two one-item deliveries');
  assert.equal(reported.waitMs, 500, '250 ms of waiting before each');
  assert.equal(reported.itemsMs, 40, 'and 20 ms of commit in each');
  assert.equal(reported.longestItemMs, 20);
  // The decomposition closes: a delivery's total is its merged commits, its one-item commits and
  // its waiting, with nothing left to infer.
  assert.equal(reported.mergedMs + reported.itemsMs + reported.waitMs, 540);
});

test('a delivery that never waits reports no waiting, rather than omitting the field', async () => {
  const { api, Notifier } = delivery({ idleScript: [{ timeRemaining: 50, didTimeout: false }] });
  const queue = api.createQueue();
  Notifier.queue('add', 'collection', [7], null, queue);
  const reported = await api.deliver([queue]);
  assert.equal(reported.waitMs, 0, 'a merged-only delivery waits for nothing');
  assert.equal(reported.itemsMs, 0);
  assert.equal(reported.items, 0);
});

// Measured on a 389,224-item library with the machine demonstrably unloaded (load peaked 5.22
// against a limit of 8): 20 deliveries spent 1,048.4 s of their 1,057.2 s waiting here, ~52 s
// each, with one one-item delivery per batch. The spec's claim that "a timeout guarantees progress
// on a window that never idles" holds for ONE request and not for the loop around it: each
// iteration starts a fresh timeout, so a window that idles often but only briefly never reports
// didTimeout and never offers the room either. `room` is min(itemMs, 50) and itemMs measured
// 375-922 ms at this size, so the loop demands a 50 ms contiguous idle window on a thread doing
// ~41 ms re-sorts.
test('a window whose idle periods never have room still delivers, at the timeout\'s pace', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  let asked = 0;
  // Idle periods arrive promptly and are always too short: didTimeout never fires, the room is
  // never there. The abort is the detector -- a loop with no overall deadline spins forever, and a
  // hanging test is a worse detector than one that fails.
  const requestIdleCallback = (callback) => {
    asked += 1;
    if (asked > 500) throw new Error(`idlePeriodWithRoom never gave up: ${asked} idle requests`);
    clock += 5;
    setImmediate(() => callback({ timeRemaining: () => 10, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 400; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  // TWO ids, because `itemMs` starts at 0: the first one-item delivery demands no room at all and
  // any period satisfies it. Only from the second does `room` become min(measured, 50) -- which is
  // the case the real library hits for 19 of its 20 deliveries.
  Notifier.queue('modify', 'item', [1, 2], null, queue);

  const reported = await api.deliver([queue]);
  assert.equal(reported.items, 2, 'both notices were delivered');
  // The second delivery waits its budget over however many short periods, then proceeds: ~100 ms
  // at 5 ms a request is about 20 of them, plus the first delivery's single request.
  assert.ok(asked <= 30, `gave up after ${asked} idle requests`);
  assert.ok(reported.waitMs >= 100, `waited ${reported.waitMs} ms, which should reach the budget`);
  assert.ok(reported.waitMs <= 160, `waited ${reported.waitMs} ms, which overshoots the budget`);
});

// Two explanations fit a 48 s wait equally well, and they need different fixes: a loop spinning
// through thousands of short idle periods, or ONE idle callback that never arrives. The deadline
// added in 704380a only bounds the first -- `now() >= until` runs after the await resolves, so a
// single starved callback sails past it. `waitMs` alone cannot tell them apart, which is why the
// count and the longest single gap are reported too.
test('a delivery reports how many idle periods it asked for and the longest single gap', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  // Periods arrive every 5 ms and are always too short: the spin case.
  const requestIdleCallback = (callback) => {
    clock += 5;
    setImmediate(() => callback({ timeRemaining: () => 10, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 400; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', [1, 2], null, queue);

  const reported = await api.deliver([queue]);
  // One request for the first delivery (room 0), then the budget's worth for the second.
  assert.ok(reported.idleRequests >= 20, `asked ${reported.idleRequests} times`);
  assert.equal(reported.longestIdleGapMs, 5, 'every period arrived in 5 ms: this is a spin');
});

test('CONTROL: one starved callback is told apart from a spin, by the same two fields', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  // A single callback that takes 48 s to arrive: the rival explanation. The loop's deadline cannot
  // help here, and these fields are what say so.
  const requestIdleCallback = (callback) => {
    clock += 48_000;
    setImmediate(() => callback({ timeRemaining: () => 500, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 400; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', [1, 2], null, queue);

  const reported = await api.deliver([queue]);
  assert.equal(reported.idleRequests, 2, 'one request per one-item delivery, not thousands');
  assert.equal(reported.longestIdleGapMs, 48_000, 'and the gap is the whole wait');
  assert.ok(reported.waitMs >= 96_000, 'which the deadline did nothing about');
});
