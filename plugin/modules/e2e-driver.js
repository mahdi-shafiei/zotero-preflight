((root) => {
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

function assertDisposableE2EPaths({ profileDir, dataDir } = {}) {
  if (!/^paper-reconciler-e2e[._-]/.test(basename(profileDir))) {
    throw new Error('E2E requires a disposable Paper Reconciler profile directory');
  }
  if (!isInside(profileDir, dataDir)) {
    throw new Error('E2E Zotero data dir must be inside the disposable profile');
  }
  return true;
}

// `Services` is not reachable as a property of the global from a loaded sub-script, so an
// injected services object is the only dependable source here. Every other module in this
// plugin is handed `Services` by bootstrap for the same reason; this one read it off the
// global instead, so the gate variable always came back empty and the driver never started.
function getEnv(rootContext, options, key) {
  if (options.env && Object.prototype.hasOwnProperty.call(options.env, key)) return options.env[key];
  try {
    const globalServices = typeof globalThis !== 'undefined' ? globalThis.Services : null;
    const services = options.services || rootContext.Services || globalServices;
    const value = services?.env?.get?.(key);
    if (value !== undefined && value !== null && value !== '') return value;
  } catch (_error) {
    return '';
  }
  return '';
}

function debug(rootContext, message) {
  try {
    getZotero(rootContext)?.debug?.(`Paper Reconciler E2E: ${message}`);
  } catch (_error) {
    // Debug logging must never make the e2e harness fail.
  }
}

function getZotero(rootContext) {
  return rootContext.Zotero || (typeof globalThis !== 'undefined' ? globalThis.Zotero : null);
}

async function defaultWriteTextFile(rootContext, filePath, text) {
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
  throw new Error('No text-file writer is available for Paper Reconciler E2E results');
}

async function seedDisposableItem(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const item = new Zotero.Item('journalArticle');
  item.libraryID = Zotero.Libraries?.userLibraryID || 1;
  item.setField('title', 'Paper Reconciler Disposable E2E Seed');
  item.setField('date', '2026');
  await item.saveTx();
  return item;
}

function itemRef(item) {
  return { key: item.key, libraryID: item.libraryID ?? null };
}

function itemRefKey(ref = {}) {
  return `${ref.libraryID ?? 'local'}:${ref.key}`;
}

function nonReportActionIDs(plan = {}) {
  return (plan.actions || [])
    .filter((action) => !(action.changes || []).every((change) => change.kind === 'reportOnly'))
    .map((action) => action.id);
}

async function runDisposableE2E(rootContext = root, options = {}) {
  const profileDir = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_PROFILE');
  const dataDir = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_DATA_DIR');
  const resultPath = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_RESULT');
  assertDisposableE2EPaths({ profileDir, dataDir });
  if (!resultPath) throw new Error('PAPER_RECONCILER_E2E_RESULT is required');

  const item = await seedDisposableItem(rootContext);
  const itemsByRef = new Map([[itemRefKey(itemRef(item)), item]]);
  const createPlan = rootContext.createOpenAlexUpdateRepairPlan || rootContext.PaperReconciler?.createOpenAlexUpdateRepairPlan;
  const applyPlan = rootContext.applyRepairPlan || rootContext.PaperReconciler?.applyRepairPlan;
  if (typeof createPlan !== 'function') throw new Error('createOpenAlexUpdateRepairPlan is unavailable');
  if (typeof applyPlan !== 'function') throw new Error('applyRepairPlan is unavailable');

  const plan = await createPlan([item], {
    showReplacements: false,
    fetchOpenAlexMetadataForItem: async () => ({
      matchSource: 'e2e-seed',
      DOI: '10.5555/paper-reconciler-e2e',
      publicationTitle: 'Paper Reconciler E2E Journal',
      creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }]
    })
  });
  const selectedActionIDs = nonReportActionIDs(plan);
  const summary = await applyPlan({
    plan,
    selectedActionIDs,
    runtime: {
      getItemByRef: (ref) => itemsByRef.get(itemRefKey(ref)) || null,
      runTx: async (fn) => {
        const Zotero = getZotero(rootContext);
        if (typeof Zotero?.DB?.executeTransaction === 'function') {
          return Zotero.DB.executeTransaction(fn);
        }
        return fn();
      }
    }
  });

  const result = {
    ok: summary.failed === 0 && summary.applied === selectedActionIDs.length,
    seededItems: 1,
    plannedActions: plan.actions.length,
    selectedActionIDs,
    summary
  };
  const writer = options.writeTextFile || ((filePath, text) => defaultWriteTextFile(rootContext, filePath, text));
  await writer(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  debug(rootContext, `completed with ok=${result.ok}`);
  return result;
}

function startDisposableE2E(rootContext = root, options = {}) {
  if (getEnv(rootContext, options, 'PAPER_RECONCILER_E2E') !== '1') return false;
  const schedule = options.setTimeout || rootContext.setTimeout || ((fn) => fn());
  schedule(async () => {
    try {
      await runDisposableE2E(rootContext, options);
    } catch (error) {
      debug(rootContext, error?.message || String(error));
      const resultPath = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_RESULT');
      if (resultPath) {
        try {
          const writer = options.writeTextFile || ((filePath, text) => defaultWriteTextFile(rootContext, filePath, text));
          await writer(resultPath, `${JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2)}\n`);
        } catch (_writeError) {
          // Keep the original failure visible in the Zotero debug log.
        }
      }
    }
  }, 0);
  return true;
}

const api = {
  assertDisposableE2EPaths,
  runDisposableE2E,
  startDisposableE2E
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
