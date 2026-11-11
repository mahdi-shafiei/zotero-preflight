const test = require('node:test');
const assert = require('node:assert/strict');

const { createCitationKeyAllocator, createHealthScan } = require('../plugin/core/health');

// A generated citation key is the title's first three ASCII words and the year, with -2, -3, ...
// appended until it is free. The suffix search started again at -2 for every record, so k records
// sharing one base cost about k*k/2 set lookups. Measured with a synthetic 50,000 records sharing a
// title prefix: a health scan took 192 s, on main and on every branch since. A real library meets
// the same shape without any coincidence of titles: every title with no ASCII content -- Chinese,
// Cyrillic -- falls back to the one base `item-<year>`, so all of a year's such records share it.
//
// The allocator remembers, per base, the next suffix to try. That changes no key: a key once taken
// or handed out stays taken, so every suffix below the remembered one is still taken. These tests
// hold both halves -- the same keys as the old search, in a linear number of lookups.

// The search as it was, kept here as the reference the new one must agree with.
function referenceKeys(steps) {
  const existing = new Set();
  const out = [];
  for (const step of steps) {
    if (step.reserve) {
      existing.add(step.reserve);
      continue;
    }
    let candidate = step.base;
    let suffix = 2;
    while (existing.has(candidate)) {
      candidate = `${step.base}-${suffix}`;
      suffix += 1;
    }
    existing.add(candidate);
    out.push(candidate);
  }
  return out;
}

function allocatedKeys(steps) {
  const allocator = createCitationKeyAllocator();
  const out = [];
  for (const step of steps) {
    if (step.reserve) allocator.reserve(step.reserve);
    else out.push(allocator.allocate(step.base));
  }
  return out;
}

test('the allocator gives the same keys as the old search, pinned keys arriving midway included', () => {
  const steps = [
    { base: 'deep-learning-2015' },
    { base: 'deep-learning-2015' },
    { reserve: 'deep-learning-2015-3' },
    { base: 'deep-learning-2015' },
    { reserve: 'deep-learning-2015-6' },
    { base: 'deep-learning-2015' },
    { base: 'deep-learning-2015' },
    { base: 'item-2026' },
    { reserve: 'item-2026' },
    { base: 'item-2026' },
    { reserve: 'item-2026-4' },
    { base: 'item-2026' },
    { base: 'item-2026' },
    { base: 'other-base-1999' }
  ];
  assert.deepEqual(allocatedKeys(steps), referenceKeys(steps));
  assert.deepEqual(allocatedKeys(steps), [
    'deep-learning-2015', 'deep-learning-2015-2', 'deep-learning-2015-4', 'deep-learning-2015-5',
    'deep-learning-2015-7', 'item-2026', 'item-2026-2', 'item-2026-3', 'item-2026-5', 'other-base-1999'
  ]);
});

test('CONTROL: a base reserved before any key is allocated starts the suffixes at -2', () => {
  const steps = [{ reserve: 'a-b-c-2020' }, { base: 'a-b-c-2020' }, { base: 'a-b-c-2020' }];
  assert.deepEqual(allocatedKeys(steps), ['a-b-c-2020-2', 'a-b-c-2020-3']);
  assert.deepEqual(allocatedKeys(steps), referenceKeys(steps));
});

// Counts what the cost is made of, rather than timing it: a timing would measure the machine.
class CountingSet extends Set {
  constructor() {
    super();
    this.lookups = 0;
  }

  has(value) {
    this.lookups += 1;
    return super.has(value);
  }
}

test('allocating many keys on one base takes a linear number of lookups', () => {
  const taken = new CountingSet();
  const allocator = createCitationKeyAllocator(taken);
  const count = 2000;
  for (let index = 0; index < count; index += 1) allocator.allocate('item-2026');
  assert.equal(taken.size, count);
  assert.ok(taken.lookups <= 2 * count, `${taken.lookups} lookups for ${count} keys; the old search needed about ${count * count / 2}`);
});

test('CONTROL: the old search really is quadratic on the same input', () => {
  const taken = new CountingSet();
  const count = 2000;
  for (let index = 0; index < count; index += 1) {
    let candidate = 'item-2026';
    let suffix = 2;
    while (taken.has(candidate)) {
      candidate = `item-2026-${suffix}`;
      suffix += 1;
    }
    taken.add(candidate);
  }
  assert.ok(taken.lookups > count * count / 4, `the reference made ${taken.lookups} lookups`);
});

const snapshot = (key, title) => ({
  key,
  id: Number(key.replace(/\D/g, '')) || 1,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({ title, date: '2026-01-01' }[field] || ''),
  getTags: () => [],
  getCollections: () => [],
  getAttachments: () => []
});

test('records whose titles have no ASCII share item-<year>, and each gets its own valid key', async () => {
  // Distinct titles with no ASCII at all: an ASCII digit would survive asciiKeyText and become the
  // base (a first draft of this fixture numbered its titles 1..50 and so tested `1-2026`).
  const items = Array.from({ length: 50 }, (_, index) => snapshot(`K${index + 1}`, `氢气交换的速率${String.fromCharCode(0x4e00 + index)}`));
  const plan = await createHealthScan({ items });
  const keys = plan.actions
    .filter((action) => action.label === 'Add citation key')
    .map((action) => action.changes[0])
    .map((change) => change.fields?.citationKey ?? change.line);
  assert.equal(keys.length, 50);
  assert.equal(new Set(keys).size, 50, 'every key is distinct');
  assert.equal(keys[0], 'item-2026');
  assert.equal(keys[49], 'item-2026-50');
  assert.ok(keys.every((key) => /^[A-Za-z0-9:_-]+$/.test(key)));
});
