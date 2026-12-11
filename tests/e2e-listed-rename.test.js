const test = require('node:test');
const assert = require('node:assert/strict');

const { assessListedRename } = require('../plugin/modules/e2e-driver');
const { FILE_RENAME_SKIP } = require('../plugin/core/file-renames');

// The listed-rename leg corrects four records' titles in a real Zotero, each with a PDF: one named
// from its metadata (listed, renamed, and renamed back by Zotero's Undo), one named the same way but
// with its new name already taken in its folder (held back, untouched), one whose correction changes
// only letter case (listed through the folder's own listing, and renamed), and one named by hand
// (never listed). What readListedRenameOutcome stores for a run that did all of that:
function passing(overrides = {}) {
  const seeded = 'Lovelace - 2026 - Paper Reconciler Disposable E2E Listed Rename.pdf';
  const to = 'Lovelace - 2026 - Paper Reconciler Disposable E2E Listed Rename Corrected.pdf';
  return {
    ran: true,
    summary: { applied: 4, failed: 0, renamedFiles: 2 },
    probe: { seededName: seeded, listed: [{ from: seeded, to }], nameAfterApply: to, undone: true, nameAfterUndo: seeded },
    taken: { seededName: 'taken.pdf', held: [FILE_RENAME_SKIP.NAME_TAKEN], nameAfterApply: 'taken.pdf' },
    caseOnly: { seededName: 'lovelace - 2026 - case.pdf', listed: [{ from: 'lovelace - 2026 - case.pdf', to: 'Lovelace - 2026 - CASE.pdf' }], nameAfterApply: 'Lovelace - 2026 - CASE.pdf' },
    manual: { seededName: 'my notes.pdf', listedCount: 0, nameAfterApply: 'my notes.pdf' },
    ...overrides
  };
}

test('a listed rename is made to the listed name, and Zotero\'s Undo renames it back', () => {
  assert.equal(assessListedRename(passing()), true);
});

test('the leg fails where the listed file was not renamed, or renamed to another name', () => {
  const base = passing();
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, nameAfterApply: base.probe.seededName } })), false);
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, nameAfterApply: 'something else.pdf' } })), false);
  assert.equal(assessListedRename(passing({ summary: { applied: 4, failed: 0, renamedFiles: 1 } })), false);
});

test('the leg fails where nothing was listed, or the listing did not start from the seeded name', () => {
  const base = passing();
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, listed: [] } })), false);
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, listed: [{ from: 'other.pdf', to: base.probe.listed[0].to }] } })), false);
});

test('the leg fails where Undo did not run, or did not rename the file back', () => {
  const base = passing();
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, undone: false } })), false);
  assert.equal(assessListedRename(passing({ probe: { ...base.probe, nameAfterUndo: base.probe.listed[0].to } })), false);
});

test('the leg fails where a held-back or hand-named file was touched, or the hand-named one was listed', () => {
  const base = passing();
  assert.equal(assessListedRename(passing({ taken: { ...base.taken, held: [] } })), false);
  assert.equal(assessListedRename(passing({ taken: { ...base.taken, nameAfterApply: 'taken 2.pdf' } })), false);
  assert.equal(assessListedRename(passing({ manual: { ...base.manual, listedCount: 1 } })), false);
  assert.equal(assessListedRename(passing({ manual: { ...base.manual, nameAfterApply: 'renamed.pdf' } })), false);
});

test('the leg fails where a change failed to apply', () => {
  assert.equal(assessListedRename(passing({ summary: { applied: 3, failed: 1, renamedFiles: 2 } })), false);
});

// The folder listing is read only for a case-only rename, so this record is what runs it in a host.
test('the leg fails where the case-only rename was not listed, changed more than case, or was not made', () => {
  const base = passing();
  const listed = base.caseOnly.listed[0];
  assert.equal(assessListedRename(passing({ caseOnly: { ...base.caseOnly, listed: [] } })), false);
  assert.equal(assessListedRename(passing({ caseOnly: { ...base.caseOnly, listed: [{ ...listed, to: 'Other.pdf' }], nameAfterApply: 'Other.pdf' } })), false);
  assert.equal(assessListedRename(passing({ caseOnly: { ...base.caseOnly, nameAfterApply: base.caseOnly.seededName } })), false);
  assert.equal(assessListedRename(passing({ caseOnly: undefined })), false);
});

test('where the leg cannot run it passes here, and run-zotero-e2e.sh refuses it in the host', () => {
  assert.equal(assessListedRename({ ran: false, reason: 'no PDF seeding' }), true);
});
