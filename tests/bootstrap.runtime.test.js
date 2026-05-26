const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');

function runScript(context, relativePath) {
  const filename = path.join(repoRoot, relativePath);
  const scriptContext = vm.isContext(context) ? context : vm.createContext(context);
  scriptContext.globalThis = scriptContext;
  vm.runInContext(fs.readFileSync(filename, 'utf8'), scriptContext, { filename });
}

function makeBootstrapContext() {
  const rootURI = 'resource://paper-reconciler/';
  const menuCalls = [];
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Zotero: {
      debug() {},
      alert() {},
      MenuManager: {
        registerMenu(options) {
          menuCalls.push(['register', options]);
          return options.menuID;
        },
        unregisterMenu(menuID) {
          menuCalls.push(['unregister', menuID]);
          return true;
        }
      },
      ItemFields: {
        getID: (field) => `id:${field}`,
        getFieldIDFromTypeAndBase: (_itemTypeID, fieldName) => (fieldName === 'publicationTitle' ? 'mappedPublicationTitle' : null)
      },
      DB: { executeTransaction: async (fn) => fn() },
      getActiveZoteroPane: () => null
    },
    Services: {
      prompt: { confirm: () => false },
      scriptloader: {
        loadSubScript(url, target) {
          assert.ok(url.startsWith(rootURI), `expected ${url} to use plugin rootURI`);
          const relativePath = `plugin/${url.slice(rootURI.length)}`;
          runScript(target, relativePath);
        }
      }
    }
  });
  context.globalThis = context;
  context.rootURI = rootURI;
  context.menuCalls = menuCalls;
  return context;
}

test('bootstrap startup loads core and runtime modules without CommonJS globals', async () => {
  const context = makeBootstrapContext();

  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.equal(typeof context.PaperReconciler.PaperReconcilerCore.extractArxivId, 'function');
  assert.equal(typeof context.PaperReconciler.enrichArxivMetadata, 'function');
  assert.equal(typeof context.PaperReconciler.findDuplicateGroups, 'function');
  assert.equal(typeof context.PaperReconciler.applyMergePlans, 'function');
  assert.equal(typeof context.PaperReconciler.updateItemsFromOpenAlex, 'function');
  assert.equal(typeof context.PaperReconciler.PaperReconcilerCore.fetchOpenAlexMetadataForItem, 'function');
  assert.equal(context.menuCalls.length, 1);
  assert.equal(context.menuCalls[0][0], 'register');
  assert.equal(context.menuCalls[0][1].target, 'main/library/item');
  assert.equal(context.menuCalls[0][1].menus[0].menuType, 'menuitem');
  assert.equal(typeof context.menuCalls[0][1].menus[0].onCommand, 'function');

  context.PaperReconciler.shutdown();
  assert.deepEqual(context.menuCalls.at(-1), ['unregister', 'paper-reconciler-update-openalex']);
});

test('onReconcileSelectedItems applies accepted merge plans transactionally', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1 };
  const plans = [{ survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }];
  const calls = [];

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.enrichArxivMetadata = async (selected) => selected;
  context.PaperReconciler.findDuplicateGroups = () => [[item]];
  context.PaperReconciler.buildMergePlans = () => plans;
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => true;
  context.PaperReconciler.applyMergePlans = async (receivedPlans, runtime) => {
    calls.push(['plans', receivedPlans]);
    calls.push(['lookup', runtime.getItemByRef({ key: 'A', libraryID: 1 })]);
    await runtime.runTx(async () => calls.push(['tx']));
  };

  await context.PaperReconciler.onReconcileSelectedItems();

  assert.deepEqual(calls, [
    ['plans', plans],
    ['lookup', item],
    ['tx']
  ]);
});

test('onUpdateSelectedItemsFromOpenAlex updates selected items and reports summary', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  const calls = [];

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.updateItemsFromOpenAlex = async (items, runtime) => {
    calls.push(['items', items]);
    calls.push(['field', runtime.resolveField(item, 'publicationTitle')]);
    calls.push(['fetcher', typeof runtime.fetchOpenAlexMetadataForItem]);
    await runtime.runTx(async () => calls.push(['tx']));
    return { updated: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(calls, [
    ['items', [item]],
    ['field', 'mappedPublicationTitle'],
    ['fetcher', 'function'],
    ['tx']
  ]);
  assert.deepEqual(alerts, [['Paper Reconciler', 'OpenAlex metadata update complete.\nUpdated: 1\nSkipped: 0\nFailed: 0']]);
});
