((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates') }
  : root.PaperReconcilerCore;
const { MERGE_UPDATE_FIELDS, itemRefKey, saveInsideTransaction } = core;
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);

// Fluent message id for the undo stack entry a duplicate merge leaves behind.
// Defined in plugin/locale/en-US/paper-reconciler.ftl and formatted by Zotero
// through Zotero.ftl, so the two must stay in step.
const UNDO_ACTION_MERGE_DUPLICATES = 'paper-reconciler-undo-merge-duplicates';

function assertRuntime(runtime) {
  if (typeof runtime?.runTx !== 'function') throw new Error('applyMergePlans requires runTx');
  if (typeof runtime?.getItemByRef !== 'function') throw new Error('applyMergePlans requires getItemByRef');
}

/**
 * Refuse a merge whose updates reach beyond the fields a merge is allowed to carry.
 *
 * The applier runs inside a transaction, so a field Zotero would refuse throws mid-merge. This
 * checks the plan against the allow-list before anything is written, which is where the preview
 * and the write can still be made to agree.
 *
 * @param {object} [updates] the plan's updates
 * @throws {Error} naming the first field outside the allow-list
 */
function assertSafeUpdateFields(updates = {}) {
  for (const field of Object.keys(updates)) {
    if (!MERGE_UPDATE_FIELD_SET.has(field)) throw new Error(`unsafe merge field: ${field}`);
  }
}

function assertRegularTopLevelItem(item, ref, role) {
  if (!item) throw new Error(`${role} not found: ${itemRefKey(ref)}`);
  if (item.deleted) throw new Error(`${role} is already deleted: ${itemRefKey(ref)}`);
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) {
    throw new Error(`${role} must be a regular top-level item: ${itemRefKey(ref)}`);
  }
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) {
    throw new Error(`${role} must be a regular top-level item: ${itemRefKey(ref)}`);
  }
}

function assertDistinctRefs(survivorRef, mergeRefs = []) {
  const survivorKey = itemRefKey(survivorRef);
  for (const ref of mergeRefs) {
    if (itemRefKey(ref) === survivorKey) throw new Error('merge plan requires distinct survivor and duplicate items');
  }
}

// Identity rather than object reference: a caller that owns the surrounding transaction needs to
// de-duplicate these against items it wrote itself, and the two paths do not necessarily hold the
// same instance of an item.

function collectChildItemIDs(item) {
  const attachmentIDs = typeof item.getAttachments === 'function' ? item.getAttachments() : [];
  const noteIDs = typeof item.getNotes === 'function' ? item.getNotes() : [];
  return [...new Set([...(attachmentIDs || []), ...(noteIDs || [])])];
}

// A merge moves the duplicates' children to the survivor and trashes the duplicate records. It does
// NOT choose between copies of a PDF, and it trashes no attachment. That choice is made once, in
// the preview (core/health.js duplicatePdfChange), and applied by the mergeAttachmentMetadata
// change the same action carries. A second choice made here, by a file size that reads 0 on every
// live Zotero item, used to disagree with the preview's, and then the two changes trashed every
// copy of the PDF between them. Reconcile Duplicates' preview holds no PDF change at all, so
// whatever this trashed there was a PDF no preview had named.

async function getChildItems(item, runtime) {
  const childIDs = collectChildItemIDs(item);
  if (!childIDs.length) return [];
  if (typeof runtime.getItemByID !== 'function') {
    throw new Error('applyMergePlans requires getItemByID to preserve duplicate child items');
  }
  const children = [];
  for (const id of childIDs) {
    const child = await runtime.getItemByID(id);
    if (!child) throw new Error(`duplicate child item not found: ${id}`);
    children.push(child);
  }
  return children;
}

async function reparentDuplicateChildren(duplicates, survivor, runtime, savedItems) {
  if (survivor.id === undefined || survivor.id === null) {
    for (const duplicate of duplicates) {
      if (collectChildItemIDs(duplicate).length) {
        throw new Error(`survivor ${survivor.key} is missing id required for child reparenting`);
      }
    }
    return;
  }
  for (const duplicate of duplicates) {
    for (const child of await getChildItems(duplicate, runtime)) {
      child.parentItemID = survivor.id;
      await saveInsideTransaction(child, savedItems, runtime.noticeSaveOptions || null);
    }
  }
}

/**
 * Apply merge plans inside one transaction.
 *
 * Every save carries `runtime.noticeSaveOptions` when the caller holds its notices in a queue
 * (applyRepairPlan's notice batching), so a merge is heard with its change, not at its commit.
 *
 * @returns {Promise<{savedItemCount: number, savedItemKeys: string[]}>} the distinct items
 *   written, by identity, so a caller that owns the surrounding transaction can label the shared
 *   undo entry without counting an item both paths wrote twice.
 */
async function applyMergePlans(plans, runtime) {
  assertRuntime(runtime);
  let savedItemCount = 0;
  let savedItemKeys = [];
  await runtime.runTx(async () => {
    // Every plan in this call shares one transaction, and Zotero commits one undo
    // entry per transaction, so the whole merge is undone as a single step. The
    // label is staged once at the end, counting the items actually written.
    const savedItems = new Set();
    for (const plan of plans) await applyOneMergePlan(plan, runtime, savedItems);

    savedItemCount = savedItems.size;
    savedItemKeys = [...savedItems].filter((identity) => typeof identity === 'string');
    if (savedItemCount > 0) {
      runtime.stageUndoAction?.(UNDO_ACTION_MERGE_DUPLICATES, { count: savedItemCount });
    }
  });
  return { savedItemCount, savedItemKeys };
}

// One plan: update the survivor, move the duplicates' children to it, and trash the duplicates,
// each save joining the caller's transaction. No attachment is trashed here (see above).
async function applyOneMergePlan(plan, runtime, savedItems) {
  const survivorRef = plan.survivor;
  const mergeRefs = plan.mergeFrom || [];
  assertSafeUpdateFields(plan.updates || {});
  assertDistinctRefs(survivorRef, mergeRefs);

  const survivor = runtime.getItemByRef(survivorRef);
  assertRegularTopLevelItem(survivor, survivorRef, 'survivor');
  const duplicates = mergeRefs.map((ref) => {
    const item = runtime.getItemByRef(ref);
    assertRegularTopLevelItem(item, ref, 'duplicate');
    return item;
  });

  for (const [field, value] of Object.entries(plan.updates || {})) {
    survivor.setField(field, value);
  }
  await saveInsideTransaction(survivor, savedItems, runtime.noticeSaveOptions || null);

  await reparentDuplicateChildren(duplicates, survivor, runtime, savedItems);

  for (const dup of duplicates) {
    dup.deleted = true;
    await saveInsideTransaction(dup, savedItems, runtime.noticeSaveOptions || null);
  }
}

root.applyMergePlans = applyMergePlans;
root.UNDO_ACTION_MERGE_DUPLICATES = UNDO_ACTION_MERGE_DUPLICATES;
if (typeof module !== 'undefined' && module.exports) module.exports = { applyMergePlans, assertSafeUpdateFields, UNDO_ACTION_MERGE_DUPLICATES };
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
