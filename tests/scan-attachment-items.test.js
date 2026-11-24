const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A library scan over a real library threw "getAttachments() cannot be called on attachment items".
// Scan Current Library hydrates every ID a plain Zotero.Search returns. That search's default
// result level ('any', xpcom/data/search.js:1324, Zotero 10.0.6) includes child and standalone
// attachments as items in their own right. zoteroItemToHealthSnapshot then asked each of them for
// its attachments, and Zotero refuses: Zotero.Item.prototype.getAttachments throws for any item whose
// isAttachment() is true (data/item.js:4257). A selection or a collection can hold a standalone
// attachment too, so all three scans reach the same call.

const ITEM_TYPES = { 1: 'note', 2: 'journalArticle', 3: 'attachment' };

// Models what Zotero's item does with the two methods this path touches: isAttachment() reads the
// item type through Zotero.ItemTypes (data/item.js:2706), and getAttachments() throws for an
// attachment before it reads anything else.
function makeItem({ id, itemTypeID, parentItemID = null, attachmentIDs = [], contentType = '' }) {
  return {
    id,
    key: `K${id}`,
    libraryID: 1,
    itemTypeID,
    parentItemID,
    attachmentContentType: contentType,
    getField: (field) => ({ title: `Title ${id}` }[field] || ''),
    isAttachment: () => ITEM_TYPES[itemTypeID] === 'attachment',
    getAttachments() {
      if (ITEM_TYPES[itemTypeID] === 'attachment') {
        throw new Error('getAttachments() cannot be called on attachment items');
      }
      return attachmentIDs;
    },
    getTags: () => [],
    getCollections: () => []
  };
}

function makeLibrary() {
  return new Map([
    [10, makeItem({ id: 10, itemTypeID: 2, attachmentIDs: [20] })],
    [20, makeItem({ id: 20, itemTypeID: 3, parentItemID: 10, contentType: 'application/pdf' })],
    [30, makeItem({ id: 30, itemTypeID: 3, contentType: 'application/pdf' })]
  ]);
}

async function startedPlugin(items) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const scanned = [];
  context.Zotero.ItemTypes = { getName: (itemTypeID) => ITEM_TYPES[itemTypeID] || '' };
  context.Zotero.Items = {
    get: (id) => items.get(id) || false,
    getAsync: async (ids) => ids.map((id) => items.get(id)).filter(Boolean)
  };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items: snapshots }) => {
    scanned.push(...snapshots.map((snapshot) => ({
      key: snapshot.key,
      itemType: snapshot.itemType,
      // Array.from here, not .map: the snapshot's array is built in the plugin's vm realm, and a
      // .map on it returns an array of that realm, which deepStrictEqual refuses by prototype.
      attachments: Array.from(snapshot.attachments, (attachment) => attachment.key)
    })));
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };
  return { context, scanned };
}

test('CONTROL: the fake attachment refuses getAttachments() as Zotero does', () => {
  const items = makeLibrary();
  assert.throws(() => items.get(20).getAttachments(), /getAttachments\(\) cannot be called on attachment items/);
  assert.throws(() => items.get(30).getAttachments(), /getAttachments\(\) cannot be called on attachment items/);
  assert.deepEqual(items.get(10).getAttachments(), [20]);
});

test('library hydration snapshots attachment items without asking them for attachments', async () => {
  const items = makeLibrary();
  const { context, scanned } = await startedPlugin(items);

  await context.PaperReconciler.runHealthScanForItemIDs([10, 20, 30], { kind: 'library', libraryID: 1, itemCount: 3 });

  assert.deepEqual(scanned, [
    { key: 'K10', itemType: 'journalArticle', attachments: ['K20'] },
    { key: 'K20', itemType: 'attachment', attachments: [] },
    { key: 'K30', itemType: 'attachment', attachments: [] }
  ]);
});

test('a selection holding a standalone attachment is scanned without error', async () => {
  const items = makeLibrary();
  const { context, scanned } = await startedPlugin(items);

  await context.PaperReconciler.runHealthScanForItems([items.get(30)], { kind: 'selection', libraryID: 1, itemCount: 1 });

  assert.deepEqual(scanned, [{ key: 'K30', itemType: 'attachment', attachments: [] }]);
});
