((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates'), ...require('../core/health') }
  : root.PaperReconcilerCore;
// Loaded before this module by bootstrap's `scripts` list, onto the same object.
const { createNoticeBatcher } = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./notice-batcher')
  : root;
const {
  validateRepairPlan, maybeYield, isBlank, itemIdentity, itemRefKey, saveInsideTransaction,
  getAttachmentField, setAttachmentField, mergeAttachmentMetadata, extraWithoutLines
} = core;

// Fluent message ids for the undo stack entry a repair action leaves behind. Both are defined in
// plugin/locale/en-US/paper-reconciler.ftl and formatted by Zotero through Zotero.ftl, so the
// three have to stay in step; a test pins these against the duplicates runtime's own copy.
//
// The merge id is declared here rather than read off the duplicates runtime. Reading it across
// modules worked only because bootstrap's `scripts` array loads duplicates-runtime first, and
// that array's order is already load-bearing for other reasons. An undefined id here would be
// worse than a missing label: staging it would overwrite the label applyMergePlans has already
// staged in this same transaction, and Zotero drops an entry whose action is falsy at commit, so
// a merge applied from a health scan would lose its undo entry with no error anywhere.
const UNDO_ACTION_REPAIR_METADATA = 'paper-reconciler-undo-repair-metadata';
const UNDO_ACTION_MERGE_DUPLICATES = 'paper-reconciler-undo-merge-duplicates';

// Identity rather than object reference, because the merge path and a sibling attachment change
// can write the same item without handing back the same instance.
function actionByID(plan) {
  return new Map((plan.actions || []).map((action) => [action.id, action]));
}


function assertRuntime(runtime = {}) {
  if (typeof runtime.getItemByRef !== 'function') throw new Error('applyRepairPlan requires getItemByRef');
}

async function defaultRunTx(fn) {
  return fn();
}

// Work nested inside a transaction applyRepairPlan already opened joins it. Zotero's
// executeTransaction waits for whichever transaction is open (xpcom/db.js:453-461), so opening a
// second one from inside the first waits on itself until the 30s timeout. Only the caller that
// opened a transaction knows that it did: Zotero.DB.inTransaction() is true for ANY open
// transaction, Zotero's own background ones included (db.js:589), so it cannot tell nesting from a
// race.
async function joinOpenTransaction(fn) {
  return fn();
}


function resolveField(runtime, item, field) {
  return typeof runtime.resolveField === 'function' ? runtime.resolveField(item, field) : field;
}

function getItem(runtime, ref) {
  const item = runtime.getItemByRef(ref);
  if (!item) throw new Error(`item not found: ${itemRefKey(ref)}`);
  return item;
}

// Which items an action wrote, and with what save options. This was a Set of items; a type change
// is the first change that needs anything passed to save(), and attaching the options to the item
// here keeps one save per item however many changes touched it.
//
// Options merge, except skipDateModifiedUpdate: it holds for the whole save, so it stays only if
// every change to the item asked for it -- a field edit alongside a review-collection add still
// moves the date. Zotero's undo history combines the flag the same way when it coalesces two saves
// of one item (stageChange, xpcom/undoHistory.js, 10.0.6).
function touch(touched, item, saveOptions = null) {
  const seen = touched.has(item);
  const existing = touched.get(item) || null;
  const merged = { ...(existing || {}), ...(saveOptions || {}) };
  if (keepsDateUnchanged(seen, existing, saveOptions)) merged.skipDateModifiedUpdate = true;
  else delete merged.skipDateModifiedUpdate;
  touched.set(item, Object.keys(merged).length ? merged : null);
}

// Every change to the item so far asked to leave its Date Modified alone, and so does this one.
function keepsDateUnchanged(seen, existing, saveOptions) {
  return (seen ? existing?.skipDateModifiedUpdate === true : true)
    && saveOptions?.skipDateModifiedUpdate === true;
}

function mergeTag(target, tag) {
  if (typeof target.addTag === 'function') target.addTag(tag);
  else {
    target.tags = target.tags || [];
    if (!target.tags.includes(tag)) target.tags.push(tag);
  }
}

function removeTag(target, tag) {
  if (typeof target.removeTag === 'function') target.removeTag(tag);
  else if (Array.isArray(target.tags)) target.tags = target.tags.filter((existing) => (existing.tag || existing) !== tag);
}

/**
 * Refuse a previewed PDF merge whose premises no longer hold, before anything is written.
 *
 * The preview named which copy survives and which are trashed; this applies that decision and
 * never makes a new one. What it checks is rmlint's `original_check` for its generated removal
 * script, with the content comparison always on rather than behind `-p`: the kept copy still
 * exists and is not in the trash, it is not itself listed for the trash, every copy to trash still
 * exists, and every copy is still the same file the preview grouped, by the planner's own
 * fingerprint (core/health.js attachmentFingerprint, through the host's snapshot builder). On any
 * failure the whole change is refused, as fclones refuses a whole group that changed since its
 * scan; the action then fails and its transaction rolls back.
 *
 * Copies the preview grouped by content always have a fingerprint, so one that cannot be read now
 * is refused too: an unverifiable copy is never trashed.
 *
 * @param {object} change the mergeAttachmentMetadata change
 * @param {object} keep the live attachment the preview kept
 * @param {object[]} duplicates the live attachments the preview trashed
 * @param {object} runtime needs attachmentFingerprint and moveAttachmentChildren
 * @returns {Promise<void>}
 * @throws {Error} naming the attachment whose premise failed
 */
async function assertPdfMergeStillHolds(change, keep, duplicates, runtime) {
  assertPdfMergeRuntime(runtime);
  const keepKey = itemRefKey(change.keep);
  if ((change.trash || []).some((ref) => itemRefKey(ref) === keepKey)) {
    throw new Error(`attachment ${keepKey} is both kept and trashed`);
  }
  if (keep.deleted) throw new Error(`attachment ${keepKey}, the copy to keep, is in the trash`);
  if (!duplicates.length) return;
  const expected = await runtime.attachmentFingerprint(keep);
  if (!expected) throw new Error(`attachment ${keepKey}, the copy to keep, could not be read to confirm it`);
  for (const [index, duplicate] of duplicates.entries()) {
    await assertSameCopy(duplicate, itemRefKey(change.trash[index]), expected, keepKey, runtime);
  }
}

function assertPdfMergeRuntime(runtime) {
  if (typeof runtime.attachmentFingerprint !== 'function') {
    throw new Error('mergeAttachmentMetadata requires runtime.attachmentFingerprint to re-verify the copies');
  }
  if (typeof runtime.moveAttachmentChildren !== 'function') {
    throw new Error('mergeAttachmentMetadata requires runtime.moveAttachmentChildren to keep the trashed copy\'s annotations');
  }
}

// One copy to trash: still out of the trash, and still the same file as the copy kept.
async function assertSameCopy(duplicate, key, expected, keepKey, runtime) {
  if (duplicate.deleted) throw new Error(`attachment ${key} is already in the trash`);
  if (await runtime.attachmentFingerprint(duplicate) !== expected) {
    throw new Error(`attachment ${key} is no longer the same file as ${keepKey}`);
  }
}

// One applier per change kind; each returns how many changes it made. A kind with no applier is
// refused, as is any kind the plan validator would not have let through.
const CHANGE_APPLIERS = new Map([
  ['reportOnly', () => 0],
  ['mergeDuplicateItems', applyMergeDuplicateItems],
  ['setFields', applySetFields],
  ['setItemType', applySetItemType],
  ['setCreators', applySetCreators],
  ['trashItems', applyTrashItems],
  ['reparentChildren', applyReparentChildren],
  ['mergeAttachmentMetadata', applyMergeAttachmentMetadata],
  ['addTags', applyAddTags],
  ['removeTags', applyRemoveTags],
  ['removeExtraLines', applyRemoveExtraLines],
  ['addToReviewCollection', applyAddToReviewCollection]
]);

// The appliers that write a record's own fields, which are what its file name is built from.
const RECORD_FIELD_KINDS = new Set(['setFields', 'setItemType', 'setCreators', 'removeExtraLines']);

/**
 * Write one action's changes to one record onto an unsaved copy of it, with the apply's own
 * appliers, so the copy holds the record as the action would leave it.
 *
 * This is how a preview learns what the record's file would be named after the change
 * (core/file-renames.js). A second reading of the plan would be a second interpreter of it, free
 * to disagree with the apply; these are the functions the apply runs. A merge's writes to the kept
 * record come from runtime.writeSurvivorFields, which is the merge's own writer
 * (modules/duplicates-runtime.js). Nothing is saved, and no other record is touched.
 *
 * @param {object} action a repair action
 * @param {object} recordRef the record to write
 * @param {object} item the unsaved copy to write onto
 * @param {object} runtime resolveField, resolveItemTypeID and writeSurvivorFields
 * @returns {object} the copy
 */
function previewRecordChanges(action, recordRef, item, runtime = {}) {
  const key = itemRefKey(recordRef);
  const onRecord = (ref) => Boolean(ref) && itemRefKey(ref) === key;
  const previewRuntime = { ...runtime, getItemByRef: (ref) => (onRecord(ref) ? item : null) };
  for (const change of action.changes || []) {
    if (RECORD_FIELD_KINDS.has(change.kind) && onRecord(change.itemRef)) {
      CHANGE_APPLIERS.get(change.kind)(change, previewRuntime, new Map());
    } else if (change.kind === 'mergeDuplicateItems' && onRecord(mergePlanOfChange(change).survivor)) {
      runtime.writeSurvivorFields(item, mergePlanOfChange(change));
    }
  }
  return item;
}

async function applyChange(change, runtime, touched, tally) {
  const applier = CHANGE_APPLIERS.get(change.kind);
  if (!applier) throw new Error(`unsupported repair action kind: ${change.kind}`);
  return applier(change, runtime, touched, tally);
}

// A merge change carries its plan, or, from older planners, the plan's three fields on itself.
function mergePlanOfChange(change) {
  return change.plan || { survivor: change.survivor, mergeFrom: change.mergeFrom, updates: change.updates || {} };
}

async function applyMergeDuplicateItems(change, runtime, touched, tally) {
  if (typeof runtime.applyMergePlans !== 'function') throw new Error('mergeDuplicateItems requires runtime.applyMergePlans');
  const merged = await runtime.applyMergePlans([mergePlanOfChange(change)], runtime);
  // The merge writes its own items and does not add them to `touched`, so what it wrote has to
  // come back from applyMergePlans to be counted in this action's undo label. Prefer the
  // identities: a duplicates action carries a mergeAttachmentMetadata change alongside the
  // merge whenever the group has content-equivalent PDFs, and both paths write those same
  // attachments, so adding the two counts would report them twice.
  tally.hasMerge = true;
  countMergedItems(tally, merged);
  return 1;
}

function countMergedItems(tally, merged) {
  const mergedCount = Number(merged?.savedItemCount) || 0;
  const mergedKeys = Array.isArray(merged?.savedItemKeys)
    ? merged.savedItemKeys.filter((key) => typeof key === 'string')
    : [];
  if (mergedCount > 0 && mergedKeys.length === mergedCount) {
    for (const key of mergedKeys) tally.mergedIdentities.add(key);
  } else {
    // No usable identities, so these cannot be de-duplicated against `touched`. Counting them
    // separately can overstate, which is better than dropping them from the label entirely.
    tally.uncountedMergedItems += mergedCount;
  }
}

function applySetFields(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  for (const [field, value] of Object.entries(change.fields || {})) {
    const writableField = resolveField(runtime, item, field);
    if (writableField) item.setField(writableField, value);
  }
  touch(touched, item);
  return Object.keys(change.fields || {}).length;
}

function applySetItemType(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  if (typeof runtime.resolveItemTypeID !== 'function') {
    throw new Error('setItemType requires runtime.resolveItemTypeID');
  }
  // Zotero's setType takes an itemTypeID, not a name (xpcom/data/item.js:442), and resolving it
  // is the host's job -- the same split as resolveField. Resolve BEFORE mutating, so an
  // unknown type fails the action instead of calling setType(undefined).
  const typeID = runtime.resolveItemTypeID(change.toType);
  if (!typeID) throw new Error(`unknown item type: ${change.toType}`);
  if (typeof item.setType !== 'function') throw new Error(`item ${item.key} does not expose setType()`);
  item.setType(typeID);
  // The field clear and the base-field move are Zotero's own work inside setType, so nothing
  // here replays them; the change's `dropped` and `remapped` exist to be previewed. Zotero's file
  // rename is skipped on every plugin save (core/common.js saveInsideTransaction).
  touch(touched, item);
  return 1;
}

function applySetCreators(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  if (typeof item.setCreators !== 'function') throw new Error(`item ${item.key} does not expose setCreators()`);
  item.setCreators(change.creators || []);
  touch(touched, item);
  return 1;
}

function applyTrashItems(change, runtime, touched) {
  let count = 0;
  for (const ref of change.itemRefs || []) {
    const item = getItem(runtime, ref);
    item.deleted = true;
    touch(touched, item);
    count += 1;
  }
  return count;
}

function applyReparentChildren(change, runtime, touched) {
  let count = 0;
  for (const ref of change.childRefs || []) {
    const item = getItem(runtime, ref);
    item.parentItemID = change.parentItemID;
    touch(touched, item);
    count += 1;
  }
  return count;
}

async function applyMergeAttachmentMetadata(change, runtime, touched) {
  const keep = getItem(runtime, change.keep);
  const duplicates = (change.trash || []).map((ref) => getItem(runtime, ref));
  await assertPdfMergeStillHolds(change, keep, duplicates, runtime);
  for (const duplicate of duplicates) {
    // Zotero's own order (mergeItems.mjs doMerge, 10.0.9 :94-122): re-home the children, then trash.
    await runtime.moveAttachmentChildren(duplicate, keep, runtime.noticeSaveOptions || null);
    mergeAttachmentMetadata(keep, duplicate);
    duplicate.deleted = true;
    touch(touched, duplicate);
  }
  if (keep.deleted) throw new Error(`no copy of ${itemRefKey(change.keep)} would survive`);
  touch(touched, keep);
  return duplicates.length;
}

function applyAddTags(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  for (const tag of change.tags || []) mergeTag(item, tag);
  touch(touched, item);
  return (change.tags || []).length;
}

function applyRemoveTags(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  for (const tag of change.tags || []) removeTag(item, tag);
  touch(touched, item);
  return (change.tags || []).length;
}

function applyRemoveExtraLines(change, runtime, touched) {
  const item = getItem(runtime, change.itemRef);
  const remaining = extraWithoutLines(item.getField('extra'), change.lines);
  if (remaining === null) {
    throw new Error(`Extra of ${item.key} no longer holds every line previewed for removal: ${change.lines.join(' | ')}`);
  }
  item.setField('extra', remaining);
  touch(touched, item);
  return change.lines.length;
}

async function applyAddToReviewCollection(change, runtime, touched) {
  // This branch used to call the host only if it offered a hook -- none did -- and return 1
  // either way, so every one of these was reported applied while nothing was written (5,000 of
  // a real library's 7,092 default-ticked changes). A runtime that cannot do the write fails
  // the action instead, and the write itself is the item's own collection change, saved with
  // the action's other writes so it is counted in the undo label like any of them.
  if (typeof runtime.findOrCreateCollection !== 'function') {
    throw new Error('addToReviewCollection requires runtime.findOrCreateCollection');
  }
  const item = getItem(runtime, change.itemRef);
  // Checked before the lookup, which may create the collection.
  if (typeof item.addToCollection !== 'function') throw new Error(`item ${item.key} does not expose addToCollection()`);
  const collection = await runtime.findOrCreateCollection(item.libraryID, change.collectionName);
  if (!collection?.id) throw new Error(`no collection named "${change.collectionName}" could be found or created`);
  item.addToCollection(collection.id);
  // As Zotero's own Collection.addItems saves (xpcom/data/collection.js:414, 10.0.6): filing an
  // item leaves its Date Modified alone. The save still marks it unsynced, so the membership
  // syncs (dataObject.js:1208-1216).
  touch(touched, item, { skipDateModifiedUpdate: true });
  return 1;
}

// A change's saves carry its notice queue when there is one, so Zotero holds the notices instead
// of firing them at the commit. Without one the save options are passed as they were, or not at all.
function withNoticeQueue(saveOptions, runtime) {
  if (!runtime.noticeSaveOptions) return saveOptions;
  return { ...(saveOptions || {}), ...runtime.noticeSaveOptions };
}

/**
 * Hold each change's notices in a queue of its own and deliver them in batches.
 *
 * Every change still commits in its own transaction, with its own undo entry and its own failure;
 * only when the UI hears about it moves. Null when the host offers no notice queues: the apply then
 * notifies at each commit, as it always did -- the same result, slower.
 *
 * @param {object} runtime createNotifierQueue, deliverNotices(queues, trigger) -> optional
 *   {mergedMs, commits}, and optionally now and onNoticeDelivery for the benchmark, told
 *   {trigger, changes, ms} plus whatever the host reported
 * @returns {object|null}
 */
function noticeBatching(runtime) {
  if (typeof runtime.createNotifierQueue !== 'function' || typeof runtime.deliverNotices !== 'function') return null;
  const now = typeof runtime.now === 'function' ? runtime.now : Date.now;
  const batcher = createNoticeBatcher({
    now,
    deliver: async (queues, trigger) => {
      const started = now();
      const reported = await runtime.deliverNotices(queues, trigger);
      runtime.onNoticeDelivery?.({ ...(reported || {}), trigger, changes: queues.length, ms: now() - started });
      return reported;
    }
  });
  return {
    queue: () => runtime.createNotifierQueue(),
    committed: (queue) => batcher.committed(queue),
    finish: () => batcher.finish()
  };
}

async function applyAction(action, runtime) {
  const touched = new Map();
  const tally = { hasMerge: false, mergedIdentities: new Set(), uncountedMergedItems: 0 };
  let appliedChanges = 0;
  for (const change of action.changes || []) {
    appliedChanges += await applyChange(change, runtime, touched, tally);
  }
  for (const [item, saveOptions] of touched) {
    await saveInsideTransaction(item, undefined, withNoticeQueue(saveOptions, runtime));
  }

  // One set of identities across both paths, so an item written by the merge and again by a
  // sibling change in the same action counts once.
  const writtenIdentities = new Set(tally.mergedIdentities);
  for (const item of touched.keys()) writtenIdentities.add(itemIdentity(item));
  return {
    appliedChanges,
    hasMerge: tally.hasMerge,
    savedItemCount: writtenIdentities.size + tally.uncountedMergedItems
  };
}

/**
 * The runtime's item lookups, wrapped to record every item one action fetches.
 *
 * Recorded as fetched, before anything modifies it, so an item a change modified and never saved
 * is on the list even when the change threw halfway through it. A merge reaches a duplicate's
 * children by id; the host's lookup may be synchronous (Zotero.Items.get) or not, and is passed
 * through in whichever form it has.
 *
 * @param {object} runtime
 * @returns {{fetched: Set<object>, lookups: object}} the record, and getItemByRef/getItemByID
 */
function fetchRecorder(runtime) {
  const fetched = new Set();
  const record = (item) => {
    if (item) fetched.add(item);
    return item;
  };
  const lookups = { getItemByRef: (ref) => record(runtime.getItemByRef(ref)) };
  if (typeof runtime.getItemByID === 'function') {
    lookups.getItemByID = (id) => {
      const found = runtime.getItemByID(id);
      return typeof found?.then === 'function' ? found.then(record) : record(found);
    };
  }
  return { fetched, lookups };
}

/**
 * Put back the loaded items a failed change touched, as the database holds them.
 *
 * The transaction rolled back, but Zotero does not restore loaded items (undoHistory.js:394,
 * 10.0.6): one saved before the throw holds values the database never kept, and one modified but
 * not yet saved is still dirty, so the next save of it -- by any later change -- would write this
 * failed change without a word, while the summary calls it failed. A host that cannot put them
 * back therefore stops the apply.
 *
 * @param {object} runtime
 * @param {Set<object>} items every item the failed change fetched
 * @returns {Promise<string|null>} why the apply must stop, or null to carry on
 */
async function putBackFailedChange(runtime, items) {
  const cannot = (why) => `not applied: the apply stopped, because the items a failed change touched could not be put back (${why})`;
  if (typeof runtime.discardUnsavedChanges !== 'function') return cannot('this host offers no way to reload them');
  try {
    await runtime.discardUnsavedChanges([...items]);
    return null;
  } catch (error) {
    return cannot(error?.message || String(error));
  }
}

/**
 * Apply exactly the actions the user ticked, and nothing else.
 *
 * THE product rule lives in one line here: the work list is built from `selectedActionIDs`, so
 * there is no route from `plan.actions` to a write except through the selection. An audit measured
 * that nothing held it -- replacing that line with every action left all 885 tests passing,
 * because 42 of 42 calls in the suite selected everything -- and tests/preview-gate.test.js now
 * does.
 *
 * Each action runs in its own transaction and a failure is isolated to it, so one bad action
 * does not abandon the rest of a scan.
 *
 * @param {object} [options] plan, selectedActionIDs, runtime
 * @returns {Promise<object>} applied, skipped, failed, renamedFiles, renamesNotMade (each listed
 *   rename not made, with why), stopped (the apply ended early: Stop was pressed, or a failed
 *   change could not be put back), and a result per action
 */
async function applyRepairPlan({ plan, selectedActionIDs = [], runtime = {} } = {}) {
  validateRepairPlan(plan);
  assertRuntime(runtime);
  const runTx = typeof runtime.runTx === 'function' ? runtime.runTx : defaultRunTx;
  const actions = actionByID(plan);
  const selected = selectedActionIDs.map((id) => actions.get(id)).filter(Boolean);
  // `stopReason` is set once a failed change's items could not be put back, or Stop is read;
  // nothing after it is attempted. `stopped` is Stop's own reading (see stopRequested).
  const run = { runtime, runTx, results: [], stopReason: null, stopped: false, notices: noticeBatching(runtime), renames: [] };

  try {
    for (let actionIndex = 0; actionIndex < selected.length; actionIndex += 1) {
      await maybeYield(actionIndex, runtime, 'apply');
      await applySelectedAction(selected[actionIndex], run);
    }
  } finally {
    // Whatever was committed is heard, even when the apply ends early.
    if (run.notices) await run.notices.finish();
  }
  await makeListedRenames(run);

  return { ...applySummary(run.results, selectedActionIDs.length, selected.length), stopped: Boolean(run.stopReason) || run.stopped };
}

/**
 * Make the file renames the preview listed for the changes that applied, now that they are
 * committed and announced.
 *
 * After the apply rather than inside each change: a rename is Zotero's own transaction
 * (renameAttachmentFile saves the attachment alone), so it cannot join the change's, and making
 * it once the change is committed means a rename can never be the reason a change failed. Each
 * outcome is kept on its change's result; a host without renameListedFile makes none and says so.
 * The progress window has already heard the change as applied, so it is told again, as `renamed`,
 * once the change's renames have run: a rename not made is an outcome the user must hear.
 *
 * Stop is read before each rename, as before each change: once read, no rename is made, and each
 * one left is reported with why.
 *
 * @param {object} run the apply's state: runtime, results, and the renames waiting to be made
 * @returns {Promise<void>}
 */
async function makeListedRenames(run) {
  for (const { action, index } of run.renames) {
    const fileRenames = [];
    for (const rename of action.fileRenames) fileRenames.push(await makeListedRename(run, rename));
    run.results[index] = { ...run.results[index], fileRenames };
    run.runtime.reportProgress?.({ phase: 'renamed', action, result: run.results[index] });
  }
}

async function makeListedRename(run, rename) {
  const renameFile = run.runtime.renameListedFile;
  if (stopRequested(run)) return { ...rename, renamed: false, reason: 'the apply was stopped before this rename' };
  if (typeof renameFile !== 'function') return { ...rename, renamed: false, reason: 'this host cannot rename files' };
  return renameFile(rename);
}

// Whether Stop has been pressed, read only between steps -- before a change or a rename, never
// inside one -- and remembered once read.
function stopRequested(run) {
  if (!run.stopped && run.runtime.isStopRequested?.() === true) run.stopped = true;
  return run.stopped;
}

// One place a result is kept, so the progress window hears every outcome the summary counts.
function recordResult(run, action, result) {
  run.results.push(result);
  run.runtime.reportProgress?.({ phase: 'finished', action, result });
}

async function applySelectedAction(action, run) {
  const { runtime } = run;
  // One transaction per action, so a large plan is hundreds of them back to back. Without a
  // yield here the UI gets no turn for the whole apply.
  // "Stop after this change": read only between changes, so the one in progress always
  // completes with its own transaction and undo entry; what is left is not applied, not failed.
  if (!run.stopReason && stopRequested(run)) {
    run.stopReason = 'not applied: the apply was stopped before this change';
  }
  runtime.reportProgress?.({ phase: 'started', action });
  if ((action.changes || []).every((change) => change.kind === 'reportOnly')) {
    recordResult(run, action, { actionID: action.id, status: 'skipped', reason: 'report only' });
    return;
  }
  if (run.stopReason) {
    recordResult(run, action, { actionID: action.id, status: 'skipped', reason: run.stopReason });
    return;
  }
  await applyInOwnTransaction(action, run);
}

async function applyInOwnTransaction(action, run) {
  const { runtime, notices } = run;
  const recorder = fetchRecorder(runtime);
  const queue = notices?.queue() || null;
  try {
    let appliedChanges = 0;
    await run.runTx(async () => {
      // A delegated merge calls runtime.runTx itself; inside this transaction it must join.
      const applied = await applyAction(action, {
        ...runtime,
        ...recorder.lookups,
        runTx: joinOpenTransaction,
        ...(queue ? { noticeSaveOptions: { notifierQueue: queue } } : {})
      });
      appliedChanges = applied.appliedChanges;
      // Each action gets its own transaction so one failure cannot roll back the
      // others, and Zotero commits one undo entry per transaction. Staging here --
      // inside the transaction, once, after the writes -- is therefore what turns
      // an action's many item saves into a single labelled undo step.
      //
      // A delegated merge runs in this same transaction, because its runTx joins
      // it, and stages its own label first. stageAction is last-call-wins, so this
      // call decides what the user reads: an action that merged anything must stay
      // labelled as a merge, counting the merged records as well as any attachment
      // writes that rode along in the same action. Report-only actions, which wrote
      // nothing, are left unlabelled and so never reach the undo stack.
      stageActionUndo(runtime, applied);
    });
    recordResult(run, action, { actionID: action.id, status: 'applied', appliedChanges });
    if (action.fileRenames?.length) run.renames.push({ action, index: run.results.length - 1 });
    // Held, not delivered: the whole apply is announced once, in the `finally` below. Nothing
    // is delivered while one of these transactions is open: that is not allowed.
    if (notices) await notices.committed(queue);
  } catch (error) {
    recordResult(run, action, { actionID: action.id, status: 'failed', error: error?.message || String(error) });
    run.stopReason = await putBackFailedChange(runtime, recorder.fetched);
    // Its queue is dropped with its transaction, and never held: the UI never hears of a change
    // that did not happen.
  }
}

function stageActionUndo(runtime, applied) {
  if (!(applied.savedItemCount > 0)) return;
  runtime.stageUndoAction?.(
    applied.hasMerge ? UNDO_ACTION_MERGE_DUPLICATES : UNDO_ACTION_REPAIR_METADATA,
    { count: applied.savedItemCount }
  );
}

// Each listed rename the apply did not make, with its change and why.
function renamesNotMade(results) {
  return results.flatMap((result) => (result.fileRenames || [])
    .filter((rename) => !rename.renamed)
    .map(({ from, to, reason }) => ({ actionID: result.actionID, from, to, reason })));
}

function applySummary(results, selectedCount, foundCount) {
  return {
    applied: results.filter((result) => result.status === 'applied').length,
    skipped: results.filter((result) => result.status === 'skipped').length + Math.max(0, selectedCount - foundCount),
    failed: results.filter((result) => result.status === 'failed').length,
    renamedFiles: results.flatMap((result) => result.fileRenames || []).filter((rename) => rename.renamed).length,
    renamesNotMade: renamesNotMade(results),
    results
  };
}

/**
 * Run a worker over items with a fixed number in flight, yielding to the UI as it goes.
 *
 * The bounded alternative to `Promise.all`, which fired one request per selected item at once --
 * bursting a service whose terms ask for a single connection, where a rate-limited lookup reads
 * back as "no metadata" and the user is told their library needs nothing.
 *
 * Every outcome is recorded rather than thrown: a rejected worker leaves a `rejected` entry so
 * the item is still compared on the library's own fields, and cancellation stops the queue
 * without discarding what already succeeded.
 *
 * @param {object[]} [items]
 * @param {Function} worker called with one item
 * @param {object} [options] concurrency, isCancelled, yieldEvery, onYield
 * @returns {Promise<object[]>} one entry per item: fulfilled, rejected or cancelled
 */
async function runBoundedTasks(items = [], worker, { concurrency = 1, isCancelled = () => false, yieldEvery = 10, onYield = null } = {}) {
  const queue = [...items];
  const results = [];
  let processed = 0;

  async function runOne() {
    while (queue.length) {
      if (isCancelled()) {
        results.push({ status: 'cancelled' });
        queue.length = 0;
        return;
      }
      const item = queue.shift();
      try {
        results.push({ status: 'fulfilled', value: await worker(item) });
      } catch (error) {
        results.push({ status: 'rejected', reason: error });
      }
      processed += 1;
      if (onYield && processed % yieldEvery === 0) await onYield();
    }
  }

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length || 1)) }, runOne);
  await Promise.all(workers);
  return results;
}

const healthRuntimeApi = {
  applyRepairPlan,
  previewRecordChanges,
  runBoundedTasks,
  UNDO_ACTION_REPAIR_METADATA,
  UNDO_ACTION_MERGE_DUPLICATES
};
Object.assign(root, healthRuntimeApi);
if (typeof module !== 'undefined' && module.exports) module.exports = healthRuntimeApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
