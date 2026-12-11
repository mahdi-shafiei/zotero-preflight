((root) => {
// Helpers shared by the two drivers that run inside a disposable Zotero: the e2e driver and the
// benchmark driver. Both ship inside the XPI and both write to the library, so both must refuse
// anything that is not unmistakably a throwaway profile, and both read their instructions from
// the environment.

function cleanPath(value = '') {
  return `${value || ''}`.replace(/\\/g, '/').replace(/\/+$/g, '');
}

function basename(value = '') {
  const normalized = cleanPath(value);
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function isInside(parent, child) {
  const normalizedParent = cleanPath(parent);
  const normalizedChild = cleanPath(child);
  return Boolean(normalizedParent && normalizedChild.startsWith(`${normalizedParent}/`));
}

const RUNNING_DIRECTORIES = Object.freeze([
  { key: 'profileDir', name: 'profile' },
  { key: 'dataDir', name: 'data directory' }
]);

/**
 * Refuse to run unless Zotero is running in an unmistakably throwaway profile for this kind of run.
 *
 * A driver writes items with no preview in front of it, so it is a write path the product's
 * preview-before-write rule does not cover. The named profile's basename must match
 * `<prefix>[._-]` AND the named data directory must sit inside it -- a real Zotero profile
 * satisfies neither. Those names come from the environment, which says only where the run was
 * MEANT to be: a person's own Zotero started from a shell carrying the variables would pass on
 * them alone. So Zotero's own directories must also be the named ones.
 *
 * @param {object} [paths] profileDir, dataDir: the disposable directories the environment names
 * @param {object} [running] profileDir, dataDir: the directories Zotero is running in
 *   (Zotero.Profile.dir and Zotero.DataDirectory.dir; see disposableRunningPaths)
 * @param {object} kind prefix (e.g. `paper-reconciler-e2e`) and label (e.g. `E2E`) for messages
 * @returns {boolean} true, or it throws
 * @throws {Error} when any condition fails
 */
function assertDisposablePaths({ profileDir, dataDir } = {}, running = {}, { prefix, label }) {
  if (!new RegExp(`^${prefix}[._-]`).test(basename(profileDir))) {
    throw new Error(`${label} requires a disposable Paper Reconciler profile directory`);
  }
  if (!isInside(profileDir, dataDir)) {
    throw new Error(`${label} Zotero data dir must be inside the disposable profile`);
  }
  const named = { profileDir, dataDir };
  for (const { key, name } of RUNNING_DIRECTORIES) {
    if (!cleanPath(running[key]) || cleanPath(running[key]) !== cleanPath(named[key])) {
      throw new Error(`${label} refuses: Zotero is running in ${name} ${running[key] || '(unknown)'}, not the disposable ${named[key]}`);
    }
  }
  return true;
}

/**
 * The profile and data directory the running Zotero is using, read from Zotero itself.
 *
 * Zotero 10.0.6: `Zotero.Profile.dir` is `OS.Constants.Path.profileDir` (xpcom/profile.js), and
 * `Zotero.DataDirectory.dir` is a getter that throws until the data directory is initialised
 * (xpcom/dataDirectory.js) -- a throw that stops the run, which is the safe outcome.
 *
 * @param {object} rootContext the plugin object, or a test's stand-in for it
 * @returns {{profileDir: (string|undefined), dataDir: (string|undefined)}}
 */
function runningPaths(rootContext) {
  const Zotero = getZotero(rootContext);
  return { profileDir: Zotero?.Profile?.dir, dataDir: Zotero?.DataDirectory?.dir };
}

// Prefer the injected services object, as every other module does, so this does not depend on
// how a sub-script reaches `Services`. The global fallback is kept because it does work:
// measured on Zotero 10.0.1, a loaded sub-script's globalThis is the plugin's sandbox global and
// that object holds Services.
function getEnv(rootContext, options, key) {
  if (options.env && Object.prototype.hasOwnProperty.call(options.env, key)) return options.env[key];
  try {
    const value = getServices(rootContext, options)?.env?.get?.(key);
    if (value !== undefined && value !== null && value !== '') return value;
  } catch (_error) {
    return '';
  }
  return '';
}

function getServices(rootContext, options) {
  const globalServices = typeof globalThis !== 'undefined' ? globalThis.Services : null;
  return options.services || rootContext.Services || globalServices;
}

function getZotero(rootContext) {
  return rootContext.Zotero || (typeof globalThis !== 'undefined' ? globalThis.Zotero : null);
}

async function writeTextFile(rootContext, filePath, text) {
  if (typeof rootContext.IOUtils?.writeUTF8 === 'function') {
    await rootContext.IOUtils.writeUTF8(filePath, text);
    return;
  }
  if (typeof IOUtils !== 'undefined' && typeof IOUtils.writeUTF8 === 'function') {
    await IOUtils.writeUTF8(filePath, text);
    return;
  }
  if (typeof rootContext.OS?.File?.writeAtomic === 'function' && typeof TextEncoder !== 'undefined') {
    await rootContext.OS.File.writeAtomic(filePath, new TextEncoder().encode(text), { tmpPath: `${filePath}.tmp` });
    return;
  }
  if (typeof require === 'function') {
    require('node:fs').writeFileSync(filePath, text);
    return;
  }
  throw new Error('No text-file writer is available for a Paper Reconciler result');
}

// A pause that does not assume a global setTimeout: a sub-script's sandbox need not have one, which
// is why bootstrap hands its own to the drivers. Zotero's own delay is the host's answer.
function delay(rootContext, ms) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Promise?.delay === 'function') return Zotero.Promise.delay(ms);
  if (typeof setTimeout === 'function') return new Promise((resolve) => setTimeout(resolve, ms));
  return Promise.resolve();
}

// The main window, once Zotero has one, for at most `timeoutMs`. Nothing to wait for without a
// getMainWindow at all, which is the node fakes.
async function waitForMainWindow(rootContext, { timeoutMs = 15000, pollMs = 250 } = {}) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.getMainWindow !== 'function') return null;
  if (Zotero.uiReadyPromise) await Promise.race([Zotero.uiReadyPromise, delay(rootContext, timeoutMs)]);
  return pollForLoadedMainWindow(rootContext, Zotero, { timeoutMs, pollMs });
}

async function pollForLoadedMainWindow(rootContext, Zotero, { timeoutMs, pollMs }) {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const win = Zotero.getMainWindow();
    if (win?.document?.readyState === 'complete') return win;
    await delay(rootContext, pollMs);
  }
  return Zotero.getMainWindow();
}

/**
 * The main window's items view, once it has loaded the collection Zotero selected at startup.
 *
 * Its own waitForLoad() promise cannot be the signal on its own: Zotero replaces it only when a
 * refresh starts (itemTree.js, _setRowProviderUpdateHandler), so read earlier it is the one
 * resolved when the window mounted. Zotero runs collection selections one at a time
 * (zoteroPane.js onCollectionSelected, through Zotero.serial), so a call queued behind startup's
 * resolves only once the view is loaded; with the selection unchanged it does nothing. A window
 * without these is not the Zotero a person uses: this throws rather than skip the wait.
 *
 * @param {object} win the main window
 * @param {{now: function(): number}} [clock] what the wait is timed by
 * @returns {Promise<{itemsView: object, itemsViewWaitMs: number}>}
 * @throws {Error} when the window has no collection selection or items view to wait for
 */
async function waitForItemsView(win, clock = { now: () => Date.now() }) {
  const pane = win?.ZoteroPane;
  if (typeof pane?.onCollectionSelected !== 'function') {
    throw new Error('the main window has no collection selection to wait for');
  }
  const itemsView = pane.itemsView;
  if (typeof itemsView?.waitForLoad !== 'function') throw new Error('the main window has no items view to wait for');
  const viewStarted = clock.now();
  await pane.onCollectionSelected();
  if (!itemsView.collectionTreeRows?.length) {
    throw new Error('the items view shows no collection once the collection selection settled');
  }
  await itemsView.waitForLoad();
  return { itemsView, itemsViewWaitMs: clock.now() - viewStarted };
}

const api = {
  assertDisposablePaths,
  disposableRunningPaths: runningPaths,
  disposableGetEnv: getEnv,
  disposableGetServices: getServices,
  disposableGetZotero: getZotero,
  disposableWriteTextFile: writeTextFile,
  disposableDelay: delay,
  disposableWaitForMainWindow: waitForMainWindow,
  disposableWaitForItemsView: waitForItemsView
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given -- bootstrap
// passes the PaperReconciler object. Do not resolve this as `globalThis`: a loaded sub-script's
// globalThis is the plugin's sandbox global, a different object (measured on Zotero 10.0.1).
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
