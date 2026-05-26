const test = require('node:test');
const assert = require('node:assert/strict');

const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');

test('applyMergePlans uses in-transaction save and moves duplicates to trash', async () => {
  const calls = [];
  const items = {
    '1:A': {
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: (k, v) => calls.push(['set', 'A', k, v]),
      save: async () => calls.push(['save', 'A']),
      saveTx: async () => { throw new Error('saveTx must not be used inside runTx'); }
    },
    '1:B': {
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      save: async function save() { calls.push(['save', 'B', this.deleted]); },
      eraseTx: async () => { throw new Error('eraseTx must not be used for duplicate reconciliation'); }
    }
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    runTx: async (fn) => fn()
  });

  assert.deepEqual(calls, [['set', 'A', 'DOI', '10.1/x'], ['save', 'A'], ['save', 'B', true]]);
});

test('applyMergePlans rejects attachment or note items before writing', async () => {
  const calls = [];
  const items = {
    '1:A': {
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: () => calls.push(['set']),
      save: async () => calls.push(['save'])
    },
    '1:B': {
      key: 'B',
      libraryID: 1,
      isRegularItem: () => false,
      isTopLevelItem: () => true,
      save: async () => calls.push(['save-b'])
    }
  };

  await assert.rejects(
    () => applyMergePlans([
      { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
    ], {
      getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
      runTx: async (fn) => fn()
    }),
    /regular top-level/
  );
  assert.deepEqual(calls, []);
});
