const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, applyMergePlan } = require('../plugin/core/duplicates');

test('buildMergePlan chooses first item as survivor and fills empty fields', () => {
  const group = [
    { key: 'A', title: 'Paper', DOI: '', year: '' },
    { key: 'B', title: '', DOI: '10.1/x', year: '2024' }
  ];

  const plan = buildMergePlan(group);
  assert.equal(plan.survivorKey, 'A');
  assert.deepEqual(plan.updates, { DOI: '10.1/x', year: '2024' });
  assert.deepEqual(plan.mergeFromKeys, ['B']);
});

test('applyMergePlan applies updates and marks merged keys', () => {
  const items = [
    { key: 'A', title: 'Paper', DOI: '' },
    { key: 'B', title: '', DOI: '10.1/x' }
  ];
  const plan = { survivorKey: 'A', mergeFromKeys: ['B'], updates: { DOI: '10.1/x' } };

  const out = applyMergePlan(items, plan);
  assert.equal(out.survivor.DOI, '10.1/x');
  assert.deepEqual(out.mergedKeys, ['B']);
});
