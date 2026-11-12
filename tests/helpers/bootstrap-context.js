// The Zotero-host harness, shared by any suite that has to load the plugin the way Zotero does.
//
// Moved out of tests/bootstrap.runtime.test.js, which had reached 2,170 lines with its first 164
// being this harness. Nothing here is new: the functions and their comments are the ones that file
// carried, unchanged, so a suite that behaved a certain way against the old copy behaves the same
// way against this one.
//
// This file deliberately does not match node --test's file patterns, so the runner does not collect
// it as a suite -- the same reason tests/fixtures/scope-probe.js is where it is.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..', '..');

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

// ------------------------------------------------------------------ host fakes and fixtures
//
// Moved out of tests/bootstrap.runtime.test.js unchanged, for the reason the harness above was:
// they model the Zotero host, so any suite that drives the plugin wants them, and none of them
// was reachable while they sat inside one suite.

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

// Zotero loads a library's item data in the background after startup, not with the rest of the
// library: Zotero.init loads collections and searches and leaves items "loaded when libraries are
// first clicked on or if otherwise necessary" (xpcom/zotero.js:760, Zotero 10.0.6). Until
// Zotero.Items.loadAll finishes, an item's `getAttachments()` throws an UnloadedDataException
// reading "'childItems' not loaded for item (<id>/<libraryID>/<key>)" (data/dataObject.js:717), and
// a collection's `getChildItems()` throws one reading "Item <id> not yet loaded"
// (data/dataObjects.js:122). `waitForDataLoad(objectType)` (data/library.js:434) returns at once
// when loaded, awaits a load already in progress, and starts one otherwise.
//
// `loading: true` models the race a large library hits: a load started by Zotero is still
// running when the plugin's command begins. `finishLoading()` is that load completing.
function makeZotero10Library({ libraryID, itemDataLoaded = true, loading = false } = {}) {
  let isItemDataLoaded = itemDataLoaded;
  let resolveLoad = null;
  const inProgress = loading && !itemDataLoaded
    ? new Promise((resolve) => { resolveLoad = resolve; })
    : null;
  const waits = [];
  const finishLoading = () => {
    isItemDataLoaded = true;
    if (resolveLoad) resolveLoad();
  };
  return {
    libraryID,
    waits,
    finishLoading,
    isItemDataLoaded: () => isItemDataLoaded,
    getDataLoaded: (objectType) => (objectType === 'item' && isItemDataLoaded) || null,
    async waitForDataLoad(objectType) {
      waits.push(objectType);
      if (objectType !== 'item' || isItemDataLoaded) return;
      if (inProgress) {
        await inProgress;
        return;
      }
      finishLoading();
    },
    // The throw an item's own accessor raises while this library's item data is not loaded.
    requireItemData(itemID, key) {
      if (!isItemDataLoaded) {
        throw new Error(`'childItems' not loaded for item (${itemID}/${libraryID}/${key})`);
      }
    }
  };
}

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

function wiringContext() {
  const context = makeBootstrapContext();
  const debugLines = [];
  context.Zotero.debug = (message) => debugLines.push(String(message));
  return { context, debugLines };
}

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

module.exports = {
  repoRoot,
  runScript,
  runSubScript,
  makeBootstrapContext,
  makeZotero10Pane,
  makeZotero10Library,
  makeZotero10UndoContext,
  makeNestingHostileDB,
  wiringContext,
  contextWithPrefs,
  contextWithDeclinedStore,
  DECLINABLE_ACTION,
  scannedPlan,
  withItemTypeSchema,
  withVenueFields,
  venueItem
};
