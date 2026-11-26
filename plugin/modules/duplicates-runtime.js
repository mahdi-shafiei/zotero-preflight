((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates') }
  : root.PaperReconcilerCore;
const {
  MERGE_UPDATE_FIELDS, itemRefKey, isBlank, itemIdentity, pdfTextFingerprint, rawHashFingerprint,
  ATTACHMENT_METADATA_FIELDS, getAttachmentField, setAttachmentField, mergeAttachmentMetadata,
  saveInsideTransaction
} = core;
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

function isPdfAttachment(item) {
  if (!item || item.deleted) return false;
  const contentType = item.attachmentContentType || getAttachmentField(item, 'contentType');
  return contentType === 'application/pdf';
}

async function getAttachmentText(item, runtime) {
  if (typeof runtime.getAttachmentText === 'function') return runtime.getAttachmentText(item);
  return item.attachmentText;
}

function getAttachmentRawHash(item) {
  return item.md5 || item.contentHash || item.attachmentHash || getAttachmentField(item, 'md5');
}

/**
 * Fingerprint a PDF attachment at apply time, by the same rule the plan previewed.
 *
 * Exported for one reason: core/health.js computes the fingerprint that decides which attachment
 * a plan shows as the survivor, this recomputes it when the merge is applied, and an agreement
 * nothing asserts is how the two came apart. tests/pdf-fingerprint.agreement.test.js pins it.
 *
 * Prefers a fingerprint the host offers, then the shared text fingerprint, then the stored
 * content hash. A missing full-text cache or an unreadable file yields the hash rather than
 * blocking the merge.
 *
 * @param {object} item a Zotero attachment item
 * @param {object} runtime the host adapter; may provide getAttachmentFingerprint/getAttachmentText
 * @returns {Promise<string|null>} `custom:`, `text:` or `raw:` fingerprint, or null
 */
async function getPdfContentFingerprint(item, runtime) {
  if (!isPdfAttachment(item)) return null;
  try {
    if (typeof runtime.getAttachmentFingerprint === 'function') {
      const fingerprint = await runtime.getAttachmentFingerprint(item);
      if (!isBlank(fingerprint)) return `custom:${fingerprint}`;
    }

    // The planner's own function, not a second implementation of it: core/health.js previews
    // which attachment survives using exactly this, and the loop below is what trashes the rest.
    const textFingerprint = pdfTextFingerprint(await getAttachmentText(item, runtime));
    if (textFingerprint) return textFingerprint;
  } catch (_error) {
    // Missing full-text cache or inaccessible files should not block item merging.
  }

  return rawHashFingerprint(getAttachmentRawHash(item)) || null;
}

function getAttachmentSize(item, runtime) {
  if (typeof runtime.getAttachmentSize === 'function') return runtime.getAttachmentSize(item);
  const size = item.fileSize ?? item.size ?? item.attachmentSize ?? getAttachmentField(item, 'size');
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function collectAttachmentItems(parent, runtime) {
  const attachmentIDs = typeof parent.getAttachments === 'function' ? parent.getAttachments() : [];
  if (!attachmentIDs?.length) return [];
  if (typeof runtime.getItemByID !== 'function') {
    throw new Error('applyMergePlans requires getItemByID to inspect duplicate attachments');
  }
  const attachments = [];
  for (const id of attachmentIDs) {
    const item = await runtime.getItemByID(id);
    if (item) attachments.push(item);
  }
  return attachments;
}

async function groupPdfAttachmentsByContent(attachments, runtime) {
  const groups = new Map();
  for (const attachment of attachments) {
    const fingerprint = await getPdfContentFingerprint(attachment, runtime);
    if (!fingerprint) continue;
    if (!groups.has(fingerprint)) groups.set(fingerprint, []);
    groups.get(fingerprint).push(attachment);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

function chooseLargestAttachment(group, runtime) {
  return [...group].sort((a, b) => getAttachmentSize(b, runtime) - getAttachmentSize(a, runtime))[0];
}

async function dedupePdfAttachmentsForSurvivor(survivor, movedChildren, runtime, savedItems) {
  const allAttachments = [
    ...await collectAttachmentItems(survivor, runtime),
    ...(movedChildren || []).filter(isPdfAttachment)
  ];
  const uniqueAttachments = [...new Map(allAttachments.map((item) => [item.id || item.key, item])).values()];

  for (const group of await groupPdfAttachmentsByContent(uniqueAttachments, runtime)) {
    await mergePdfGroup(group, runtime, savedItems);
  }
}

// Keep the largest PDF of a content-equivalent group, folding the others' metadata into it, and
// trash the rest. The kept PDF is saved only when it changed, and before the ones it replaces.
async function mergePdfGroup(group, runtime, savedItems) {
  const keep = chooseLargestAttachment(group, runtime);
  let keepChanged = false;
  for (const duplicate of group) {
    if (duplicate === keep) continue;
    keepChanged = mergeAttachmentMetadata(keep, duplicate) || keepChanged;
    duplicate.deleted = true;
  }
  if (keepChanged) await saveInsideTransaction(keep, savedItems, runtime.noticeSaveOptions || null);
  for (const duplicate of group) {
    if (duplicate !== keep) await saveInsideTransaction(duplicate, savedItems, runtime.noticeSaveOptions || null);
  }
}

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
  const movedChildren = [];
  if (survivor.id === undefined || survivor.id === null) {
    for (const duplicate of duplicates) {
      if (collectChildItemIDs(duplicate).length) {
        throw new Error(`survivor ${survivor.key} is missing id required for child reparenting`);
      }
    }
    return movedChildren;
  }
  for (const duplicate of duplicates) {
    for (const child of await getChildItems(duplicate, runtime)) {
      child.parentItemID = survivor.id;
      await saveInsideTransaction(child, savedItems, runtime.noticeSaveOptions || null);
      movedChildren.push(child);
    }
  }
  return movedChildren;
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

// One plan: update the survivor, move the duplicates' children to it, merge equivalent PDFs, and
// trash the duplicates, each save joining the caller's transaction.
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

  const movedChildren = await reparentDuplicateChildren(duplicates, survivor, runtime, savedItems);
  await dedupePdfAttachmentsForSurvivor(survivor, movedChildren, runtime, savedItems);

  for (const dup of duplicates) {
    dup.deleted = true;
    await saveInsideTransaction(dup, savedItems, runtime.noticeSaveOptions || null);
  }
}

root.applyMergePlans = applyMergePlans;
root.UNDO_ACTION_MERGE_DUPLICATES = UNDO_ACTION_MERGE_DUPLICATES;
// getPdfContentFingerprint is exported for one reason: it has to agree with the fingerprint
// core/health.js previewed, and an agreement nothing asserts is how the two came apart.
if (typeof module !== 'undefined' && module.exports) module.exports = { applyMergePlans, assertSafeUpdateFields, getPdfContentFingerprint, UNDO_ACTION_MERGE_DUPLICATES };
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
