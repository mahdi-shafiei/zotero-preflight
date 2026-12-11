const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A file rename the preview listed is part of what the user agreed to. The apply makes it only
// after its change has committed -- and been reported as applied -- so a rename refused or failed
// then must still reach the user: in the progress window, against the change's record, and in the
// run's last line, which is also the alert when no window is on screen to say it.

const ref = (key) => ({ libraryID: 1, key });

function item(key, onSave = () => {}) {
  return {
    key,
    libraryID: 1,
    fields: {},
    getDisplayTitle() { return `Paper ${key}`; },
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] || ''; },
    async save() { onSave(key); }
  };
}

function plan(keys, actions = keys.map(fixOf)) {
  return {
    id: 'renames-not-made',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

function fixOf(key) {
  return {
    id: `doi-${key}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Normalize DOI',
    itemRefs: [ref(key)],
    changes: [{ kind: 'setFields', itemRef: ref(key), fields: { DOI: `10.1/${key}` } }]
  };
}

const listed = (key) => ({ recordRef: ref(key), attachmentRef: ref(`${key}-PDF`), from: `${key} old.pdf`, to: `${key} new.pdf`, retitles: false });

// A health apply, by default of A and B, each listing one rename of its first record's file;
// `outcome(rename, io)` decides what the host's rename did, and `onSave(key, io)` runs as a record
// is saved.
async function healthApply({ outcome, windowOpens = true, keys = ['A', 'B'], actions, renamedRecord = (action) => action.itemRefs[0].key, onSave = () => {} }) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const reconciler = context.PaperReconciler;
  const alerts = [];
  context.Zotero.alert = (_window, _title, message) => alerts.push(message);
  if (!windowOpens) context.mockWindow.openDialog = () => null;
  const window = () => context.menuCalls.filter((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url)).at(-1)?.[1].io;
  const items = new Map(keys.map((key) => [`1:${key}`, item(key, (saved) => onSave(saved, window()))]));
  reconciler.PaperReconcilerCore.createHealthScan = async () => plan(keys, actions);
  reconciler.annotateFileRenames = async (scanned) => ({
    ...scanned,
    actions: scanned.actions.map((action) => ({ ...action, fileRenames: [listed(renamedRecord(action))], fileRenameSkips: [] }))
  });
  reconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  reconciler.renameListedFile = async (rename) => outcome(rename, window());
  await reconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: items, scope: { kind: 'selection', libraryID: 1, itemCount: keys.length } });
  return { io: window(), alerts };
}

// The view is built inside the plugin's script context, so its arrays are another realm's: read
// them by shape.
const notMadeRows = (io) => Array.from(io.view.renamesNotMade, ({ title, reason }) => ({ title, reason }));

const refusedForA = (rename) => (rename.recordRef.key === 'A'
  ? { ...rename, renamed: false, reason: 'Zotero left it named "A old.pdf"' }
  : { ...rename, renamed: true });

test('a listed rename not made is listed in the progress window against its record, with why', async () => {
  const { io } = await healthApply({ outcome: refusedForA });
  assert.deepEqual(notMadeRows(io), [
    { title: 'Paper A', reason: 'the file "A old.pdf" is not renamed to "A new.pdf": Zotero left it named "A old.pdf"' }
  ]);
  assert.deepEqual({ applied: io.view.applied, failed: io.view.failed, done: io.view.done }, { applied: 2, failed: 0, done: 2 });
});

test('the run\'s last line says how many listed renames were not made, and why', async () => {
  const { io, alerts } = await healthApply({ outcome: refusedForA });
  assert.equal(
    io.view.message,
    'Library health repairs complete. Updated: 2; skipped: 0; failed: 0. Files not renamed: 1 (Zotero left it named "A old.pdf").'
  );
  assert.deepEqual(alerts, [], 'the window says it, so no alert repeats it');
});

test('with no window on screen, the alert carries the renames not made', async () => {
  const { alerts } = await healthApply({ outcome: refusedForA, windowOpens: false });
  assert.deepEqual(alerts, [
    'Library health repairs complete. Updated: 2; skipped: 0; failed: 0. Files not renamed: 1 (Zotero left it named "A old.pdf").'
  ]);
});

test('renames not made for one reason are counted under it once', async () => {
  const refused = (rename) => ({ ...rename, renamed: false, reason: 'a file of that name is already in its folder' });
  const { io } = await healthApply({ outcome: refused });
  assert.equal(
    io.view.message,
    'Library health repairs complete. Updated: 2; skipped: 0; failed: 0. Files not renamed: 2 (a file of that name is already in its folder: 2).'
  );
  assert.equal(io.view.renamesNotMade.length, 2);
});

test('CONTROL: an apply whose listed renames were all made says nothing about renames', async () => {
  const { io } = await healthApply({ outcome: (rename) => ({ ...rename, renamed: true }) });
  assert.equal(io.view.message, 'Library health repairs complete. Updated: 2; skipped: 0; failed: 0.');
  assert.equal(io.view.renamesNotMade.length, 0);
});

// A merge names both records, and its first ref need not be the one kept: under the "latest added"
// rule the scan's offer lists the older record first and keeps the newer. The file renamed is the
// kept record's, so that is the record the row names -- not the one that went to the Trash.
test('a rename not made is listed against the record whose file it is, not the change\'s first record', async () => {
  const merge = {
    id: 'merge-OLD-KEPT', category: 'metadata', risk: 'safe', label: 'Merge duplicates',
    itemRefs: [ref('OLD'), ref('KEPT')],
    changes: [{ kind: 'setFields', itemRef: ref('KEPT'), fields: { DOI: '10.1/kept' } }]
  };
  const { io } = await healthApply({
    keys: ['OLD', 'KEPT'],
    actions: [merge],
    renamedRecord: () => 'KEPT',
    outcome: (rename) => ({ ...rename, renamed: false, reason: 'a file of that name is already in its folder' })
  });
  assert.deepEqual(notMadeRows(io).map((row) => row.title), ['Paper KEPT']);
});

// Stop is read before each rename as before each change, so A's rename, waiting for the changes
// to finish, is not made once Stop was pressed during A.
test('a stopped run\'s last line also says how many listed renames were not made, and why', async () => {
  const { io } = await healthApply({
    outcome: refusedForA,
    onSave: (key, window) => { if (key === 'A') window.stopRequested = true; }
  });
  assert.equal(
    io.view.message,
    'Stopped. Updated: 1; not applied: 1; failed: 0. Files not renamed: 1 (the apply was stopped before this rename).'
  );
});

test('Stop pressed while the renames run ends the run as stopped, and the renames left say why', async () => {
  const stopAfterRenaming = (rename, window) => {
    window.stopRequested = true;
    return { ...rename, renamed: true };
  };
  const { io } = await healthApply({ outcome: stopAfterRenaming });
  assert.equal(
    io.view.message,
    'Stopped. Updated: 2; not applied: 0; failed: 0. Files not renamed: 1 (the apply was stopped before this rename).'
  );
  assert.deepEqual(notMadeRows(io).map((row) => row.title), ['Paper B']);
});
