const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');
const { forgetDeclinedKeys, recordDeclinedKeys } = require('../plugin/modules/declined-store');
const { openAddonDialog } = require('../plugin/modules/dialog-utils');
const { updateItemsFromOpenAlex } = require('../plugin/modules/openalex-update');
const { createRunProgress } = require('../plugin/modules/run-progress');

// Paths in modules/ that no other test reached. Several are on the apply path, where a change
// reaches the user's library, so each states what the documented behaviour is.

const ref = (key) => ({ key, libraryID: 1 });

function liveItem(key, calls, { tags = [], withTagMethods = true } = {}) {
  const item = {
    key,
    libraryID: 1,
    tags: [...tags],
    getField: () => '',
    setField: (field, value) => calls.push(['setField', key, field, value]),
    save: async () => calls.push(['save', key, item.parentItemID ?? null])
  };
  if (withTagMethods) {
    item.addTag = (tag) => calls.push(['addTag', key, tag]);
    item.removeTag = (tag) => calls.push(['removeTag', key, tag]);
  }
  return item;
}

function planOf(changes) {
  return {
    id: 'p',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: {},
    issues: [],
    actions: [{ id: 'a', category: 'tags', risk: 'safe', label: 'a', itemRefs: [ref('A')], changes }]
  };
}

async function applyOne(changes, items) {
  return applyRepairPlan({
    plan: planOf(changes),
    selectedActionIDs: ['a'],
    runtime: { getItemByRef: (wanted) => items[wanted.key] || null, discardUnsavedChanges: async () => {} }
  });
}

test('added and removed tags reach the item through its own tag methods, and it is saved once', async () => {
  const calls = [];
  const summary = await applyOne([
    { kind: 'addTags', itemRef: ref('A'), tags: ['x', 'y'] },
    { kind: 'removeTags', itemRef: ref('A'), tags: ['old'] }
  ], { A: liveItem('A', calls) });

  assert.equal(summary.applied, 1);
  assert.equal(summary.results[0].appliedChanges, 3);
  assert.deepEqual(calls, [['addTag', 'A', 'x'], ['addTag', 'A', 'y'], ['removeTag', 'A', 'old'], ['save', 'A', null]]);
});

test('a snapshot without tag methods has its tag list edited directly, never twice', async () => {
  const calls = [];
  const item = liveItem('A', calls, { tags: ['kept', { tag: 'gone' }], withTagMethods: false });
  await applyOne([
    { kind: 'addTags', itemRef: ref('A'), tags: ['kept', 'new'] },
    { kind: 'removeTags', itemRef: ref('A'), tags: ['gone'] }
  ], { A: item });

  assert.deepEqual(item.tags, ['kept', 'new']);
});

test('reparented children each get the new parent and are saved', async () => {
  const calls = [];
  const items = { A: liveItem('A', calls), C1: liveItem('C1', calls), C2: liveItem('C2', calls) };
  const summary = await applyOne([{ kind: 'reparentChildren', childRefs: [ref('C1'), ref('C2')], parentItemID: 42 }], items);

  assert.equal(summary.results[0].appliedChanges, 2);
  assert.deepEqual(calls, [['save', 'C1', 42], ['save', 'C2', 42]]);
});

test('a change the item or the host cannot carry out fails its action with the reason', async () => {
  const calls = [];
  const noCreators = await applyOne([{ kind: 'setCreators', itemRef: ref('A'), creators: [] }], { A: liveItem('A', calls) });
  assert.equal(noCreators.failed, 1);
  assert.match(noCreators.results[0].error, /does not expose setCreators\(\)/);

  const noMerge = await applyOne([{ kind: 'mergeDuplicateItems', survivor: ref('A'), mergeFrom: [ref('B')] }], { A: liveItem('A', calls) });
  assert.equal(noMerge.failed, 1);
  assert.match(noMerge.results[0].error, /mergeDuplicateItems requires runtime\.applyMergePlans/);
});

test('CONTROL: a report-only change beside a write adds nothing to the applied count', async () => {
  const calls = [];
  const summary = await applyOne([
    { kind: 'reportOnly', itemRef: ref('A'), reason: 'r' },
    { kind: 'addTags', itemRef: ref('A'), tags: ['x'] }
  ], { A: liveItem('A', calls) });

  assert.equal(summary.results[0].appliedChanges, 1);
});

const STORE = '/data/paper-reconciler/declined.json';

function storeHost({ content, canWrite = true, canRead = true } = {}) {
  const writes = [];
  const IOUtils = {};
  if (canRead) {
    IOUtils.readUTF8 = async () => {
      if (content === undefined) {
        const error = new Error('missing');
        error.name = 'NotFoundError';
        throw error;
      }
      return content;
    };
  }
  if (canWrite) IOUtils.writeUTF8 = async (path, text) => { writes.push([path, text]); };
  return { writes, Zotero: { DataDirectory: { dir: '/data' }, debug() {} }, IOUtils };
}

test('a host with nowhere to write remembers no dismissal and reports none', async () => {
  const host = storeHost({ canWrite: false });
  assert.equal(await recordDeclinedKeys(host, ['k1']), 0);
  assert.deepEqual(host.writes, []);
});

test('forgetting from a store that does not parse, or holds no object, forgets nothing', async () => {
  for (const content of ['{not json', JSON.stringify({ declined: ['k1'] }), JSON.stringify({ declined: 'k1' })]) {
    const host = storeHost({ content });
    assert.equal(await forgetDeclinedKeys(host, ['k1']), 0, content);
    assert.deepEqual(host.writes, [], content);
  }
});

test('CONTROL: forgetting a stored key rewrites the store without it', async () => {
  const host = storeHost({ content: JSON.stringify({ version: 1, declined: { k1: '2026-01-01', k2: '2026-01-02' } }) });
  assert.equal(await forgetDeclinedKeys(host, ['k1']), 1);
  assert.equal(host.writes[0][0], STORE);
  assert.deepEqual(JSON.parse(host.writes[0][1]).declined, { k2: '2026-01-02' });
});

const DIALOG = { rootURI: 'resource://x/', fileName: 'd.xhtml', name: 'n', features: 'f' };

test('a dialog opens on the main window the host hands over, before any other route', () => {
  const opened = [];
  const mainWindow = { openDialog: (...args) => { opened.push(args); return { win: 1 }; } };
  const result = openAddonDialog({ ...DIALOG, io: { a: 1 }, windowServices: { mainWindow } });

  assert.equal(result.opener, 'mainWindow');
  assert.deepEqual(opened[0].slice(0, 3), ['resource://x/chrome/content/d.xhtml', 'n', 'f']);
});

test('without a Zotero window, the most recent browser window is used', () => {
  const win = { openDialog: () => ({ win: 2 }) };
  const result = openAddonDialog({ ...DIALOG, windowServices: { Services: { wm: { getMostRecentWindow: (type) => (type === 'navigator:browser' ? win : null) } } } });
  assert.equal(result.opener, 'mainWindow');
  assert.deepEqual(result.window, { win: 2 });
});

test('the window-watcher route hands the dialog an io that can reach itself across the realm', () => {
  const io = { answer: null };
  let passed = null;
  const result = openAddonDialog({ ...DIALOG, io, windowServices: { Services: { ww: { openWindow: (_parent, url, name, features, arg) => { passed = arg; return {}; } } } } });

  assert.equal(result.opener, 'windowWatcher');
  assert.equal(passed, io);
  assert.equal(io.wrappedJSObject, io);
});

test('CONTROL: with no file to open, no route is tried', () => {
  const result = openAddonDialog({ fileName: '', windowServices: { mainWindow: { openDialog: () => assert.fail('opened') } } });
  assert.deepEqual(result, { url: '', window: null, opener: null });
});

test('an OpenAlex match that changes nothing is skipped, and nothing is written', async () => {
  const item = { key: 'A', libraryID: 1, getField: (field) => ({ title: 'Same', DOI: '10.1000/a' })[field] || '', getCreators: () => [], setField: () => assert.fail('written') };
  const summary = await updateItemsFromOpenAlex([item], { fetchOpenAlexMetadataForItem: async () => ({ title: 'Same', DOI: '10.1000/a' }) });

  assert.equal(summary.skipped, 1);
  assert.equal(summary.results[0].reason, 'no metadata changes');
});

test('a progress report for a phase the run does not have changes nothing', () => {
  const run = createRunProgress({ title: 't', groups: [{ id: 'g', label: 'G', total: 2 }], phased: true, now: () => 0 });
  const before = run.view();
  run.progress('no-such-phase', 1);
  assert.deepEqual(run.view().groups, before.groups);
});
