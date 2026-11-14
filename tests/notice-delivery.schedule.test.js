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
