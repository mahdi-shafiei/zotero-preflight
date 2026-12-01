const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');
const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');

// A library that behaves as Zotero does when a transaction rolls back. The database keeps its
// committed rows, but a loaded item keeps whatever was done to it in memory: an item saved before
// the throw holds the new values with its change flags cleared, and an item modified but never
// saved is still dirty (Zotero says so itself, xpcom/undoHistory.js:394, 10.0.6). A save writes
// every field the item has changed, whoever changed it -- which is how a failed change can reach
// the database through a later save. A fake that reverted loaded items on rollback would make every
// test here pass with no fix at all.
//
// `rows` maps an item key to its stored fields; `id` and `notes` (child ids) are fixed, while
// `deleted` and `parentItemID` are stored and tracked like any field, as Zotero tracks them.
// `failingSaves` names items whose save throws, as a locked database or a refused write would.
function zoteroLikeLibrary(rows, { failingSaves = [] } = {}) {
  const STRUCTURE = new Set(['id', 'notes']);
  const db = new Map(Object.entries(rows).map(([key, fields]) => [key, { ...fields }]));
  let pending = null;

  function load(key) {
    const stored = db.get(key);
    const item = {
      key,
      id: stored.id,
      libraryID: 1,
      fields: Object.fromEntries(Object.entries(stored).filter(([field]) => !STRUCTURE.has(field))),
      changed: new Set(),
      getField(field) { return this.fields[field] ?? ''; },
      setField(field, value) {
        if (this.fields[field] === value) return;
        this.fields[field] = value;
        this.changed.add(field);
      },
      hasChanged() { return this.changed.size > 0; },
      isRegularItem() { return !this.fields.parentItemID; },
      isTopLevelItem() { return !this.fields.parentItemID; },
      getNotes() { return [...(stored.notes || [])]; },
      getAttachments() { return []; },
      async save() {
        if (!pending) throw new Error('save() outside a transaction');
        if (failingSaves.includes(key)) throw new Error(`database locked saving ${key}`);
        const written = pending.get(key) || {};
        for (const field of this.changed) written[field] = this.fields[field];
        pending.set(key, written);
        this.changed.clear();
      }
    };
    for (const field of ['deleted', 'parentItemID']) {
      Object.defineProperty(item, field, {
        get() { return this.fields[field]; },
        set(value) { this.setField(field, value); }
      });
    }
    return item;
  }

  const loaded = new Map([...db.keys()].map((key) => [key, load(key)]));
  const reload = (item) => {
    const stored = db.get(item.key);
    item.fields = Object.fromEntries(Object.entries(stored).filter(([field]) => !STRUCTURE.has(field)));
    item.changed.clear();
  };
  return {
    db,
    item: (key) => loaded.get(key),
    itemByID: (id) => [...loaded.values()].find((item) => item.id === id) || null,
    async runTx(fn) {
      pending = new Map();
      try {
        const result = await fn();
        for (const [key, written] of pending) Object.assign(db.get(key), written);
        return result;
      } finally {
        pending = null;
      }
    },
    // Zotero's own recovery: reload the item from the database and clear its change flags.
    async discardUnsavedChanges(items) {
      for (const item of items) reload(item);
    }
  };
}

function plan(actions) {
  return {
    id: 'scan-rollback',
    scope: { kind: 'selection', libraryID: 1, itemCount: actions.length },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions: actions.map((action) => ({ category: 'metadata', risk: 'safe', label: action.id, itemRefs: [], ...action }))
  };
}

const ref = (key) => ({ key, libraryID: 1 });

function runtimeFor(library, extra = {}) {
  return {
    getItemByRef: (itemRef) => library.item(itemRef.key) || null,
    getItemByID: (id) => library.itemByID(id),
    moveRelations: async () => {},
    runTx: (fn) => library.runTx(fn),
    discardUnsavedChanges: (items) => library.discardUnsavedChanges(items),
    ...extra
  };
}

test('an item a failed change modified but never saved is put back as the database holds it', async () => {
  const library = zoteroLikeLibrary({ A: { DOI: '10.1/old' } });
  const summary = await applyRepairPlan({
    plan: plan([{
      id: 'fails-after-modifying-A',
      changes: [
        { kind: 'setFields', itemRef: ref('A'), fields: { DOI: '10.1/new' } },
        { kind: 'setFields', itemRef: ref('MISSING'), fields: { DOI: '10.1/x' } }
      ]
    }]),
    selectedActionIDs: ['fails-after-modifying-A'],
    runtime: runtimeFor(library)
  });

  assert.equal(summary.failed, 1);
  assert.equal(library.db.get('A').DOI, '10.1/old', 'the rollback kept the database as it was');
  assert.equal(library.item('A').getField('DOI'), '10.1/old', 'the loaded item matches the database again');
  assert.equal(library.item('A').hasChanged(), false, 'nothing is left for a later save to write');
});

test('a later change that saves the same item does not write the failed change with it', async () => {
  const library = zoteroLikeLibrary({ A: { DOI: '10.1/old', title: 'Old title' } });
  const summary = await applyRepairPlan({
    plan: plan([
      {
        id: 'fails-after-modifying-A',
        changes: [
          { kind: 'setFields', itemRef: ref('A'), fields: { DOI: '10.1/new' } },
          { kind: 'setFields', itemRef: ref('MISSING'), fields: { DOI: '10.1/x' } }
        ]
      },
      { id: 'retitles-A', changes: [{ kind: 'setFields', itemRef: ref('A'), fields: { title: 'New title' } }] }
    ]),
    selectedActionIDs: ['fails-after-modifying-A', 'retitles-A'],
    runtime: runtimeFor(library)
  });

  assert.deepEqual(summary.results.map((result) => result.status), ['failed', 'applied']);
  assert.equal(library.db.get('A').title, 'New title', 'the change that succeeded is written');
  assert.equal(library.db.get('A').DOI, '10.1/old', 'the change reported as failed is not');
});

// Without a way to put loaded items back, a later save could write the failed change, so nothing
// after the failure is attempted. What was not attempted is skipped, never failed: it did not fail.
test('a host that cannot put loaded items back stops the apply at the first failure', async () => {
  const library = zoteroLikeLibrary({ A: { DOI: '10.1/old', title: 'Old title' }, B: { title: 'B' } });
  const runtime = runtimeFor(library);
  delete runtime.discardUnsavedChanges;
  const summary = await applyRepairPlan({
    plan: plan([
      {
        id: 'fails-after-modifying-A',
        changes: [
          { kind: 'setFields', itemRef: ref('A'), fields: { DOI: '10.1/new' } },
          { kind: 'setFields', itemRef: ref('MISSING'), fields: { DOI: '10.1/x' } }
        ]
      },
      { id: 'retitles-A', changes: [{ kind: 'setFields', itemRef: ref('A'), fields: { title: 'New title' } }] },
      { id: 'retitles-B', changes: [{ kind: 'setFields', itemRef: ref('B'), fields: { title: 'New B' } }] }
    ]),
    selectedActionIDs: ['fails-after-modifying-A', 'retitles-A', 'retitles-B'],
    runtime
  });

  assert.deepEqual(summary.results.map((result) => result.status), ['failed', 'skipped', 'skipped']);
  assert.deepEqual([summary.applied, summary.skipped, summary.failed], [0, 2, 1]);
  for (const result of summary.results.slice(1)) {
    assert.match(result.reason, /apply stopped/);
    assert.match(result.reason, /could not be put back/);
  }
  assert.deepEqual(library.db.get('A'), { DOI: '10.1/old', title: 'Old title' }, 'nothing reached A after the failure');
  assert.equal(library.db.get('B').title, 'B', 'nothing after the failure was attempted');
});

test('a reload that throws stops the apply too, and says why', async () => {
  const library = zoteroLikeLibrary({ A: { DOI: '10.1/old' }, B: { title: 'B' } });
  const summary = await applyRepairPlan({
    plan: plan([
      {
        id: 'fails-after-modifying-A',
        changes: [
          { kind: 'setFields', itemRef: ref('A'), fields: { DOI: '10.1/new' } },
          { kind: 'setFields', itemRef: ref('MISSING'), fields: { DOI: '10.1/x' } }
        ]
      },
      { id: 'retitles-B', changes: [{ kind: 'setFields', itemRef: ref('B'), fields: { title: 'New B' } }] }
    ]),
    selectedActionIDs: ['fails-after-modifying-A', 'retitles-B'],
    runtime: runtimeFor(library, { discardUnsavedChanges: async () => { throw new Error('item 7 could not be reloaded'); } })
  });

  assert.deepEqual(summary.results.map((result) => result.status), ['failed', 'skipped']);
  assert.match(summary.results[1].reason, /apply stopped.*item 7 could not be reloaded/);
  assert.equal(library.db.get('B').title, 'B');
});

// A merge reaches the duplicate's children by id, not by ref, so they are fetched through
// getItemByID: the survivor and the moved note are saved before the duplicate's save throws.
test('a failed merge puts back every item it fetched, children reached by id included', async () => {
  const library = zoteroLikeLibrary({
    S: { id: 1, title: 'Survivor', DOI: '' },
    D: { id: 2, title: 'Duplicate', DOI: '10.1/dup', notes: [3] },
    N: { id: 3, parentItemID: 2 }
  }, { failingSaves: ['D'] });
  const summary = await applyRepairPlan({
    plan: plan([{
      id: 'merge-D-into-S',
      category: 'duplicates',
      changes: [{ kind: 'mergeDuplicateItems', plan: { survivor: ref('S'), mergeFrom: [ref('D')], updates: { DOI: '10.1/dup' } } }]
    }]),
    selectedActionIDs: ['merge-D-into-S'],
    runtime: runtimeFor(library, { applyMergePlans: (plans, runtime) => applyMergePlans(plans, runtime) })
  });

  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /database locked saving D/);
  for (const key of ['S', 'D', 'N']) {
    assert.equal(library.item(key).hasChanged(), false, `${key} has nothing left for a later save`);
  }
  assert.equal(library.item('S').getField('DOI'), '', 'the survivor no longer shows the merged DOI');
  assert.equal(library.item('N').parentItemID, 2, 'the note is back under its own parent');
  assert.equal(library.item('D').deleted, undefined, 'the duplicate is not shown as trashed');
});
