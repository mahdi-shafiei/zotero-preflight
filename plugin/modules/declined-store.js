((root) => {
const STORE_VERSION = 1;
const STORE_DIRECTORY = 'paper-reconciler';
const STORE_FILE = 'declined.json';

function hostZotero(host) {
  return host?.Zotero || (typeof Zotero !== 'undefined' ? Zotero : null);
}

function hostIOUtils(host) {
  return host?.IOUtils || (typeof IOUtils !== 'undefined' ? IOUtils : null);
}

function debug(host, message) {
  try { hostZotero(host)?.debug?.(`Paper Reconciler declined store: ${message}`); } catch (_error) { /* never worth failing for */ }
}

/**
 * Where the declined set is kept, or null when there is no data directory to put it in.
 *
 * A file in Zotero's data directory rather than a preference or a synced setting. A preference is
 * the wrong shape: this grows with the library and prefs.js is rewritten whole on every change.
 * Zotero.SyncedSettings is the right shape but it uploads -- the syncedSettings table carries a
 * `synced` column with getUnsynced and markAsSynced (xpcom/syncedSettings.js:80, 186, 195) -- and
 * a declined set describes what is in someone's library. Zotero offers no per-plugin writable
 * directory (Zotero.Plugins has getRootURI, resolveURI, getName, getIconURI and nothing for data),
 * so the path is this plugin's to choose.
 *
 * @param {object} [host] Zotero and IOUtils, injectable for tests
 * @returns {string|null}
 */
function declinedStorePath(host) {
  const dir = hostZotero(host)?.DataDirectory?.dir;
  if (!dir) return null;
  return `${dir}/${STORE_DIRECTORY}/${STORE_FILE}`;
}

/**
 * The keys the user has declined.
 *
 * Every failure here -- no file, no data directory, no IOUtils, unreadable, malformed -- returns
 * an EMPTY set, never a populated one. The asymmetry is deliberate: being wrong in this direction
 * re-proposes a finding the user dismissed, which is a nuisance; being wrong in the other
 * direction hides repairs they never dismissed, silently, with no way to tell.
 *
 * @param {object} [host]
 * @returns {Promise<Set<string>>}
 */
async function readDeclinedKeys(host) {
  const path = declinedStorePath(host);
  const io = hostIOUtils(host);
  if (!path || typeof io?.readUTF8 !== 'function') return new Set();

  let raw;
  try {
    raw = await io.readUTF8(path);
  } catch (error) {
    // A missing file is the normal first run, not a problem worth logging loudly.
    if (!isNotFound(error)) debug(host, `could not read ${path}: ${errorText(error)}`);
    return new Set();
  }
  return declinedKeysIn(raw, host);
}

function declinedKeysIn(raw, host) {
  try {
    const parsed = JSON.parse(raw);
    const declined = parsed?.declined;
    if (!declined || typeof declined !== 'object' || Array.isArray(declined)) return new Set();
    return new Set(Object.keys(declined));
  } catch (error) {
    debug(host, `ignoring a store that did not parse: ${errorText(error)}`);
    return new Set();
  }
}

function isNotFound(error) {
  return error?.name === 'NotFoundError';
}

function errorText(error) {
  return `${error?.message || error}`;
}

// The keys a caller passed that can be keys at all: non-empty strings.
function usableKeys(keys) {
  return (keys || []).filter((key) => typeof key === 'string' && key);
}

// The store's `declined` object as the file holds it; throws when the file cannot be read or parsed.
async function storedDeclines(io, path) {
  return JSON.parse(await io.readUTF8(path))?.declined || {};
}

// Write the store, reporting failure rather than throwing it.
async function writeDeclines(host, io, path, declined, { createDirectory = false } = {}) {
  try {
    if (createDirectory && typeof io.makeDirectory === 'function') {
      await io.makeDirectory(path.slice(0, path.lastIndexOf('/')), { createAncestors: true, ignoreExisting: true });
    }
    // Pretty-printed on purpose: this is a file a person may want to read, edit or delete, and it
    // is the only way to un-decline something.
    await io.writeUTF8(path, `${JSON.stringify({ version: STORE_VERSION, declined }, null, 2)}\n`);
    return true;
  } catch (error) {
    debug(host, `could not write ${path}: ${errorText(error)}`);
    return false;
  }
}

/**
 * Record keys as declined, merging with whatever is already there.
 *
 * Returns how many were written rather than throwing, because this runs after the repairs the
 * user chose have already been applied: losing a dismissal is a smaller harm than failing the
 * command that just succeeded.
 *
 * @param {object} host
 * @param {string[]} keys
 * @returns {Promise<number>} how many keys the store now holds that it did not before
 */
async function recordDeclinedKeys(host, keys = []) {
  const wanted = [...new Set(usableKeys(keys))];
  if (!wanted.length) return 0;

  const path = declinedStorePath(host);
  const io = hostIOUtils(host);
  if (!path || typeof io?.writeUTF8 !== 'function') {
    debug(host, 'nowhere to write, so the dismissal is not remembered');
    return 0;
  }

  const declined = await datedDeclines(host, io, path);
  const added = addDeclines(declined, wanted);
  if (!(await writeDeclines(host, io, path, declined, { createDirectory: true }))) return 0;
  return added;
}

// The keys already declined, each with the date it was first declined.
async function datedDeclines(host, io, path) {
  const existing = await readDeclinedKeys(host);
  const declined = {};
  for (const key of existing) declined[key] = null;

  let previous = {};
  try {
    previous = await storedDeclines(io, path);
  } catch (_error) {
    previous = {};
  }
  // Keep the date a key was first declined; re-declining is not a new event.
  for (const key of Object.keys(declined)) declined[key] = previous[key] || new Date().toISOString();
  return declined;
}

function addDeclines(declined, wanted) {
  let added = 0;
  for (const key of wanted) {
    if (declined[key]) continue;
    declined[key] = new Date().toISOString();
    added += 1;
  }
  return added;
}

/**
 * Forget declined keys, so the findings they suppress are offered again.
 *
 * The counterpart to recordDeclinedKeys, and the reason this module's own comment no longer has to
 * say that hand-editing the file is the only way back.
 *
 * Returns how many keys the store no longer holds that it did before. The asymmetry the rest of
 * this module is built on points the other way here: a failed write must report NOTHING forgotten,
 * because the caller tells the user the finding has been restored, and saying so when the store
 * still suppresses it is the version of being wrong that cannot be noticed.
 *
 * @param {object} host
 * @param {string[]} keys
 * @returns {Promise<number>} how many were removed
 */
async function forgetDeclinedKeys(host, keys = []) {
  const wanted = new Set(usableKeys(keys));
  if (!wanted.size) return 0;

  const path = declinedStorePath(host);
  const io = hostIOUtils(host);
  if (!canRewriteStore(path, io)) {
    debug(host, 'nowhere to write, so the dismissal is still remembered');
    return 0;
  }

  const previous = await declinesToForgetFrom(host, io, path);
  if (!previous) return 0;
  const { declined, removed } = withoutKeys(previous, wanted);
  if (!removed) return 0;
  if (!(await writeDeclines(host, io, path, declined))) return 0;
  return removed;
}

function canRewriteStore(path, io) {
  return Boolean(path) && typeof io?.writeUTF8 === 'function' && typeof io?.readUTF8 === 'function';
}

async function declinesToForgetFrom(host, io, path) {
  let previous = {};
  try {
    previous = await storedDeclines(io, path);
  } catch (error) {
    // No file, or an unreadable one, means nothing is declined -- so there is nothing to forget,
    // and reporting a removal would be a lie about state this function never saw.
    if (!isNotFound(error)) debug(host, `ignoring a store that did not parse: ${errorText(error)}`);
    return null;
  }
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return null;
  return previous;
}

function withoutKeys(previous, wanted) {
  const declined = {};
  let removed = 0;
  for (const [key, when] of Object.entries(previous)) {
    if (wanted.has(key)) {
      removed += 1;
      continue;
    }
    // The date a surviving key was first declined is carried through untouched: re-writing the
    // file is not a new decline for the keys that stay.
    declined[key] = when;
  }
  return { declined, removed };
}

const declinedStoreApi = { declinedStorePath, readDeclinedKeys, recordDeclinedKeys, forgetDeclinedKeys };

Object.assign(root, declinedStoreApi);
if (typeof module !== 'undefined' && module.exports) module.exports = declinedStoreApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
