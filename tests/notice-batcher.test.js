const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeBatcher } = require('../plugin/modules/notice-batcher');

// When the notices of committed changes reach Zotero's UI. The clock is fake: each
// change reports how long its own work took, and each delivery takes as long as the host says,
// so every figure below is a worked example, not a measurement.
// `deliveryCost(items)` is the other shape a real delivery has, and the one the batching rule is
// about: what a delivery costs depends on how many items it carries, and NOT linearly. Measured at
// 184,918 rows over three accepted runs, a delivery holding one item cost 350-367 ms while an item
// inside a back-to-back run of them cost 10-11 ms. A fake charging the same per item either way
// would make every batching question come out right for free -- and would have let the defect
// below through, since under it a one-change delivery is cheap.
function harness({ deliveryCostMs = [], reportedMergedMs = null, deliveryCost = null } = {}) {
  let time = 0;
  // Kept apart from the clock so a test can state the share of the run that went on delivering,
  // which is what the batching rule is written in terms of.
  let delivering = 0;
  const deliveries = [];
  const costs = [...deliveryCostMs];
  const batcher = createNoticeBatcher({
    now: () => time,
    deliver: async (queues, trigger) => {
      deliveries.push({ queues: queues.map((queue) => queue.id), trigger });
      const cost = deliveryCost ? deliveryCost(queues.length) : (costs.length ? costs.shift() : 0);
      delivering += cost;
      time += cost;
      return reportedMergedMs === null ? undefined : { mergedMs: reportedMergedMs };
    }
  });
  const change = async (id, workMs) => {
    time += workMs;
    await batcher.committed({ id, size: 1 }, workMs);
  };
  return { batcher, deliveries, change, elapsedMs: () => time, deliveringMs: () => delivering };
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

// 🚨 This used to assert the opposite -- that a delivery is timed by the MERGED part it reports,
// because "the one-item notices cost the same per change whatever the batch size, so timing
// batches by them would leave k unreachable". **That premise was measured and is
// false.** The same one-item commit costs 350-367 ms alone and 10-11 ms inside a back-to-back run
// of them, three accepted runs at 184,918 rows, so the per-item part IS amortized by batching --
// by a factor of 36 -- and it is the part that dominates.
//
// The cost of believing it: `mergedMs` is 0 for a batch holding no collection, search or tag
// notices, so the rule became `work >= 9 * 0`, true after the very next change, and the delivery
// it then made was empty-merged too. 896 of 897 single-change deliveries measured exactly 0.
test('a delivery is timed by everything it cost, including its one-item commits', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [1000, 1000], reportedMergedMs: 100 });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4', 'q5']) await change(id, 200);
  // The discriminating assertion: timed by the merged 100 ms, the second delivery would be due at
  // 900 ms of work, which these four changes passed.
  assert.equal(deliveries.length, 1, '800 ms of work is nowhere near 9 x 1,000 ms');
  for (const id of ['q6', 'q7', 'q8', 'q9']) await change(id, 2000);
  assert.equal(deliveries.length, 1, '8.8 s of work is still short of 9 x 1,000 ms');
  await change('q10', 2000);
  assert.equal(deliveries[1].trigger, 'k', 'k at 10.8 s, before the 10 s cap could fire');
  assert.deepEqual(deliveries[1].queues, ['q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10']);
});

// The regression test for the defect itself, in the terms it was measured in: a delivery whose
// merged part is empty must not stop the batching. Under the old clock this reported 2 deliveries
// -- one per change, forever -- and on the real library that was 897 of them, 13% of the changes
// carrying 329.6 s of the 380.1 s of sorting.
test('a delivery with an empty merged part does not stop the batching', async () => {
  const { deliveries, change } = harness({ deliveryCostMs: [400, 400], reportedMergedMs: 0 });
  await change('q1', 40);
  for (const id of ['q2', 'q3', 'q4']) await change(id, 1000);
  assert.equal(deliveries.length, 1, '3 s of work is short of 9 x 400 ms');
  await change('q5', 1000);
  assert.deepEqual(deliveries[1], { queues: ['q2', 'q3', 'q4', 'q5'], trigger: 'k' });
});

// The steady state, against the rule's OWN objective rather than a count read off the run:
// "a batch is delivered once the work done since the last delivery reaches k times what that
// delivery cost, so delivering takes about 1/(1+k) of the apply -- 10% at k = 9".
//
// The cost model is the measured one: 367 ms for a delivery holding a single item, 11 ms an item
// for a back-to-back run of them. The changes cost 91 ms each, which is what the rule carrying
// 5,000 of the real apply's 7,147 changes costs. Under the old clock every delivery here holds one
// change, so delivering is 200 x 367 ms against 18.2 s of work -- 80% of the run, which is the
// defect in the units the rule is written in.
test('delivering stays near the share the rule promises, instead of taking most of the run', async () => {
  const lone = 367;
  const { batcher, deliveries, change, elapsedMs, deliveringMs } = harness({
    reportedMergedMs: 0,
    deliveryCost: (items) => (items === 1 ? lone : items * 11)
  });
  for (let i = 1; i <= 200; i += 1) await change(`q${i}`, 91);
  // The apply ends: the tail is held until then, and it is part of what delivering cost.
  await batcher.finish();

  const share = deliveringMs() / elapsedMs();
  assert.ok(share < 0.15, `delivering took ${(share * 100).toFixed(1)}% of the run`);
  const sizes = deliveries.map((delivery) => delivery.queues.length);
  assert.equal(sizes[0], 1, 'the first change is delivered at once, for early feedback');
  // Mechanical floor, not a measured one: after that first 367 ms delivery, k is due at 3,303 ms
  // of work, which is 36 changes of 91 ms.
  assert.ok(Math.max(...sizes) >= 30, `largest batch ${Math.max(...sizes)} changes`);
  // Every change delivered exactly once, in order: a rule that dropped or repeated one would
  // satisfy the share and the sizes above.
  assert.deepEqual(deliveries.flatMap((delivery) => delivery.queues),
    Array.from({ length: 200 }, (_, i) => `q${i + 1}`));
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
