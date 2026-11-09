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
    if (error?.name !== 'NotFoundError') debug(host, `could not read ${path}: ${error?.message || error}`);
    return new Set();
  }

  try {
    const parsed = JSON.parse(raw);
    const declined = parsed?.declined;
    if (!declined || typeof declined !== 'object' || Array.isArray(declined)) return new Set();
    return new Set(Object.keys(declined));
  } catch (error) {
    debug(host, `ignoring a store that did not parse: ${error?.message || error}`);
    return new Set();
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
  const wanted = [...new Set((keys || []).filter((key) => typeof key === 'string' && key))];
  if (!wanted.length) return 0;

  const path = declinedStorePath(host);
  const io = hostIOUtils(host);
  if (!path || typeof io?.writeUTF8 !== 'function') {
    debug(host, 'nowhere to write, so the dismissal is not remembered');
    return 0;
  }

  const existing = await readDeclinedKeys(host);
  const declined = {};
  for (const key of existing) declined[key] = null;

  let previous = {};
  try {
    previous = JSON.parse(await io.readUTF8(path))?.declined || {};
  } catch (_error) {
    previous = {};
  }
  // Keep the date a key was first declined; re-declining is not a new event.
  for (const key of Object.keys(declined)) declined[key] = previous[key] || new Date().toISOString();

  let added = 0;
  for (const key of wanted) {
    if (declined[key]) continue;
    declined[key] = new Date().toISOString();
    added += 1;
  }

  try {
    if (typeof io.makeDirectory === 'function') {
      await io.makeDirectory(path.slice(0, path.lastIndexOf('/')), { createAncestors: true, ignoreExisting: true });
    }
    // Pretty-printed on purpose: this is a file a person may want to read, edit or delete, and it
    // is the only way to un-decline something.
    await io.writeUTF8(path, `${JSON.stringify({ version: STORE_VERSION, declined }, null, 2)}\n`);
  } catch (error) {
    debug(host, `could not write ${path}: ${error?.message || error}`);
    return 0;
  }
  return added;
}

const declinedStoreApi = { declinedStorePath, readDeclinedKeys, recordDeclinedKeys };

Object.assign(root, declinedStoreApi);
if (typeof module !== 'undefined' && module.exports) module.exports = declinedStoreApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
