const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// The two host capabilities a previewed PDF merge is applied with (modules/health-runtime.js
// assertPdfMergeStillHolds): re-reading a live attachment's content fingerprint, and re-homing a
// trashed copy's children the way Zotero's own merge does.

const TEXT = 'Results across every replicate measured in this experiment were consistent. '.repeat(6);

async function plugin() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return context;
}

function pdf(key, text) {
  return {
    id: key.length,
    key,
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentText: Promise.resolve(text),
    getField: () => '',
    getTags: () => []
  };
}

test('the apply-time fingerprint is the planner\'s fingerprint of the scan\'s own snapshot', async () => {
  const context = await plugin();
  const reconciler = context.PaperReconciler;
  const item = pdf('PDFA', TEXT);
  const snapshot = await reconciler.zoteroAttachmentToHealthSnapshot(pdf('PDFA', TEXT), reconciler.readHealthOptions());
  const planned = reconciler.PaperReconcilerCore.attachmentFingerprint(snapshot);

  assert.ok(planned, 'the control: the planner fingerprints this text');
  assert.equal(await reconciler.repairApplyRuntime(() => null).attachmentFingerprint(item), planned);
});

test('the apply-time fingerprint tells a different file apart, and matches the same text re-cased', async () => {
  const context = await plugin();
  const fingerprint = context.PaperReconciler.repairApplyRuntime(() => null).attachmentFingerprint;
  const one = await fingerprint(pdf('PDFA', TEXT));

  assert.equal(await fingerprint(pdf('PDFB', TEXT.toUpperCase())), one, 'the preview groups these');
  assert.notEqual(await fingerprint(pdf('PDFC', `${TEXT} A further paragraph the other copy lacks.`)), one);
});

// Fakes of the Zotero 10.0.9 APIs mergeItems.mjs's doMerge uses: Zotero.Items.moveChildItems
// (items.js:1018), Zotero.URI.getItemURI, Zotero.Relations.replacedItemPredicate and getByObject,
// and an item's relation methods.
function relationHost(context) {
  const calls = [];
  const uri = (item) => `http://zotero.org/users/1/items/${item.key}`;
  const withRelations = (key, relations = {}) => ({
    key,
    id: key.length * 100,
    libraryID: 1,
    relations,
    getRelations() { return this.relations; },
    getRelationsByPredicate(predicate) { return [...(this.relations[predicate] || [])]; },
    addRelation(predicate, object) {
      this.relations[predicate] = [...new Set([...(this.relations[predicate] || []), object])];
    },
    removeRelation(predicate, object) {
      this.relations[predicate] = (this.relations[predicate] || []).filter((o) => o !== object);
    },
    async save() { calls.push(['save', key]); }
  });
  const from = withRelations('LOSER', {
    'dc:relation': ['http://zotero.org/users/1/items/OTHER'],
    'dc:replaces': ['http://zotero.org/users/1/items/OLDER']
  });
  const to = withRelations('KEEPER');
  const pointing = withRelations('ELSEWHERE', { 'dc:relation': [uri(from)] });
  context.Zotero.URI = { getItemURI: uri };
  context.Zotero.Relations = {
    replacedItemPredicate: 'dc:replaces',
    getByObject: async (type, object) => (type === 'item' && object === uri(from)
      ? [{ subject: pointing, predicate: 'dc:relation' }]
      : [])
  };
  context.Zotero.Items = {
    ...(context.Zotero.Items || {}),
    moveChildItems: async (fromItem, toItem, options) => calls.push(['moveChildItems', fromItem.key, toItem.key, { ...options }])
  };
  return { calls, from, to, pointing, uri };
}

test('a trashed copy\'s annotations move to the kept copy through Zotero\'s own moveChildItems', async () => {
  const context = await plugin();
  const host = relationHost(context);
  await context.PaperReconciler.repairApplyRuntime(() => null).moveAttachmentChildren(host.from, host.to);

  assert.deepEqual(host.calls[0], ['moveChildItems', 'LOSER', 'KEEPER', { includeTrashed: true, skipEditCheck: true }]);
});

test('relations move to the kept copy, and the kept copy records the one it replaced', async () => {
  const context = await plugin();
  const host = relationHost(context);
  await context.PaperReconciler.repairApplyRuntime(() => null).moveAttachmentChildren(host.from, host.to);

  assert.deepEqual([...host.to.getRelationsByPredicate('dc:relation')], ['http://zotero.org/users/1/items/OTHER']);
  assert.deepEqual(
    [...host.to.getRelationsByPredicate('dc:replaces')].sort(),
    ['http://zotero.org/users/1/items/LOSER', 'http://zotero.org/users/1/items/OLDER'].sort()
  );
  assert.deepEqual([...host.from.getRelationsByPredicate('dc:replaces')], [], 'one subject per replaced object');
  assert.deepEqual([...host.pointing.getRelationsByPredicate('dc:relation')], [host.uri(host.to)]);
  assert.ok(host.calls.some(([kind, key]) => kind === 'save' && key === 'ELSEWHERE'), 'the item pointing at it is saved');
});

// A record merge needs the same relation move, and the same note rewrite Zotero's merge does
// (mergeItems.mjs:35): both are host APIs, so the apply runtime offers them.
test('a record merge moves relations through the same port as a PDF merge', async () => {
  const context = await plugin();
  const host = relationHost(context);
  await context.PaperReconciler.repairApplyRuntime(() => null).moveRelations(host.from, host.to);

  assert.deepEqual([...host.to.getRelationsByPredicate('dc:relation')], ['http://zotero.org/users/1/items/OTHER']);
  assert.ok(host.to.getRelationsByPredicate('dc:replaces').includes(host.uri(host.from)), 'the kept record records the one it replaced');
  assert.deepEqual([...host.pointing.getRelationsByPredicate('dc:relation')], [host.uri(host.to)]);
  assert.ok(!host.calls.some(([kind]) => kind === 'moveChildItems'), 'a record\'s children are moved by the merge, not here');
});

test('a moved note\'s links to the trashed record are rewritten by Zotero\'s own replaceItemKey', async () => {
  const context = await plugin();
  const calls = [];
  context.Zotero.Notes = { replaceItemKey: (note, fromKey, toKey) => calls.push([note.key, fromKey, toKey]) };
  context.PaperReconciler.repairApplyRuntime(() => null).replaceNoteItemKey({ key: 'NOTE0001' }, 'LOSER', 'KEEPER');

  assert.deepEqual(calls, [['NOTE0001', 'LOSER', 'KEEPER']]);
});
