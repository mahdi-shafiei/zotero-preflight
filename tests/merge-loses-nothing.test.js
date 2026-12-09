const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');
const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
const { isMergeOffer, isMergeView } = require('./helpers/merge-offers');

// A record merge kept the survivor's fields and moved the duplicate's attachments and notes, and
// dropped everything else the duplicate held. Measured 2026-11-30 over the 269 merge offers on a
// collection holding every record Zotero flags as a duplicate: the record sent to the Trash held
// tags the kept one lacked in 120, collections in 4 and relations in 9, and a native citation key
// in 2. Zotero's own merge keeps all of it (chrome/content/zotero/mergeItems.mjs, 10.0.9): it
// copies collections (:46) and tags (:48-64), moves relations and adds the merge-tracking relation
// (:433-477), rewrites item keys in the notes it moves (:35) and keeps the earliest date added
// (:73). A merge now does the same, and the preview says so before anything is written.

const DOI = '10.1038/s41586-021-03819-2';
const TITLE = 'Highly accurate protein structure prediction with AlphaFold';

function snapshot(key, fields) {
  return {
    key, id: key.charCodeAt(0) * 100 + key.charCodeAt(1), libraryID: 1, itemType: 'journalArticle', deleted: false,
    title: TITLE, url: '', DOI, date: '2021', publicationTitle: '', venueField: 'publicationTitle', abstractNote: '',
    extra: '', citationKey: '', tags: [], collections: [], attachments: [], arxivId: '',
    dateAdded: '2024-05-01 10:00:00', ...fields
  };
}

// The kept record is the fuller one; the record sent to the Trash is the older, filed and tagged one.
const KEPT = snapshot('KEPTREC1', {
  publicationTitle: 'Nature', volume: '596', pages: '583-589', url: 'https://www.nature.com/articles/s41586-021-03819-2',
  tags: [{ tag: 'protein structure', type: 0 }, { tag: 'auto-from-feed', type: 1 }],
  collections: [11]
});
const TRASHED = snapshot('TRSHREC1', {
  dateAdded: '2021-07-16 08:30:00',
  citationKey: 'jumper2021highly',
  tags: [{ tag: 'protein structure', type: 1 }, { tag: 'to read', type: 0 }, { tag: 'auto-from-feed', type: 0 }],
  collections: [11, 42, 57]
});

const scan = (items, options = {}) => createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options });
async function mergeChange(items, options = {}) {
  const plan = await scan(items, options);
  const action = plan.actions.find(isMergeOffer);
  assert.ok(action, 'the pair is offered as a merge');
  return { plan, action, change: action.changes.find((candidate) => candidate.kind === 'mergeDuplicateItems') };
}

// ------------------------------------------------------------------ the plan

test('the plan keeps the fuller record and carries what only the trashed one holds', async () => {
  const { change } = await mergeChange([KEPT, TRASHED]);
  assert.equal(change.survivor.key, 'KEPTREC1');
  const { carry } = change.plan;
  // Zotero's rule (mergeItems.mjs:48-64): a tag the kept record lacks is added with the trashed
  // record's type; an automatic tag on the kept record yields to a manual one; a manual tag on the
  // kept record is left as it is.
  assert.deepEqual(carry.tags, [{ tag: 'to read', type: 0 }, { tag: 'auto-from-feed', type: 0 }]);
  assert.deepEqual(carry.collections, [42, 57]);
  assert.equal(carry.dateAdded, '2021-07-16 08:30:00');
  assert.deepEqual(carry.droppedCitationKeys, []);
});

test('a citation key only the trashed record holds is carried onto the kept one', async () => {
  const { change } = await mergeChange([KEPT, TRASHED]);
  assert.equal(change.updates.citationKey, 'jumper2021highly');
});

test('a second, different citation key is named as dropped, never lost silently', async () => {
  const { change } = await mergeChange([{ ...KEPT, citationKey: 'alphafold2021' }, TRASHED]);
  assert.equal(change.updates.citationKey, undefined);
  assert.deepEqual(change.plan.carry.droppedCitationKeys, ['jumper2021highly']);
});

// The kept record must be the older one here, so that no earlier date added is carried onto it;
// the default keeps the more recently added, so this asks for Earliest Added.
test('nothing is carried when the kept record already holds it all', async () => {
  const { change } = await mergeChange([{ ...KEPT, dateAdded: '2020-01-01 00:00:00' }, { ...TRASHED, tags: [], collections: [11], citationKey: '' }], { keptRecord: 'earliestAdded' });
  assert.equal(change.survivor.key, 'KEPTREC1');
  assert.deepEqual(change.plan.carry, { tags: [], collections: [], dateAdded: '', droppedCitationKeys: [], droppedValues: [] });
});

test('carrying more does not make a declined merge a new question', async () => {
  // The declined-store fingerprint skips the nested plan (core/declined.js FINGERPRINT_SKIP_KEYS),
  // which is where the carry lives, so a merge a user declined before this stays declined.
  const { action } = await mergeChange([KEPT, TRASHED]);
  const { declinedKey } = require('../plugin/core/declined');
  const { action: bare } = await mergeChange([KEPT, { ...TRASHED, tags: [], collections: [], dateAdded: KEPT.dateAdded }]);
  assert.equal(declinedKey(action), declinedKey(bare));
});

// ------------------------------------------------------------------ the preview

test('the preview says what the merge carries onto the kept record', async () => {
  const { plan } = await mergeChange([KEPT, TRASHED]);
  const view = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions)
    .find(isMergeView);
  assert.match(view.changeSummary, /add tags: "to read", "auto-from-feed"/, view.changeSummary);
  assert.match(view.changeSummary, /file it in 2 more collections/, view.changeSummary);
  assert.match(view.changeSummary, /keep the earliest date added, 2021-07-16/, view.changeSummary);
  assert.match(view.changeSummary, /links and citations to the trashed record lead to the kept one/, view.changeSummary);
});

test('the preview names a citation key the merge drops', async () => {
  const { plan } = await mergeChange([{ ...KEPT, citationKey: 'alphafold2021' }, TRASHED]);
  const view = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions)
    .find(isMergeView);
  assert.match(view.changeSummary, /drop citation key "jumper2021highly"/, view.changeSummary);
});

// ------------------------------------------------------------------ the apply

function liveItem(key, { id, dateAdded = '2024-05-01 10:00:00', tags = [], notes = [], attachments = [] } = {}) {
  return {
    id, key, libraryID: 1, deleted: false, dateAdded, collections: [], tags: tags.map((tag) => ({ ...tag })), fields: {},
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getAttachments(includeTrashed) { return includeTrashed ? attachments : attachments.filter((childID) => !TRASHED_CHILDREN.has(childID)); },
    getNotes(includeTrashed) { return includeTrashed ? notes : notes.filter((childID) => !TRASHED_CHILDREN.has(childID)); },
    getTags() { return this.tags; },
    addTag(tag, type) {
      const existing = this.tags.find((entry) => entry.tag === tag);
      if (existing) existing.type = type; else this.tags.push({ tag, type });
      return true;
    },
    addToCollection(collectionID) { if (!this.collections.includes(collectionID)) this.collections.push(collectionID); },
    setField(field, value) { if (field === 'dateAdded') this.dateAdded = value; else this.fields[field] = value; },
    async save() { this.saved = (this.saved || 0) + 1; }
  };
}
const TRASHED_CHILDREN = new Set([302]);

function applyFixture() {
  const survivor = liveItem('KEPTREC1', { id: 1, tags: [{ tag: 'protein structure', type: 0 }, { tag: 'auto-from-feed', type: 1 }] });
  const duplicate = liveItem('TRSHREC1', { id: 2, dateAdded: '2021-07-16 08:30:00', notes: [301, 302] });
  const children = new Map([301, 302].map((id) => [id, { id, key: `NOTE${id}`, parentItemID: 2, isNote: () => true, async save() {} }]));
  const calls = [];
  const runtime = {
    runTx: async (fn) => fn(),
    getItemByRef: (ref) => ({ KEPTREC1: survivor, TRSHREC1: duplicate })[ref.key],
    getItemByID: async (id) => children.get(id),
    moveRelations: async (from, to) => { calls.push(['moveRelations', from.key, to.key, to.saved || 0]); },
    replaceNoteItemKey: (note, fromKey, toKey) => { calls.push(['replaceNoteItemKey', note.key, fromKey, toKey]); }
  };
  const plan = {
    survivor: { key: 'KEPTREC1', libraryID: 1 },
    mergeFrom: [{ key: 'TRSHREC1', libraryID: 1 }],
    updates: { citationKey: 'jumper2021highly' },
    carry: { tags: [{ tag: 'to read', type: 0 }, { tag: 'auto-from-feed', type: 0 }], collections: [42, 57], dateAdded: '2021-07-16 08:30:00', droppedCitationKeys: [] }
  };
  return { survivor, duplicate, children, calls, runtime, plan };
}

test('the apply writes the carried tags, collections and date added onto the kept record', async () => {
  const { survivor, runtime, plan } = applyFixture();
  await applyMergePlans([plan], runtime);
  assert.deepEqual(survivor.tags, [{ tag: 'protein structure', type: 0 }, { tag: 'auto-from-feed', type: 0 }, { tag: 'to read', type: 0 }]);
  assert.deepEqual(survivor.collections, [42, 57]);
  assert.equal(survivor.dateAdded, '2021-07-16 08:30:00');
  assert.equal(survivor.fields.citationKey, 'jumper2021highly');
});

test('a tag the user made manual on the kept record since the preview is left manual', async () => {
  const { survivor, runtime, plan } = applyFixture();
  survivor.tags.find((entry) => entry.tag === 'auto-from-feed').type = 0;
  await applyMergePlans([{ ...plan, carry: { ...plan.carry, tags: [{ tag: 'auto-from-feed', type: 1 }] } }], runtime);
  assert.equal(survivor.tags.find((entry) => entry.tag === 'auto-from-feed').type, 0);
});

test('relations move before the kept record is saved, so they are written with it', async () => {
  const { calls, runtime, plan } = applyFixture();
  await applyMergePlans([plan], runtime);
  assert.deepEqual(calls.find((call) => call[0] === 'moveRelations'), ['moveRelations', 'TRSHREC1', 'KEPTREC1', 0]);
});

test('every note moves, a trashed one too, and its links to the trashed record are rewritten', async () => {
  const { children, calls, runtime, plan } = applyFixture();
  await applyMergePlans([plan], runtime);
  assert.deepEqual([...children.values()].map((note) => note.parentItemID), [1, 1]);
  assert.deepEqual(calls.filter((call) => call[0] === 'replaceNoteItemKey'), [
    ['replaceNoteItemKey', 'NOTE301', 'TRSHREC1', 'KEPTREC1'],
    ['replaceNoteItemKey', 'NOTE302', 'TRSHREC1', 'KEPTREC1']
  ]);
});

test('a runtime that cannot move relations fails the merge rather than dropping them', async () => {
  const { runtime, plan } = applyFixture();
  delete runtime.moveRelations;
  await assert.rejects(applyMergePlans([plan], runtime), /requires moveRelations/);
});

test('a runtime that cannot rewrite note links fails a merge that moves a note', async () => {
  const { runtime, plan } = applyFixture();
  delete runtime.replaceNoteItemKey;
  await assert.rejects(applyMergePlans([plan], runtime), /requires replaceNoteItemKey/);
});

// What a merge would discard -- a value the trashed record holds differently -- goes into one note
// on the kept record (core/duplicates.js droppedValues). Zotero's Undo records only changes to
// objects that existed before (undoHistory.js:26-43, 10.0.10), so a note the merge simply created
// survived Undo (measured in Zotero 10.0.6). The merge therefore saves the note once and records
// its creation the way Zotero's own Items.trash records a trashing (items.js:1069-1086): one
// undo change, `deleted` from true to false, which Undo reverses by putting the note in the Trash.
const DROPPED = Object.freeze([{ field: 'url', value: 'https://example.org/article.pdf', from: { key: 'TRSHREC1', libraryID: 1 } }]);

// A note that records each save, and a runtime that records what it was asked to stage for Undo,
// both with whether the merge's transaction was open.
function noteFixture() {
  const fixture = applyFixture();
  let open = false;
  const events = [];
  const note = {
    key: 'MERGNOTE',
    libraryID: 1,
    deleted: false,
    async save(options) { events.push({ what: 'save', deleted: this.deleted, queue: options?.notifierQueue?.id ?? null, inTransaction: open }); }
  };
  fixture.runtime.runTx = async (fn) => { open = true; try { return await fn(); } finally { open = false; } };
  fixture.built = [];
  fixture.runtime.buildMergeNote = (item, values, from) => { fixture.built.push({ survivor: item.key, values, from: from.map((d) => d.key) }); return note; };
  fixture.runtime.stageUndoOfCreation = (item) => events.push({ what: 'stage', key: item.key, inTransaction: open });
  fixture.dropping = { ...fixture.plan, carry: { ...fixture.plan.carry, droppedValues: DROPPED } };
  return { ...fixture, note, events };
}

test('the values a merge would drop are saved in one note on the kept record, inside its transaction', async () => {
  const { survivor, runtime, built, events, dropping } = noteFixture();
  const result = await applyMergePlans([dropping], runtime);
  assert.deepEqual(built, [{ survivor: survivor.key, values: DROPPED, from: ['TRSHREC1'] }]);
  const saves = events.filter((event) => event.what === 'save');
  assert.equal(saves.length, 1, 'one save: the note is never put in the Trash by the merge');
  assert.deepEqual(saves.map(({ deleted, inTransaction }) => [deleted, inTransaction]), [[false, true]]);
  assert.equal(result.savedItemKeys.filter((key) => key === '1:MERGNOTE').length, 1, 'counted once in the undo label');
});

test('the note\'s creation is staged for Undo after its save, inside the merge\'s transaction', async () => {
  // A new note has no id until it is saved, and the undo change names it by id.
  const { runtime, events, dropping } = noteFixture();
  await applyMergePlans([dropping], runtime);
  assert.deepEqual(events.map(({ what, inTransaction }) => [what, inTransaction]), [['save', true], ['stage', true]]);
  assert.equal(events[1].key, 'MERGNOTE');
});

test('the note is saved on the change\'s own notice queue, with the rest of the merge', async () => {
  const { runtime, events, dropping } = noteFixture();
  runtime.noticeSaveOptions = { notifierQueue: { id: 'change' } };
  await applyMergePlans([dropping], runtime);
  assert.deepEqual(events.filter((event) => event.what === 'save').map((save) => save.queue), ['change']);
});

test('a runtime that cannot stage the note\'s creation refuses a merge that would drop values, before writing anything', async () => {
  // Without it the note would survive Undo of the merge, which is the defect this fixes.
  const { survivor, runtime, dropping } = noteFixture();
  delete runtime.stageUndoOfCreation;
  await assert.rejects(applyMergePlans([dropping], runtime), /requires stageUndoOfCreation/);
  assert.equal(survivor.saved, undefined);
});

test('CONTROL: a merge that drops nothing needs no way to stage a creation', async () => {
  const { runtime, plan } = applyFixture();
  await applyMergePlans([plan], runtime);
});

test('a runtime that cannot build the note refuses a merge that would drop values, before writing anything', async () => {
  const { survivor, runtime, plan } = applyFixture();
  await assert.rejects(applyMergePlans([{ ...plan, carry: { ...plan.carry, droppedValues: DROPPED } }], runtime), /requires buildMergeNote/);
  assert.equal(survivor.saved, undefined);
});

test('CONTROL: no note is built when the merge drops nothing', async () => {
  const { runtime, plan } = applyFixture();
  let called = false;
  runtime.buildMergeNote = () => { called = true; };
  await applyMergePlans([{ ...plan, carry: { ...plan.carry, droppedValues: [] } }], runtime);
  assert.equal(called, false);
});

// Reconcile Duplicates' text preview is what a host that cannot open the dialog shows before it
// writes, so it says what the merge carries too, in the same words.
test('the text preview says what the merge carries as well', async () => {
  const { change } = await mergeChange([KEPT, TRASHED]);
  const { previewMergePlans } = require('../plugin/modules/duplicates');
  const text = previewMergePlans([change.plan]);
  assert.match(text, /Also: add tags: "to read", "auto-from-feed"; file it in 2 more collections; keep the earliest date added, 2021-07-16; links and citations to the trashed record lead to the kept one/, text);
});

// A merge fills a blank cited field of the kept record's type (core/cited-fields.js), so the
// applier admits those fields too -- for that type only, and nothing beyond them.
test('the applier admits a cited field of the kept record\'s type, and refuses it for another type', () => {
  const { assertSafeUpdateFields } = require('../plugin/modules/duplicates-runtime');
  assert.doesNotThrow(() => assertSafeUpdateFields({ university: 'MIT' }, 'thesis'));
  assert.throws(() => assertSafeUpdateFields({ university: 'MIT' }, 'journalArticle'), /unsafe merge field: university/);
  assert.throws(() => assertSafeUpdateFields({ language: 'en' }, 'thesis'), /unsafe merge field: language/);
});

test('a merge writes a cited field onto a kept record of that type', async () => {
  const { survivor, runtime, plan } = applyFixture();
  survivor.itemType = 'thesis';
  await applyMergePlans([{ ...plan, updates: { university: 'MIT' } }], runtime);
  assert.equal(survivor.fields.university, 'MIT');
});
