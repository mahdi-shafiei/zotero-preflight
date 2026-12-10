const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');
const { runScript, makeBootstrapContext, makeZotero10UndoContext } = require('./helpers/bootstrap-context');
const { makeCollectionStore, withCollectionMembership } = require('./helpers/zotero-collections');

// "Add to review collection" is the scan's action for an unfiled item, ticked by default as safe.
// Its applier used to call `runtime.addToReviewCollection` only if a runtime defined one -- and none
// did -- then return 1 regardless. On a copy of a real 389,224-record library, 5,000 of the 7,092
// default-ticked changes were this rule, and every one was reported applied in 0.0 s total while
// nothing was written. These tests hold both halves: a runtime that cannot do the write must not
// report success, and one that can must leave the item in the collection.

// The item records its calls; membership itself is the shared model of Zotero's, so a test that
// forgets the save cannot pass on the pending change.
function makeZoteroItem(key, { libraryID = 1, collections = [] } = {}, calls = []) {
  const item = {
    key,
    id: key.charCodeAt(0),
    libraryID,
    deleted: false,
    async save() { calls.push(['save', key]); },
    saveTx: async () => { throw new Error('saveTx must not be used'); }
  };
  withCollectionMembership(item, collections);
  const addToCollection = item.addToCollection;
  item.addToCollection = (collectionID) => {
    calls.push(['addToCollection', key, collectionID]);
    return addToCollection(collectionID);
  };
  return item;
}

function reviewPlan(refs, collectionName = 'Paper Reconciler Review') {
  return {
    id: 'scan-review',
    scope: { kind: 'selection', libraryID: 1, itemCount: refs.length },
    summary: { issueCount: refs.length, actionCount: refs.length, byCategory: { organization: refs.length } },
    issues: [],
    actions: refs.map((ref) => ({
      id: `organization-unfiled-${ref.libraryID}:${ref.key}`,
      category: 'organization',
      risk: 'safe',
      label: 'Add to review collection',
      itemRefs: [ref],
      changes: [{ kind: 'addToReviewCollection', itemRef: ref, collectionName }]
    }))
  };
}

function txRuntime(calls, extra = {}) {
  return {
    runTx: async (fn) => {
      calls.push(['tx:start']);
      await fn();
      calls.push(['tx:end']);
    },
    ...extra
  };
}

test('a runtime that cannot file items reports the action failed, never applied', async () => {
  const calls = [];
  const item = makeZoteroItem('A', {}, calls);
  const ref = { key: 'A', libraryID: 1 };
  const plan = reviewPlan([ref]);

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: txRuntime(calls, { getItemByRef: () => item })
  });

  assert.equal(summary.applied, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.results[0].status, 'failed');
  assert.match(summary.results[0].error, /addToReviewCollection requires runtime\.findOrCreateCollection/);
  assert.deepEqual(item.getCollections(), []);
  assert.equal(calls.some((call) => call[0] === 'save'), false);
});

test('a runtime that can file items leaves the item in the named collection, saved in the transaction', async () => {
  const calls = [];
  const item = makeZoteroItem('A', {}, calls);
  const ref = { key: 'A', libraryID: 1 };
  const plan = reviewPlan([ref], 'Needs Review');
  const asked = [];

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: txRuntime(calls, {
      getItemByRef: () => item,
      findOrCreateCollection: async (libraryID, name) => {
        asked.push([libraryID, name]);
        calls.push(['findOrCreateCollection', libraryID, name]);
        return { id: 77, name, libraryID };
      }
    })
  });

  assert.equal(summary.applied, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(asked, [[1, 'Needs Review']]);
  assert.deepEqual(item.getCollections(), [77]);
  assert.deepEqual(calls, [
    ['tx:start'],
    ['findOrCreateCollection', 1, 'Needs Review'],
    ['addToCollection', 'A', 77],
    ['save', 'A'],
    ['tx:end']
  ]);
});

test('a collection lookup that answers nothing fails the action rather than writing', async () => {
  const calls = [];
  const item = makeZoteroItem('A', {}, calls);
  const plan = reviewPlan([{ key: 'A', libraryID: 1 }]);

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: txRuntime(calls, { getItemByRef: () => item, findOrCreateCollection: async () => null })
  });

  assert.equal(summary.applied, 0);
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /Paper Reconciler Review/);
  assert.deepEqual(item.getCollections(), []);
});

test('an item that cannot be added to a collection fails before any collection is created', async () => {
  const calls = [];
  const item = { key: 'A', libraryID: 1, save: async () => calls.push(['save', 'A']) };
  const plan = reviewPlan([{ key: 'A', libraryID: 1 }]);
  let created = 0;

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: txRuntime(calls, {
      getItemByRef: () => item,
      findOrCreateCollection: async () => { created += 1; return { id: 1 }; }
    })
  });

  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /addToCollection/);
  assert.equal(created, 0);
  assert.equal(calls.some((call) => call[0] === 'save'), false);
});

// ------------------------------------------------------------------ the Zotero-backed lookup

function withCollections(context, existing = []) {
  const collections = makeCollectionStore(existing);
  context.Zotero.Collections = collections.Collections;
  context.Zotero.Collection = collections.Collection;
  return collections;
}

async function startedContext(existing = [], { makeContext = makeBootstrapContext } = {}) {
  const context = makeContext();
  const collections = withCollections(context, existing);
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return { context, collections };
}

test('the lookup returns the top-level collection of that name in that library', async () => {
  const { context, collections } = await startedContext([
    { id: 1, name: 'Paper Reconciler Review', libraryID: 2 },
    { id: 2, name: 'Paper Reconciler Review', libraryID: 1, parentKey: 'PARENT' },
    { id: 3, name: 'Paper Reconciler Review', libraryID: 1, deleted: true },
    { id: 4, name: 'paper reconciler review', libraryID: 1 },
    { id: 5, name: 'Paper Reconciler Review', libraryID: 1 }
  ]);

  const found = await context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review');

  assert.equal(found.id, 5);
  assert.equal(collections.created.length, 0);
});

test('the lookup creates the collection in the item library when there is none', async () => {
  const { context, collections } = await startedContext([
    { id: 1, name: 'Paper Reconciler Review', libraryID: 2 }
  ]);

  const created = await context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review');

  assert.equal(collections.created.length, 1);
  assert.equal(created.id, 1000);
  assert.equal(created.libraryID, 1);
  assert.equal(created.name, 'Paper Reconciler Review');
  assert.equal(created.parentKey, false);
});

// Zotero's Undo records only changes to objects that existed before (undoHistory.js:26-43,
// 10.0.10), so a collection the lookup created inside an action survived Undo of that action while
// the item's filing was taken back. The lookup stages the creation as the merge stages its note
// (bootstrap.js stageUndoOfCreation): Undo of the action puts the collection in the Trash.
test('a collection the lookup creates inside a transaction is staged for Undo as a creation', async () => {
  const { context, collections } = await startedContext([], { makeContext: makeZotero10UndoContext });

  const created = await context.PaperReconciler.runZoteroTransaction(
    () => context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review')
  );

  assert.equal(collections.created.length, 1);
  assert.deepEqual(context.undoChanges, [{
    objectType: 'collection', id: created.id, libraryID: 1, key: created.key, fields: { deleted: { old: true, new: false } }
  }]);
});

// A collection that already existed is not the action's to take back: Undo leaves it where it was.
test('a collection the lookup finds is not staged for Undo', async () => {
  const { context } = await startedContext([{ id: 5, name: 'Paper Reconciler Review', libraryID: 1 }], { makeContext: makeZotero10UndoContext });

  const found = await context.PaperReconciler.runZoteroTransaction(
    () => context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review')
  );

  assert.equal(found.id, 5);
  assert.deepEqual(context.undoChanges, []);
});

// Zotero's stageChange throws outside a transaction (undoHistory.js:369), and a creation there is
// no action's to undo: the lookup creates the collection and stages nothing.
test('outside a transaction the lookup creates the collection and stages nothing', async () => {
  const { context, collections } = await startedContext([], { makeContext: makeZotero10UndoContext });

  await context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review');

  assert.equal(collections.created.length, 1);
  assert.deepEqual(context.undoChanges, []);
});

test('the lookup refuses when two top-level collections share the name', async () => {
  const { context, collections } = await startedContext([
    { id: 1, name: 'Paper Reconciler Review', libraryID: 1 },
    { id: 2, name: 'Paper Reconciler Review', libraryID: 1 }
  ]);

  await assert.rejects(
    () => context.PaperReconciler.findOrCreateCollection(1, 'Paper Reconciler Review'),
    /2 collections named "Paper Reconciler Review"/
  );
  assert.equal(collections.created.length, 0);
});

test('the lookup refuses a blank collection name', async () => {
  const { context, collections } = await startedContext();
  await assert.rejects(() => context.PaperReconciler.findOrCreateCollection(1, '  '), /collection name/);
  assert.equal(collections.created.length, 0);
});

// Both commands that apply a health-shaped plan hand the same runtime to applyRepairPlan, so both
// must carry the lookup: a runtime missing a collaborator is what made this a silent no-op.
test('the health and duplicate apply runtimes both carry the collection lookup', async () => {
  const { context } = await startedContext();
  const plugin = context.PaperReconciler;
  const runtime = plugin.repairApplyRuntime(() => null);
  assert.equal(typeof runtime.findOrCreateCollection, 'function');
  assert.equal(typeof runtime.getItemByRef, 'function');
  assert.equal(typeof runtime.runTx, 'function');
  assert.equal(typeof runtime.applyMergePlans, 'function');
});

// The whole route a user's scan takes, with the action built by the real scan rather than by hand:
// an unfiled item is scanned, the action is selected, and the bootstrap runtime applies it.
// Two unfiled items scanned and every review-collection action they are offered applied, through
// the bootstrap runtime.
async function fileUnfiledThroughScan(plugin) {
  const items = [makeZoteroItem('A'), makeZoteroItem('B')];
  const itemByRef = new Map(items.map((item) => [`1:${item.key}`, item]));
  const snapshots = items.map((item) => ({
    key: item.key,
    id: item.id,
    libraryID: 1,
    itemType: 'journalArticle',
    title: `Paper ${item.key}`,
    tags: [],
    collections: [],
    attachments: []
  }));
  let offered = [];
  plugin.selectRepairActions = async (plan) => {
    offered = plan.actions.filter((action) => action.changes.some((change) => change.kind === 'addToReviewCollection'));
    return { selected: offered.map((action) => action.id), dismissed: [] };
  };
  const summary = await plugin.runHealthScanForSnapshots({
    snapshots,
    itemByRef,
    scope: { kind: 'selection', libraryID: 1, itemCount: items.length }
  });
  return { items, offered, summary };
}

test('an unfiled item from a real scan ends up in the review collection, created once for two items', async () => {
  const { context, collections } = await startedContext();
  const { items, offered, summary } = await fileUnfiledThroughScan(context.PaperReconciler);

  assert.equal(offered.length, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.applied, 2);
  assert.equal(collections.created.length, 1);
  const [review] = collections.created;
  assert.equal(review.name, 'Paper Reconciler Review');
  for (const item of items) assert.deepEqual(item.getCollections(), [review.id]);
});

// Each action is its own transaction and its own undo step; only the one that created the
// collection stages its creation, so undoing the other leaves the collection in place.
test('across two filings the created collection is staged for Undo once', async () => {
  const { context, collections } = await startedContext([], { makeContext: makeZotero10UndoContext });
  const { summary } = await fileUnfiledThroughScan(context.PaperReconciler);

  assert.equal(summary.applied, 2);
  assert.equal(context.undoCalls.length, 2, 'one undo step per action');
  const [review] = collections.created;
  assert.deepEqual(context.undoChanges.filter((change) => change.objectType === 'collection'), [{
    objectType: 'collection', id: review.id, libraryID: 1, key: review.key, fields: { deleted: { old: true, new: false } }
  }]);
});

// Zotero's own "add to collection" leaves an item's Date Modified alone: Collection.addItems saves
// with skipDateModifiedUpdate (xpcom/data/collection.js:414, 10.0.6). The flag skips that one
// column; the save still marks the item unsynced, so the membership syncs (dataObject.js:1208-1216).
// The item below dates a save as Zotero does (item.js:1643-1651): the transaction's time, unless
// the save asks to skip it.
const TRANSACTION_TIME = '2026-11-13 20:00:00';
const SEEDED_TIME = '2026-01-01 09:00:00';

function datedItem(key) {
  const item = {
    key,
    id: key.charCodeAt(0),
    libraryID: 1,
    deleted: false,
    dateModified: SEEDED_TIME,
    fields: {},
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] || ''; },
    async save(options = {}) {
      if (!options.skipDateModifiedUpdate) this.dateModified = TRANSACTION_TIME;
    }
  };
  return withCollectionMembership(item);
}

function fileInto(collectionID) {
  return async (libraryID, name) => ({ id: collectionID, name, libraryID });
}

test('filing an item into the review collection leaves its Date Modified as it was', async () => {
  const item = datedItem('A');
  const ref = { key: 'A', libraryID: 1 };
  const plan = reviewPlan([ref]);

  const summary = await applyRepairPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: txRuntime([], { getItemByRef: () => item, findOrCreateCollection: fileInto(77) })
  });

  assert.equal(summary.applied, 1);
  assert.deepEqual(item.getCollections(), [77]);
  assert.equal(item.dateModified, SEEDED_TIME);
});

// The flag skips the date for the whole save, so it may only ride on a save that every change asked
// it for -- as Zotero's undo history combines it when one item is saved twice (stageChange,
// xpcom/undoHistory.js). An action that both edits a field and files the item made a real edit:
// its date moves, in either order.
test('an action that edits a field of the item it files still updates its Date Modified', async () => {
  for (const order of [['setFields', 'addToReviewCollection'], ['addToReviewCollection', 'setFields']]) {
    const item = datedItem('A');
    const ref = { key: 'A', libraryID: 1 };
    const changes = {
      setFields: { kind: 'setFields', itemRef: ref, fields: { title: 'Corrected title' } },
      addToReviewCollection: { kind: 'addToReviewCollection', itemRef: ref, collectionName: 'Paper Reconciler Review' }
    };
    const plan = reviewPlan([ref]);
    plan.actions[0].changes = order.map((kind) => changes[kind]);

    const summary = await applyRepairPlan({
      plan,
      selectedActionIDs: plan.actions.map((action) => action.id),
      runtime: txRuntime([], { getItemByRef: () => item, findOrCreateCollection: fileInto(77) })
    });

    assert.equal(summary.applied, 1, order.join(' then '));
    assert.equal(item.getField('title'), 'Corrected title');
    assert.deepEqual(item.getCollections(), [77]);
    assert.equal(item.dateModified, TRANSACTION_TIME, `${order.join(' then ')}: a real edit moves the date`);
  }
});
