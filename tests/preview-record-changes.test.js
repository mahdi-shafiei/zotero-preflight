const test = require('node:test');
const assert = require('node:assert/strict');

const { previewRecordChanges, applyRepairPlan } = require('../plugin/modules/health-runtime');
const { writeSurvivorFields } = require('../plugin/modules/duplicates-runtime');

// The name a record's file would get after a change is built from the record AS THE CHANGE LEAVES
// IT. That state comes from the applier's own per-change functions run on an unsaved copy, never
// from a second reading of the plan: two interpreters of one plan can disagree, and then the
// preview would list a name the apply never builds.

function fakeItem(key, fields = {}) {
  return {
    key,
    libraryID: 1,
    itemTypeID: 1,
    fields: { ...fields },
    creators: [],
    tags: [],
    collections: [],
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] ?? ''; },
    setType(typeID) { this.itemTypeID = typeID; },
    setCreators(creators) { this.creators = creators; },
    getTags() { return this.tags; },
    addTag(tag, type) { this.tags.push({ tag, type }); },
    addToCollection(id) { this.collections.push(id); },
    async save() {}
  };
}

const ref = (key) => ({ libraryID: 1, key });
const hostRuntime = {
  resolveField: (_item, field) => field,
  resolveItemTypeID: (type) => (type === 'journalArticle' ? 22 : 0)
};

const ACTION = {
  id: 'fix',
  category: 'metadata',
  risk: 'safe',
  label: 'fix',
  itemRefs: [ref('A')],
  changes: [
    { kind: 'setItemType', itemRef: ref('A'), toType: 'journalArticle' },
    { kind: 'setFields', itemRef: ref('A'), fields: { title: 'Corrected', date: '2026' } },
    { kind: 'setCreators', itemRef: ref('A'), creators: [{ lastName: 'Lovelace' }] },
    { kind: 'removeExtraLines', itemRef: ref('A'), lines: ['tex.note: x'] },
    { kind: 'setFields', itemRef: ref('B'), fields: { title: 'Another record' } },
    { kind: 'addTags', itemRef: ref('A'), tags: ['kept'] }
  ]
};

test('the record\'s own field, type, creator and Extra changes are written onto the copy, and nothing else', () => {
  const copy = fakeItem('A', { title: 'Old', extra: 'tex.note: x\nkeep: y' });
  previewRecordChanges(ACTION, ref('A'), copy, hostRuntime);
  assert.equal(copy.itemTypeID, 22);
  assert.equal(copy.fields.title, 'Corrected');
  assert.equal(copy.fields.date, '2026');
  assert.deepEqual(copy.creators, [{ lastName: 'Lovelace' }]);
  assert.equal(copy.fields.extra, 'keep: y');
  assert.deepEqual(copy.tags, [], 'tags do not name a file, and the copy is never saved');
});

test('a change to another record is not written onto this record\'s copy', () => {
  const copy = fakeItem('B', { title: 'Other' });
  previewRecordChanges(ACTION, ref('B'), copy, hostRuntime);
  assert.equal(copy.fields.title, 'Another record');
  assert.equal(copy.itemTypeID, 1, 'the type change was for A');
});

test('a merge writes its updates and carry onto the kept record\'s copy through the merge\'s own writer', () => {
  const plan = { survivor: ref('KEPT'), mergeFrom: [ref('GONE')], updates: { date: '2025' }, carry: { tags: [{ tag: 't', type: 0 }], collections: [7], dateAdded: '2020-01-01 00:00:00' } };
  const action = { ...ACTION, changes: [{ kind: 'mergeDuplicateItems', survivor: plan.survivor, mergeFrom: plan.mergeFrom, updates: plan.updates, plan }] };
  const copy = fakeItem('KEPT', { title: 'Paper' });
  previewRecordChanges(action, ref('KEPT'), copy, { ...hostRuntime, writeSurvivorFields });
  assert.equal(copy.fields.date, '2025');
  assert.equal(copy.fields.dateAdded, '2020-01-01 00:00:00');
  assert.deepEqual(copy.tags, [{ tag: 't', type: 0 }]);
  assert.deepEqual(copy.collections, [7]);
  const other = fakeItem('GONE');
  previewRecordChanges(action, ref('GONE'), other, { ...hostRuntime, writeSurvivorFields });
  assert.deepEqual(other.fields, {}, 'the trashed record is not the merge\'s target');
});

test('CONTROL: the apply writes exactly what the preview wrote', async () => {
  const previewed = fakeItem('A', { title: 'Old', extra: 'tex.note: x\nkeep: y' });
  previewRecordChanges(ACTION, ref('A'), previewed, hostRuntime);
  const applied = fakeItem('A', { title: 'Old', extra: 'tex.note: x\nkeep: y' });
  const other = fakeItem('B', { title: 'Other' });
  const items = new Map([['A', applied], ['B', other]]);
  const summary = await applyRepairPlan({
    plan: { id: 'p', scope: { kind: 'selection' }, issues: [], actions: [ACTION] },
    selectedActionIDs: ['fix'],
    runtime: { ...hostRuntime, getItemByRef: (r) => items.get(r.key), discardUnsavedChanges: async () => {} }
  });
  assert.equal(summary.failed, 0, JSON.stringify(summary.results));
  assert.deepEqual({ type: applied.itemTypeID, fields: applied.fields, creators: applied.creators },
    { type: previewed.itemTypeID, fields: previewed.fields, creators: previewed.creators });
});
