const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext, contextWithPrefs } = require('./helpers/bootstrap-context');

// Every command that applies a plan lists the plan's file renames BEFORE its preview, shows the
// preview that plan, and applies that same plan with a runtime that can make the renames. A command
// that skipped the listing would apply nothing new -- Zotero is told not to rename on a plugin save
// -- but would silently lose the renames the user's own edits would get; one that listed after the
// preview would make renames nobody saw.

const ref = (key) => ({ libraryID: 1, key });
const scanned = () => ({
  id: 'scanned', scope: { kind: 'selection', libraryID: 1, itemCount: 1 }, summary: { issueCount: 0, actionCount: 1 }, issues: [],
  actions: [{ id: 'fix-A', category: 'metadata', risk: 'safe', label: 'fix', itemRefs: [ref('A')], changes: [{ kind: 'setFields', itemRef: ref('A'), fields: { title: 'New' } }] }]
});

async function harness() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const reconciler = context.PaperReconciler;
  const seen = { annotated: [], previewed: [], applied: [], renamed: [] };
  reconciler.annotateFileRenames = async (plan, host) => {
    seen.annotated.push({ planID: plan.id, record: host.getItemByRef(ref('A')) });
    return { ...plan, id: 'listed', actions: plan.actions.map((action) => ({ ...action, fileRenames: [{ recordRef: ref('A'), from: 'a.pdf', to: 'b.pdf' }] })) };
  };
  reconciler.selectRepairActions = async (plan) => {
    seen.previewed.push(plan.id);
    return { selected: plan.actions.map((action) => action.id), dismissed: [], restored: [] };
  };
  reconciler.renameListedFile = async (rename, host) => {
    seen.renamed.push({ to: rename.to, record: host.getItemByRef(ref('A')) });
    return { ...rename, renamed: true };
  };
  reconciler.applyRepairPlan = async ({ plan, runtime }) => {
    seen.applied.push(plan.id);
    await runtime.renameListedFile(plan.actions[0].fileRenames[0]);
    return { applied: 1, skipped: 0, failed: 0, renamedFiles: 1, results: [] };
  };
  return { context, reconciler, seen };
}

function assertListedBeforePreviewAndApplied(seen, item) {
  assert.equal(seen.annotated.length, 1);
  assert.equal(seen.annotated[0].record, item, 'the listing resolves the plan\'s records to the live items');
  assert.deepEqual(seen.previewed, ['listed'], 'the preview shows the plan with its renames');
  assert.deepEqual(seen.applied, ['listed'], 'the apply gets that same plan');
  assert.deepEqual(seen.renamed.map((r) => r.to), ['b.pdf']);
  assert.equal(seen.renamed[0].record, item, 'the apply\'s renames resolve records through the same lookup');
}

test('a health scan lists its renames before the preview and applies them', async () => {
  const { reconciler, seen } = await harness();
  const item = { key: 'A', libraryID: 1 };
  reconciler.PaperReconcilerCore.createHealthScan = async () => scanned();
  await reconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map([['1:A', item]]), scope: scanned().scope });
  assertListedBeforePreviewAndApplied(seen, item);
});

test('Reconcile Duplicates lists its renames before the preview and applies them', async () => {
  const { context, reconciler, seen } = await harness();
  const item = { key: 'A', libraryID: 1 };
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  reconciler.collectDuplicateEnrichment = async () => ({ enrichment: new Map(), confirmedPublishedDois: new Set() });
  reconciler.createDuplicateRepairPlan = async () => scanned();
  await reconciler.onReconcileSelectedItems();
  assertListedBeforePreviewAndApplied(seen, item);
});

test('Update Metadata from OpenAlex lists its renames before the preview and applies them', async () => {
  const { context, reconciler, seen } = await harness();
  const item = { key: 'A', libraryID: 1, itemTypeID: 2 };
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  reconciler.createOpenAlexUpdateRepairPlan = async () => scanned();
  await reconciler.onUpdateSelectedItemsFromOpenAlex();
  assertListedBeforePreviewAndApplied(seen, item);
});

test('renames are listed only where Zotero renames on a metadata change, read from its own preference', () => {
  const on = contextWithPrefs({ 'extensions.zotero.autoRenameFiles.onMetadataChange': true });
  assert.equal(on.fileRenameHost(() => null).renamesOnMetadataChange, true);
  const off = contextWithPrefs({ 'extensions.zotero.autoRenameFiles.onMetadataChange': false });
  assert.equal(off.fileRenameHost(() => null).renamesOnMetadataChange, false);
  assert.equal(contextWithPrefs({}).fileRenameHost(() => null).renamesOnMetadataChange, false, 'unset reads as off: nothing listed, nothing renamed');
});

// Zotero's IOUtils.getChildren gives full paths; a case-only rename compares the new name with
// the folder's entry NAMES, so the host must hand back names (PathUtils.filename of each).
test('the host lists a file\'s folder by entry name, not by full path', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  context.PathUtils = { parent: (path) => path.replace(/\/[^/]+$/, ''), filename: (path) => path.replace(/^.*\//, ''), join: (...parts) => parts.join('/') };
  context.IOUtils = { getChildren: async (dir) => (dir === '/storage/K' ? ['/storage/K/a.pdf', '/storage/K/B.pdf'] : []) };
  const host = context.PaperReconciler.fileRenameHost(() => null);
  assert.deepEqual(await host.siblingNames('/storage/K/a.pdf'), ['a.pdf', 'B.pdf']);
});
