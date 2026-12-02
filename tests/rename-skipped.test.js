const test = require('node:test');
const assert = require('node:assert/strict');

const { saveInsideTransaction } = require('../plugin/core/common');
const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// Zotero renames a record's file when the record's metadata changes (autoRenameFiles.onMetadataChange,
// on by default): its observer reads each modified item's notice data and skips the item only when
// that data carries skipRenameFile (renameFiles.mjs:213-224, 10.0.6). A plugin apply is previewed,
// and the preview lists no file renames, so every plugin save says skipRenameFile. Measured before
// this: a full-library apply of the review rules let Zotero rename 23 files no preview listed.

test('every plugin save tells Zotero not to rename the record\'s file', async () => {
  const saves = [];
  const item = { key: 'A', libraryID: 1, save: async (options) => saves.push(options) };
  await saveInsideTransaction(item);
  await saveInsideTransaction(item, undefined, null);
  assert.deepEqual(saves, [{ notifierData: { skipRenameFile: true } }, { notifierData: { skipRenameFile: true } }]);
});

test('a caller\'s save options and notice data are kept beside it, and not changed', async () => {
  const saves = [];
  const item = { key: 'A', libraryID: 1, save: async (options) => saves.push(options) };
  const queue = { id: 'q' };
  const options = { notifierQueue: queue, skipDateModifiedUpdate: true, notifierData: { other: 1 } };
  await saveInsideTransaction(item, undefined, options);
  assert.deepEqual(saves[0], { notifierQueue: queue, skipDateModifiedUpdate: true, notifierData: { other: 1, skipRenameFile: true } });
  assert.equal(saves[0].notifierQueue, queue, 'the same queue object, not a copy');
  assert.deepEqual(options, { notifierQueue: queue, skipDateModifiedUpdate: true, notifierData: { other: 1 } }, 'the caller\'s object is untouched');
});

// A host whose notices behave as Zotero's do where it matters here: a save's notifierData becomes
// the item's notice data (dataObject.js:1049-1051), each change's notices wait in its own queue,
// and one delivery merges them with the LATER queue's data per item (notifier.js:245, :252). The
// observer stands in for Zotero's: a modified item whose delivered data lacks skipRenameFile is one
// whose file Zotero would rename.
function renameHost() {
  const renamed = [];
  let transaction = null;
  const host = {
    renamed,
    item(key) {
      return {
        key,
        libraryID: 1,
        itemTypeID: 1,
        fields: {},
        setField(field, value) { this.fields[field] = value; },
        getField(field) { return this.fields[field] ?? ''; },
        setType(typeID) { this.itemTypeID = typeID; },
        async save(options = {}) {
          if (!transaction) throw new Error('save() outside a transaction');
          const notice = { id: key, data: { ...(options.notifierData || {}), changed: { title: 'before' } } };
          (options.notifierQueue ? options.notifierQueue.notices : transaction).push(notice);
        }
      };
    },
    async runTx(fn) {
      transaction = [];
      try {
        const result = await fn();
        host.observe(transaction);
        return result;
      } finally {
        transaction = null;
      }
    },
    createNotifierQueue: () => ({ notices: [], get size() { return this.notices.length; } }),
    async deliverNotices(queues) {
      host.observe(queues.flatMap((queue) => queue.notices));
    },
    observe(notices) {
      const data = new Map();
      for (const notice of notices) data.set(notice.id, notice.data);
      for (const [id, extra] of data) if (!extra.skipRenameFile) renamed.push(id);
    }
  };
  return host;
}

const ref = (key) => ({ key, libraryID: 1 });
const action = (id, changes) => ({ id, category: 'metadata', risk: 'safe', label: id, itemRefs: [ref('A')], changes });
const planOf = (actions) => ({
  id: 'rename-plan', scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
  summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
  issues: [], actions
});

async function applyTo(host, actions) {
  const item = host.item('A');
  const summary = await applyRepairPlan({
    plan: planOf(actions),
    selectedActionIDs: actions.map((a) => a.id),
    runtime: {
      getItemByRef: () => item,
      moveRelations: async () => {},
      runTx: (fn) => host.runTx(fn),
      discardUnsavedChanges: async () => {},
      resolveItemTypeID: () => 2,
      createNotifierQueue: () => host.createNotifierQueue(),
      deliverNotices: (queues) => host.deliverNotices(queues)
    }
  });
  assert.equal(summary.failed, 0, JSON.stringify(summary.results));
  return summary;
}

const TITLE_FIX = action('fix-title', [{ kind: 'setFields', itemRef: ref('A'), fields: { title: 'Corrected title' } }]);
const TYPE_FIX = action('fix-type', [{ kind: 'setItemType', itemRef: ref('A'), toType: 'journalArticle', fromType: 'preprint' }]);

test('a field correction leaves the record\'s file name alone', async () => {
  const host = renameHost();
  await applyTo(host, [TITLE_FIX]);
  assert.deepEqual(host.renamed, []);
});

// Each action holds its notices in its own queue, and the delivery keeps the later queue's data
// per item, so a type change's skipRenameFile was lost whenever a later action wrote the same record.
test('a type change and a later correction of the same record, in one apply, rename nothing', async () => {
  const host = renameHost();
  await applyTo(host, [TYPE_FIX, TITLE_FIX]);
  assert.deepEqual(host.renamed, []);
});

test('CONTROL: a type change alone renamed nothing before -- only the order lost the flag', async () => {
  const host = renameHost();
  await applyTo(host, [TYPE_FIX]);
  assert.deepEqual(host.renamed, []);
});

test('CONTROL: the host\'s observer does rename where the delivered data lacks the flag', () => {
  const host = renameHost();
  host.observe([{ id: 'A', data: { skipRenameFile: true } }, { id: 'A', data: { changed: {} } }]);
  assert.deepEqual(host.renamed, ['A'], 'the later data wins, as in Zotero\'s merge');
});
