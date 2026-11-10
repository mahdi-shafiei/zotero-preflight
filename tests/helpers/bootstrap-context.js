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

module.exports = { repoRoot, runScript, runSubScript, makeBootstrapContext };
