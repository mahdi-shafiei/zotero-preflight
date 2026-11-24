const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// Scan Current Library hydrates every ID a plain Zotero.Search returns, and that search's default
// result level ('any', xpcom/data/search.js:1324, Zotero 10.0.6) includes notes -- standalone and
// child -- and annotations. The health core decided what is a regular item with
// isRegularItemSnapshot, which asks isRegularItem()/isTopLevelItem() only when the object has them.
// A snapshot is plain data and has neither, and the type itself was never consulted, so every note
// was judged as a bibliographic record: "Missing title", "Missing date", "No PDF attachment",
// "Missing citation key", each a report-only row in the preview, for every note in the library.
// Zotero's own definition is the item type: an item is regular unless it is a note, an
// attachment or an annotation (Zotero.Item.prototype.isRegularItem, data/item.js:2448).

const ITEM_TYPES = { 1: 'note', 2: 'journalArticle', 3: 'annotation' };

function makeItem({ id, itemTypeID, parentItemID = null }) {
  return {
    id,
    key: `K${id}`,
    libraryID: 1,
    itemTypeID,
    parentItemID,
    getField: () => '',
    getAttachments: () => [],
    getTags: () => [],
    getCollections: () => []
  };
}

async function scanLibrary(items) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.ItemTypes = { getName: (itemTypeID) => ITEM_TYPES[itemTypeID] || '' };
  context.Zotero.Items = {
    get: (id) => items.get(id) || false,
    getAsync: async (ids) => ids.map((id) => items.get(id)).filter(Boolean)
  };
  const { snapshots } = await context.PaperReconciler.hydrateHealthItemIDs([...items.keys()], {});
  const plan = await context.PaperReconciler.PaperReconcilerCore.createHealthScan({
    items: snapshots,
    scope: { kind: 'library', libraryID: 1, itemCount: items.size },
    options: {}
  });
  const titlesByKey = {};
  for (const issue of plan.issues || []) {
    for (const ref of issue.itemRefs || []) {
      if (!titlesByKey[ref.key]) titlesByKey[ref.key] = [];
      titlesByKey[ref.key].push(issue.title);
    }
  }
  return titlesByKey;
}

function makeLibrary() {
  return new Map([
    [10, makeItem({ id: 10, itemTypeID: 2 })],
    [40, makeItem({ id: 40, itemTypeID: 1 })],
    [41, makeItem({ id: 41, itemTypeID: 1, parentItemID: 10 })],
    [50, makeItem({ id: 50, itemTypeID: 3, parentItemID: 10 })]
  ]);
}

// CONTROL: the article is blank in every field, so the same scan must report it. Without this, a
// scan that reported nothing at all would pass the test below.
test('CONTROL: a blank article in the same library scan is still reported', async () => {
  const titlesByKey = await scanLibrary(makeLibrary());

  assert.ok(titlesByKey.K10?.includes('Missing title'), JSON.stringify(titlesByKey));
  assert.ok(titlesByKey.K10?.includes('No PDF attachment'), JSON.stringify(titlesByKey));
});

test('a library scan reports no note or annotation as a bibliographic record', async () => {
  const titlesByKey = await scanLibrary(makeLibrary());

  assert.deepEqual(
    { standaloneNote: titlesByKey.K40 || [], childNote: titlesByKey.K41 || [], annotation: titlesByKey.K50 || [] },
    { standaloneNote: [], childNote: [], annotation: [] }
  );
});
