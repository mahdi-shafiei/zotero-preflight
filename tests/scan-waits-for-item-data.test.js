const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runScript,
  makeBootstrapContext,
  makeZotero10Pane,
  makeZotero10Library
} = require('./helpers/bootstrap-context');

// Scan Current Library threw "'childItems' not loaded for item (1/1/...)" when started while Zotero
// was still loading the library's item data after startup. Zotero loads items in the background
// (see makeZotero10Library); on 100,000- and 185,000-record libraries that load was still running
// about 12 s after start, when a scan began, and the scan's `getAttachments()` call hit it. Zotero's
// own items pane waits with `library.waitForDataLoad('item')` (zoteroPane.js:1877); the scans did not.

function makeItem(library, id) {
  return {
    id,
    key: `K${id}`,
    libraryID: library.libraryID,
    getField: (field) => ({ title: `Title ${id}`, date: '2024' }[field] || ''),
    getAttachments() {
      library.requireItemData(id, `K${id}`);
      return [];
    },
    getTags: () => [],
    getCollections: () => [],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
}

async function startedPlugin(library) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const alerts = [];
  const scanned = [];
  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.Libraries = {
    userLibraryID: library.libraryID,
    get: (libraryID) => (libraryID === library.libraryID ? library : false)
  };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items }) => {
    scanned.push(...items.map((item) => item.key));
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };
  return { context, alerts, scanned };
}

function withLibrarySearch(context, library, ids) {
  const hydrated = [];
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ libraryIDs: [library.libraryID] });
  context.Zotero.Search = function Search() {
    this.addCondition = () => {};
    this.search = async () => ids;
  };
  context.Zotero.Items = {
    getAsync: async (batchIDs) => {
      hydrated.push(...batchIDs);
      return batchIDs.map((id) => makeItem(library, id));
    }
  };
  return hydrated;
}

// Lets every pending promise chain run, so "has not happened yet" means "is waiting", not "has
// not been reached yet".
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('CONTROL: hydrating while item data is still loading throws the error the field report shows', async () => {
  const library = makeZotero10Library({ libraryID: 1, itemDataLoaded: false, loading: true });
  const { context } = await startedPlugin(library);
  withLibrarySearch(context, library, [10, 11]);

  await assert.rejects(
    context.PaperReconciler.runHealthScanForItemIDs([10, 11], { kind: 'library', libraryID: 1, itemCount: 2 }),
    /'childItems' not loaded for item \(10\/1\/K10\)/
  );
});

test('library scan waits for the library item data load before hydrating', async () => {
  const library = makeZotero10Library({ libraryID: 1, itemDataLoaded: false, loading: true });
  const { context, alerts, scanned } = await startedPlugin(library);
  const hydrated = withLibrarySearch(context, library, [10, 11, 12]);

  const scan = context.PaperReconciler.onScanCurrentLibrary();
  await settle();

  assert.deepEqual(library.waits, ['item']);
  assert.deepEqual(hydrated, [], 'no item may be hydrated while the library is still loading');

  library.finishLoading();
  await scan;

  assert.deepEqual(hydrated, [10, 11, 12]);
  assert.deepEqual(scanned, ['K10', 'K11', 'K12']);
  assert.deepEqual(alerts, [['Paper Reconciler', 'No repair actions found for the 3 scanned items.']]);
});

test('library scan starts the item data load when Zotero has not begun it', async () => {
  const library = makeZotero10Library({ libraryID: 1, itemDataLoaded: false });
  const { context, scanned } = await startedPlugin(library);
  withLibrarySearch(context, library, [10]);

  await context.PaperReconciler.onScanCurrentLibrary();

  assert.deepEqual(library.waits, ['item']);
  assert.deepEqual(scanned, ['K10']);
});

test('library scan names a library Zotero does not know instead of hydrating against it', async () => {
  const library = makeZotero10Library({ libraryID: 1 });
  const { context } = await startedPlugin(library);
  const hydrated = withLibrarySearch(context, library, [10]);
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ libraryIDs: [9] });

  await assert.rejects(context.PaperReconciler.onScanCurrentLibrary(), /library 9/);
  assert.deepEqual(hydrated, []);
});

// A collection's member list is loaded at startup with the collections, but turning it into items
// goes through Zotero.Items.get, which throws for an item whose data has not loaded yet. So the
// collection scan has the same race, one step earlier than the library scan.
test('collection scan waits for its library item data load before reading the collection', async () => {
  const library = makeZotero10Library({ libraryID: 1, itemDataLoaded: false, loading: true });
  const { context, alerts, scanned } = await startedPlugin(library);
  let reads = 0;
  const collection = {
    libraryID: 1,
    getChildItems() {
      reads += 1;
      if (!library.isItemDataLoaded()) throw new Error('Item 10 not yet loaded');
      return [makeItem(library, 10), makeItem(library, 11)];
    }
  };
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ collections: [collection], libraryIDs: [1] });

  const scan = context.PaperReconciler.onScanCurrentCollection();
  await settle();

  assert.deepEqual(library.waits, ['item']);
  assert.equal(reads, 0, 'the collection may not be read while its library is still loading');

  library.finishLoading();
  await scan;

  assert.deepEqual(scanned, ['K10', 'K11']);
  assert.deepEqual(alerts, [['Paper Reconciler', 'No repair actions found for the 2 scanned items.']]);
});
