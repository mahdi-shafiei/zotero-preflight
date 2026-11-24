const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// The host side of putting loaded items back after a failed change. Zotero's own recovery after a
// failed save is to reload the item from the database and then clear its change flags
// (Zotero.DataObject.prototype._recoverFromSaveError, xpcom/data/dataObject.js:1326-1329, 10.0.6);
// every runtime that applies a repair plan has to offer it, or applyRepairPlan stops at the first
// failure. Whether real Zotero items behave this way is the e2e leg's question, not this file's.

async function startedContext() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return context;
}

function recordingItem(key, calls) {
  return {
    key,
    async reload(dataTypes, reloadUnchanged) { calls.push([key, 'reload', dataTypes, reloadUnchanged]); },
    _clearChanged(...args) { calls.push([key, '_clearChanged', ...args]); }
  };
}

const ONE_ACTION_PLAN = {
  id: 'plan',
  scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
  summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
  issues: [],
  actions: [{ id: 'a1', category: 'metadata', risk: 'safe', label: 'x', itemRefs: [], changes: [] }]
};

test('the health and duplicate apply runtime reloads each item and then clears its change flags', async () => {
  const context = await startedContext();
  const calls = [];
  const runtime = context.PaperReconciler.repairApplyRuntime(() => null);

  await runtime.discardUnsavedChanges([recordingItem('A', calls), recordingItem('B', calls)]);

  assert.deepEqual(calls, [
    ['A', 'reload', null, true],
    ['A', '_clearChanged'],
    ['B', 'reload', null, true],
    ['B', '_clearChanged']
  ]);
});

test('the OpenAlex apply runtime puts loaded items back the same way', async () => {
  const context = await startedContext();
  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  let runtime = null;
  context.Zotero.alert = () => {};
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async () => ONE_ACTION_PLAN;
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['a1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async (options) => {
    runtime = options.runtime;
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  const calls = [];
  await runtime.discardUnsavedChanges([recordingItem('A', calls)]);
  assert.deepEqual(calls, [['A', 'reload', null, true], ['A', '_clearChanged']]);
});

test('an item without Zotero\'s reload or flag clearing cannot be put back, and says so', async () => {
  const context = await startedContext();
  const runtime = context.PaperReconciler.repairApplyRuntime(() => null);

  await assert.rejects(
    () => runtime.discardUnsavedChanges([{ key: 'A', async reload() {} }]),
    /item A cannot be reloaded/
  );
  await assert.rejects(
    () => runtime.discardUnsavedChanges([{ key: 'B', _clearChanged() {} }]),
    /item B cannot be reloaded/
  );
});

// applyRepairPlan records every item a change fetches through the runtime's lookups, so the merge
// has to fetch children through the lookup it is handed -- not straight from Zotero.Items -- or a
// failed merge's moved children are never put back.
test('the merge reaches children by id through the lookup it is handed', async () => {
  const context = await startedContext();
  const fromZotero = { key: 'Z' };
  context.Zotero.Items = { ...(context.Zotero.Items || {}), get: (id) => (id === 5 ? fromZotero : null) };
  const runtime = context.PaperReconciler.repairApplyRuntime(() => null);
  assert.equal(runtime.getItemByID(5), fromZotero, 'the runtime offers Zotero\'s own lookup by id');

  const handed = { key: 'HANDED' };
  let seenByMerge = null;
  context.PaperReconciler.applyMergePlans = async (_plans, mergeRuntime) => {
    seenByMerge = await mergeRuntime.getItemByID(5);
    return { savedItemCount: 0, savedItemKeys: [] };
  };

  await runtime.applyMergePlans([], { ...runtime, getItemByID: () => handed });
  assert.equal(seenByMerge, handed);
});
