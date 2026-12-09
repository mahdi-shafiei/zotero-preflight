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
  // Read from the manifest rather than written here: Zotero passes the add-on id into
  // startup(), the plugin registers everything under it, and a literal in the fixture would
  // let the two drift apart silently.
  context.addonID = require('../../plugin/manifest.json').applications.zotero.id;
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
// guard fails loudly: the real Zotero.UndoHistory.stageAction() and stageChange()
// call Zotero.DB.requireTransaction(), which throws outside a transaction
// (undoHistory.js, 10.0.10).
function makeZotero10UndoContext() {
  const context = makeBootstrapContext();
  const undoCalls = [];
  const undoChanges = [];
  const localizationCalls = [];

  context.Zotero.DB = makeZoteroDB();
  context.Zotero.UndoHistory = {
    stageAction(action, actionArgs) {
      context.Zotero.DB.requireTransaction();
      undoCalls.push([action, actionArgs]);
    },
    stageChange(changeRecord) {
      context.Zotero.DB.requireTransaction();
      // Copied out of the vm realm, as the arrays below are.
      undoChanges.push(JSON.parse(JSON.stringify(changeRecord)));
    }
  };
  // bootstrap.js runs inside the vm context, so arrays it passes out carry that
  // realm's Array.prototype; copy them here so strict assertions compare values.
  context.Zotero.ftl = {
    addResourceIds(resourceIds) { localizationCalls.push(['add', [...resourceIds]]); },
    removeResourceIds(resourceIds) { localizationCalls.push(['remove', [...resourceIds]]); }
  };

  context.undoCalls = undoCalls;
  context.undoChanges = undoChanges;
  context.localizationCalls = localizationCalls;
  return context;
}

// Zotero 10.0.6's transaction gate, modelled on chrome/content/zotero/xpcom/db.js. Three facts
// from that file are what a test here depends on, and a fake that softens any of them blesses the
// bug it exists to catch:
//
//   - inTransaction() is `!!this._transactionID` (db.js:589). It is GLOBAL: true while ANY
//     transaction is open, including the ones Zotero opens for itself. It never means "the
//     caller's own".
//   - executeTransaction waits while another transaction is open (`while (this._transactionID)`,
//     db.js:453-461) and rejects with a TimeoutError after options.waitTimeout || 30000. So a call
//     made from inside a transaction's own callback waits for a transaction that can never
//     release, and a call made while someone else's is open simply waits its turn.
//   - requireTransaction() throws "Not in transaction" once no transaction is open (db.js:609),
//     which is what item.save() and UndoHistory.stageAction() call.
//
// The wait timeout is short here so a self-nested call fails a test in milliseconds instead of
// stalling it for thirty seconds.
function makeZoteroDB({ waitTimeoutMs = 200 } = {}) {
  let sequence = 0;
  return {
    _transactionID: null,
    _transactionPromise: null,
    inTransaction() { return !!this._transactionID; },
    requireTransaction() {
      if (!this._transactionID) throw new Error('Not in transaction');
      return this._transactionID;
    },
    async executeTransaction(fn, options = {}) {
      sequence += 1;
      const id = `tx${sequence}`;
      let release = null;
      let started = false;
      try {
        while (this._transactionID) {
          let timer = null;
          try {
            await Promise.race([
              this._transactionPromise,
              new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                  const error = new Error(`Timed out waiting for transaction ${this._transactionID}`);
                  error.name = 'TimeoutError';
                  reject(error);
                }, options.waitTimeout || waitTimeoutMs);
              })
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
        started = true;
        this._transactionID = id;
        this._transactionPromise = new Promise((resolve) => { release = resolve; });
        const result = await fn();
        this._transactionID = null;
        return result;
      } catch (error) {
        if (started) this._transactionID = null;
        throw error;
      } finally {
        if (release) release();
      }
    }
  };
}

// Opens a transaction on `db` the way Zotero's own background work does -- the full-text indexer,
// a tag purge, a sync -- and holds it open until the test releases it. `id` is its transaction id,
// so a test can tell whose transaction a write landed in.
async function openForeignTransaction(db) {
  let release = null;
  const held = new Promise((resolve) => { release = resolve; });
  let id = null;
  const done = db.executeTransaction(async () => {
    id = db.requireTransaction();
    await held;
  });
  while (!id) await new Promise((resolve) => setImmediate(resolve));
  return { id, release, done };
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
  makeZoteroDB,
  openForeignTransaction,
  wiringContext,
  contextWithPrefs,
  contextWithDeclinedStore,
  DECLINABLE_ACTION,
  scannedPlan,
  withItemTypeSchema,
  withVenueFields,
  venueItem
};
