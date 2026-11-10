const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');

function runScript(context, relativePath) {
  const filename = path.join(repoRoot, relativePath);
  const scriptContext = vm.isContext(context) ? context : vm.createContext(context);
  vm.runInContext(fs.readFileSync(filename, 'utf8'), scriptContext, { filename });
}

// Zotero loads the plugin's modules with Services.scriptloader.loadSubScript(url, target), which
// puts `target` on the script's scope chain -- top-level `this` is the target -- while leaving
// `globalThis` as the plugin's own sandbox global, a DIFFERENT object. Measured on Zotero 10.0.1:
// inside a loaded module, `this === PaperReconciler` is true and `this === globalThis` is false.
//
// Aliasing globalThis to the target here instead, as this harness used to, collapses the two into
// one object -- the single dimension in which they differ in Zotero -- so a module that resolves
// its export target as `globalThis` landed correctly under test and on the wrong object in
// production. The whole suite passed while no command worked. Keep these two objects distinct.
function runSubScript(bootstrapContext, target, relativePath) {
  const filename = path.join(repoRoot, relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const factory = vm.runInContext(`(function () {\n${source}\n})`, bootstrapContext, { filename });
  factory.call(target);
}

function makeBootstrapContext({ chromeRegistration = false } = {}) {
  const rootURI = 'resource://paper-reconciler/';
  const menuCalls = [];
  const ftlCalls = [];
  const chromeCalls = [];
  const mockWindow = {
    openDialog(url, name, features, io) {
      menuCalls.push(['dialog', { url, name, features, io }]);
      return { closed: false };
    },
    MozXULElement: {
      insertFTLIfNeeded(file) {
        ftlCalls.push(['insert', file]);
      }
    },
    document: {
      querySelector(selector) {
        ftlCalls.push(['query', selector]);
        return { remove: () => ftlCalls.push(['remove', selector]) };
      },
      querySelectorAll(selector) {
        ftlCalls.push(['queryAll', selector]);
        return [{ remove: () => ftlCalls.push(['remove', selector]) }];
      }
    }
  };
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
      PreferencePanes: {
        async register(options) {
          menuCalls.push(['preferences', options]);
          return options.pluginID;
        }
      },
      getMainWindow: () => mockWindow,
      // Faithful to Zotero's own Prefs.get: it prefixes ZOTERO_CONFIG.PREF_BRANCH --
      // 'extensions.zotero.' -- unless the caller passes global:true
      // (chrome/content/zotero/xpcom/prefs.js:250, resource/config.mjs:17). The previous fake was
      // a plain lookup on the unprefixed string, which modelled every call as though it passed
      // global:true. That is why nothing here could see that the plugin was reading a key no part
      // of Zotero ever writes: Zotero.Plugins.setDefaultPrefs loads a plugin's prefs.js against
      // getDefaultBranch("") (plugins.js:508), so prefs.js and preferences.xhtml both live at the
      // full 'extensions.paperReconciler.*' key.
      Prefs: {
        get(key, global) {
          return {
            'extensions.paperReconciler.duplicateThreshold': 12,
            'extensions.paperReconciler.requestTimeoutMs': 8000,
            'extensions.paperReconciler.showReplacementMetadata': true
          }[global ? key : `extensions.zotero.${key}`];
        }
      },
      DB: { executeTransaction: async (fn) => fn() },
      getActiveZoteroPane: () => null,
      getMainWindows: () => [mockWindow]
    },
    Services: {
      io: {
        newURI(uri) {
          return { spec: uri };
        }
      },
      prompt: { confirm: () => false },
      wm: {
        getMostRecentWindow() {
          return mockWindow;
        }
      },
      ww: {
        openWindow(_parent, url, name, features, io) {
          menuCalls.push(['window', { url, name, features, io }]);
          return { closed: false };
        }
      },
      scriptloader: {
        loadSubScript(url, target) {
          assert.ok(url.startsWith(rootURI), `expected ${url} to use plugin rootURI`);
          const relativePath = `plugin/${url.slice(rootURI.length)}`;
          runSubScript(context, target, relativePath);
        }
      }
    }
  });
  if (chromeRegistration) {
    context.Components = {
      classes: {
        '@mozilla.org/addons/addon-manager-startup;1': {
          getService(interfaceName) {
            chromeCalls.push(['service', interfaceName]);
            return {
              registerChrome(manifestURI, entries) {
                chromeCalls.push(['registerChrome', manifestURI.spec, entries]);
                return {
                  destruct() {
                    chromeCalls.push(['destruct']);
                  }
                };
              }
            };
          }
        }
      },
      interfaces: {
        amIAddonManagerStartup: 'amIAddonManagerStartup'
      }
    };
  }
  context.rootURI = rootURI;
  context.menuCalls = menuCalls;
  context.ftlCalls = ftlCalls;
  context.chromeCalls = chromeCalls;
  context.mockWindow = mockWindow;
  return context;
}

// Zotero 10 keeps the singular selection getters but makes them throw, naming the plural
// replacement. Mirroring that here means a regression to a singular getter fails loudly
// instead of quietly passing against a permissive mock.
function makeZotero10Pane({ collections = [], libraryIDs = [], items = [] } = {}) {
  const throwForSingular = (replacement) => () => {
    throw new Error(`Singular selection getter removed in Zotero 10; use ${replacement}`);
  };
  return {
    getSelectedItems: () => items,
    getSelectedCollection: throwForSingular('getSelectedCollections'),
    getSelectedLibraryID: throwForSingular('getSelectedLibraryIDs'),
    getSelectedCollections: () => collections,
    getSelectedLibraryIDs: () => libraryIDs
  };
}

// Guards the harness itself. Everything below depends on runSubScript reproducing Zotero's
// scope split, and nothing else would notice if it stopped: with correct module tails the suite
// passes whether or not the two objects are distinct, which is precisely how the original defect
// stayed invisible through 182 green tests and a passing smoke run. Assert the split directly.
test('a module loaded the way Zotero loads one sees the target as this, not as globalThis', () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  const target = {};

  runSubScript(context, target, 'tests/fixtures/scope-probe.js');

  assert.ok(target.scopeProbe, 'the module must write its exports onto the load target');
  assert.equal(target.scopeProbe.thisIsTarget, true);
  assert.equal(
    target.scopeProbe.thisIsGlobalThis,
    false,
    'top-level `this` and `globalThis` must be different objects, as they are in Zotero'
  );
  assert.equal(
    target.scopeProbe.globalHasZotero,
    true,
    'globalThis must still be the sandbox global that carries Zotero, not an empty object'
  );
  // The tail every module uses must resolve to the target. This is the assertion that fails if
  // anyone restores `typeof globalThis !== "undefined" ? globalThis : this`.
  assert.equal(
    target.scopeProbe.resolvedRootIsTarget,
    false,
    'resolving the export target as globalThis must NOT yield the load target -- if this is true '
    + 'the harness has collapsed the two scopes and can no longer catch the globalThis tail'
  );
});

test('bootstrap startup loads core and runtime modules without CommonJS globals', async () => {
  const context = makeBootstrapContext();

  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.equal(typeof context.PaperReconciler.PaperReconcilerCore.extractArxivId, 'function');
  assert.equal(typeof context.PaperReconciler.enrichArxivMetadata, 'function');
  assert.equal(typeof context.PaperReconciler.findDuplicateGroups, 'function');
  assert.equal(typeof context.PaperReconciler.applyMergePlans, 'function');
  assert.equal(typeof context.PaperReconciler.updateItemsFromOpenAlex, 'function');
  assert.equal(typeof context.PaperReconciler.openRepairPlanDialog, 'function');
  assert.equal(typeof context.PaperReconciler.openProgressDialog, 'function');
  assert.equal(typeof context.PaperReconciler.runDisposableE2E, 'function');
  assert.equal(typeof context.PaperReconciler.PaperReconcilerCore.fetchOpenAlexMetadataForItem, 'function');
  assert.equal(context.menuCalls.filter((call) => call[0] === 'register').length, 1);
  assert.equal(context.menuCalls[0][0], 'register');
  assert.equal(context.menuCalls[0][1].target, 'main/library/item');
  assert.deepEqual(context.ftlCalls, [['insert', 'paper-reconciler.ftl']]);
  const rootMenu = context.menuCalls[0][1].menus[0];
  assert.equal(rootMenu.menuType, 'submenu');
  assert.equal(rootMenu.l10nID, 'paper-reconciler-menu-root');
  assert.equal(rootMenu.label, undefined);
  assert.deepEqual(
    Array.from(rootMenu.menus.map((menu) => menu.l10nID)),
    [
      'paper-reconciler-menu-update-openalex',
      'paper-reconciler-menu-reconcile-duplicates',
      'paper-reconciler-menu-scan-selection',
      'paper-reconciler-menu-scan-collection',
      'paper-reconciler-menu-scan-library'
    ]
  );
  assert.ok(rootMenu.menus.every((menu) => menu.menuType === 'menuitem'));
  assert.ok(rootMenu.menus.every((menu) => typeof menu.onCommand === 'function'));
  assert.ok(rootMenu.menus.every((menu) => menu.label === undefined));
  assert.ok(context.menuCalls.some((call) => call[0] === 'preferences'));
  const preferenceCall = context.menuCalls.find((call) => call[0] === 'preferences');
  assert.equal(preferenceCall[1].src, 'preferences.xhtml');
  assert.equal(preferenceCall[1].image, 'icons/paper-reconciler.svg');
  assert.deepEqual(Array.from(context.PaperReconciler.preferencePaneIDs), ['paper-reconciler@example.com']);

  context.PaperReconciler.shutdown();
  assert.deepEqual(context.ftlCalls.slice(-2), [
    ['queryAll', '[href="paper-reconciler.ftl"]'],
    ['remove', '[href="paper-reconciler.ftl"]']
  ]);
  assert.deepEqual(context.menuCalls.at(-1), ['unregister', 'paper-reconciler-update-openalex']);
});

test('bootstrap registers plugin chrome content for dialog windows and unregisters on shutdown', async () => {
  const context = makeBootstrapContext({ chromeRegistration: true });

  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.deepEqual(JSON.parse(JSON.stringify(context.chromeCalls.slice(0, 2))), [
    ['service', 'amIAddonManagerStartup'],
    ['registerChrome', `${context.rootURI}manifest.json`, [
      ['content', 'paper-reconciler', `${context.rootURI}chrome/content/`]
    ]]
  ]);
  assert.equal(context.PaperReconciler.chromeURI, 'chrome://paper-reconciler/content/');

  context.PaperReconciler.shutdown();
  assert.deepEqual(context.chromeCalls.at(-1), ['destruct']);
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

// Reconcile Duplicates fired one arXiv request per selected item through Promise.all, all at
// once and with no limit, while runBoundedTasks sat in modules/health-runtime.js tested and called
// by nothing. arXiv's API terms ask for a single connection at a time, so a large selection burst
// the service, which rate-limits -- and a rate-limited lookup reads back as "no metadata" because
// an unreachable registry is reported as an absence.
test('the arXiv enrichment runs one request at a time, not all at once', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const items = Array.from({ length: 12 }, (_, index) => ({ key: `K${index}`, libraryID: 1 }));
  let inFlight = 0;
  let peak = 0;
  const order = [];

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  context.PaperReconciler.enrichArxivMetadata = async (item) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    order.push(item.key);
    return item;
  };
  context.PaperReconciler.findDuplicateGroups = () => [];
  context.PaperReconciler.buildMergePlans = () => [];
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => false;

  await context.PaperReconciler.onReconcileSelectedItems();

  assert.equal(peak, 1, `at most one arXiv request in flight, saw ${peak}`);
  assert.equal(order.length, items.length, 'every selected item is still enriched');
});

// Bounding the enrichment made a failure silent: runBoundedTasks catches a worker error, so a
// throw left the slot undefined and the item was filtered out of duplicate detection without a
// word. Before it was bounded, Promise.all would have failed the whole command instead. Neither is
// right -- an item whose lookup failed should still be compared, on the library's own fields.
test('an item whose arXiv lookup fails is still compared, unenriched', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const items = [{ key: 'OK1', libraryID: 1 }, { key: 'BAD', libraryID: 1 }, { key: 'OK2', libraryID: 1 }];
  let seenItems = null;
  let seenEnrichment = null;

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  context.PaperReconciler.enrichArxivMetadata = async (item) => {
    if (item.key === 'BAD') throw new Error('api.arxiv.org unavailable: HTTP 429, rate limited, not retried');
    return { DOI: `10.1/${item.key}` };
  };
  context.PaperReconciler.findDuplicateGroups = (received, options) => {
    seenItems = received;
    seenEnrichment = options?.enrichment;
    return [];
  };
  context.PaperReconciler.buildMergePlans = () => [];
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => false;

  await context.PaperReconciler.onReconcileSelectedItems();

  assert.deepEqual([...seenItems].map((item) => item.key), ['OK1', 'BAD', 'OK2'], 'no item is dropped');
  assert.deepEqual([...seenEnrichment.keys()].sort(), ['1:OK1', '1:OK2'], 'only the lookups that answered');
  assert.equal(seenEnrichment.has('1:BAD'), false, 'a failed lookup contributes nothing, and says nothing');
});

// The enrichment used to be an array built by position, so a worker that collected results as
// they finished rather than by index would have attached one item's registry answer to another.
// Keying by item reference is what removes the hazard; this pins that the keys really are per
// item, by resolving in the reverse of the order the items arrive in.
test('each item gets its own registry answer, whatever order the lookups finish in', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const items = Array.from({ length: 6 }, (_, index) => ({ key: `K${index}`, libraryID: 1 }));
  let seenItems = null;
  let seenEnrichment = null;

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  context.PaperReconciler.enrichArxivMetadata = async (item) => {
    const index = Number(item.key.slice(1));
    await new Promise((resolve) => setTimeout(resolve, (6 - index) * 2));
    return { DOI: `10.1/${item.key}` };
  };
  context.PaperReconciler.findDuplicateGroups = (received, options) => {
    seenItems = received;
    seenEnrichment = options?.enrichment;
    return [];
  };
  context.PaperReconciler.buildMergePlans = () => [];
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => false;

  await context.PaperReconciler.onReconcileSelectedItems();

  // `seenItems` is an Array from the sandbox realm, so deepStrictEqual would reject it on
  // prototype identity alone; spreading it into this realm is what makes the comparison about
  // the contents.
  assert.deepEqual([...seenItems].map((item) => item.key), items.map((item) => item.key));
  for (const item of items) {
    assert.equal(seenEnrichment.get(`1:${item.key}`)?.DOI, `10.1/${item.key}`, `${item.key} kept its own answer`);
  }
});

// The product rule, at the one place it was broken. The enrichment resolved registry metadata and
// wrote it to the live item with setField before any preview existed; the merge then saved the
// survivor, and a Zotero save commits every dirty field, not only the planned updates.
// previewRepairPlan is the preview whenever the chrome dialog cannot open -- a broken XUL, a
// missing window service, a throw -- so it is a real preview and not a fallback nobody sees. It
// named the action and the items' database keys and nothing else.
// It builds the text from the dialog's own model, so the two cannot drift apart -- which means
// startup must have loaded that module. It is in requiredModuleMethods, so a missing one fails
// startup rather than becoming a silent no-op here.
test('the text preview says what will be written, to which record, and why', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const plan = {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1 },
    records: new Map([['1:AAAAAAAA', { title: 'Flux shifts in green algae', year: '2026' }]]),
    issues: [{
      id: 'i-1',
      itemRefs: [{ key: 'AAAAAAAA', libraryID: 1 }],
      title: 'DOI can be recovered',
      detail: 'The item has no DOI, but one appears in its url.',
      evidence: { source: 'url' },
      actionIDs: ['a-1']
    }],
    actions: [{
      id: 'a-1',
      category: 'metadata',
      risk: 'review',
      label: 'Fill DOI from the item',
      itemRefs: [{ key: 'AAAAAAAA', libraryID: 1 }],
      changes: [{ kind: 'setFields', itemRef: { key: 'AAAAAAAA', libraryID: 1 }, fields: { DOI: '10.1038/s41586-025-08628-5' } }]
    }]
  };

  const text = context.PaperReconciler.previewRepairPlan(plan);
  assert.match(text, /Flux shifts in green algae/, 'the record, not its key');
  assert.match(text, /set DOI to "10\.1038\/s41586-025-08628-5"/, 'the field and the value');
  assert.match(text, /why: The item has no DOI, but one appears in its url\./, 'the finding behind it');
  assert.ok(!/setFields/.test(text), 'the change KIND is not what a person needs to read');
});

test('CONTROL: the text preview still says so when there is nothing to do', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.equal(context.PaperReconciler.previewRepairPlan({ actions: [] }), 'No repair actions found.');
});

test('the reconcile command writes nothing to an item before the preview', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const writes = [];
  const items = [{
    key: 'A',
    libraryID: 1,
    getField: () => '',
    setField: (field, value) => writes.push(['setField', field, value]),
    save: async () => writes.push(['save']),
    saveTx: async () => writes.push(['saveTx'])
  }];

  // The real enrichment runs here rather than a stub, which is the point -- and with no url, no
  // extra and no DOI it has no identifier to resolve, so it reaches no network. The guard proves
  // that rather than assuming it, so this test cannot quietly become one that needs a connection.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('this test must not reach the network'); };
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  context.PaperReconciler.buildMergePlans = () => [];
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => false;

  try {
    await context.PaperReconciler.onReconcileSelectedItems();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(writes, [], `nothing may be written before the preview, saw ${JSON.stringify(writes)}`);
});

test('onUpdateSelectedItemsFromOpenAlex passes Zotero runtime helpers through preview pipeline', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  const calls = [];
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (items, runtime) => {
    calls.push(['plan', items]);
    calls.push(['field', runtime.resolveField(item, 'publicationTitle')]);
    calls.push(['fetcher', typeof runtime.fetchOpenAlexMetadataForItem]);
    return plan;
  };
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['action-1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async ({ runtime }) => {
    await runtime.runTx(async () => calls.push(['tx']));
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(calls, [
    ['plan', [item]],
    ['field', 'mappedPublicationTitle'],
    ['fetcher', 'function'],
    ['tx']
  ]);
  assert.deepEqual(alerts, [['Paper Reconciler', 'OpenAlex metadata update complete.\nUpdated: 1\nSkipped: 0\nFailed: 0']]);
});

test('onUpdateSelectedItemsFromOpenAlex previews repair plan before applying selected actions', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (items, runtime) => {
    calls.push(['plan', items, typeof runtime.fetchOpenAlexMetadataForItem]);
    return plan;
  };
  context.PaperReconciler.confirmRepairPlanPreview = (receivedPlan) => {
    calls.push(['preview', receivedPlan.id]);
    return ['action-1'];
  };
  context.PaperReconciler.applyRepairPlan = async ({ plan: receivedPlan, selectedActionIDs, runtime }) => {
    calls.push(['apply', receivedPlan.id, selectedActionIDs]);
    await runtime.runTx(async () => calls.push(['tx']));
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(calls, [
    ['plan', [item], 'function'],
    ['preview', 'openalex'],
    ['apply', 'openalex', ['action-1']],
    ['tx']
  ]);
  assert.deepEqual(alerts, [['Paper Reconciler', 'OpenAlex metadata update complete.\nUpdated: 1\nSkipped: 0\nFailed: 0']]);
});

test('onUpdateSelectedItemsFromOpenAlex opens a modeless progress window and reports item status', async () => {
  const context = makeBootstrapContext({ chromeRegistration: true });
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2, getDisplayTitle: () => 'Paper A' };
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (_items, runtime) => {
    runtime.reportProgress({ item, status: 'checking', message: 'Looking up OpenAlex metadata' });
    runtime.reportProgress({ item, status: 'updates', message: '1 metadata change available' });
    return plan;
  };
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['action-1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async () => ({ applied: 1, skipped: 0, failed: 0, results: [] });

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  const progressWindow = context.menuCalls.find((call) => call[0] === 'dialog' && call[1].name === 'paper-reconciler-progress-dialog');
  assert.ok(progressWindow);
  assert.equal(progressWindow[1].url, 'chrome://paper-reconciler/content/progress-dialog.xhtml');
  assert.equal(progressWindow[1].features, 'chrome,dialog=no,centerscreen,resizable=yes,width=760,height=420');
  assert.equal(progressWindow[1].io.model.title, 'Checking OpenAlex metadata');
  assert.equal(progressWindow[1].io.model.rows[0].status, 'updates');
  assert.equal(progressWindow[1].io.model.rows[0].message, '1 metadata change available');
  assert.equal(progressWindow[1].io.model.message, 'OpenAlex update complete. Updated: 1; Skipped: 0; Failed: 0.');
  assert.deepEqual(calls, []);
});

test('onUpdateSelectedItemsFromOpenAlex still opens progress if the legacy updater was replaced', async () => {
  const context = makeBootstrapContext({ chromeRegistration: true });
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2, getDisplayTitle: () => 'Paper A' };
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.updateItemsFromOpenAlex = async () => {
    throw new Error('selected-item menu must use the preview/progress pipeline');
  };
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (_items, runtime) => {
    runtime.reportProgress({ item, status: 'checking', message: 'Looking up OpenAlex metadata' });
    return plan;
  };
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['action-1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async () => ({ applied: 1, skipped: 0, failed: 0, results: [] });

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  const progressWindow = context.menuCalls.find((call) => call[0] === 'dialog' && call[1].name === 'paper-reconciler-progress-dialog');
  assert.ok(progressWindow);
});

test('onUpdateSelectedItemsFromOpenAlex reports when OpenAlex finds no metadata updates', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async () => ({
    id: 'openalex-empty',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 0, actionCount: 0, byCategory: {} },
    issues: [],
    actions: []
  });
  context.PaperReconciler.selectRepairActions = async () => {
    throw new Error('repair dialog must not open when there are no actions');
  };
  context.PaperReconciler.applyRepairPlan = async () => {
    throw new Error('empty OpenAlex plans must not be applied');
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(alerts, [['Paper Reconciler', 'No OpenAlex metadata updates found for the selected items.']]);
});

test('onUpdateSelectedItemsFromOpenAlex uses selectable repair dialog before prompt fallback', async () => {
  const context = makeBootstrapContext();
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async () => plan;
  context.PaperReconciler.openRepairPlanDialog = async (receivedPlan) => {
    calls.push(['dialog', receivedPlan.id]);
    return { selected: ['action-1'], dismissed: [] };
  };
  context.PaperReconciler.confirmRepairPlanPreview = () => {
    throw new Error('prompt fallback must not run when dialog returns a selection');
  };
  context.PaperReconciler.applyRepairPlan = async ({ selectedActionIDs }) => {
    calls.push(['apply', selectedActionIDs]);
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(calls, [
    ['dialog', 'openalex'],
    ['apply', ['action-1']]
  ]);
});

test('selectRepairActions falls back to prompt selection when the dialog is unavailable', async () => {
  const context = makeBootstrapContext();
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const plan = {
    id: 'plan',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'A1', category: 'metadata', risk: 'safe', label: 'One', itemRefs: [], changes: [] }]
  };

  context.PaperReconciler.openRepairPlanDialog = async () => {
    calls.push(['dialog']);
    return null;
  };
  context.PaperReconciler.confirmRepairPlanPreview = () => {
    calls.push(['prompt']);
    return ['A1'];
  };

  const fallback = await context.PaperReconciler.selectRepairActions(plan);
  assert.deepEqual([...fallback.selected], ['A1']);
  assert.deepEqual([...fallback.dismissed], [], 'the prompt fallback has no way to express a dismissal');
  assert.deepEqual(calls, [['dialog'], ['prompt']]);
});

test('previewRepairPlan caps prompt lines for large plans', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const preview = context.PaperReconciler.previewRepairPlan({
    summary: { issueCount: 1000, actionCount: 1000, byCategory: { metadata: 1000 }, truncated: true },
    actions: Array.from({ length: 1000 }, (_, index) => ({
      id: `A${index}`,
      category: 'metadata',
      risk: 'safe',
      label: `Action ${index}`,
      itemRefs: [{ key: `K${index}`, libraryID: 1 }],
      changes: []
    }))
  });

  assert.equal(preview.includes('Action 60'), false);
  assert.ok(preview.includes('950 more actions not shown'));
  assert.ok(preview.includes('Scan results were truncated'));
});

test('confirmRepairPlanPreview allows selecting specific action numbers', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Services.prompt.prompt = (_window, _title, _message, input) => {
    input.value = '2, 3';
    return true;
  };

  const selected = context.PaperReconciler.confirmRepairPlanPreview({
    summary: { issueCount: 3, actionCount: 3, byCategory: { metadata: 3 } },
    actions: [
      { id: 'A1', category: 'metadata', risk: 'safe', label: 'One', itemRefs: [], changes: [] },
      { id: 'A2', category: 'metadata', risk: 'safe', label: 'Two', itemRefs: [], changes: [] },
      { id: 'A3', category: 'metadata', risk: 'safe', label: 'Three', itemRefs: [], changes: [] }
    ]
  });

  assert.deepEqual([...selected], ['A2', 'A3']);
});

test('whole-library scan hydrates item IDs in batches without unbounded live-item loading', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  const batches = [];
  const scanCalls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ libraryIDs: [1] });
  context.Zotero.Search = function Search() {
    this.conditions = [];
    this.addCondition = (...condition) => this.conditions.push(condition);
    this.search = async () => [10, 11, 12];
  };
  context.Zotero.Items = {
    getAll: () => { throw new Error('getAll must not be used for whole-library scans'); },
    getAsync: async (ids) => {
      batches.push([...ids]);
      return ids.map((id) => ({
        id,
        key: `K${id}`,
        libraryID: 1,
        getField: (field) => ({ title: `Title ${id}`, DOI: `10.1000/${id}`, date: '2024', publicationTitle: 'Journal' }[field] || ''),
        getAttachments: () => [],
        getTags: () => [],
        getCollections: () => [],
        isRegularItem: () => true,
        isTopLevelItem: () => true
      }));
    }
  };
  context.PaperReconciler.runHealthScanForItems = async () => {
    throw new Error('whole-library scan must not build a live item array');
  };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items, scope }) => {
    scanCalls.push({ keys: items.map((item) => item.key), scope: { ...scope } });
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };

  await context.PaperReconciler.onScanCurrentLibrary();

  assert.deepEqual(batches, [[10, 11, 12]]);
  assert.equal(scanCalls.length, 1);
  assert.deepEqual(Array.from(scanCalls[0].keys), ['K10', 'K11', 'K12']);
  assert.deepEqual(JSON.parse(JSON.stringify(scanCalls[0].scope)), { kind: 'library', libraryID: 1, itemCount: 3 });
  assert.equal(alerts.length, 0);
});

test('current-collection scan normalizes collection item ids through Zotero item lookup', async () => {
  const context = makeBootstrapContext();
  const item = { id: 10, key: 'A', libraryID: 1 };
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.Items = { get: (id) => (id === 10 ? item : null) };
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({
    collections: [{ getChildItems: async () => [10] }],
    libraryIDs: [1]
  });
  context.PaperReconciler.runHealthScanForItems = async (items, scope) => {
    calls.push(['scan', items, scope]);
  };

  await context.PaperReconciler.onScanCurrentCollection();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'scan');
  assert.equal(calls[0][1][0].key, 'A');
  assert.deepEqual({ ...calls[0][2] }, { kind: 'collection', libraryID: 1, itemCount: 1 });
});

test('health scan hydrates child attachment snapshots and applies preferences', async () => {
  const context = makeBootstrapContext();
  const attachment = {
    id: 20,
    key: 'PDF',
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentText: 'full text '.repeat(30),
    attachmentSize: 123,
    getField: (field) => ({ title: 'PDF title', url: 'https://example.test/pdf' }[field] || ''),
    getTags: () => [{ tag: 'pdf-tag' }]
  };
  const item = {
    id: 10,
    key: 'A',
    libraryID: 1,
    getAttachments: () => [20],
    getField: (field) => ({
      title: 'Paper',
      DOI: '10.1000/test',
      date: '2024',
      publicationTitle: 'Journal',
      abstractNote: 'A sufficiently detailed abstract for duplicate fingerprint indexing.'
    }[field] || ''),
    getTags: () => [],
    getCollections: () => [1],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.Items = { get: (id) => (id === 20 ? attachment : null) };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items, options }) => {
    calls.push(['snapshot', items[0].attachments[0].key, items[0].attachments[0].size]);
    calls.push(['abstract', items[0].abstractNote]);
    calls.push(['options', options.duplicateThreshold, options.requestTimeoutMs, options.showReplacements]);
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };

  await context.PaperReconciler.runHealthScanForItems([item], { kind: 'selection', libraryID: 1, itemCount: 1 });

  assert.deepEqual(calls, [
    ['snapshot', 'PDF', 123],
    ['abstract', 'A sufficiently detailed abstract for duplicate fingerprint indexing.'],
    ['options', 12, 8000, true]
  ]);
});

// Mirrors the Zotero 10 undo API closely enough that a missing in-transaction
// guard fails loudly: the real Zotero.UndoHistory.stageAction() calls
// Zotero.DB.requireTransaction(), which throws outside a transaction.
function makeZotero10UndoContext() {
  const context = makeBootstrapContext();
  const undoCalls = [];
  const localizationCalls = [];

  context.Zotero.DB = {
    _transactionID: null,
    inTransaction() { return !!this._transactionID; },
    requireTransaction() {
      if (!this._transactionID) throw new Error('Not in transaction');
      return this._transactionID;
    },
    async executeTransaction(fn) {
      this._transactionID = 'tx';
      try {
        return await fn();
      } finally {
        this._transactionID = null;
      }
    }
  };
  context.Zotero.UndoHistory = {
    stageAction(action, actionArgs) {
      context.Zotero.DB.requireTransaction();
      undoCalls.push([action, actionArgs]);
    }
  };
  // bootstrap.js runs inside the vm context, so arrays it passes out carry that
  // realm's Array.prototype; copy them here so strict assertions compare values.
  context.Zotero.ftl = {
    addResourceIds(resourceIds) { localizationCalls.push(['add', [...resourceIds]]); },
    removeResourceIds(resourceIds) { localizationCalls.push(['remove', [...resourceIds]]); }
  };

  context.undoCalls = undoCalls;
  context.localizationCalls = localizationCalls;
  return context;
}

test('startup registers the plugin FTL with Zotero.ftl and shutdown removes it', async () => {
  const context = makeZotero10UndoContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.deepEqual(context.localizationCalls, [['add', ['paper-reconciler.ftl']]]);

  context.PaperReconciler.shutdown();

  assert.deepEqual(context.localizationCalls, [
    ['add', ['paper-reconciler.ftl']],
    ['remove', ['paper-reconciler.ftl']]
  ]);
});

test('startup and shutdown succeed on a Zotero without ftl or UndoHistory', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');

  assert.equal(context.Zotero.ftl, undefined);
  assert.equal(context.Zotero.UndoHistory, undefined);

  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.equal(context.PaperReconciler.initialized, true);
  context.PaperReconciler.shutdown();
  assert.equal(context.PaperReconciler.initialized, false);
});

test('stageUndoAction reaches Zotero.UndoHistory only from inside a transaction', async () => {
  const context = makeZotero10UndoContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  // Outside a transaction the real API throws, so the plugin must not call it.
  assert.equal(context.PaperReconciler.stageUndoAction('paper-reconciler-undo-repair-metadata', { count: 1 }), false);
  assert.deepEqual(context.undoCalls, []);

  const staged = await context.PaperReconciler.runZoteroTransaction(
    async () => context.PaperReconciler.stageUndoAction('paper-reconciler-undo-repair-metadata', { count: 3 })
  );

  assert.equal(staged, true);
  assert.deepEqual(context.undoCalls, [['paper-reconciler-undo-repair-metadata', { count: 3 }]]);
});

test('stageUndoAction is a no-op when Zotero.UndoHistory is absent', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.equal(context.PaperReconciler.stageUndoAction('paper-reconciler-undo-merge-duplicates', { count: 2 }), false);
});

test('onReconcileSelectedItems hands applyMergePlans a runtime that can stage undo actions', async () => {
  const context = makeZotero10UndoContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1 };
  const plans = [{ survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }];

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.enrichArxivMetadata = async (selected) => selected;
  context.PaperReconciler.findDuplicateGroups = () => [[item]];
  context.PaperReconciler.buildMergePlans = () => plans;
  context.PaperReconciler.previewMergePlans = () => 'preview';
  context.PaperReconciler.confirmMergePreview = () => true;
  context.PaperReconciler.applyMergePlans = async (_plans, runtime) => {
    await runtime.runTx(async () => {
      runtime.stageUndoAction('paper-reconciler-undo-merge-duplicates', { count: 2 });
    });
  };

  await context.PaperReconciler.onReconcileSelectedItems();

  assert.deepEqual(context.undoCalls, [['paper-reconciler-undo-merge-duplicates', { count: 2 }]]);
});

test('the repair-plan runtime can stage undo actions', async () => {
  const context = makeZotero10UndoContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'action-1', category: 'metadata', risk: 'safe', label: 'Update A', itemRefs: [{ key: 'A', libraryID: 1 }], changes: [] }]
  };

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async () => plan;
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['action-1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async ({ runtime }) => {
    await runtime.runTx(async () => {
      runtime.stageUndoAction('paper-reconciler-undo-repair-metadata', { count: 1 });
    });
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.deepEqual(context.undoCalls, [['paper-reconciler-undo-repair-metadata', { count: 1 }]]);
});

test('every undo message id the runtimes stage is defined in the shipped FTL file', () => {
  const { UNDO_ACTION_REPAIR_METADATA } = require('../plugin/modules/health-runtime');
  const { UNDO_ACTION_MERGE_DUPLICATES } = require('../plugin/modules/duplicates-runtime');
  const ftl = fs.readFileSync(path.join(repoRoot, 'plugin/locale/en-US/paper-reconciler.ftl'), 'utf8');

  for (const messageID of [UNDO_ACTION_REPAIR_METADATA, UNDO_ACTION_MERGE_DUPLICATES]) {
    assert.ok(messageID, 'runtime must export a non-empty undo message id');
    assert.match(
      ftl,
      new RegExp(`^${messageID.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} =`, 'm'),
      `expected ${messageID} to be defined in plugin/locale/en-US/paper-reconciler.ftl`
    );
    // Zotero formats the label through Zotero.ftl with { count }, so the
    // message has to select on $count rather than ignore it.
    assert.ok(ftl.includes('$count'), 'undo labels must use $count for the affected item count');
  }
});
test('current-collection scan refuses more than one selected collection', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({
    collections: [
      { getChildItems: async () => [10] },
      { getChildItems: async () => [11] }
    ],
    libraryIDs: [1]
  });
  context.PaperReconciler.runHealthScanForItems = async () => {
    throw new Error('a multi-collection selection must not reach the scan');
  };

  await context.PaperReconciler.onScanCurrentCollection();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /one collection at a time/i);
});

test('whole-library scan refuses more than one selected library', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ libraryIDs: [1, 2] });
  context.Zotero.Search = function Search() {
    throw new Error('a multi-library selection must not build a search');
  };
  context.PaperReconciler.runHealthScanForItemIDs = async () => {
    throw new Error('a multi-library selection must not reach the scan');
  };

  await context.PaperReconciler.onScanCurrentLibrary();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /one library at a time/i);
});

test('library scan falls back to the user library when the pane selects nothing', async () => {
  const context = makeBootstrapContext();
  const searches = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.getActiveZoteroPane = () => makeZotero10Pane({ libraryIDs: [] });
  context.Zotero.Libraries = { userLibraryID: 7 };
  context.Zotero.Search = function Search() {
    this.addCondition = () => {};
    this.search = async () => {
      searches.push(this.libraryID);
      return [];
    };
  };

  const ids = await context.PaperReconciler.collectCurrentLibraryItemIDs();

  assert.deepEqual(ids, []);
  assert.deepEqual(searches, [7]);
});

// The ported arXiv-URL and DOI-expected-type rules read `url` and `itemType` off the health
// snapshot. The core rules can be green while nothing feeds them, so this covers the wiring.
test('health snapshots carry the url and item type the ported rules read', async () => {
  const context = makeBootstrapContext();
  const seen = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.ItemTypes = { getName: (id) => (id === 7 ? 'webpage' : '') };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items }) => {
    seen.push(...items.map((item) => ({ key: item.key, url: item.url, itemType: item.itemType })));
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };

  await context.PaperReconciler.runHealthScanForItems([
    {
      id: 1,
      key: 'STR',
      libraryID: 1,
      itemType: 'journalArticle',
      getField: (field) => ({ url: 'https://doi.org/10.48550/arXiv.2607.11079' }[field] || ''),
      getAttachments: () => [],
      getTags: () => [],
      getCollections: () => []
    },
    {
      id: 2,
      key: 'BYID',
      libraryID: 1,
      itemTypeID: 7,
      getField: (field) => ({ url: 'https://example.test/page' }[field] || ''),
      getAttachments: () => [],
      getTags: () => [],
      getCollections: () => []
    }
  ], { kind: 'selection', libraryID: 1, itemCount: 2 });

  assert.deepEqual(seen, [
    { key: 'STR', url: 'https://doi.org/10.48550/arXiv.2607.11079', itemType: 'journalArticle' },
    { key: 'BYID', url: 'https://example.test/page', itemType: 'webpage' }
  ]);
});

// Zotero 10.0.1 defines `attachmentText` as `get: async function ()` (data/item.js:4135), so
// reading it yields a Promise. Stored unresolved it stringifies to "[object Promise]" - 14
// characters once normalized - which is below the 100-character full-text floor, so every PDF
// reported "short indexed full-text" and the "missing full-text" check could never fire.
test('attachment snapshots resolve the attachmentText promise', async () => {
  const context = makeBootstrapContext();
  let seen = null;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const attachment = {
    id: 20,
    key: 'PDF',
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentText: Promise.resolve('real extracted text '.repeat(20)),
    attachmentSize: 4096,
    getField: () => '',
    getTags: () => []
  };
  context.Zotero.Items = { get: (id) => (id === 20 ? attachment : null) };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items }) => {
    seen = items[0].attachments[0];
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };

  await context.PaperReconciler.runHealthScanForItems([{
    id: 10,
    key: 'A',
    libraryID: 1,
    itemType: 'journalArticle',
    getAttachments: () => [20],
    getField: () => '',
    getTags: () => [],
    getCollections: () => []
  }], { kind: 'selection', libraryID: 1, itemCount: 1 });

  assert.equal(typeof seen.attachmentText, 'string');
  assert.equal(seen.attachmentText, 'real extracted text '.repeat(20));
  assert.equal(seen.text, seen.attachmentText);
  assert.doesNotMatch(seen.attachmentText, /\[object Promise\]/);
});

// The getter can extract PDF text on demand (Zotero.PDFWorker.getFullText), so a slow
// attachment must not stall a whole-library scan. This is the first consumer of the
// long-standing extensions.paperReconciler.attachmentTextTimeoutMs pref.
test('a hanging attachmentText falls back to empty text within the timeout', async () => {
  const context = makeBootstrapContext();
  let seen = null;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const attachment = {
    id: 21,
    key: 'SLOW',
    libraryID: 1,
    parentItemID: 11,
    attachmentContentType: 'application/pdf',
    attachmentText: new Promise(() => {}),
    attachmentSize: 4096,
    getField: () => '',
    getTags: () => []
  };
  context.Zotero.Items = { get: (id) => (id === 21 ? attachment : null) };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ items }) => {
    seen = items[0].attachments[0];
    return { summary: { issueCount: 0, actionCount: 0, byCategory: {} }, actions: [] };
  };

  const options = { ...context.PaperReconciler.readHealthOptions(), attachmentTextTimeoutMs: 20 };
  const { snapshots } = await context.PaperReconciler.hydrateHealthItems([{
    id: 11,
    key: 'B',
    libraryID: 1,
    itemType: 'journalArticle',
    getAttachments: () => [21],
    getField: () => '',
    getTags: () => [],
    getCollections: () => []
  }], options);

  assert.equal(snapshots[0].attachments[0].attachmentText, '');
  assert.equal(snapshots[0].attachments[0].text, '');
});

// Zotero 10's executeTransaction spins on `while (this._transactionID)` and rejects with a
// TimeoutError after options.waitTimeout || 30000 (xpcom/db.js:439-454). A nested call made
// from inside the outer transaction's own callback therefore waits for a transaction that can
// never release. This mock mirrors that rather than tolerating nesting, so the bug fails the
// test instead of only showing up as a 30-second stall on a real library.
function makeNestingHostileDB() {
  let depth = 0;
  return {
    inTransaction: () => depth > 0,
    executeTransaction: async (fn) => {
      if (depth > 0) {
        throw new Error('executeTransaction does not nest: the outer transaction can never release');
      }
      depth += 1;
      try {
        return await fn();
      } finally {
        depth -= 1;
      }
    }
  };
}

test('runZoteroTransaction reuses an open transaction instead of nesting', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.DB = makeNestingHostileDB();
  const order = [];

  await context.PaperReconciler.runZoteroTransaction(async () => {
    order.push('outer');
    // applyRepairPlan reaches applyMergePlans for a mergeDuplicateItems change, and that
    // helper opens a transaction of its own through the same runtime.runTx.
    await context.PaperReconciler.runZoteroTransaction(async () => {
      order.push('inner');
    });
  });

  assert.deepEqual(order, ['outer', 'inner']);
});

test('runZoteroTransaction still opens a transaction when none is open', async () => {
  const context = makeBootstrapContext();
  const calls = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.DB = {
    inTransaction: () => false,
    executeTransaction: async (fn) => {
      calls.push('executeTransaction');
      return fn();
    }
  };

  const result = await context.PaperReconciler.runZoteroTransaction(async () => 'done');

  assert.equal(result, 'done');
  assert.deepEqual(calls, ['executeTransaction']);
});

test('a merge action inside a repair plan does not nest transactions', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.DB = makeNestingHostileDB();
  context.Zotero.Items = { get: () => null };
  const merged = [];

  const summary = await context.PaperReconciler.applyRepairPlan({
    plan: {
      id: 'scan-nesting',
      scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
      summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
      actions: [{
        id: 'duplicates-1',
        category: 'duplicates',
        risk: 'review',
        label: 'Merge duplicate records',
        itemRefs: [{ key: 'A', libraryID: 1 }, { key: 'B', libraryID: 1 }],
        changes: [{
          kind: 'mergeDuplicateItems',
          survivor: { key: 'A', libraryID: 1 },
          mergeFrom: [{ key: 'B', libraryID: 1 }],
          updates: {},
          plan: { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
        }]
      }]
    },
    selectedActionIDs: ['duplicates-1'],
    runtime: {
      getItemByRef: (ref) => ({ key: ref.key, libraryID: 1, id: ref.key === 'A' ? 1 : 2 }),
      runTx: (fn) => context.PaperReconciler.runZoteroTransaction(fn),
      applyMergePlans: async (plans, runtime) => {
        // Reproduces bootstrap's own wiring: the merge helper opens a transaction too.
        await runtime.runTx(async () => { merged.push(plans.length); });
      }
    }
  });

  assert.equal(summary.failed, 0);
  assert.deepEqual(merged, [1]);
});

// Lessons verified in Zotero 10.0.8's own pluginAPI/menuManager.js: onShowing is invoked at
// line 702, and _addMenuHook's listener invokes its hook, with no try/catch in either place.
// A throwing or rejecting menu hook is therefore not contained by Zotero, so nothing this
// plugin puts on a menu may be allowed to escape.
test('a failing menu command is reported instead of escaping into Zotero', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.PaperReconciler.onScanSelectedItems = async () => {
    throw new Error('scan exploded');
  };

  const registered = context.menuCalls.find((call) => call[0] === 'register')[1];
  const scanItem = registered.menus[0].menus.find((m) => m.l10nID === 'paper-reconciler-menu-scan-selection');

  // Must resolve, not reject: Zotero does not catch what a hook throws.
  await scanItem.onCommand();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /scan exploded/);
});

test('a synchronously throwing menu command also stays contained', async () => {
  const context = makeBootstrapContext();
  const alerts = [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  context.PaperReconciler.onReconcileSelectedItems = () => {
    throw new Error('sync boom');
  };

  const registered = context.menuCalls.find((call) => call[0] === 'register')[1];
  const item = registered.menus[0].menus.find((m) => m.l10nID === 'paper-reconciler-menu-reconcile-duplicates');

  await item.onCommand();

  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /sync boom/);
});

// A stale localization link left in a window breaks translateFragment and with it the item
// context menu, which is the documented Zotero 10 failure mode for this. querySelector removes
// only the first match, so a disable/re-enable cycle could leave one behind forever.
test('shutdown removes every localization link, not just the first', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const links = [{ removed: false }, { removed: false }];
  for (const link of links) link.remove = () => { link.removed = true; };
  context.mockWindow.document = {
    querySelector: () => links.find((l) => !l.removed) || null,
    querySelectorAll: () => links.filter((l) => !l.removed)
  };

  context.PaperReconciler.shutdown();

  assert.deepEqual(links.map((l) => l.removed), [true, true]);
});

test('startup after shutdown leaves exactly one localization link', async () => {
  const context = makeBootstrapContext();
  const inserted = [];
  runScript(context, 'plugin/bootstrap.js');

  const present = [];
  context.mockWindow.MozXULElement = {
    insertFTLIfNeeded: (file) => {
      inserted.push(file);
      // Mirror insertFTLIfNeeded: it is a no-op when the link is already there.
      if (!present.includes(file)) present.push(file);
    }
  };
  context.mockWindow.document = {
    querySelector: () => (present.length ? { remove: () => present.pop() } : null),
    querySelectorAll: () => present.map(() => ({ remove: () => present.pop() }))
  };

  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.deepEqual(present, ['paper-reconciler.ftl']);
  context.PaperReconciler.shutdown();
  assert.deepEqual(present, []);
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.deepEqual(present, ['paper-reconciler.ftl']);
});

// The apply loop's yield is inert unless bootstrap puts the settings in the runtime, so the
// core can be green while Zotero still freezes. This covers that wiring.
test('the apply runtime carries the yield settings', async () => {
  const context = makeBootstrapContext();
  let seen = null;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => ({
    summary: { issueCount: 0, actionCount: 1, byCategory: {} },
    actions: [{ id: 'a1', category: 'metadata', risk: 'safe', label: 'x', itemRefs: [], changes: [] }]
  });
  context.PaperReconciler.selectRepairActions = async () => ({ selected: ['a1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async ({ runtime }) => {
    seen = runtime;
    return { applied: 1, skipped: 0, failed: 0 };
  };

  await context.PaperReconciler.runHealthScanForSnapshots({
    snapshots: [],
    itemByRef: new Map(),
    scope: { kind: 'selection', libraryID: 1, itemCount: 0 }
  });

  assert.equal(typeof seen.onYield, 'function');
  assert.equal(Number.isFinite(seen.yieldEvery), true);
});

// Bootstrap must hand Services to the e2e driver, or the driver's env read has nothing
// dependable to use and the harness silently never starts.
test('the e2e driver is handed Services by bootstrap', async () => {
  const context = makeBootstrapContext();
  let passed = null;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.PaperReconciler.startDisposableE2E = (_root, options) => {
    passed = options;
    return true;
  };

  assert.equal(context.PaperReconciler.startDisposableE2EIfRequested(), true);
  assert.ok(passed, 'startDisposableE2E was not called');
  assert.equal(Object.prototype.hasOwnProperty.call(passed, 'services'), true);
});

// Every core module ends by REPLACING the shared namespace:
//   root.PaperReconcilerCore = { ...(root.PaperReconcilerCore || {}), ...someApi }
// The final object is complete whichever order they load in, because each rebuild spreads the
// current value. What is not safe is a CAPTURE: ten files read `root.PaperReconcilerCore` once
// into a `const` at load time (twelve sites), and a capture taken before a later replacement is
// frozen -- it can never gain anything added afterwards. Today bootstrap's `scripts` order
// happens to be dependency-correct, so the trap is latent; a reorder, or a core module gaining a
// dependency on one loaded after it, turns it into a stale object with no signal at all. The node
// tests cannot see it either, because they `require()` each module and bypass `root`.
test('a namespace capture taken before a later core module still gains that module API', () => {
  const duplicatesCore = require('../plugin/core/duplicates');
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  const target = {};

  runSubScript(context, target, 'plugin/core/common.js');
  // This is what every core and runtime module does at load time.
  const capturedEarly = target.PaperReconcilerCore;
  assert.equal(typeof capturedEarly, 'object');
  assert.equal(typeof capturedEarly.isBlank, 'function', 'the capture should see what was loaded before it');

  runSubScript(context, target, 'plugin/core/duplicates.js');

  assert.equal(
    target.PaperReconcilerCore,
    capturedEarly,
    'the namespace must keep its object identity, or every earlier capture is silently frozen'
  );
  for (const name of Object.keys(duplicatesCore)) {
    assert.equal(
      typeof capturedEarly[name],
      typeof duplicatesCore[name],
      `a capture taken before core/duplicates loaded must gain ${name}`
    );
  }
});

// Mutating one shared object instead of rebuilding it makes the namespace mutable shared state,
// so two core modules exporting the same name would overwrite each other for every holder of a
// capture rather than only for later readers. Keep that trade explicit: the names must not
// collide in the first place.
test('no two core modules export the same name into the shared namespace', () => {
  const coreModules = {
    common: require('../plugin/core/common'),
    preprints: require('../plugin/core/preprints'),
    openalex: require('../plugin/core/openalex'),
    arxiv: require('../plugin/core/arxiv'),
    duplicates: require('../plugin/core/duplicates'),
    metadata: require('../plugin/core/metadata'),
    health: require('../plugin/core/health')
  };

  const owner = new Map();
  const collisions = [];
  for (const [moduleName, api] of Object.entries(coreModules)) {
    for (const exportName of Object.keys(api)) {
      if (owner.has(exportName)) {
        collisions.push(`${exportName}: ${owner.get(exportName)} and ${moduleName}`);
      } else {
        owner.set(exportName, moduleName);
      }
    }
  }

  assert.deepEqual(collisions, [], `core modules must not export colliding names: ${collisions.join('; ')}`);
});

// A startup wiring self-check. Every defect on this plugin that survived into review was a
// contract asserted on only one side: module exports landing on an object nothing read, a
// collaborator omitted from a runtime so `?.()` made it a silent no-op, a namespace capture
// frozen before a later module loaded. A test can only check the wiring it was told to expect;
// this fires in the product, on a user's machine, against wiring nobody expected to be wrong.
function wiringContext() {
  const context = makeBootstrapContext();
  const debugLines = [];
  context.Zotero.debug = (message) => debugLines.push(String(message));
  return { context, debugLines };
}

test('startup reports nothing when every required collaborator is wired', async () => {
  const { context, debugLines } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const complaints = debugLines.filter((line) => /wiring/i.test(line));
  assert.deepEqual(complaints, [], `healthy startup must not complain: ${complaints.join(' | ')}`);
});

test('startup names a module method that never reached the plugin object', async () => {
  const { context, debugLines } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  debugLines.length = 0;

  delete context.PaperReconciler.applyRepairPlan;
  const report = context.PaperReconciler.verifyModuleWiring();

  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('applyRepairPlan'), JSON.stringify(report.missing));
  assert.ok(
    debugLines.some((line) => line.includes('applyRepairPlan')),
    'the missing name must appear in the log, not just the return value'
  );
});

test('startup names a core api member that never reached the namespace', async () => {
  const { context } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  delete context.PaperReconciler.PaperReconcilerCore.createHealthScan;
  const report = context.PaperReconciler.verifyModuleWiring();

  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('PaperReconcilerCore.createHealthScan'), JSON.stringify(report.missing));
});

// A missing CONSTANT is as fatal as a missing function: `new Set(MERGE_UPDATE_FIELDS)` on
// undefined throws exactly as calling an absent function does. The check tested members for
// function-ness, which no constant can satisfy, so the three constants the contract carries were
// unverifiable -- and the list could not name them without failing a healthy startup.
test('startup names a core api constant that never reached the namespace', async () => {
  const { context } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  delete context.PaperReconciler.PaperReconcilerCore.MERGE_UPDATE_FIELDS;
  const report = context.PaperReconciler.verifyModuleWiring();

  assert.equal(report.ok, false);
  assert.ok(
    report.missing.includes('PaperReconcilerCore.MERGE_UPDATE_FIELDS'),
    JSON.stringify(report.missing)
  );
});

test('startup reports a missing undo action id', async () => {
  const { context } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.PaperReconciler.UNDO_ACTION_MERGE_DUPLICATES = '';
  const report = context.PaperReconciler.verifyModuleWiring();

  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('UNDO_ACTION_MERGE_DUPLICATES'), JSON.stringify(report.missing));
});

test('the whole namespace being absent is reported once, not as every member', async () => {
  const { context } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  delete context.PaperReconciler.PaperReconcilerCore;
  const report = context.PaperReconciler.verifyModuleWiring();

  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('PaperReconcilerCore'));
  assert.equal(
    report.missing.some((name) => name.startsWith('PaperReconcilerCore.')),
    false,
    'a missing namespace must not also list each of its members'
  );
});

// The check must not decide product behaviour: failing closed versus running degraded is a
// decision about someone's library, so it logs and continues.
test('a wiring failure does not stop startup or menu registration', async () => {
  const { context } = wiringContext();
  runScript(context, 'plugin/bootstrap.js');
  context.PaperReconciler.scripts = [];

  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  assert.equal(context.PaperReconciler.initialized, true);
  assert.ok(
    context.menuCalls.some((call) => call[0] === 'register'),
    'menus must still register when the wiring check fails'
  );
});

// Every setting in the preferences pane was inert, and getPref always returned its hard-coded
// fallback, because the plugin read a key nothing writes.
//
// Zotero's Prefs.get and Prefs.set both do this (chrome/content/zotero/xpcom/prefs.js:250 and
// :292, with ZOTERO_CONFIG.PREF_BRANCH = 'extensions.zotero.' at resource/config.mjs:17):
//
//     pref = global ? pref : ZOTERO_CONFIG.PREF_BRANCH + pref;
//
// The plugin passed a full 'extensions.paperReconciler.<key>' and no global flag, so every read
// resolved to 'extensions.zotero.extensions.paperReconciler.<key>'. Meanwhile plugin/prefs.js
// declares its defaults at the full key -- Zotero.Plugins.setDefaultPrefs loads a plugin's
// prefs.js against Services.prefs.getDefaultBranch("") (plugins.js:508), the ROOT branch -- and
// every input in preferences.xhtml binds the same full key.
//
// Measured in Zotero 10 on a disposable profile with both candidates set:
//
//     extensions.paperReconciler.duplicateThreshold                   = 42   <- pane, prefs.js
//     extensions.zotero.extensions.paperReconciler.duplicateThreshold = 77
//     the plugin read                                                   77
//
// Nothing caught it because the test fake was a plain lookup on the unprefixed string, modelling
// every call as though it passed global:true. The fake is faithful now, which is what lets these
// assertions mean anything.

function contextWithPrefs(stored) {
  const context = makeBootstrapContext();
  context.Zotero.Prefs = {
    get(key, global) {
      return stored[global ? key : `extensions.zotero.${key}`];
    }
  };
  runScript(context, 'plugin/bootstrap.js');
  return context.PaperReconciler;
}

const PANE_KEY = 'extensions.paperReconciler.duplicateThreshold';
const WRONG_KEY = 'extensions.zotero.extensions.paperReconciler.duplicateThreshold';

test('a preference is read from the key the pane writes and prefs.js declares', () => {
  const plugin = contextWithPrefs({ [PANE_KEY]: 42 });
  assert.equal(plugin.getNumericPref('duplicateThreshold', 10), 42);
});

// The defect, pinned from the other side: a value sitting under the branch-prefixed key is not
// this plugin's preference and must not be read as one.
test('CONTROL: a value under the branch-prefixed key is not read', () => {
  const plugin = contextWithPrefs({ [WRONG_KEY]: 77 });
  assert.equal(plugin.getNumericPref('duplicateThreshold', 10), 10, 'that key belongs to nobody');
});

test('CONTROL: with both set, the one the pane writes wins', () => {
  const plugin = contextWithPrefs({ [PANE_KEY]: 42, [WRONG_KEY]: 77 });
  assert.equal(plugin.getNumericPref('duplicateThreshold', 10), 42);
});

test('CONTROL: an unset preference still falls back', () => {
  const plugin = contextWithPrefs({});
  assert.equal(plugin.getNumericPref('duplicateThreshold', 10), 10);
  assert.equal(plugin.getBooleanPref('showReplacementMetadata', false), false);
  assert.equal(plugin.getPref('openAlexMailto', ''), '');
});

test('booleans and strings come through the same branch', () => {
  const plugin = contextWithPrefs({
    'extensions.paperReconciler.showReplacementMetadata': true,
    'extensions.paperReconciler.scanScopeDefault': 'library'
  });
  assert.equal(plugin.getBooleanPref('showReplacementMetadata', false), true);
  assert.equal(plugin.getPref('scanScopeDefault', 'selection'), 'library');
});

// The whole option set the scan runs on, so a future reader can see which preferences actually
// reach it rather than inferring it from the pane.
test('every preference readHealthOptions names reaches the scan', () => {
  const stored = {
    'extensions.paperReconciler.duplicateThreshold': 11,
    'extensions.paperReconciler.maxDuplicateBucketSize': 12,
    'extensions.paperReconciler.weightDoi': 13,
    'extensions.paperReconciler.weightArxivId': 14,
    'extensions.paperReconciler.weightTitle': 15,
    'extensions.paperReconciler.weightYear': 16,
    'extensions.paperReconciler.weightAbstract': 17,
    'extensions.paperReconciler.requestTimeoutMs': 18,
    'extensions.paperReconciler.attachmentTextTimeoutMs': 19,
    'extensions.paperReconciler.scanBatchSize': 20,
    'extensions.paperReconciler.scanYieldEvery': 21,
    'extensions.paperReconciler.maxPreviewIssues': 22,
    'extensions.paperReconciler.maxPreviewActions': 23,
    'extensions.paperReconciler.showReplacementMetadata': true
  };
  const options = contextWithPrefs(stored).readHealthOptions();

  assert.equal(options.duplicateThreshold, 11);
  assert.equal(options.maxDuplicateBucketSize, 12);
  // Built inside the vm realm, so deepStrictEqual would reject it on prototype identity alone;
  // spreading it into this realm is what makes the comparison about the contents.
  assert.deepEqual({ ...options.duplicateWeights }, { doi: 13, arxivId: 14, title: 15, year: 16, abstract: 17 });
  assert.equal(options.requestTimeoutMs, 18);
  assert.equal(options.attachmentTextTimeoutMs, 19);
  assert.equal(options.batchSize, 20);
  assert.equal(options.yieldEvery, 21);
  assert.equal(options.maxIssues, 22);
  assert.equal(options.maxActions, 23);
  assert.equal(options.showReplacements, true);
});

test('CONTROL: a Zotero without Prefs at all still yields the fallbacks', () => {
  const context = makeBootstrapContext();
  delete context.Zotero.Prefs;
  runScript(context, 'plugin/bootstrap.js');
  assert.equal(context.PaperReconciler.getNumericPref('duplicateThreshold', 10), 10);
});

test('CONTROL: a Prefs.get that throws yields the fallback rather than breaking the scan', () => {
  const context = makeBootstrapContext();
  context.Zotero.Prefs = { get() { throw new Error('pref service unavailable'); } };
  runScript(context, 'plugin/bootstrap.js');
  assert.equal(context.PaperReconciler.getNumericPref('duplicateThreshold', 10), 10);
});

// ------------------------------------------------------- declined findings, end to end

// The promise the declined-findings store makes is about the SECOND scan, so these drive the command twice against a
// store that persists between the two.
function contextWithDeclinedStore(files = {}) {
  const context = makeBootstrapContext();
  context.IOUtils = {
    async readUTF8(path) {
      if (!(path in files)) { const e = new Error('missing'); e.name = 'NotFoundError'; throw e; }
      return files[path];
    },
    async writeUTF8(path, text) { files[path] = text; },
    async makeDirectory() {}
  };
  context.Zotero.DataDirectory = { dir: '/data' };
  runScript(context, 'plugin/bootstrap.js');
  return { context, files };
}

const DECLINABLE_ACTION = {
  id: 'metadata-recover-doi-1:AAAAAAAA',
  category: 'metadata',
  risk: 'review',
  label: 'Fill DOI from the item',
  itemRefs: [{ key: 'AAAAAAAA', libraryID: 1 }],
  changes: [{ kind: 'setFields', itemRef: { key: 'AAAAAAAA', libraryID: 1 }, fields: { DOI: '10.1/x' } }]
};

function scannedPlan() {
  return {
    id: 'health-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [{ id: 'issue-1', category: 'metadata', itemRefs: DECLINABLE_ACTION.itemRefs, title: 'DOI can be recovered', detail: '', evidence: {}, actionIDs: [DECLINABLE_ACTION.id] }],
    actions: [DECLINABLE_ACTION]
  };
}

test('dismissing a finding records it, and the next scan does not offer it', async () => {
  const { context, files } = contextWithDeclinedStore();
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const shown = [];
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => scannedPlan();
  context.PaperReconciler.openRepairPlanDialog = async (plan) => {
    shown.push(plan.actions.map((action) => action.id));
    return { selected: [], dismissed: [DECLINABLE_ACTION.id] };
  };
  context.PaperReconciler.applyRepairPlan = async () => { throw new Error('nothing was selected'); };

  const first = await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  assert.equal(first, null, 'dismissing applies nothing');
  assert.equal(Object.keys(files).length, 1, 'the dismissal was written');

  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  assert.deepEqual([...shown[0]], [DECLINABLE_ACTION.id], 'offered the first time');
  // Not "offered an empty list the second time": with its only finding declined the plan has
  // nothing in it, so selectRepairActions returns early and no dialog is opened at all.
  assert.equal(shown.length, 1, 'the second scan had nothing to show, so it showed nothing');
});

// The whole reason the key is not the action id.
test('a changed proposal about the same field is asked again', async () => {
  const { context } = contextWithDeclinedStore();
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const shown = [];
  let doi = '10.1/x';
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => {
    const plan = scannedPlan();
    plan.actions[0].changes[0].fields.DOI = doi;
    return plan;
  };
  context.PaperReconciler.openRepairPlanDialog = async (plan) => {
    shown.push(plan.actions.length);
    return { selected: [], dismissed: plan.actions.map((action) => action.id) };
  };

  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  doi = '10.1/y';
  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  assert.deepEqual(shown, [1, 1], 'a different value is a new question, not a silenced one');
});

// The failure direction that matters: a store that cannot be read must not hide findings.
test('CONTROL: an unreadable store shows every finding rather than none', async () => {
  const context = makeBootstrapContext();
  context.IOUtils = { async readUTF8() { throw new Error('EACCES'); }, async writeUTF8() {}, async makeDirectory() {} };
  context.Zotero.DataDirectory = { dir: '/data' };
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  let offered = null;
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => scannedPlan();
  context.PaperReconciler.openRepairPlanDialog = async (plan) => { offered = plan.actions.length; return { selected: [], dismissed: [] }; };
  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  assert.equal(offered, 1);
});

test('CONTROL: applying without dismissing records nothing', async () => {
  const { context, files } = contextWithDeclinedStore();
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => scannedPlan();
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: [DECLINABLE_ACTION.id], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async () => ({ applied: 1, skipped: 0, failed: 0, results: [] });

  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope: { kind: 'selection', libraryID: 1 } });
  assert.deepEqual(Object.keys(files), [], 'unticking is not declining, and neither is applying');
});

// --------------------------------------------------------------- item type conversion wiring
//
// Item type changes. The conversion is computed from Zotero's schema at scan time, so the scan is only
// offered one when bootstrap can actually answer the three questions. Both halves have to be
// asserted here: a schema that is never built makes the feature dead in the product while every
// unit test passes, and a schema built from a host that cannot answer would preview a consequence
// nobody measured.

// Mirrors Zotero's own semantics rather than tabulating answers: ids both ways, getName for the
// reverse lookup, and the base-field rule from itemFields.js:306 and :273. Field lists quoted
// from resource/schema/global/schema.json version 44.
function withItemTypeSchema(context) {
  const descriptors = {
    preprint: [
      ['title'], ['abstractNote'], ['genre', 'type'], ['repository', 'publisher'],
      ['archiveID', 'number'], ['place'], ['date'], ['series'], ['seriesNumber'], ['DOI'],
      ['url'], ['extra']
    ],
    journalArticle: [
      ['title'], ['abstractNote'], ['publicationTitle'], ['publisher'], ['place'], ['date'],
      ['volume'], ['issue'], ['pages'], ['series'], ['DOI'], ['url'], ['extra']
    ]
  };
  const typeIDs = { preprint: 38, journalArticle: 11 };
  const fieldsOf = (typeID) => {
    const name = Object.keys(typeIDs).find((key) => typeIDs[key] === typeID);
    return descriptors[name] || [];
  };
  const baseFields = new Set(
    Object.values(descriptors).flatMap((list) => list.map(([, base]) => base).filter(Boolean))
  );
  context.Zotero.ItemTypes = { getID: (name) => typeIDs[name] || null };
  context.Zotero.ItemFields = {
    // Ids are the field names here; getName is identity, which is all the adapter asks of it.
    getID: (field) => field,
    getName: (fieldID) => fieldID,
    getItemTypeFields: (typeID) => fieldsOf(typeID).map(([field]) => field),
    getBaseIDFromTypeAndField: (typeID, field) => {
      const list = fieldsOf(typeID);
      if (baseFields.has(field) && list.some(([name]) => name === field)) return field;
      return list.find(([name]) => name === field)?.[1] || false;
    },
    getFieldIDFromTypeAndBase: (typeID, base) => {
      const list = fieldsOf(typeID);
      const mapped = list.find(([, declared]) => declared === base);
      if (mapped) return mapped[0];
      return list.some(([name]) => name === base) ? base : false;
    }
  };
  return context;
}

test('bootstrap builds an item-type schema that computes the conversion from the host', async () => {
  const context = withItemTypeSchema(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const schema = context.PaperReconciler.itemTypeSchema();
  assert.ok(schema, 'the host can answer, so a schema must be built');
  const plan = context.PaperReconciler.PaperReconcilerCore.typeChangeFieldPlan('preprint', 'journalArticle', schema);
  // Spread before comparing: the plan is built inside the vm context, so its arrays and objects
  // carry that realm's prototypes and deepStrictEqual rejects them on identity alone.
  assert.deepEqual([...plan.dropped], ['genre', 'archiveID', 'seriesNumber']);
  assert.deepEqual([...plan.remapped.map((entry) => [entry.from, entry.to])], [['repository', 'publisher']]);
});

// The default harness Zotero exposes neither ItemTypes nor getItemTypeFields, which is the same
// position a Zotero whose API moved would leave us in.
test('CONTROL: a host that cannot answer yields no schema rather than a guess', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.equal(context.PaperReconciler.itemTypeSchema(), null);
});

test('CONTROL: a host whose schema answers nothing useful yields no schema', async () => {
  const context = withItemTypeSchema(makeBootstrapContext());
  // Every call works and every answer is empty -- the probe is what catches this.
  context.Zotero.ItemFields.getItemTypeFields = () => [];
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });
  assert.equal(context.PaperReconciler.itemTypeSchema(), null);
});

// The conversion is planned on the OpenAlex path, because that is where published-venue evidence
// for a preprint can exist -- a Zotero preprint has no publicationTitle field to hold it. So the
// schema and the type resolver both have to reach THAT runtime; a scan runtime carrying them
// would be wiring nothing uses.
test('the OpenAlex preview runtime is handed the schema and the type resolver', async () => {
  const context = withItemTypeSchema(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  let seen = null;
  const plan = {
    id: 'openalex',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: 0, actionCount: 0, byCategory: {} },
    issues: [],
    actions: []
  };
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [{ key: 'A', libraryID: 1, itemTypeID: 38 }] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (_items, runtime) => {
    seen = runtime;
    return plan;
  };
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: [], dismissed: [] });

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.ok(seen, 'createOpenAlexUpdateRepairPlan was not called');
  assert.equal(context.PaperReconciler.PaperReconcilerCore.isTypeChangeSchema(seen.itemTypeSchema), true);
  assert.equal(typeof seen.resolveItemTypeID, 'function');
  assert.equal(seen.resolveItemTypeID('journalArticle'), 11);
  assert.equal(seen.resolveItemTypeID('notAType'), null);
});

// applyRepairPlan is shared, so the health path's runtime needs the resolver too: a runtime
// missing a collaborator turns an applier branch into a silent failure.
test('the health apply runtime can resolve an item type to the id Zotero wants', async () => {
  const context = withItemTypeSchema(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  let seen = null;
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => ({
    summary: { issueCount: 0, actionCount: 1, byCategory: {} },
    issues: [],
    actions: [{ id: 'a1', category: 'metadata', risk: 'review', label: 'x', itemRefs: [], changes: [] }]
  });
  context.PaperReconciler.selectRepairActions = async () => ({ selected: ['a1'], dismissed: [] });
  context.PaperReconciler.applyRepairPlan = async ({ runtime }) => {
    seen = runtime;
    return { applied: 1, skipped: 0, failed: 0 };
  };

  await context.PaperReconciler.runHealthScanForSnapshots({
    snapshots: [],
    itemByRef: new Map(),
    scope: { kind: 'selection', libraryID: 1, itemCount: 0 }
  });
  assert.equal(seen.resolveItemTypeID('journalArticle'), 11);
});

// --------------------------------------------------------------- the venue a type actually has
//
// Section AD, the leftover. The scan asked "is the venue blank" through an unmapped
// `publicationTitle` read, which returns '' for 37 of Zotero 10's 40 item types -- ten of which
// hold a venue under another name. Both schema questions are the host's to answer, so both are
// asserted here: the value read with base mapping, and the name the type gives the field.

function withVenueFields(context) {
  // Faithful to the two calls safeGetVenue and venueFieldFor make. Ids are field names.
  const venueByType = { 11: 'publicationTitle', 32: 'proceedingsTitle', 2: '' };
  context.Zotero.ItemFields = {
    ...context.Zotero.ItemFields,
    getName: (fieldID) => fieldID,
    getFieldIDFromTypeAndBase: (itemTypeID, base) => (
      base === 'publicationTitle' ? (venueByType[itemTypeID] || false) : false
    )
  };
  return context;
}

// getField(field, unformatted, includeBaseMapped) -- the third argument is the whole point.
function venueItem({ itemTypeID, venue, venueFieldName }) {
  return {
    key: 'A',
    libraryID: 1,
    itemTypeID,
    itemType: itemTypeID === 32 ? 'conferencePaper' : 'journalArticle',
    getField: (field, _unformatted, includeBaseMapped) => {
      if (field !== 'publicationTitle') return '';
      if (venueFieldName === 'publicationTitle') return venue;
      // A type whose venue lives elsewhere answers only when the mapping is requested.
      return includeBaseMapped ? venue : '';
    },
    getAttachments: () => []
  };
}

test('a venue held under another field name reaches the snapshot', async () => {
  const context = withVenueFields(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = venueItem({ itemTypeID: 32, venue: 'Proceedings of Everything', venueFieldName: 'proceedingsTitle' });
  assert.equal(context.PaperReconciler.safeGetVenue(item), 'Proceedings of Everything');
  assert.equal(context.PaperReconciler.venueFieldFor(item), 'proceedingsTitle');

  const snapshot = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(snapshot.publicationTitle, 'Proceedings of Everything');
  assert.equal(snapshot.venueField, 'proceedingsTitle');
});

// CONTROL: the unmapped read is what used to happen, and it returns nothing for this item. If
// this assertion ever passes with a value, the fixture has stopped modelling Zotero's getField.
test('CONTROL: the same item reads blank without the base mapping', () => {
  const item = venueItem({ itemTypeID: 32, venue: 'Proceedings of Everything', venueFieldName: 'proceedingsTitle' });
  assert.equal(item.getField('publicationTitle'), '');
});

test('a type whose venue is literally publicationTitle is unaffected', async () => {
  const context = withVenueFields(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = venueItem({ itemTypeID: 11, venue: 'Nature', venueFieldName: 'publicationTitle' });
  const snapshot = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(snapshot.publicationTitle, 'Nature');
  assert.equal(snapshot.venueField, 'publicationTitle');
});

test('a type with no venue field says so, rather than saying nothing', async () => {
  const context = withVenueFields(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = { key: 'A', libraryID: 1, itemTypeID: 2, itemType: 'book', getField: () => '', getAttachments: () => [] };
  const snapshot = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
  assert.equal(snapshot.venueField, '', 'the empty string is the answer "this type has no venue"');
});

// Fail closed, the same way the item-type schema does: a host that cannot answer leaves the
// question unasked rather than producing the false positives this replaced.
test('CONTROL: a host that cannot answer leaves venueField empty', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ rootURI: context.rootURI });

  const item = venueItem({ itemTypeID: 32, venue: 'Proceedings of Everything', venueFieldName: 'proceedingsTitle' });
  assert.equal(context.PaperReconciler.venueFieldFor(item), '');
});
