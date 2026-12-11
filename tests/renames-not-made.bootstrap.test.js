const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A file rename the preview listed is part of what the user agreed to. The apply makes it only
// after its change has committed -- and been reported as applied -- so a rename refused or failed
// then must still reach the user: in the progress window, against the change's record, and in the
// run's last line, which is also the alert when no window is on screen to say it.

const ref = (key) => ({ libraryID: 1, key });

function item(key) {
  return {
    key,
    libraryID: 1,
    fields: {},
    getDisplayTitle() { return `Paper ${key}`; },
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] || ''; },
    async save() {}
  };
}

function plan(keys) {
  const actions = keys.map((key) => ({
    id: `doi-${key}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Normalize DOI',
    itemRefs: [ref(key)],
    changes: [{ kind: 'setFields', itemRef: ref(key), fields: { DOI: `10.1/${key}` } }]
  }));
  return {
    id: 'renames-not-made',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

const listed = (key) => ({ recordRef: ref(key), attachmentRef: ref(`${key}-PDF`), from: `${key} old.pdf`, to: `${key} new.pdf`, retitles: false });

// A health apply of A and B, each listing one rename; `outcome` decides what the host's rename did.
async function healthApply({ outcome, windowOpens = true }) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const reconciler = context.PaperReconciler;
  const alerts = [];
  context.Zotero.alert = (_window, _title, message) => alerts.push(message);
  if (!windowOpens) context.mockWindow.openDialog = () => null;
  const items = new Map(['A', 'B'].map((key) => [`1:${key}`, item(key)]));
  reconciler.PaperReconcilerCore.createHealthScan = async () => plan(['A', 'B']);
  reconciler.annotateFileRenames = async (scanned) => ({
    ...scanned,
    actions: scanned.actions.map((action) => ({ ...action, fileRenames: [listed(action.itemRefs[0].key)], fileRenameSkips: [] }))
  });
  reconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  reconciler.renameListedFile = async (rename) => outcome(rename);
  await reconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: items, scope: { kind: 'selection', libraryID: 1, itemCount: 2 } });
  const io = context.menuCalls.filter((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url)).at(-1)?.[1].io;
  return { io, alerts };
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
