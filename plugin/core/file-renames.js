((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./duplicates') }
  : root.PaperReconcilerCore;
const { itemRefKey } = core;

// Which file renames a repair plan lists, and which it holds back.
//
// Zotero renames a record's best file when the record's metadata changes and the file still bears
// the name built from the metadata as it was (the autoRenameFileFromParent observer,
// renameFiles.mjs:213-300 in Zotero 10.0.6). Every plugin save tells that observer to skip the
// record (core/common.js saveInsideTransaction), because the preview is the only place a write may
// be agreed to. So the plugin decides here which of Zotero's renames to list, and makes exactly
// those after the change is committed, with Zotero's own renameAttachmentFile.
//
// Searched before writing: Zotero offers renameFilesFromParent({ pretend }) and
// canRenameFileFromParent, both about the metadata as it is now, and no way to ask what a pending
// change would rename -- its observer's test sits inside a closure (renameFiles.mjs:255-282).
// Attanger, ZotFile and ZotMoov rename on their own schedules and expose nothing either. So the
// observer's test is mirrored here, and each guard below names the code it was taken from.

// Why a rename Zotero's rule would make is held back. Each is shown on the preview row.
const FILE_RENAME_SKIP = Object.freeze({
  // A change that moves, merges or edits attachments can change which file is the record's best
  // one, and Zotero picks it only after the change (item.js:4317-4334). Renaming the file the
  // preview named could then rename the wrong one; and where the change writes the file itself,
  // the rename's retitle makes Zotero refuse that change's undo and clear the whole undo history
  // (measured, Zotero 10.0.6).
  MOVES_ATTACHMENTS: 'this change moves or edits attachments, so which file is the record\'s main one is not known until it is applied',
  // Zotero's attachment pane, Attanger and ZotFile all rename only a file that is on disk
  // (attachmentBox.js:536-539; Attanger menu.ts:1742-1755; ZotFile zotfile.js:1231).
  FILE_MISSING: 'the file is not on this computer',
  // As Zotero's attachment pane and Attanger's canEditAttachment (menu.ts:2183-2190) require.
  NOT_EDITABLE: 'the file cannot be edited in this library',
  // Zotero's rename would add " 2" to the name, which its undo does not take back (measured).
  NAME_TAKEN: 'a file of that name is already in its folder',
  // The second change would start from a name the first one changed, so the preview could not show
  // the name the file ends with. Counted over every change the preview offers, ticked or not: the
  // renames are listed before anything is ticked.
  SEVERAL_CHANGES: 'more than one change in this preview would rename it, so its final name is not known until they are applied'
});

// The change kinds that write a record's own fields, and so can move its file name.
const NAME_CHANGE_KINDS = Object.freeze(['setFields', 'setItemType', 'setCreators', 'removeExtraLines']);

// The kinds that move or merge attachments whatever records they name.
const ATTACHMENT_MOVING_KINDS = Object.freeze(['reparentChildren', 'mergeAttachmentMetadata']);

function changeTargetRef(change) {
  if (change.kind === 'mergeDuplicateItems') return change.plan.survivor || null;
  return NAME_CHANGE_KINDS.includes(change.kind) ? change.itemRef || null : null;
}

/**
 * The records whose file name one action can change, each once, in the order first written.
 *
 * @param {object} action a repair action
 * @returns {object[]} item refs
 */
function fileRenameTargets(action = {}) {
  const seen = new Map();
  for (const change of action.changes || []) {
    const target = changeTargetRef(change);
    if (target && !seen.has(itemRefKey(target))) seen.set(itemRefKey(target), target);
  }
  return [...seen.values()];
}

// Every item a change names, whatever the field it is named in.
function refsNamedBy(change) {
  const plan = change.kind === 'mergeDuplicateItems' ? change.plan : {};
  return [change.itemRef, change.keep, ...(change.itemRefs || []), ...(change.trash || []), ...(change.childRefs || []), plan.survivor]
    .filter(Boolean);
}

/**
 * The records an action's merges send to the Trash, whose children the merge moves to the kept
 * record.
 *
 * @param {object} action a repair action
 * @returns {object[]} item refs
 */
function mergedAwayRefs(action = {}) {
  return (action.changes || [])
    .filter((change) => change.kind === 'mergeDuplicateItems')
    .flatMap((change) => change.plan.mergeFrom || []);
}

/**
 * Whether an action moves, merges or writes any attachment -- after which the record's best file
 * is Zotero's to choose again.
 *
 * @param {object} action a repair action
 * @param {object} host isAttachment(ref) and hasAttachments(ref), answered by the host
 * @returns {boolean}
 */
function movesAttachments(action = {}, { isAttachment, hasAttachments }) {
  if (mergedAwayRefs(action).some((ref) => hasAttachments(ref))) return true;
  return (action.changes || []).some((change) => ATTACHMENT_MOVING_KINDS.includes(change.kind)
    || refsNamedBy(change).some((ref) => isAttachment(ref)));
}

// Zotero's own split of a file name (renameFiles.mjs:279): the extension is whatever follows the
// last dot.
function splitFileName(filename = '') {
  const match = /\.([^.]+)$/.exec(filename);
  return match ? { base: filename.slice(0, match.index), extension: match[1] } : { base: filename, extension: '' };
}

/**
 * The rename Zotero's rule would make after an action, before any guard is applied.
 *
 * Zotero's observer renames the best attachment only when renaming on metadata change is on, the
 * file is a kind it renames, and its current name is the name the record's metadata built before
 * the change (renameFiles.mjs:239, :282) -- otherwise the name is taken to be the user's own.
 *
 * @param {object} facts renamesOnMetadataChange, attachment (filename, isAutoRenamed, and extension:
 *   the one Zotero's rename will give it) or null,
 *   nameBefore and nameAfter (the record's template names, without extension)
 * @returns {{from: string, to: string}|null}
 */
function fileRenameCandidate({ renamesOnMetadataChange, attachment, nameBefore, nameAfter } = {}) {
  if (!renamesOnMetadataChange || !attachment?.isAutoRenamed) return null;
  if (splitFileName(attachment.filename).base !== nameBefore || nameAfter === nameBefore) return null;
  return { from: attachment.filename, to: withExtension(nameAfter, extensionOf(attachment)) };
}

// The extension Zotero's rename gives the file: the host's report of
// Zotero.Attachments.getCorrectFileExtension where it has one (renameFiles.mjs:34-46), else the
// current name's own.
function extensionOf({ extension, filename }) {
  return extension === undefined ? splitFileName(filename).extension : extension;
}

const withExtension = (base, extension) => (extension ? `${base}.${extension}` : base);

// A title changed since the preview can change whether the rename retitles the file, and the row
// said which; the rename is then not made rather than made differently from the row.
const TITLE_CHANGED = 'the file\'s title changed since the preview, which changes whether the rename gives it Zotero\'s automatic title';

/**
 * Whether renaming a file gives it Zotero's automatic title: as renameFileFromParent decides, when
 * its title is the old file name, with or without extension, ignoring case (renameFiles.mjs:181-185).
 *
 * @param {string} title the file's title
 * @param {string} from its name before the rename
 * @returns {boolean}
 */
function renameRetitles(title, from) {
  const lower = `${title || ''}`.toLowerCase();
  return lower === from.toLowerCase() || lower === splitFileName(from).base.toLowerCase();
}

function guardReason({ movesAttachments: moves, fileExists, isEditable, nameTaken }) {
  if (moves) return FILE_RENAME_SKIP.MOVES_ATTACHMENTS;
  if (!fileExists) return FILE_RENAME_SKIP.FILE_MISSING;
  if (!isEditable) return FILE_RENAME_SKIP.NOT_EDITABLE;
  return nameTaken ? FILE_RENAME_SKIP.NAME_TAKEN : null;
}

/**
 * List a candidate rename, or hold it back with the reason the preview shows.
 *
 * @param {{from: string, to: string}} candidate from fileRenameCandidate
 * @param {object} facts recordRef, attachmentRef, title (the file's), movesAttachments,
 *   fileExists, isEditable, nameTaken
 * @returns {{rename: object}|{skip: object}}
 */
function fileRenameDecision(candidate, facts) {
  const rename = {
    recordRef: facts.recordRef,
    attachmentRef: facts.attachmentRef,
    from: candidate.from,
    to: candidate.to,
    retitles: renameRetitles(facts.title, candidate.from)
  };
  const reason = guardReason(facts);
  return reason ? { skip: { ...rename, reason } } : { rename };
}

// A record renamed by two actions keeps neither rename: each becomes a held-back row.
function heldWhenRenamedTwice(decisions) {
  const perRecord = new Map();
  for (const entry of decisions) perRecord.set(itemRefKey(entry.recordRef), (perRecord.get(itemRefKey(entry.recordRef)) || 0) + 1);
  return decisions.map((entry) => {
    if (perRecord.get(itemRefKey(entry.recordRef)) < 2) return entry;
    const listed = entry.decision.rename || entry.decision.skip;
    return { ...entry, decision: { skip: { ...listed, reason: FILE_RENAME_SKIP.SEVERAL_CHANGES } } };
  });
}

/**
 * The plan with each action's file renames, and the renames it holds back, on the action.
 *
 * They sit beside `changes`, never in them: a declined finding is keyed on its changes
 * (core/declined.js declinedKey), and a rename is a consequence of those changes, not a change of
 * its own. The input plan is not modified.
 *
 * @param {object} plan a repair plan
 * @param {object[]} decisions actionID, recordRef and decision (from fileRenameDecision)
 * @returns {object} the plan, with fileRenames and fileRenameSkips on each action that has any
 */
function withFileRenames(plan = {}, decisions = []) {
  const byAction = new Map();
  for (const { actionID, decision } of heldWhenRenamedTwice(decisions)) {
    const entry = byAction.get(actionID) || { fileRenames: [], fileRenameSkips: [] };
    if (decision.rename) entry.fileRenames.push(decision.rename);
    else entry.fileRenameSkips.push(decision.skip);
    byAction.set(actionID, entry);
  }
  return {
    ...plan,
    actions: (plan.actions || []).map((action) => (byAction.has(action.id) ? { ...action, ...byAction.get(action.id) } : action))
  };
}

/**
 * Why a listed rename must not be made now, or null when everything the preview showed holds.
 *
 * Read after the action is committed: the record's best file is still the one listed, still
 * bears the listed name, and the record's metadata now builds the listed new name; its title still
 * decides the automatic title as the row showed; and the guards that held at preview still hold.
 *
 * @param {object} rename one entry of an action's fileRenames
 * @param {object} now attachmentRef (the record's best file now) or null, filename, extension (as
 *   for fileRenameCandidate), nameNow (the record's template name now, without extension), title
 *   (the file's title now),
 *   fileExists, isEditable, nameTaken
 * @returns {string|null}
 */
function fileRenameRecheck(rename, now) {
  if (!now.attachmentRef || itemRefKey(now.attachmentRef) !== itemRefKey(rename.attachmentRef)) {
    return 'the record\'s best file is no longer the one the preview listed';
  }
  if (now.filename !== rename.from) return `the file is now named "${now.filename}", not "${rename.from}"`;
  const willBe = withExtension(now.nameNow, extensionOf(now));
  if (willBe !== rename.to) return `Zotero would name it "${willBe}" now, not "${rename.to}"`;
  if (renameRetitles(now.title, rename.from) !== Boolean(rename.retitles)) return TITLE_CHANGED;
  return guardReason({ movesAttachments: false, fileExists: now.fileExists, isEditable: now.isEditable, nameTaken: now.nameTaken });
}

/**
 * One listed rename, as the preview row says it. Zotero's Undo for the change puts the file's name
 * back through Zotero's own rename; a title the rename gave the file was saved outside that Undo
 * entry (undoHistory.js:289-300, 10.0.10), so the row says it stays.
 *
 * @param {object} rename one entry of an action's fileRenames
 * @returns {string}
 */
function describeFileRename(rename) {
  const renamed = `rename the file "${rename.from}" to "${rename.to}" as Zotero names files`;
  return rename.retitles
    ? `${renamed}, and give the file Zotero's automatic title; Zotero's Undo for this change renames it back but keeps that title`
    : `${renamed}; Zotero's Undo for this change renames it back`;
}

/**
 * One rename held back, as the preview row says it.
 *
 * @param {object} skip one entry of an action's fileRenameSkips
 * @returns {string}
 */
function describeFileRenameSkip(skip) {
  return `the file "${skip.from}" is not renamed to "${skip.to}": ${skip.reason}`;
}

const fileRenamesApi = {
  FILE_RENAME_SKIP,
  fileRenameTargets,
  mergedAwayRefs,
  movesAttachments,
  fileRenameCandidate,
  fileRenameDecision,
  withFileRenames,
  fileRenameRecheck,
  describeFileRename,
  describeFileRenameSkip
};

if (typeof module !== 'undefined' && module.exports) module.exports = fileRenamesApi;
// Extend the shared namespace in place rather than rebuilding it: modules capture this object once
// at load time (see core/declined.js).
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, fileRenamesApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// core/declined.js for why this must not be globalThis.
})(this);
