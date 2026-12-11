const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FILE_RENAME_SKIP,
  fileRenameTargets,
  mergedAwayRefs,
  movesAttachments,
  fileRenameCandidate,
  fileRenameDecision,
  withFileRenames,
  fileRenameRecheck,
  describeFileRename,
  describeFileRenameSkip
} = require('../plugin/core/file-renames');

// Zotero renames a record's best file when the record's metadata changes and the file is named
// from that metadata (renameFiles.mjs:213-300, Zotero 10.0.6). A plugin save tells Zotero not to
// (core/common.js saveInsideTransaction), so the plugin lists that rename in its preview and makes
// it itself. These tests pin which renames are listed, which are held back and why.

const ref = (key) => ({ libraryID: 1, key });
const RECORD = ref('REC');
const PDF = ref('PDF');

function setTitle(key = 'REC') {
  return { kind: 'setFields', itemRef: ref(key), fields: { title: 'Corrected' } };
}

function action(id, changes) {
  return { id, category: 'metadata', risk: 'safe', label: id, itemRefs: [RECORD], changes };
}

test('the records whose name a change can move: field, type, creator and Extra writes, and a merge\'s kept record', () => {
  const merge = { kind: 'mergeDuplicateItems', survivor: ref('KEPT'), mergeFrom: [ref('GONE')], plan: { survivor: ref('KEPT'), mergeFrom: [ref('GONE')] } };
  const targets = fileRenameTargets(action('a', [
    { kind: 'setItemType', itemRef: ref('REC'), toType: 'journalArticle' },
    setTitle('REC'),
    { kind: 'setCreators', itemRef: ref('OTHER'), creators: [] },
    { kind: 'removeExtraLines', itemRef: ref('X'), lines: ['a'] },
    merge,
    { kind: 'addTags', itemRef: ref('TAGGED'), tags: ['t'] }
  ]));
  assert.deepEqual(targets.map((target) => target.key), ['REC', 'OTHER', 'X', 'KEPT'], 'each once, in order; tags never rename');
});

test('the records an action\'s merges send to the Trash, from each merge\'s plan', () => {
  const first = { kind: 'mergeDuplicateItems', plan: { survivor: ref('K'), mergeFrom: [ref('G1'), ref('G2')] } };
  const second = { kind: 'mergeDuplicateItems', plan: { survivor: ref('K2'), mergeFrom: [ref('G3')] } };
  assert.deepEqual(mergedAwayRefs(action('a', [first, setTitle(), second])).map((r) => r.key), ['G1', 'G2', 'G3']);
});

test('a change moves attachments when it reparents or merges files, writes an attachment, or merges a record that has files', () => {
  const none = { isAttachment: () => false, hasAttachments: () => false };
  assert.equal(movesAttachments(action('a', [setTitle()]), none), false);
  assert.equal(movesAttachments(action('a', [{ kind: 'reparentChildren', childRefs: [PDF], parentItemID: 2 }]), none), true);
  assert.equal(movesAttachments(action('a', [{ kind: 'mergeAttachmentMetadata', keep: PDF, trash: [ref('PDF2')] }]), none), true);
  const writesPdf = { isAttachment: (candidate) => candidate.key === 'PDF', hasAttachments: () => false };
  assert.equal(movesAttachments(action('a', [{ kind: 'setFields', itemRef: PDF, fields: { title: 'x' } }]), writesPdf), true);
  assert.equal(movesAttachments(action('a', [{ kind: 'trashItems', itemRefs: [PDF] }]), writesPdf), true);
  const merge = { kind: 'mergeDuplicateItems', plan: { survivor: ref('KEPT'), mergeFrom: [ref('GONE')] } };
  assert.equal(movesAttachments(action('a', [merge]), none), false, 'the trashed record has no files');
  assert.equal(movesAttachments(action('a', [merge]), { isAttachment: () => false, hasAttachments: (candidate) => candidate.key === 'GONE' }), true);
});

const named = { filename: 'Lovelace - 2025 - Old.pdf', title: 'PDF', isAutoRenamed: true };

test('a rename is a candidate only where Zotero\'s own rule would make it', () => {
  const facts = { renamesOnMetadataChange: true, attachment: named, nameBefore: 'Lovelace - 2025 - Old', nameAfter: 'Lovelace - 2025 - New' };
  assert.deepEqual(fileRenameCandidate(facts), { from: 'Lovelace - 2025 - Old.pdf', to: 'Lovelace - 2025 - New.pdf' });
  assert.equal(fileRenameCandidate({ ...facts, renamesOnMetadataChange: false }), null, 'Zotero\'s preference is off');
  assert.equal(fileRenameCandidate({ ...facts, attachment: null }), null, 'no file');
  assert.equal(fileRenameCandidate({ ...facts, attachment: { ...named, isAutoRenamed: false } }), null, 'a file type or link Zotero does not rename');
  assert.equal(fileRenameCandidate({ ...facts, attachment: { ...named, filename: 'my notes.pdf' } }), null, 'named by hand, not from the metadata');
  assert.equal(fileRenameCandidate({ ...facts, nameAfter: facts.nameBefore }), null, 'the change leaves the name as it is');
  assert.deepEqual(fileRenameCandidate({ ...facts, attachment: { ...named, filename: 'Lovelace - 2025 - Old' } }), { from: 'Lovelace - 2025 - Old', to: 'Lovelace - 2025 - New' }, 'no extension');
});

// renameFileFromParent names the file with Zotero.Attachments.getCorrectFileExtension, which keeps a
// valid extension and otherwise guesses one from the content type (attachments.js:2670-2681,
// renameFiles.mjs:34-46), so the listed name must use the extension the host reports.
test('the new name takes the extension Zotero itself will give the file', () => {
  const facts = { renamesOnMetadataChange: true, nameBefore: 'Lovelace - 2025 - Old', nameAfter: 'Lovelace - 2025 - New' };
  const extensionless = { ...named, filename: 'Lovelace - 2025 - Old', extension: 'pdf' };
  assert.deepEqual(fileRenameCandidate({ ...facts, attachment: extensionless }), { from: 'Lovelace - 2025 - Old', to: 'Lovelace - 2025 - New.pdf' });
  const upper = { ...named, filename: 'Lovelace - 2025 - Old.PDF', extension: 'PDF' };
  assert.equal(fileRenameCandidate({ ...facts, attachment: upper }).to, 'Lovelace - 2025 - New.PDF');
});

const candidate = { from: 'Lovelace - 2025 - Old.pdf', to: 'Lovelace - 2025 - New.pdf' };
const clear = { recordRef: RECORD, attachmentRef: PDF, title: 'PDF', movesAttachments: false, fileExists: true, isEditable: true, nameTaken: false };

test('a candidate is listed as a rename when nothing holds it back', () => {
  assert.deepEqual(fileRenameDecision(candidate, clear), {
    rename: { recordRef: RECORD, attachmentRef: PDF, from: candidate.from, to: candidate.to, retitles: false }
  });
});

test('Zotero retitles a renamed file whose title was its file name, and the listing says so', () => {
  assert.equal(fileRenameDecision(candidate, { ...clear, title: 'lovelace - 2025 - old' }).rename.retitles, true);
  assert.equal(fileRenameDecision(candidate, { ...clear, title: 'Lovelace - 2025 - Old.PDF' }).rename.retitles, true);
});

test('each guard holds a rename back with its reason, in a fixed order', () => {
  const skip = (facts) => fileRenameDecision(candidate, { ...clear, ...facts }).skip?.reason;
  assert.equal(skip({ movesAttachments: true }), FILE_RENAME_SKIP.MOVES_ATTACHMENTS);
  assert.equal(skip({ fileExists: false }), FILE_RENAME_SKIP.FILE_MISSING);
  assert.equal(skip({ isEditable: false }), FILE_RENAME_SKIP.NOT_EDITABLE);
  assert.equal(skip({ nameTaken: true }), FILE_RENAME_SKIP.NAME_TAKEN);
  assert.equal(skip({ movesAttachments: true, fileExists: false, nameTaken: true }), FILE_RENAME_SKIP.MOVES_ATTACHMENTS);
  const held = fileRenameDecision(candidate, { ...clear, nameTaken: true }).skip;
  assert.equal(held.from, candidate.from);
  assert.equal(held.to, candidate.to);
});

function plan(actions) {
  return { id: 'p', scope: { kind: 'selection' }, issues: [], actions };
}

test('withFileRenames lists each decision on its own action and leaves the rest as they were', () => {
  const first = action('a', [setTitle()]);
  const second = action('b', [{ kind: 'addTags', itemRef: RECORD, tags: ['x'] }]);
  const decided = fileRenameDecision(candidate, clear);
  const out = withFileRenames(plan([first, second]), [{ actionID: 'a', recordRef: RECORD, decision: decided }]);
  assert.deepEqual(out.actions[0].fileRenames, [decided.rename]);
  assert.deepEqual(out.actions[0].fileRenameSkips, []);
  assert.equal(out.actions[1], second, 'an action with nothing to rename is the same object');
  assert.equal(first.fileRenames, undefined, 'the input plan is not changed');
  assert.deepEqual(out.actions[0].changes, first.changes, 'the changes, which a decline is keyed on, are untouched');
});

test('a record two actions would rename is renamed by neither, and both rows say why', () => {
  const decided = fileRenameDecision(candidate, clear);
  const out = withFileRenames(plan([action('a', [setTitle()]), action('b', [setTitle()])]), [
    { actionID: 'a', recordRef: RECORD, decision: decided },
    { actionID: 'b', recordRef: RECORD, decision: fileRenameDecision(candidate, { ...clear, nameTaken: true }) }
  ]);
  for (const row of out.actions) {
    assert.deepEqual(row.fileRenames, []);
    assert.equal(row.fileRenameSkips[0].reason, FILE_RENAME_SKIP.SEVERAL_CHANGES);
  }
});

test('CONTROL: two records, one action each, are both renamed', () => {
  const other = ref('REC2');
  const out = withFileRenames(plan([action('a', [setTitle()]), action('b', [setTitle('REC2')])]), [
    { actionID: 'a', recordRef: RECORD, decision: fileRenameDecision(candidate, clear) },
    { actionID: 'b', recordRef: other, decision: fileRenameDecision(candidate, { ...clear, recordRef: other }) }
  ]);
  assert.deepEqual(out.actions.map((row) => row.fileRenames.length), [1, 1]);
});

const listed = { recordRef: RECORD, attachmentRef: PDF, from: candidate.from, to: candidate.to, retitles: false };
const now = { attachmentRef: PDF, filename: candidate.from, nameNow: 'Lovelace - 2025 - New', extension: 'pdf', fileExists: true, isEditable: true, nameTaken: false };

test('at apply time a listed rename goes ahead only while everything the preview showed still holds', () => {
  assert.equal(fileRenameRecheck(listed, now), null);
  assert.match(fileRenameRecheck(listed, { ...now, attachmentRef: ref('OTHER') }), /best file/);
  assert.match(fileRenameRecheck(listed, { ...now, attachmentRef: null }), /best file/);
  assert.match(fileRenameRecheck(listed, { ...now, filename: 'renamed meanwhile.pdf' }), /named/);
  assert.match(fileRenameRecheck(listed, { ...now, nameNow: 'Lovelace - 2025 - Something Else' }), /would name/);
  assert.match(fileRenameRecheck(listed, { ...now, extension: 'epub' }), /would name/, 'Zotero\'s extension changed');
  assert.equal(fileRenameRecheck(listed, { ...now, fileExists: false }), FILE_RENAME_SKIP.FILE_MISSING);
  assert.equal(fileRenameRecheck(listed, { ...now, isEditable: false }), FILE_RENAME_SKIP.NOT_EDITABLE);
  assert.equal(fileRenameRecheck(listed, { ...now, nameTaken: true }), FILE_RENAME_SKIP.NAME_TAKEN);
});

test('the preview says what is renamed, to what, and that Zotero\'s Undo takes it back', () => {
  const text = describeFileRename(listed);
  assert.match(text, /"Lovelace - 2025 - Old\.pdf" to "Lovelace - 2025 - New\.pdf"/);
  assert.match(text, /Undo/);
  assert.doesNotMatch(text, /title/, 'no retitle to mention');
  assert.match(describeFileRename({ ...listed, retitles: true }), /title/);
  const held = describeFileRenameSkip({ ...listed, reason: FILE_RENAME_SKIP.NAME_TAKEN });
  assert.match(held, /not renamed/);
  assert.match(held, /"Lovelace - 2025 - Old\.pdf"/);
  assert.ok(held.endsWith(FILE_RENAME_SKIP.NAME_TAKEN));
});

// Zotero's Undo for the change re-saves the record, and Zotero's own rename puts the file's name
// back; the title the rename gave it was saved outside that Undo entry (undoHistory.js:289-300,
// 10.0.10), so it stays. The row says so before the user agrees to it.
test('a rename that gives the file Zotero\'s automatic title says Undo keeps that title', () => {
  assert.equal(
    describeFileRename({ ...listed, retitles: true }),
    'rename the file "Lovelace - 2025 - Old.pdf" to "Lovelace - 2025 - New.pdf" as Zotero names files, and give the file'
      + ' Zotero\'s automatic title; Zotero\'s Undo for this change renames it back but keeps that title'
  );
  assert.equal(
    describeFileRename(listed),
    'rename the file "Lovelace - 2025 - Old.pdf" to "Lovelace - 2025 - New.pdf" as Zotero names files;'
      + ' Zotero\'s Undo for this change renames it back'
  );
});

// Two renames of one file are found across every change the preview offers, before any is ticked:
// the reason must not say the user selected both.
test('a rename held back for being renamed twice names the changes in the preview, not a selection', () => {
  assert.equal(FILE_RENAME_SKIP.SEVERAL_CHANGES,
    'more than one change in this preview would rename it, so its final name is not known until they are applied');
});
