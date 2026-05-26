const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, applyMergePlan } = require('../plugin/core/duplicates');

test('buildMergePlan throws for empty group', () => {
  assert.throws(() => buildMergePlan([]), /requires at least one item/);
});

test('applyMergePlan throws when survivor missing', () => {
  const items = [{ key: 'A', title: 'A' }];
  const plan = { survivorKey: 'B', mergeFromKeys: [], updates: {} };
  assert.throws(() => applyMergePlan(items, plan), /survivor not found/);
});
