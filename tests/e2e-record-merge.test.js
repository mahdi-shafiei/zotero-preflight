const test = require('node:test');
const assert = require('node:assert/strict');

const { assessRecordMerge, RECORD_MERGE_SEED } = require('../plugin/modules/e2e-driver');

// The record-merge leg asks a real Zotero what only it can answer: that addTag, addToCollection,
// setField('dateAdded'), Zotero.Notes.replaceItemKey and the merge-tracking relation do what a
// merge needs of them. What readRecordMergeOutcome stores for a merge that carried everything: K is
// kept, D is trashed, and D's tag, collection, earlier date added and note all reach K.
function passing(overrides = {}) {
  return {
    ran: true,
    planned: true,
    summary: { applied: 1, failed: 0 },
    kept: 'K',
    survivor: 'K',
    trashed: ['D'],
    deleted: ['D'],
    survivorTags: ['kept tag', RECORD_MERGE_SEED.donorTag],
    survivorInCollection: true,
    survivorDateAdded: RECORD_MERGE_SEED.donorDateAdded,
    replacedRecorded: true,
    noteParent: 'K',
    ...overrides
  };
}

test('a merge that carried the tag, the collection, the date added, the relation and the note passes', () => {
  assert.equal(assessRecordMerge(passing()), true);
});

test('the seeded donor is the older record, so keeping the earliest date added is observable', () => {
  assert.ok(RECORD_MERGE_SEED.donorDateAdded < '2026-01-01 00:00:00');
});

for (const [what, overrides] of [
  ['the merge was not planned', { planned: false }],
  ['the apply failed', { summary: { applied: 0, failed: 1 } }],
  ['the donor was not trashed', { deleted: [] }],
  ['the donor\'s tag was dropped', { survivorTags: ['kept tag'] }],
  ['the donor\'s collection was dropped', { survivorInCollection: false }],
  ['the earliest date added was not kept', { survivorDateAdded: '2026-11-30 12:00:00' }],
  ['the merge-tracking relation was not added', { replacedRecorded: false }],
  ['the note stayed on the trashed record', { noteParent: 'D' }],
  ['the kept record is not the planned one', { survivor: 'D' }]
]) {
  test(`the leg fails when ${what}`, () => {
    assert.equal(assessRecordMerge(passing(overrides)), false);
  });
}

test('the leg fails open where the host cannot seed it, which the e2e script refuses', () => {
  assert.equal(assessRecordMerge({ ran: false, reason: 'no host' }), true);
});
