const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, applyMergePlan } = require('../plugin/core/duplicates');

test('buildMergePlan throws for empty group', () => {
  assert.throws(() => buildMergePlan([]), /requires at least one item/);
});

test('applyMergePlan throws when survivor missing', () => {
  const items = [{ key: 'A', libraryID: 1, title: 'A' }];
  const plan = { survivor: { key: 'B', libraryID: 1 }, mergeFrom: [], updates: {} };
  assert.throws(() => applyMergePlan(items, plan), /survivor not found/);
});

test('buildMergePlan refuses duplicate survivor refs', () => {
  assert.throws(
    () => buildMergePlan([
      { key: 'A', libraryID: 1, title: 'Paper', DOI: '' },
      { key: 'A', libraryID: 1, title: 'Paper', DOI: '10.1/x' }
    ]),
    /distinct items/
  );
});
