((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/duplicates')
  : root.PaperReconcilerCore;
const { MERGE_UPDATE_FIELDS, itemRefKey } = core;
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);
const PDF_TEXT_FINGERPRINT_MIN_LENGTH = 100;
const ATTACHMENT_METADATA_FIELDS = Object.freeze(['title', 'url', 'accessDate']);

// Fluent message id for the undo stack entry a duplicate merge leaves behind.
// Defined in plugin/locale/en-US/paper-reconciler.ftl and formatted by Zotero
// through Zotero.ftl, so the two must stay in step.
const UNDO_ACTION_MERGE_DUPLICATES = 'paper-reconciler-undo-merge-duplicates';

function assertRuntime(runtime) {
  if (typeof runtime?.runTx !== 'function') throw new Error('applyMergePlans requires runTx');
  if (typeof runtime?.getItemByRef !== 'function') throw new Error('applyMergePlans requires getItemByRef');
}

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
function itemIdentity(item) {
  return item?.key ? `${item.libraryID ?? 'local'}:${item.key}` : item;
}

async function saveInsideTransaction(item, savedItems) {
  if (typeof item.save !== 'function') throw new Error(`item ${item.key} does not expose save()`);
  await item.save();
  savedItems.add(itemIdentity(item));
}

function collectChildItemIDs(item) {
  const attachmentIDs = typeof item.getAttachments === 'function' ? item.getAttachments() : [];
  const noteIDs = typeof item.getNotes === 'function' ? item.getNotes() : [];
  return [...new Set([...(attachmentIDs || []), ...(noteIDs || [])])];
}

function isBlank(value) {
  return value === undefined || value === null || `${value}`.trim() === '';
}

function isPdfAttachment(item) {
  if (!item || item.deleted) return false;
  const contentType = item.attachmentContentType || getAttachmentField(item, 'contentType');
  return contentType === 'application/pdf';
}

function normalizeAttachmentText(text = '') {
  return `${text}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getAttachmentField(item, field) {
  try {
    if (typeof item.getField === 'function') return item.getField(field);
    return item[field];
  } catch (_error) {
    return undefined;
  }
}

function setAttachmentField(item, field, value) {
  if (typeof item.setField === 'function') item.setField(field, value);
  else item[field] = value;
}

async function getAttachmentText(item, runtime) {
  if (typeof runtime.getAttachmentText === 'function') return runtime.getAttachmentText(item);
  return item.attachmentText;
}

function getAttachmentRawHash(item) {
  return item.md5 || item.contentHash || item.attachmentHash || getAttachmentField(item, 'md5');
}

async function getPdfContentFingerprint(item, runtime) {
  if (!isPdfAttachment(item)) return null;
  try {
    if (typeof runtime.getAttachmentFingerprint === 'function') {
      const fingerprint = await runtime.getAttachmentFingerprint(item);
      if (!isBlank(fingerprint)) return `custom:${fingerprint}`;
    }

    const normalizedText = normalizeAttachmentText(await getAttachmentText(item, runtime));
    if (normalizedText.length >= PDF_TEXT_FINGERPRINT_MIN_LENGTH) return `text:${normalizedText.length}:${hashText(normalizedText)}`;
  } catch (_error) {
    // Missing full-text cache or inaccessible files should not block item merging.
  }

  const rawHash = getAttachmentRawHash(item);
  if (!isBlank(rawHash)) return `raw:${rawHash}`;
  return null;
}

function getAttachmentSize(item, runtime) {
  if (typeof runtime.getAttachmentSize === 'function') return runtime.getAttachmentSize(item);
  const size = item.fileSize ?? item.size ?? item.attachmentSize ?? getAttachmentField(item, 'size');
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mergeTags(target, source) {
  if (typeof source.getTags !== 'function' || typeof target.addTag !== 'function') return false;
  const existing = new Set(
    (typeof target.getTags === 'function' ? target.getTags() : [])
      .map((tag) => tag.tag || tag.name || tag)
      .filter(Boolean)
  );
  let changed = false;
  for (const tag of source.getTags() || []) {
    const tagName = tag.tag || tag.name || tag;
    if (!tagName || existing.has(tagName)) continue;
    target.addTag(tagName, tag.type);
    existing.add(tagName);
    changed = true;
  }
  return changed;
}

function mergeAttachmentMetadata(target, source) {
  let changed = false;
  for (const field of ATTACHMENT_METADATA_FIELDS) {
    const targetValue = getAttachmentField(target, field);
    const sourceValue = getAttachmentField(source, field);
    if (isBlank(targetValue) && !isBlank(sourceValue)) {
      setAttachmentField(target, field, sourceValue);
      changed = true;
    }
  }
  const targetNote = getAttachmentField(target, 'note');
  const sourceNote = getAttachmentField(source, 'note');
  if (isBlank(targetNote) && !isBlank(sourceNote)) {
    setAttachmentField(target, 'note', sourceNote);
    changed = true;
  } else if (!isBlank(targetNote) && !isBlank(sourceNote) && `${targetNote}`.trim() !== `${sourceNote}`.trim()) {
    setAttachmentField(target, 'note', `${targetNote}`.trimEnd() + '\n\n' + `${sourceNote}`.trimStart());
    changed = true;
  }
  return mergeTags(target, source) || changed;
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
    const keep = chooseLargestAttachment(group, runtime);
    let keepChanged = false;
    for (const duplicate of group) {
      if (duplicate === keep) continue;
      keepChanged = mergeAttachmentMetadata(keep, duplicate) || keepChanged;
      duplicate.deleted = true;
    }
    if (keepChanged) await saveInsideTransaction(keep, savedItems);
    for (const duplicate of group) {
      if (duplicate !== keep) await saveInsideTransaction(duplicate, savedItems);
    }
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
      await saveInsideTransaction(child, savedItems);
      movedChildren.push(child);
    }
  }
  return movedChildren;
}

/**
 * Apply merge plans inside one transaction.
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
    for (const plan of plans) {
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
      await saveInsideTransaction(survivor, savedItems);

      const movedChildren = await reparentDuplicateChildren(duplicates, survivor, runtime, savedItems);
      await dedupePdfAttachmentsForSurvivor(survivor, movedChildren, runtime, savedItems);

      for (const dup of duplicates) {
        dup.deleted = true;
        await saveInsideTransaction(dup, savedItems);
      }
    }

    savedItemCount = savedItems.size;
    savedItemKeys = [...savedItems].filter((identity) => typeof identity === 'string');
    if (savedItemCount > 0) {
      runtime.stageUndoAction?.(UNDO_ACTION_MERGE_DUPLICATES, { count: savedItemCount });
    }
  });
  return { savedItemCount, savedItemKeys };
}

root.applyMergePlans = applyMergePlans;
root.UNDO_ACTION_MERGE_DUPLICATES = UNDO_ACTION_MERGE_DUPLICATES;
if (typeof module !== 'undefined' && module.exports) module.exports = { applyMergePlans, UNDO_ACTION_MERGE_DUPLICATES };
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
