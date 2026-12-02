const test = require('node:test');
const assert = require('node:assert/strict');

const { assessFileRename, FILE_RENAME_SEED } = require('../plugin/modules/e2e-driver');

// The file-rename leg corrects a record's title through the plugin's applier, in a real Zotero whose
// rename observer is armed (autoRenameFiles.onMetadataChange is on by default), and checks the
// record's metadata-named PDF kept its name. A control record retitled by a plain host save in the
// same profile must be renamed, or an unchanged name proves nothing. What readFileRenameOutcome
// stores for a run that did all of that:
function passing(overrides = {}) {
  return {
    ran: true,
    summary: { applied: 1, failed: 0 },
    probeTitle: FILE_RENAME_SEED.correctedTitle,
    controlHeard: true,
    probeHeard: false,
    seededName: 'Lovelace - 2026 - Paper Reconciler Disposable E2E Record.pdf',
    probeName: 'Lovelace - 2026 - Paper Reconciler Disposable E2E Record.pdf',
    controlSeededName: 'Lovelace - 2026 - Paper Reconciler Disposable E2E Control Record.pdf',
    controlName: 'Lovelace - 2026 - Paper Reconciler Disposable E2E Control Record Retitled.pdf',
    ...overrides
  };
}

test('a corrected title leaves the record\'s PDF named as it was, while Zotero renames the control\'s', () => {
  assert.equal(assessFileRename(passing()), true);
});

test('the leg fails where Zotero renamed the record\'s PDF after a plugin apply', () => {
  assert.equal(assessFileRename(passing({ probeName: 'Lovelace - 2026 - Paper Reconciler Disposable E2E Record With Its Title Corrected.pdf' })), false);
  assert.equal(assessFileRename(passing({ probeHeard: true })), false, 'the attachment was saved again, whatever its name now reads');
});

test('CONTROL: the leg fails where Zotero renamed nothing at all -- its observer was not armed', () => {
  assert.equal(assessFileRename(passing({ controlHeard: false, controlName: passing().controlSeededName })), false);
  assert.equal(assessFileRename(passing({ controlHeard: true, controlName: passing().controlSeededName })), false, 'heard, but the name did not change');
});

test('the leg fails where the correction itself did not apply', () => {
  assert.equal(assessFileRename(passing({ summary: { applied: 0, failed: 1 } })), false);
  assert.equal(assessFileRename(passing({ probeTitle: FILE_RENAME_SEED.title })), false);
});

test('where the leg cannot run it passes here, and run-zotero-e2e.sh refuses it in the host', () => {
  assert.equal(assessFileRename({ ran: false, reason: 'no PDF seeding, notifier, file naming or delay' }), true);
});
