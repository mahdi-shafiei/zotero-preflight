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

/**
 * Refuse to run unless the profile is unmistakably a throwaway one for this kind of run.
 *
 * A driver writes items with no preview in front of it, so it is a write path the product's
 * preview-before-write rule does not cover. The profile's basename must match `<prefix>[._-]`
 * AND the data directory must sit inside it -- a real Zotero profile satisfies neither.
 *
 * @param {object} [paths] profileDir, dataDir
 * @param {object} kind prefix (e.g. `paper-reconciler-e2e`) and label (e.g. `E2E`) for messages
 * @returns {boolean} true, or it throws
 * @throws {Error} when either condition fails
 */
function assertDisposablePaths({ profileDir, dataDir } = {}, { prefix, label }) {
  if (!new RegExp(`^${prefix}[._-]`).test(basename(profileDir))) {
    throw new Error(`${label} requires a disposable Paper Reconciler profile directory`);
  }
  if (!isInside(profileDir, dataDir)) {
    throw new Error(`${label} Zotero data dir must be inside the disposable profile`);
  }
  return true;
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

const api = {
  assertDisposablePaths,
  disposableGetEnv: getEnv,
  disposableGetServices: getServices,
  disposableGetZotero: getZotero,
  disposableWriteTextFile: writeTextFile,
  disposableDelay: delay,
  disposableWaitForMainWindow: waitForMainWindow
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given -- bootstrap
// passes the PaperReconciler object. Do not resolve this as `globalThis`: a loaded sub-script's
// globalThis is the plugin's sandbox global, a different object (measured on Zotero 10.0.1).
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
