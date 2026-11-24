const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// Values built inside the bootstrap VM carry that realm's prototypes, so they are compared by shape.
const plain = (value) => JSON.parse(JSON.stringify(value));

// The health scan's apply, through bootstrap, opens the progress window with a bar per
// repair rule of the ticked changes, tells it every outcome, and stops when its Stop is pressed.
// The window itself is the main window's openDialog in the test context; what it is handed is the
// `io` the real window reads.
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

function plan() {
  const action = (id, label, key) => ({
    id,
    category: 'metadata',
    risk: 'safe',
    label,
    itemRefs: [{ key, libraryID: 1 }],
    changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields: { DOI: `10.1/${key}` } }]
  });
  return {
    id: 'scan-progress',
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 },
    summary: { issueCount: 0, actionCount: 4, byCategory: { metadata: 4 } },
    issues: [],
    actions: [
      action('doi-A', 'Normalize DOI', 'A'),
      action('doi-GONE', 'Normalize DOI', 'GONE'),
      action('url-B', 'Point arXiv URL at the arXiv page', 'B'),
      action('url-C', 'Point arXiv URL at the arXiv page', 'C')
    ]
  };
}

async function scanAndApply({ onSave } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.alert = () => {};
  const items = new Map(['A', 'B', 'C'].map((key) => [`1:${key}`, item(key, (savedKey) => onSave?.(savedKey, context))]));
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => plan();
  context.PaperReconciler.selectRepairActions = async (scanned) => ({ selected: scanned.actions.map((action) => action.id), dismissed: [] });
  const summary = await context.PaperReconciler.runHealthScanForSnapshots({
    snapshots: [],
    itemByRef: items,
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 }
  });
  const window = context.menuCalls.find((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url));
  return { summary, io: window?.[1].io };
}

test('a health apply opens the progress window with a bar per rule and tells it every outcome', async () => {
  const { summary, io } = await scanAndApply();

  assert.ok(io, 'the progress window was opened');
  assert.equal(summary.applied, 3);
  assert.deepEqual(plain(io.view.groups.map(({ label, done, total }) => [label, done, total])), [
    ['Normalize DOI', 2, 2],
    ['Point arXiv URL at the arXiv page', 2, 2]
  ]);
  assert.deepEqual(plain(io.view.failures), [{ title: 'Untitled record', reason: 'item not found: 1:GONE' }]);
  assert.equal(io.view.finished, true);
  assert.match(io.view.message, /Library health repairs complete/);
});

test('Stop pressed in the window during a change ends the apply after it, with the rest not applied', async () => {
  const { summary, io } = await scanAndApply({
    onSave: (key, context) => {
      if (key !== 'A') return;
      const window = context.menuCalls.find((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url));
      window[1].io.stopRequested = true;
    }
  });

  assert.deepEqual(plain(summary.results.map((result) => result.status)), ['applied', 'skipped', 'skipped', 'skipped']);
  assert.equal(summary.failed, 0);
  assert.equal(io.view.done, 4, 'every change is accounted for in the window');
  assert.match(io.view.message, /Stopped/);
});
