const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');
const { declinedKey } = require('../plugin/core/declined');

// The last mile of a persistent decline: the declined findings have to reach the preview, and a
// restore has to reach the store. Everything below drives the real bootstrap methods.

const action = (id, key, fields) => ({
  id,
  category: 'metadata',
  risk: 'review',
  label: `Fill ${Object.keys(fields).join(', ')}`,
  itemRefs: [{ key, libraryID: 1 }],
  changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields }]
});

const planOf = (actions) => ({
  id: 'p',
  scope: { kind: 'selection', libraryID: 1, itemCount: actions.length },
  summary: { issueCount: actions.length, actionCount: actions.length },
  issues: actions.map((a) => ({
    id: `i-${a.id}`, category: 'metadata', severity: 'info', itemRefs: a.itemRefs,
    title: `Issue ${a.id}`, detail: '', evidence: {}, actionIDs: [a.id]
  })),
  actions
});

function withStore(context, files = {}) {
  context.IOUtils = {
    async readUTF8(path) {
      if (!(path in files)) { const e = new Error('missing'); e.name = 'NotFoundError'; throw e; }
      return files[path];
    },
    async writeUTF8(path, text) { files[path] = text; },
    async makeDirectory() {}
  };
  context.Zotero.DataDirectory = { dir: '/data' };
  return files;
}

async function booted(files = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  const stored = withStore(context, files);
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return { context, stored };
}

const STORE = '/data/paper-reconciler/declined.json';

test('the declined half of a plan is handed back, not just removed', async () => {
  const live = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const { context } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [declinedKey(gone)]: '2026-01-01T00:00:00.000Z' } })
  });

  const result = await context.PaperReconciler.partitionDeclined(planOf([live, gone]));

  assert.deepEqual([...result.plan.actions].map((a) => a.id), ['a1']);
  assert.deepEqual([...result.dismissed.actions].map((a) => a.id), ['a2']);
});

// The older contract, unchanged: three commands call this and expect a plan back.
test('CONTROL: withoutDeclinedFindings still returns a plan, not a pair', async () => {
  const live = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const { context } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [declinedKey(gone)]: '2026-01-01T00:00:00.000Z' } })
  });

  const plan = await context.PaperReconciler.withoutDeclinedFindings(planOf([live, gone]));

  assert.deepEqual([...plan.actions].map((a) => a.id), ['a1']);
  assert.equal(plan.summary.actionCount, 1);
});

test('the dismissed findings reach the dialog, so they can be shown as restorable rows', async () => {
  const live = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const { context } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [declinedKey(gone)]: '2026-01-01T00:00:00.000Z' } })
  });

  let sawDismissed = null;
  context.PaperReconciler.openRepairPlanDialog = async (_plan, options) => {
    sawDismissed = options?.dismissed;
    return { selected: [], dismissed: [], restored: [] };
  };

  const { plan, dismissed } = await context.PaperReconciler.partitionDeclined(planOf([live, gone]));
  await context.PaperReconciler.selectRepairActions(plan, dismissed);

  assert.ok(sawDismissed, 'the dialog was given nothing to restore');
  assert.deepEqual([...sawDismissed.actions].map((a) => a.id), ['a2']);
});

test('restoring a finding forgets its key, so the next scan offers it again', async () => {
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const key = declinedKey(gone);
  const { context, stored } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [key]: '2026-01-01T00:00:00.000Z' } })
  });
  const dismissedPlan = planOf([gone]);

  const forgotten = await context.PaperReconciler.restoreDismissed(dismissedPlan, ['a2']);

  assert.equal(forgotten, 1);
  assert.deepEqual(Object.keys(JSON.parse(stored[STORE]).declined), []);
  // And the proof that matters: the finding is no longer filtered out.
  const plan = await context.PaperReconciler.withoutDeclinedFindings(planOf([gone]));
  assert.deepEqual([...plan.actions].map((a) => a.id), ['a2'], 'it is on offer again');
});

test('CONTROL: restoring nothing touches the store, and restoring an unknown id is a no-op', async () => {
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const key = declinedKey(gone);
  const { context, stored } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [key]: '2026-01-01T00:00:00.000Z' } })
  });
  const before = stored[STORE];

  assert.equal(await context.PaperReconciler.restoreDismissed(planOf([gone]), []), 0);
  assert.equal(await context.PaperReconciler.restoreDismissed(planOf([gone]), ['never-existed']), 0);
  assert.equal(stored[STORE], before, 'the file was not rewritten');
});

// Failing to read the store must never hide findings, and failing to write must never claim a
// restore happened -- the two asymmetries this feature inherits from the store.
test('CONTROL: a store that cannot be written reports no restore', async () => {
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const { context } = await booted({
    [STORE]: JSON.stringify({ version: 1, declined: { [declinedKey(gone)]: '2026-01-01T00:00:00.000Z' } })
  });
  context.IOUtils.writeUTF8 = async () => { throw new Error('read-only volume'); };

  assert.equal(await context.PaperReconciler.restoreDismissed(planOf([gone]), ['a2']), 0);
});
