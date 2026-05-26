const test = require('node:test');
const assert = require('node:assert/strict');

const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');

test('applyMergePlans applies updates and delete hooks in order', async () => {
  const calls = [];
  const items = {
    A: { key: 'A', setField: (k, v) => calls.push(['set', 'A', k, v]), saveTx: async () => calls.push(['save', 'A']) },
    B: { key: 'B', eraseTx: async () => calls.push(['erase', 'B']) }
  };

  await applyMergePlans([
    { survivorKey: 'A', mergeFromKeys: ['B'], updates: { DOI: '10.1/x' } }
  ], {
    getItemByKey: (k) => items[k],
    runTx: async (fn) => fn()
  });

  assert.deepEqual(calls, [['set', 'A', 'DOI', '10.1/x'], ['save', 'A'], ['erase', 'B']]);
});
