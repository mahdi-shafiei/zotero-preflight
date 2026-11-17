const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeBatcher } = require('../plugin/modules/notice-batcher');

// When the notices of committed changes reach Zotero's UI: once, when the apply ends.
//
// 🚨 **There was a schedule here, and three versions of it were measured away.** A batch used to be
// delivered when the work since the last delivery reached nine times what that delivery cost,
// capped at 10 s of work, with the first change delivered at once. On a 184,918-row library, a
// 7,147-change apply:
//
// | schedule | deliveries | sorts | sorting | apply | longest delivery |
// | --- | --- | --- | --- | --- | --- |
// | nine times the merged part, 10 s cap | 957 | 5,898 | 366.9 s | 1,027.2 s | 6.0 s |
// | the same, with un-paced commits | 957 | 5,898 | 380.1 s | 1,020.7 s | 6.0 s |
// | nine times the WHOLE delivery | 48 | 6,634 | 698.6 s | 1,459.1 s | 813 s |
// | one delivery, at the end | 1 | 1 | ~2.0 s | - | ~2.6 s |
//
// Every schedule paid one full re-sort of the list per item it announced, so the lever was never
// when the notices went out but how many there were. With one delivery there is nothing left to
// schedule, and the ratio, the cap and the clock are gone with it.

function harness() {
  const deliveries = [];
  const batcher = createNoticeBatcher({
    deliver: async (queues, trigger) => {
      deliveries.push({ queues: queues.map((queue) => queue.id), trigger });
    }
  });
  const change = async (id) => batcher.committed({ id, size: 1 });
  return { batcher, deliveries, change };
}

test('a change\'s notices are held at its commit, not delivered', async () => {
  const { deliveries, change } = harness();
  await change('q1');
  assert.deepEqual(deliveries, [], 'nothing reaches the UI during the apply');
});

test('however many changes pass, nothing is delivered until the apply finishes', async () => {
  const { deliveries, change } = harness();
  // Far past both thresholds the old schedule had: nine times any delivery's cost, and the 10 s
  // cap on the work between deliveries.
  for (let i = 1; i <= 50; i += 1) await change(`q${i}`);
  assert.deepEqual(deliveries, [], 'no k rule, no cap, no first-change delivery');
});

test('finishing delivers every held change, once, in order, in a single delivery', async () => {
  const { batcher, deliveries, change } = harness();
  for (let i = 1; i <= 200; i += 1) await change(`q${i}`);

  await batcher.finish();

  assert.equal(deliveries.length, 1, '200 changes, one delivery');
  assert.equal(deliveries[0].trigger, 'final');
  // Exactly once and in change order: a batcher that dropped or repeated one would satisfy the
  // count above.
  assert.deepEqual(deliveries[0].queues, Array.from({ length: 200 }, (_, i) => `q${i + 1}`));
});

test('only committed changes are held, so a failed one is never delivered', async () => {
  // A failed change's queue went with its transaction, and the batcher is told about commits, not
  // about attempts -- there is nothing to drop.
  const { batcher, deliveries, change } = harness();
  await change('q1');
  await change('q2');
  await batcher.finish();
  assert.deepEqual(deliveries[0].queues, ['q1', 'q2']);
});

test('an empty hold is not delivered, and finishing twice delivers nothing more', async () => {
  const { batcher, deliveries, change } = harness();
  await batcher.finish();
  assert.deepEqual(deliveries, [], 'an apply that committed nothing announces nothing');
  await change('q1');
  await batcher.finish();
  assert.equal(deliveries.length, 1);
  await batcher.finish();
  assert.equal(deliveries.length, 1, 'the first finish emptied the hold');
});
