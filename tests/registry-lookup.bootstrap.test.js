const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// A scan checks its merge offers against the registrars only if bootstrap hands it a resolver: core
// never fetches. This is the seam between the two, which no core test can reach.

async function plugin() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.alert = () => {};
  return context;
}

async function scanOptions(context, options) {
  let seen = null;
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async (args) => {
    seen = args.options;
    return { id: 'p', scope: args.scope, issues: [], actions: [], summary: {} };
  };
  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 }, ...(options ? { options } : {}) });
  return seen;
}

test('the library scan is given a resolver that asks the registrars through the lookup module', async () => {
  const context = await plugin();
  const options = await scanOptions(context);
  assert.equal(typeof options.resolveRegistryRecords, 'function');

  const asked = [];
  context.PaperReconciler.lookupRegistryRecords = async (dois, lookupOptions) => {
    asked.push([dois, lookupOptions.timeoutMs]);
    return { records: new Map(), unchecked: new Set() };
  };
  await options.resolveRegistryRecords(['10.1038/s41586-021-03819-2']);
  assert.deepEqual(asked, [[['10.1038/s41586-021-03819-2'], context.PaperReconciler.readRequestTimeoutMs()]]);
});

test('a caller\'s own resolver is kept, so a harness can check without the network', async () => {
  const context = await plugin();
  const own = async () => ({ records: new Map(), unchecked: new Set() });
  const options = await scanOptions(context, { ...context.PaperReconciler.readHealthOptions(), resolveRegistryRecords: own });
  assert.equal(options.resolveRegistryRecords, own);
});

test('the lookup module is loaded with the plugin', async () => {
  const context = await plugin();
  assert.equal(typeof context.PaperReconciler.lookupRegistryRecords, 'function');
});
