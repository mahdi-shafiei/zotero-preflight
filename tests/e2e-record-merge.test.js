const test = require('node:test');
const assert = require('node:assert/strict');

const { assessRecordMerge, RECORD_MERGE_SEED, mergeNoteAcrossUndo } = require('../plugin/modules/e2e-driver');
const { fakeUndoHistory } = require('./helpers/fake-undo-history');
const { MERGE_NOTE_HEADING } = require('../plugin/core/duplicates');
const { CITED_FIELDS } = require('../plugin/core/cited-fields');

const citedFieldTotal = () => Object.values(CITED_FIELDS).reduce((sum, entry) => sum + entry.fields.length + entry.roles.length, 0);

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
    survivorDate: RECORD_MERGE_SEED.donorDate,
    survivorArchive: RECORD_MERGE_SEED.donorArchive,
    mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><ul><li><strong>URL</strong>: ${RECORD_MERGE_SEED.donorUrl} <em>(from a title, D)</em></li>`
      + `<li><strong>Loc. in Archive</strong>: ${RECORD_MERGE_SEED.donorArchiveLocation} <em>(from a title, D)</em></li></ul>`],
    citedFieldsChecked: citedFieldTotal(),
    citedFieldsInvalid: [],
    // Zotero's Undo of the merge put its note in the Trash, and Redo took it out again.
    mergeNoteUndo: { noteFound: true, undone: true, trashedAfterUndo: true, redone: true, trashedAfterRedo: false },
    // The main window's items list, with the kept record expanded before the merge: the merge's
    // note has a row under it, as does the note moved from the donor, and the trashed donor has
    // none -- which shows the reading can say absent as well as present.
    itemsList: { openedBeforeApply: true, keptOpen: true, noteRow: 3, movedNoteRow: 2, donorRow: false },
    ...overrides
  };
}

test('a merge that carried the tag, the collection, the date added, the relation and the note passes', () => {
  assert.equal(assessRecordMerge(passing()), true);
});

test('the seeded donor is the older record, so keeping the earliest date added is observable', () => {
  assert.ok(RECORD_MERGE_SEED.donorDateAdded < '2026-01-01 00:00:00');
});

// The kept record holds a year and a link; the donor the same year to the day, and another link.
// So the merge fills the date and keeps the donor's link in a note (core/duplicates.js
// droppedValues), both of which only a real Zotero shows landing.
test('the seeded donor holds a more precise date and a different link than the kept record', () => {
  assert.ok(RECORD_MERGE_SEED.donorDate.startsWith(`${RECORD_MERGE_SEED.keptDate}-`));
  assert.notEqual(RECORD_MERGE_SEED.donorUrl, RECORD_MERGE_SEED.keptUrl);
});

// An article cites its archive and its place in it (core/cited-fields.js): the kept record has no
// archive, which the donor's fills, and another archive location, which the note keeps.
test('the seeded donor holds cited fields the kept record lacks or holds differently', () => {
  const { citedFieldsOf } = require('../plugin/core/cited-fields');
  assert.ok(citedFieldsOf('journalArticle').fields.includes('archive'));
  assert.ok(citedFieldsOf('journalArticle').fields.includes('archiveLocation'));
  assert.notEqual(RECORD_MERGE_SEED.donorArchiveLocation, RECORD_MERGE_SEED.keptArchiveLocation);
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
  ['the kept record is not the planned one', { survivor: 'D' }],
  ['the donor\'s more precise date did not fill the kept one', { survivorDate: '2026' }],
  ['no note kept the donor\'s link', { mergeNotes: [] }],
  ['the note lost the donor\'s link', { mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><ul></ul>`] }],
  ['the merge wrote two notes', { mergeNotes: [passing().mergeNotes[0], passing().mergeNotes[0]] }],
  ['the donor\'s archive did not fill the kept record\'s blank', { survivorArchive: '' }],
  ['the note lost the donor\'s archive location', { mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><ul><li>${RECORD_MERGE_SEED.donorUrl}</li></ul>`] }],
  ['a cited field or role is not one Zotero holds for its type', { citedFieldsInvalid: ['thesis.university'] }],
  ['the cited-field table was not checked', { citedFieldsChecked: 0 }],
  ['only part of the cited-field table was checked', { citedFieldsChecked: citedFieldTotal() - 1 }],
  ['the merge note survived Undo', { mergeNoteUndo: { ...passing().mergeNoteUndo, trashedAfterUndo: false } }],
  ['Redo left the merge note in the Trash', { mergeNoteUndo: { ...passing().mergeNoteUndo, trashedAfterRedo: true } }],
  ['Undo did not run', { mergeNoteUndo: { ...passing().mergeNoteUndo, undone: false } }],
  ['Redo did not run', { mergeNoteUndo: { ...passing().mergeNoteUndo, redone: false } }],
  ['the merge note was not found to undo', { mergeNoteUndo: { noteFound: false } }],
  ['the Undo check was not recorded', { mergeNoteUndo: undefined }],
  ['the merge note has no row under the expanded kept record', { itemsList: { ...passing().itemsList, noteRow: false } }],
  ['the kept record was not expanded in the items list', { itemsList: { ...passing().itemsList, keptOpen: false } }],
  ['the kept record had no child to open before the merge, so no row could be read', { itemsList: { ...passing().itemsList, openedBeforeApply: false } }],
  ['the note moved from the donor has no row, so the reading is not live', { itemsList: { ...passing().itemsList, movedNoteRow: false } }],
  ['the trashed donor still has a row, so the list did not take the merge', { itemsList: { ...passing().itemsList, donorRow: 0 } }],
  ['the items list was not read', { itemsList: undefined }]
]) {
  test(`the leg fails when ${what}`, () => {
    assert.equal(assessRecordMerge(passing(overrides)), false);
  });
}

test('the leg fails open where the host cannot seed it, which the e2e script refuses', () => {
  assert.equal(assessRecordMerge({ ran: false, reason: 'no host' }), true);
});

// The merge's note under a fake Undo whose one entry is the merge. With `undoTrashes` false, Undo
// leaves the note out of the Trash; Redo leaves it out either way, so only a reading taken between
// Undo and Redo can tell that host from one that held.
function mergeNoteUndoHost({ undoTrashes = true } = {}) {
  const note = { deleted: false };
  const UndoHistory = fakeUndoHistory([{
    action: 'paper-reconciler-undo-merge-duplicates',
    undo: () => { note.deleted = undoTrashes; },
    redo: () => { note.deleted = false; }
  }]);
  return { Zotero: { UndoHistory }, note };
}

test('the merge-note Undo reading reads the note between Undo and Redo', async () => {
  const { Zotero, note } = mergeNoteUndoHost();
  const undo = await mergeNoteAcrossUndo(Zotero, note);
  assert.deepEqual(undo, passing().mergeNoteUndo);
  assert.equal(assessRecordMerge(passing({ mergeNoteUndo: undo })), true);
});

test('CONTROL: the merge-note Undo reading fails the leg when Undo leaves the note out of the Trash', async () => {
  const { Zotero, note } = mergeNoteUndoHost({ undoTrashes: false });
  const undo = await mergeNoteAcrossUndo(Zotero, note);
  assert.equal(undo.trashedAfterRedo, false, 'Redo left the note out of the Trash either way');
  assert.equal(assessRecordMerge(passing({ mergeNoteUndo: undo })), false);
});
