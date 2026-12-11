((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/duplicates'), ...require('../core/health'), ...require('../core/file-renames') }
  : root.PaperReconcilerCore;
// Loaded before this module by bootstrap's `scripts` list, onto the same object.
const { previewRecordChanges } = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./health-runtime')
  : root;
const {
  itemRef, maybeYield, fileRenameTargets, mergedAwayRefs, movesAttachments,
  fileRenameCandidate, fileRenameDecision, withFileRenames, fileRenameRecheck,
  FILE_RENAME_SKIP
} = core;

// The host half of previewed file renames (core/file-renames.js holds the decisions): what Zotero
// would rename after each change, read before the preview, and the listed renames made after the
// changes commit. `host` carries Zotero, the plan's item lookup, the preview runtime and the file
// system calls, so all of it runs against a fake in node.

// An item the plan names, from the plan's own lookup, else from Zotero: a scan's lookup holds the
// records it read, and a change can name an attachment or a trashed duplicate it did not.
function resolveItem(host, ref) {
  return host.getItemByRef(ref) || host.Zotero.Items.getByLibraryAndKey(ref.libraryID, ref.key) || null;
}

// Zotero's own name for a record's file (attachments.js getFileBaseNameFromItem), under the
// library's template.
function templateName(host, item, attachmentTitle) {
  return host.Zotero.Attachments.getFileBaseNameFromItem(item, { attachmentTitle });
}

// The record as the action would leave it, on an unsaved copy built as Zotero's observer builds
// one (renameFiles.mjs:255), written by the apply's own appliers.
function previewCopy(action, recordRef, record, host) {
  const copy = record.clone(null, { skipTags: true, includeCollections: false });
  return previewRecordChanges(action, recordRef, copy, host.previewRuntime);
}

// The best attachment's facts, read once. getFilePathAsync updates only an in-memory cache when the
// file is missing (item.js:3128-3170, 10.0.6), so reading it writes nothing.
async function readAttachment(host, attachment) {
  await attachment.loadDataType?.('itemData');
  const path = await attachment.getFilePathAsync();
  return {
    path,
    title: attachment.getField('title'),
    facts: {
      filename: attachment.attachmentFilename,
      isAutoRenamed: host.Zotero.Attachments.shouldAutoRenameAttachment(attachment),
      // As renameFileFromParent names it: Zotero's corrected extension when the file is there,
      // else the current name's (renameFiles.mjs:34-46).
      extension: path ? host.Zotero.Attachments.getCorrectFileExtension(attachment) : undefined
    }
  };
}

// Whether the file is there, may be edited, and whether its new name is free.
async function fileFacts(host, attachment, path, toName) {
  const library = host.Zotero.Libraries.get(attachment.libraryID);
  return {
    fileExists: Boolean(path),
    isEditable: Boolean(library?.filesEditable) && attachment.isEditable(),
    nameTaken: path ? await isNameTaken(host, path, attachment.attachmentFilename, toName) : false
  };
}

// Whether another file already bears the new name. A rename that changes only letter case finds
// the file itself on a case-insensitive file system, and Zotero renames it anyway, overwriting what
// is there (file.js:615-617, 10.0.10); so, as git's mv decides (builtin/mv.c:428-429), only a
// different entry of the folder spelled exactly so is a taken name.
async function isNameTaken(host, path, fromName, toName) {
  if (fromName.toLowerCase() !== toName.toLowerCase()) return host.pathExists(host.siblingPath(path, toName));
  return (await host.siblingNames(path)).includes(toName);
}

// The records a merge trashes are checked for files only once a rename is in question: loading a
// record's children is a query, and most actions never get this far.
async function actionMovesAttachments(action, host) {
  const holders = new Set();
  for (const ref of mergedAwayRefs(action)) {
    const item = resolveItem(host, ref);
    await item?.loadDataType?.('childItems');
    if ((item?.numAttachments?.(true) || 0) > 0) holders.add(`${ref.libraryID}/${ref.key}`);
  }
  return movesAttachments(action, {
    isAttachment: (ref) => Boolean(resolveItem(host, ref)?.isAttachment?.()),
    hasAttachments: (ref) => holders.has(`${ref.libraryID}/${ref.key}`)
  });
}

const isRenameableRecord = (record) => Boolean(record?.isRegularItem?.()) && !record.isFeedItem;

/**
 * Zotero's rename for one record after one action, listed or held back, or null when Zotero's
 * rule renames nothing.
 *
 * A screen comes first: the names built with an empty attachment title. Where those agree the
 * change moves no part of the name the template reads from the record, and the best attachment --
 * a query per record -- is not looked up. The screen can only drop a rename, never add one, and a
 * dropped rename is one Zotero is told not to make (core/common.js), so it errs to the safe side.
 *
 * @param {object} action a repair action
 * @param {object} recordRef a record the action writes
 * @param {object} host see the module note
 * @returns {Promise<object|null>} fileRenameDecision's result
 */
async function decideForRecord(action, recordRef, host) {
  const record = resolveItem(host, recordRef);
  if (!isRenameableRecord(record)) return null;
  const copy = previewCopy(action, recordRef, record, host);
  if (templateName(host, record, '') === templateName(host, copy, '')) return null;
  const found = await candidateFor(host, record, copy);
  if (!found) return null;
  return fileRenameDecision(found.candidate, {
    recordRef,
    attachmentRef: itemRef(found.attachment),
    title: found.read.title,
    movesAttachments: await actionMovesAttachments(action, host),
    ...(await fileFacts(host, found.attachment, found.read.path, found.candidate.to))
  });
}

// Zotero's rename for the record's best file, from the record as it is and as the change leaves it
// (its copy), or null when Zotero's rule makes none.
async function candidateFor(host, record, copy) {
  const attachment = await record.getBestAttachment();
  if (!attachment) return null;
  const read = await readAttachment(host, attachment);
  const candidate = fileRenameCandidate({
    renamesOnMetadataChange: true,
    attachment: read.facts,
    nameBefore: templateName(host, record, read.title),
    nameAfter: templateName(host, copy, read.title)
  });
  return candidate ? { candidate, attachment, read } : null;
}

// A record whose rename cannot be worked out gets none. Caught per record, not for the plan: the
// error is logged, the record is left as Zotero is told to leave it -- unrenamed -- and every other
// record is still read. Letting it escape would end the command before its preview.
async function decideSafely(action, recordRef, host) {
  try {
    return await decideForRecord(action, recordRef, host);
  } catch (error) {
    host.Zotero.logError(error);
    return null;
  }
}

/**
 * The plan with the file renames Zotero's rule would make, listed on the actions that cause them.
 *
 * Read before the preview opens, so every rename the apply may make is on a row the user sees.
 * With Zotero's rename-on-metadata-change preference off there are none, as there would be for
 * the user's own edits, and the plan is returned as it was.
 *
 * @param {object} plan a repair plan
 * @param {object} host see the module note; also renamesOnMetadataChange and yieldOptions
 * @returns {Promise<object>} the plan, through core's withFileRenames
 */
async function annotateFileRenames(plan, host) {
  if (!host.renamesOnMetadataChange) return plan;
  const decisions = [];
  for (const [index, action] of (plan.actions || []).entries()) {
    await maybeYield(index, host.yieldOptions || {}, 'file-renames');
    for (const recordRef of fileRenameTargets(action)) {
      const decision = await decideSafely(action, recordRef, host);
      if (decision) decisions.push({ actionID: action.id, recordRef, decision });
    }
  }
  return withFileRenames(plan, decisions);
}

// The listed rename's facts as they stand now, in the shape core's recheck reads.
async function factsNow(rename, host) {
  const record = resolveItem(host, rename.recordRef);
  const attachment = record && !record.deleted ? await record.getBestAttachment() : null;
  if (!attachment) return { attachment: null, now: { attachmentRef: null } };
  const read = await readAttachment(host, attachment);
  return {
    attachment,
    now: {
      attachmentRef: itemRef(attachment),
      filename: read.facts.filename,
      extension: read.facts.extension,
      nameNow: templateName(host, record, read.title),
      title: read.title,
      ...(await fileFacts(host, attachment, read.path, rename.to))
    }
  };
}

// Why Zotero's renameAttachmentFile did not rename, by what it returned (item.js:3212-3222,
// 10.0.10): false, the file is not there; -1, the name is taken. Anything else is an error Zotero
// has logged (-2).
const RENAME_REFUSED = new Map([[false, FILE_RENAME_SKIP.FILE_MISSING], [-1, FILE_RENAME_SKIP.NAME_TAKEN]]);

const notRenamed = (rename, reason) => ({ ...rename, renamed: false, reason });

/**
 * Make one listed rename, after its change has committed, and report what happened.
 *
 * Re-checked first (core's fileRenameRecheck), then made as Zotero's own batch rename makes it
 * (renameFilesFromParent, renameFiles.mjs:59-150): renameAttachmentFile without `unique`, whose
 * result says whether the file was renamed. Not renameFileFromParent, which renames under
 * `unique` and writes the new name into the record when the file is gone (renameFiles.mjs:170-179):
 * a file appearing or vanishing between the recheck and the rename would then end with a name, or
 * a record, the preview never showed. A rename that fails is reported, never thrown: its change is
 * already committed, and the other renames still run -- as ZotFile reports each file it could not
 * rename.
 *
 * @param {object} rename one entry of an action's fileRenames
 * @param {object} host see the module note
 * @returns {Promise<object>} the rename, with renamed and, when false, reason
 */
async function renameListedFile(rename, host) {
  try {
    const { attachment, now } = await factsNow(rename, host);
    const reason = fileRenameRecheck(rename, now);
    if (reason) return notRenamed(rename, reason);
    return await renameAndRetitle(attachment, rename);
  } catch (error) {
    return notRenamed(rename, error?.message || String(error));
  }
}

// The rename, then the title renameFileFromParent would give the file (renameFiles.mjs:181-189) when
// the row said so -- the recheck has confirmed the title still decides it that way -- then the
// name read back: Zotero cleans a name before using it (file.js:606), so what the file is
// called afterwards is the evidence, not the name asked for.
async function renameAndRetitle(attachment, rename) {
  const result = await attachment.renameAttachmentFile(rename.to, { overwrite: false, unique: false, updateTitle: false });
  if (result !== true) return notRenamed(rename, RENAME_REFUSED.get(result) || 'Zotero could not rename the file');
  if (rename.retitles) {
    attachment.setAutoAttachmentTitle();
    await attachment.saveTx();
  }
  const named = attachment.attachmentFilename;
  return named === rename.to ? { ...rename, renamed: true } : notRenamed(rename, `Zotero renamed it to "${named}" instead`);
}

const fileRenameRuntimeApi = { annotateFileRenames, renameListedFile };
Object.assign(root, fileRenameRuntimeApi);
if (typeof module !== 'undefined' && module.exports) module.exports = fileRenameRuntimeApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// health-runtime.js for why this must not be globalThis.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
