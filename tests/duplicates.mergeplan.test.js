const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, applyMergePlan } = require('../plugin/core/duplicates');

// This asserted that the FIRST item survives, which was the defect: the group arrives in Zotero's
// selection order, so that made the user's click order decide which record went to the trash.
// B survives here because it was added more recently (the default kept-record preference without a
// registrar), and A's title is carried onto it. See tests/merge-survivor.test.js and
// tests/kept-record.test.js for the ordered rule.
test('buildMergePlan keeps by the preference and carries what the kept record lacks', () => {
  const group = [
    { key: 'A', libraryID: 1, title: 'Paper', DOI: '', year: '', arxivId: '', dateAdded: '2023-01-01 10:00:00' },
    { key: 'B', libraryID: 1, title: '', DOI: '10.1/x', year: '2024', arxivId: '2401.12345', dateAdded: '2025-01-01 10:00:00' }
  ];

  const plan = buildMergePlan(group);
  assert.deepEqual(plan.survivor, { key: 'B', libraryID: 1 });
  assert.deepEqual(plan.updates, { title: 'Paper' });
  assert.deepEqual(plan.mergeFrom, [{ key: 'A', libraryID: 1 }]);
  // These entries carry no itemType, so the fields that are only valid on some types are not
  // carried at all -- an unknown type cannot prove the survivor accepts them.
  assert.deepEqual(buildMergePlan([...group].reverse()), plan, 'and the input order decides nothing');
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
