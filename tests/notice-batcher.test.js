const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeBatcher } = require('../plugin/modules/notice-batcher');

// When the notices of committed changes reach Zotero's UI. The clock is fake: each
// change reports how long its own work took, and each delivery takes as long as the host says,
// so every figure below is a worked example, not a measurement.
function harness({ deliveryCostMs = [], reportedMergedMs = null } = {}) {
  let time = 0;
  const deliveries = [];
  const costs = [...deliveryCostMs];
  const batcher = createNoticeBatcher({
    now: () => time,
    deliver: async (queues, trigger) => {
      deliveries.push({ queues: queues.map((queue) => queue.id), trigger });
      time += costs.length ? costs.shift() : 0;
      return reportedMergedMs === null ? undefined : { mergedMs: reportedMergedMs };
    }
  });
  const change = async (id, workMs) => {
    time += workMs;
    await batcher.committed({ id, size: 1 }, workMs);
  };
  return { batcher, deliveries, change };
}

test('the first change\'s notices are delivered as soon as it commits', async () => {
  const { deliveries, change } = harness();
  await change('q1', 40);
  assert.deepEqual(deliveries, [{ queues: ['q1'], trigger: 'first' }]);
});

// k = 9: the next delivery comes once the work done since the last one reaches nine times what
// the last delivery cost. Here the first delivery costs 100 ms, so 900 ms of work is due: four
// 200 ms changes are 800 ms (not yet), the fifth makes 1,000 ms.
test('after the first, a batch is delivered once the work since the last reaches nine times its cost', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [100, 100] });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4', 'q5']) await change(id, 200);
  assert.equal(deliveries.length, 1, '800 ms of work is short of 9 x 100 ms');
  await change('q6', 200);
  assert.deepEqual(deliveries[1], { queues: ['q2', 'q3', 'q4', 'q5', 'q6'], trigger: 'k' });
});

// The cap: never more than 10 s of work between UI updates, whatever k asks for. A 5 s delivery
// would have k wait for 45 s of work; three 3 s changes are 9 s (not yet), the fourth makes 12 s.
test('no more than 10 s of work passes between deliveries, even when k would wait longer', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [5000, 5000] });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4']) await change(id, 3000);
  assert.equal(deliveries.length, 1, '9 s of work is under the cap');
  await change('q5', 3000);
  assert.deepEqual(deliveries[1], { queues: ['q2', 'q3', 'q4', 'q5'], trigger: 'cap' });
});

// Only the merged part of a delivery is amortized by batching: the one-item notices cost the same
// per change whatever the batch size, so timing batches by them would leave k unreachable (spec
// for notice batching). A delivery taking 1,000 ms that reports 100 ms merged is timed as 100 ms: 900 ms of work
// is due, the fifth 200 ms change -- where its wall time would have waited for the 10 s cap.
test('a delivery that reports its merged cost is timed by that, not by its wall time', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [1000, 1000], reportedMergedMs: 100 });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4', 'q5']) await change(id, 200);
  assert.equal(deliveries.length, 1);
  await change('q6', 200);
  assert.deepEqual(deliveries[1], { queues: ['q2', 'q3', 'q4', 'q5', 'q6'], trigger: 'k' });
});

// The rule follows the latest delivery, not the first: the view can change during an apply. The
// first delivery costs 100 ms (900 ms of work due), the second 20 ms (180 ms due): after it, two
// 100 ms changes are enough, where the first delivery's cost would have waited for nine.
test('the next delivery is timed by the cost of the most recent one', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [100, 20, 20] });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4', 'q5', 'q6']) await change(id, 200);
  assert.equal(deliveries.length, 2);
  await change('q7', 100);
  assert.equal(deliveries.length, 2, '100 ms is short of 9 x 20 ms');
  await change('q8', 100);
  assert.deepEqual(deliveries[2], { queues: ['q7', 'q8'], trigger: 'k' });
});

// A failed change's notices were discarded with its transaction, so it holds nothing -- but its
// time still passed without a UI update, and counts toward the next delivery.
test('a failed change counts as work but is never delivered, and an empty hold is not sent', async () => {
  const { batcher, deliveries, change } = harness({ deliveryCostMs: [5000, 5000] });
  await change('q1', 40);
  await batcher.failed(11000);
  assert.equal(deliveries.length, 1, 'nothing is held, so nothing is delivered');
  await change('q2', 10);
  assert.deepEqual(deliveries[1], { queues: ['q2'], trigger: 'cap' }, 'the failed change\'s 11 s counted');
});

test('finishing delivers whatever is still held, and nothing when nothing is', async () => {
  const { batcher, deliveries, change } = harness({ deliveryCostMs: [100] });
  await change('q1', 40);
  await change('q2', 50);
  await batcher.finish();
  assert.deepEqual(deliveries[1], { queues: ['q2'], trigger: 'final' });
  await batcher.finish();
  assert.equal(deliveries.length, 2, 'an empty hold is not delivered');
});
