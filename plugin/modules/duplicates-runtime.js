((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates') }
  : root.PaperReconcilerCore;
const { MERGE_UPDATE_FIELDS, citedFieldsBeyondMerge, itemRefKey, saveInsideTransaction } = core;
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);

// Fluent message id for the undo stack entry a duplicate merge leaves behind.
// Defined in plugin/locale/en-US/paper-reconciler.ftl and formatted by Zotero
// through Zotero.ftl, so the two must stay in step.
const UNDO_ACTION_MERGE_DUPLICATES = 'paper-reconciler-undo-merge-duplicates';

// moveRelations is required of every caller, not only of merges whose records hold relations: the
// relation is how Word, LibreOffice and note citations of the trashed record find the kept one
// (Zotero's integration.js:2844-2860), so every merge adds one.
// buildMergeNote and stageUndoOfCreation are required of a caller whose plans would drop a value,
// and checked before the transaction opens: without the first the merge would discard what the
// preview promised to keep, and without the second the note it writes would survive Undo.
function assertRuntime(runtime, plans = []) {
  const required = ['runTx', 'getItemByRef', 'moveRelations'];
  if (plans.some((plan) => (plan?.carry?.droppedValues || []).length)) required.push('buildMergeNote', 'stageUndoOfCreation');
  const missing = required.find((name) => typeof runtime?.[name] !== 'function');
  if (missing) throw new Error(`applyMergePlans requires ${missing}`);
}

/**
 * Refuse a merge whose updates reach beyond the fields a merge is allowed to carry: its own
 * (MERGE_UPDATE_FIELDS), and the cited fields of the kept record's type (core/duplicates.js
 * citedFieldsBeyondMerge), which a merge fills where the kept record has none.
 *
 * The applier runs inside a transaction, so a field Zotero would refuse throws mid-merge. This
 * checks the plan against the allow-list before anything is written, which is where the preview
 * and the write can still be made to agree.
 *
 * @param {object} [updates] the plan's updates
 * @param {string} [itemType] the kept record's item type, as Zotero holds it now
 * @throws {Error} naming the first field outside the allow-list
 */
function assertSafeUpdateFields(updates = {}, itemType = '') {
  const cited = new Set(citedFieldsBeyondMerge(itemType));
  for (const field of Object.keys(updates)) {
    if (!MERGE_UPDATE_FIELD_SET.has(field) && !cited.has(field)) throw new Error(`unsafe merge field: ${field}`);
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

// Trashed children too, as Zotero's merge reads them (getNotes(true), getAttachments(true),
// mergeItems.mjs:31 and :125): left behind, a trashed note would be restored onto a trashed record.
function childIDsOf(item, getter) {
  return typeof item[getter] === 'function' ? item[getter](true) || [] : [];
}

function collectChildItemIDs(item) {
  return [...new Set([...childIDsOf(item, 'getAttachments'), ...childIDsOf(item, 'getNotes')])];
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

// A note can link to its parent by key, and Zotero rewrites those links when it moves the note
// (mergeItems.mjs:35, Zotero.Notes.replaceItemKey); a moved note otherwise points at the Trash.
function rewriteNoteLinks(child, duplicate, survivor, runtime) {
  if (typeof child.isNote !== 'function' || !child.isNote()) return;
  if (typeof runtime.replaceNoteItemKey !== 'function') {
    throw new Error('applyMergePlans requires replaceNoteItemKey to move a note');
  }
  runtime.replaceNoteItemKey(child, duplicate.key, survivor.key);
}

const retitlesOf = (plan) => plan.carry?.retitle || [];

// A moved PDF the plan titles by its stage (core/health.js preprintPdfRetitles), set before the
// move's save so it rides the merge's transaction and its one undo.
function retitleMovedChild(child, retitle) {
  const entry = retitle.find((candidate) => candidate.key === child.key);
  if (entry && typeof child.setField === 'function') child.setField('title', entry.title);
}

async function reparentDuplicateChildren(duplicates, survivor, runtime, savedItems, retitle = []) {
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
      rewriteNoteLinks(child, duplicate, survivor, runtime);
      retitleMovedChild(child, retitle);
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
  assertRuntime(runtime, plans);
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

// A tag the user has made manual on the kept record since the preview stays manual: Zotero's rule
// (mergeItems.mjs:48-64), applied to the planned tags against the record as it is now.
function addCarriedTags(survivor, tags = []) {
  const live = new Map((survivor.getTags?.() || []).map((entry) => [entry.tag, Number(entry.type) || 0]));
  for (const { tag, type } of tags) {
    if (live.get(tag) === 0) continue;
    survivor.addTag(tag, type);
  }
}

/**
 * Write what the plan carries onto the kept record: tags, collections and the earliest date added.
 *
 * Exactly what the preview showed (core/duplicates.js mergeCarry), never recomputed here, so the
 * write cannot reach beyond the consent.
 *
 * @param {object} survivor the kept Zotero item
 * @param {object} [carry] the plan's carry
 * @returns {void}
 */
function applyCarry(survivor, carry = {}) {
  addCarriedTags(survivor, carry.tags);
  for (const collectionID of carry.collections || []) survivor.addToCollection(collectionID);
  if (carry.dateAdded) survivor.setField('dateAdded', carry.dateAdded);
}

// The values the preview said the merge keeps (core/duplicates.js droppedValues), in one child
// note on the kept record. The host builds the note (Zotero's own note item, field names and
// escaping), and it is saved here with the merge's other writes, on the change's notices.
//
// Zotero's Undo records only changes to objects that existed before (undoHistory.js:26-43;
// dataObject.js stages nothing for a new object, 10.0.10), so a note the merge simply created
// survived Undo of the merge (measured in Zotero 10.0.6). After the save gives the note its id, the
// host stages its creation as Zotero's own Items.trash stages a trashing (items.js:1069-1086): one
// undo change of `deleted`, here from true to false. Undo of the merge then puts the note in the
// Trash, Redo takes it out, and a merge that fails discards the staged change with its transaction.
async function saveMergeNote(survivor, duplicates, carry, runtime, savedItems) {
  const values = carry?.droppedValues || [];
  if (!values.length) return;
  const note = runtime.buildMergeNote(survivor, values, duplicates);
  await saveInsideTransaction(note, savedItems, runtime.noticeSaveOptions || null);
  runtime.stageUndoOfCreation(note);
}

/**
 * Write a merge's updates and carry onto the kept record, without saving it.
 *
 * The one writer of what a merge changes on the kept record: the merge calls it, and so does a
 * preview that needs the kept record as the merge would leave it (health-runtime.js
 * previewRecordChanges), so the two cannot disagree.
 *
 * @param {object} survivor the kept Zotero item, or an unsaved copy of it
 * @param {object} plan the merge plan
 * @returns {void}
 */
function writeSurvivorFields(survivor, plan) {
  for (const [field, value] of Object.entries(plan.updates || {})) {
    survivor.setField(field, value);
  }
  applyCarry(survivor, plan.carry);
}

// One plan: update the survivor, give it the duplicates' relations and children, and trash the
// duplicates, each save joining the caller's transaction. No attachment is trashed here (see
// above). Relations move before the survivor is saved, so the ones it gains are written with it.
async function applyOneMergePlan(plan, runtime, savedItems) {
  const survivorRef = plan.survivor;
  const mergeRefs = plan.mergeFrom || [];
  assertDistinctRefs(survivorRef, mergeRefs);

  const survivor = runtime.getItemByRef(survivorRef);
  assertRegularTopLevelItem(survivor, survivorRef, 'survivor');
  assertSafeUpdateFields(plan.updates || {}, survivor.itemType);
  const duplicates = mergeRefs.map((ref) => {
    const item = runtime.getItemByRef(ref);
    assertRegularTopLevelItem(item, ref, 'duplicate');
    return item;
  });

  writeSurvivorFields(survivor, plan);
  for (const dup of duplicates) await runtime.moveRelations(dup, survivor, runtime.noticeSaveOptions || null);
  await saveInsideTransaction(survivor, savedItems, runtime.noticeSaveOptions || null);

  await reparentDuplicateChildren(duplicates, survivor, runtime, savedItems, retitlesOf(plan));
  await saveMergeNote(survivor, duplicates, plan.carry, runtime, savedItems);

  for (const dup of duplicates) {
    dup.deleted = true;
    await saveInsideTransaction(dup, savedItems, runtime.noticeSaveOptions || null);
  }
}

root.applyMergePlans = applyMergePlans;
root.writeSurvivorFields = writeSurvivorFields;
root.UNDO_ACTION_MERGE_DUPLICATES = UNDO_ACTION_MERGE_DUPLICATES;
if (typeof module !== 'undefined' && module.exports) module.exports = { applyMergePlans, assertSafeUpdateFields, writeSurvivorFields, UNDO_ACTION_MERGE_DUPLICATES };
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
