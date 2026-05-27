const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, applyMergePlan } = require('../plugin/core/duplicates');

test('buildMergePlan chooses first item as survivor and fills empty fields', () => {
  const group = [
    { key: 'A', libraryID: 1, title: 'Paper', DOI: '', year: '', arxivId: '' },
    { key: 'B', libraryID: 1, title: '', DOI: '10.1/x', year: '2024', arxivId: '2401.12345' }
  ];

  const plan = buildMergePlan(group);
  assert.deepEqual(plan.survivor, { key: 'A', libraryID: 1 });
  assert.deepEqual(plan.updates, { DOI: '10.1/x' });
  assert.deepEqual(plan.mergeFrom, [{ key: 'B', libraryID: 1 }]);
});

test('applyMergePlan applies updates and marks merged keys', () => {
  const items = [
    { key: 'A', libraryID: 1, title: 'Paper', DOI: '' },
    { key: 'B', libraryID: 1, title: '', DOI: '10.1/x' }
  ];
  const plan = { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } };

  const out = applyMergePlan(items, plan);
  assert.equal(out.survivor.DOI, '10.1/x');
  assert.deepEqual(out.mergedRefs, [{ key: 'B', libraryID: 1 }]);
});

test('buildMergePlan refuses to merge items across libraries', () => {
  assert.throws(
    () => buildMergePlan([
      { key: 'A', libraryID: 1, title: 'Paper', DOI: '' },
      { key: 'B', libraryID: 2, title: 'Paper', DOI: '10.1/x' }
    ]),
    /same library/
  );
});
