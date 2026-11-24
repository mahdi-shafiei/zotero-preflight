const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A run with its progress window on screen ends there: the window's last line says how it went, so
// no alert repeats it. The alert remains for a run with no window to say it -- one that never
// opened, or one the person closed before the run ended -- and then carries the window's words.
// The window is the fake main window's openDialog; what it returns stands for the host's Window,
// whose `closed` Firefox sets once the window is gone.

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

function plan(keys) {
  const actions = keys.map((key) => ({
    id: `doi-${key}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Normalize DOI',
    itemRefs: [{ key, libraryID: 1 }],
    changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields: { DOI: `10.1/${key}` } }]
  }));
  return {
    id: 'closing-alerts',
    scope: { kind: 'selection', libraryID: 1, itemCount: keys.length },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

async function host() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const alerts = [];
  context.Zotero.alert = (_window, _title, message) => alerts.push(message);
  const io = () => context.menuCalls.filter((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url)).at(-1)?.[1].io;
  return { context, reconciler: context.PaperReconciler, alerts, io };
}

async function healthApply({ reconciler }, { onSave } = {}) {
  const items = new Map(['A', 'B'].map((key) => [`1:${key}`, item(key, onSave)]));
  reconciler.PaperReconcilerCore.createHealthScan = async () => plan(['A', 'B']);
  reconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  return reconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: items, scope: { kind: 'selection', libraryID: 1, itemCount: 2 } });
}

test('a health apply with its window open ends in the window, with no alert repeating it', async () => {
  const run = await host();

  await healthApply(run);

  assert.equal(run.io().view.message, 'Library health repairs complete. Updated: 2; skipped: 0; failed: 0.');
  assert.deepEqual(run.alerts, []);
});

test('a health apply whose window never opened says how it went in an alert, in the window\'s words', async () => {
  const run = await host();
  run.context.mockWindow.openDialog = () => null;

  await healthApply(run);

  assert.deepEqual(run.alerts, ['Library health repairs complete. Updated: 2; skipped: 0; failed: 0.']);
});

test('a health apply whose window the person closed before it ended says how it went in an alert', async () => {
  const run = await host();
  const opened = { closed: false };
  run.context.mockWindow.openDialog = () => opened;

  await healthApply(run, { onSave: () => { opened.closed = true; } });

  assert.deepEqual(run.alerts, ['Library health repairs complete. Updated: 2; skipped: 0; failed: 0.']);
});

async function duplicateApply({ context, reconciler }) {
  const items = ['A', 'B'].map((key) => item(key));
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  reconciler.collectDuplicateEnrichment = async () => ({ enrichment: new Map(), confirmedPublishedDois: new Set() });
  reconciler.createDuplicateRepairPlan = async () => plan(['A', 'B']);
  reconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  await reconciler.onReconcileSelectedItems();
}

test('a duplicate apply with its window open ends in the window, with no alert repeating it', async () => {
  const run = await host();

  await duplicateApply(run);

  assert.equal(run.io().view.message, 'Duplicate repairs complete. Updated: 2; skipped: 0; failed: 0.');
  assert.deepEqual(run.alerts, []);
});

// OpenAlex's lookups stubbed as openalex-update.js reports them; `found` is the plan they return.
async function openAlexRun({ context, reconciler }, { found = plan(['A', 'B']), during = () => {} } = {}) {
  const items = ['A', 'B'].map((key) => item(key));
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  reconciler.createOpenAlexUpdateRepairPlan = async (_items, runtime) => {
    for (const looked of items) runtime.reportProgress({ item: looked, status: found.actions.length ? 'updates' : 'unchanged', message: '' });
    during(runtime);
    return found;
  };
  reconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  await reconciler.onUpdateSelectedItemsFromOpenAlex();
}

test('an OpenAlex apply with its window open ends in the window, with no alert repeating it', async () => {
  const run = await host();

  await openAlexRun(run);

  assert.equal(run.io().view.message, 'OpenAlex update complete. Updated: 2; skipped: 0; failed: 0.');
  assert.deepEqual(run.alerts, []);
});

test('OpenAlex finding no updates, with its window open, says so in the window alone', async () => {
  const run = await host();

  await openAlexRun(run, { found: plan([]) });

  assert.equal(run.io().view.message, 'No OpenAlex metadata updates found.');
  assert.deepEqual(run.alerts, []);
});

test('OpenAlex finding no updates, with no window open, says so in an alert in the window\'s words', async () => {
  const run = await host();
  run.context.mockWindow.openDialog = () => null;

  await openAlexRun(run, { found: plan([]) });

  assert.deepEqual(run.alerts, ['No OpenAlex metadata updates found.']);
});

test('OpenAlex lookups stopped with the window open end in the window alone', async () => {
  const run = await host();

  await openAlexRun(run, { during: () => { run.io().stopRequested = true; } });

  assert.equal(run.io().view.message, 'OpenAlex metadata lookup cancelled.');
  assert.deepEqual(run.alerts, []);
});
