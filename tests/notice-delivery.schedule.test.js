const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeDelivery, MAX_IDLE_BUDGET_MS, IDLE_TIMEOUT_MS } = require('../plugin/modules/notice-delivery');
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
function delivery({ idleScript = [], costMs = 20, pace = undefined } = {}) {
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
  const api = createNoticeDelivery({
    Notifier, requestIdleCallback: idle.requestIdleCallback, now: () => clock, ...(pace === undefined ? {} : { pace })
  });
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

test('a period with less room than the cap is passed over; one with the cap is used', async () => {
  // Written against MAX_IDLE_BUDGET_MS rather than its value: this test had 50 ms periods in it,
  // and lowering the cap to 5 broke it while the invariant it protects did not change.
  const under = MAX_IDLE_BUDGET_MS - 1;
  const { api, Notifier, idle } = delivery({
    costMs: MAX_IDLE_BUDGET_MS * 4, // a delivery costing more than any period can hold
    idleScript: [
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false }, // room is 0 before the first delivery
      { timeRemaining: under, didTimeout: false },               // under the cap: passed over
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false },  // at the cap: used
      { timeRemaining: 0, didTimeout: true }                     // timed out: used whatever it has
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 1, 2],
    'the period under the cap delivered nothing'
  );
  assert.ok(idle.periods.every((period) => period.timeout === IDLE_TIMEOUT_MS), 'each asks to be run within the timeout');
});

// The comparison is `>=`, so a period holding exactly the room needed is enough. Asserted because
// a `>` would be invisible at every other value and would stall a window whose periods happen to
// be exactly as long as a delivery costs.
test('a period holding exactly the room needed is used', async () => {
  const { api, Notifier, idle } = delivery({
    costMs: MAX_IDLE_BUDGET_MS * 4,
    idleScript: [
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS - 1, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false }
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 2, 2],
    'exactly the cap is enough; one millisecond under it is not'
  );
});

test('a delivery slower than the budget still asks for only the budget', async () => {
  const { api, Notifier, idle } = delivery({
    costMs: 500, // a hundred times the cap
    idleScript: [
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS - 1, didTimeout: false },
      { timeRemaining: MAX_IDLE_BUDGET_MS, didTimeout: false }
    ]
  });

  await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(Notifier.triggers.length, 3, 'a 500 ms delivery must not stall the rest');
  assert.deepEqual(
    idle.periods.map((period) => period.triggersBefore),
    [0, 1, 2, 2],
    'room is clamped to the cap, so a period at the cap is enough and one under it is not'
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
    // Under the cap, so it is never room however often it arrives.
    setImmediate(() => callback({ timeRemaining: () => MAX_IDLE_BUDGET_MS - 1, didTimeout: false }));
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
    // Under the cap, so it is never room however often it arrives.
    setImmediate(() => callback({ timeRemaining: () => MAX_IDLE_BUDGET_MS - 1, didTimeout: false }));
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

// 46,073,204 idle requests for one apply, 48,244 per delivery, every one of them a period that
// arrived and was rejected for want of 50 ms. What those periods actually OFFER has never been
// measured, so lowering the cap would be guessing at a number. This reports it.
test('a delivery reports the most room any idle period offered it', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  // Periods of 3 ms, then one of 8: what a thread with frame-bound idle time looks like.
  const offers = [3, 3, 3, 8];
  let asked = 0;
  const requestIdleCallback = (callback) => {
    const offered = offers[Math.min(asked, offers.length - 1)];
    asked += 1;
    clock += 1;
    setImmediate(() => callback({ timeRemaining: () => offered, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 70; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', [1, 2], null, queue);

  const reported = await api.deliver([queue]);
  assert.equal(reported.items, 2);
  assert.equal(reported.maxRoomOfferedMs, 8, 'the best period it ever saw');
});

// The cap is what the room is clamped to, and 5 is a value a frame-bound period can offer where 50
// is the recommended maximum for a period (section 2 of the W3C requestIdleCallback spec). A period of 8 ms must satisfy it.
test('a period offering 8 ms satisfies the room, so the wait ends on its first period', async () => {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  let asked = 0;
  const requestIdleCallback = (callback) => {
    asked += 1;
    clock += 1;
    setImmediate(() => callback({ timeRemaining: () => 8, didTimeout: false }));
  };
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => { clock += 70; return commit([].concat(queues)); };
  const api = createNoticeDelivery({ Notifier, requestIdleCallback, now: () => clock });
  const queue = api.createQueue();
  Notifier.queue('modify', 'item', [1, 2, 3], null, queue);

  const reported = await api.deliver([queue]);
  assert.equal(reported.items, 3);
  // One request per one-item delivery. Under a 50 ms cap this was 8 ms short every time and spun
  // until the loop's deadline, which is 46 million dispatches at library scale.
  assert.equal(reported.idleRequests, 3, `asked ${reported.idleRequests} times`);
  assert.equal(reported.waitMs, 3, 'and waited one tick for each, not a budget');
});

// --- the unpaced regime, which exists to be measured against this one -------------------------
//
// A paced one-item commit and a back-to-back one are not the same measurement: on the real
// library the apply's 897 isolated deliveries sorted at 349.6 ms each while its 6,007
// back-to-back commits sorted at 10.6 ms, a factor of 30. So "would dropping the wait cut the
// sorting" is a question about a configuration, and the configuration has to exist before it can
// be measured. `pace: false` is that configuration and nothing else: the same splitting, the same
// order, the same commits, with the wait removed.

test('unpaced: the wait is gone, and every one-item commit still goes out in order', async () => {
  const { api, Notifier, idle } = delivery({ pace: false });
  const reported = await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1', 'modify item 2', 'modify item 3']);
  assert.deepEqual(idle.periods, [], 'no idle period was asked for at all');
  assert.equal(reported.items, 3);
  assert.equal(reported.waitMs, 0);
  assert.equal(reported.idleRequests, 0);
  // Reported, not inferred from the flag: a result read months later has to say which regime
  // produced it, because the two differ by 30x and the number alone cannot tell them apart.
  assert.equal(reported.paced, false);
});

test('CONTROL: the product paces by default, and says so', async () => {
  const { api, Notifier, idle } = delivery();
  const reported = await api.deliver([itemQueue(api, Notifier, [1, 2, 3])]);

  assert.equal(reported.paced, true);
  assert.equal(idle.periods.length, 3, 'one period per one-item delivery');
  assert.ok(reported.idleRequests > 0);
});
