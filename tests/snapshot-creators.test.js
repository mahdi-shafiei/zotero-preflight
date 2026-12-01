const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');
const health = require('../plugin/core/health');
const { isMergeOffer } = require('./helpers/merge-offers');

// The scan reads snapshots, and a snapshot carried no creators, so three things the scan decides on
// authors were blind there while Reconcile Duplicates, which reads live items, saw them: the title
// route (a shared title groups only with a shared author), the registrar's author correction before
// a merge, and a patent's inventor. Two commands disagreed about one library.
//
// What a live item returns is Zotero 10.0.9's internal record (xpcom/data/item.js:1361,
// getCreators): firstName, lastName, fieldMode, creatorTypeID. A one-field name is fieldMode 1 with
// the name in lastName (xpcom/data/creators.js:229-232). The type is an id there; its name comes
// from Zotero.CreatorTypes.getName, as internalToJSON reads it (creators.js:264).

const TYPE_NAMES = Object.freeze({ 8: 'author', 9: 'inventor', 10: 'attorneyAgent' });

async function plugin() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.CreatorTypes = { getName: (id) => TYPE_NAMES[id] || false };
  return context;
}

function liveItem(key, { fields = {}, creators = [], itemType = 'journalArticle' } = {}) {
  return {
    key,
    id: key.charCodeAt(0) * 100 + key.charCodeAt(1),
    libraryID: 1,
    itemTypeID: 11,
    itemType,
    getField: (field) => fields[field] || '',
    // A copy per call, as Zotero's own getCreators makes.
    getCreators: () => creators.map((creator) => ({ ...creator })),
    getAttachments: () => []
  };
}

const person = (firstName, lastName, creatorTypeID = 8) => ({ firstName, lastName, fieldMode: 0, creatorTypeID });
const oneField = (name, creatorTypeID = 8) => ({ firstName: '', lastName: name, fieldMode: 1, creatorTypeID });

async function snapshotOf(context, item) {
  return context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map(), {});
}

// The snapshot is built in the bootstrap's own script realm, so its objects fail a strict deep
// comparison on their prototype alone. Compared by shape, copied into this realm.
const plainCreators = (creators) => Array.from(creators, (creator) => ({ ...creator }));

// ------------------------------------------------------------------ the snapshot

test('the snapshot carries the creators, each with its type named', async () => {
  const context = await plugin();
  const built = await snapshotOf(context, liveItem('AAAAAAAA', { creators: [person('Ada', 'Lovelace'), oneField('CERN')] }));
  assert.deepEqual(plainCreators(built.creators), [
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace', fieldMode: 0 },
    { creatorType: 'author', firstName: '', lastName: 'CERN', fieldMode: 1 }
  ]);
});

test('a record with no creators carries an empty list, which says they were read', async () => {
  const context = await plugin();
  const built = await snapshotOf(context, liveItem('AAAAAAAB'));
  assert.ok(Array.isArray(built.creators));
  assert.equal(built.creators.length, 0);
  assert.equal(health.mergeableFromItem(built).creatorsRead, true);
});

test('creators that cannot be read are left out, so nothing reads them as none', async () => {
  const context = await plugin();
  const item = liveItem('AAAAAAAC', { creators: [person('Ada', 'Lovelace')] });
  item.getCreators = () => { throw new Error("Item data not loaded and 'creators' not requested"); };
  const built = await snapshotOf(context, item);
  assert.equal(built.creators, undefined);
  assert.equal(health.mergeableFromItem(built).creatorsRead, false);
});

// The kept-record preferences Latest Modified and Most Detailed read these, as zoplicate reads them
// off a live item (dateModified; getUsedFields, Zotero item.js:321-326 at 10.0.9).
test('the snapshot carries when the record was modified and how many fields it uses', async () => {
  const context = await plugin();
  const item = Object.assign(liveItem('AAAAAAAD', { fields: { title: 'A title' } }), {
    dateModified: '2026-11-30 20:35:06', getUsedFields: () => [1, 2, 4, 7, 9]
  });
  const built = await snapshotOf(context, item);
  assert.equal(built.dateModified, '2026-11-30 20:35:06');
  assert.equal(built.usedFieldCount, 5);
  const unreadable = Object.assign(liveItem('AAAAAAAE'), { getUsedFields: () => { throw new Error("Item data not loaded and 'itemData' not requested"); } });
  assert.equal((await snapshotOf(context, unreadable)).usedFieldCount, 0, 'unread counts as no fields, never as the most detailed');
});

// ------------------------------------------------------------------ what the scan now decides

const SHARED_TITLE = 'A Title Two Records Share Without Any Identifier';

test('two records with one title and one author, and no identifier, group in the scan', async () => {
  const context = await plugin();
  const fields = { title: SHARED_TITLE, date: '2024' };
  const pair = [
    await snapshotOf(context, liveItem('TITLEAAA', { fields: { ...fields, volume: '3' }, creators: [person('Ada', 'Lovelace')] })),
    await snapshotOf(context, liveItem('TITLEBBB', { fields: { ...fields, url: 'https://example.org/t' }, creators: [person('Ada', 'Lovelace')] }))
  ];
  const groups = health.findDuplicateCandidateGroups(pair);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['TITLEAAA', 'TITLEBBB']);
});

test('CONTROL: the same title under different authors does not group', async () => {
  const context = await plugin();
  const fields = { title: SHARED_TITLE, date: '2024' };
  const pair = [
    await snapshotOf(context, liveItem('TITLECCC', { fields, creators: [person('Ada', 'Lovelace')] })),
    await snapshotOf(context, liveItem('TITLEDDD', { fields, creators: [person('Charles', 'Babbage')] }))
  ];
  assert.equal(health.findDuplicateCandidateGroups(pair).length, 0);
});

test('a patent whose creators name an inventor is not reported missing one', async () => {
  const context = await plugin();
  const withInventor = await snapshotOf(context, liveItem('PATENTAA', { itemType: 'patent', creators: [person('Ada', 'Lovelace', 9)] }));
  assert.ok(!health.missingPatentFields(withInventor).includes('inventor'));
  const withAttorney = await snapshotOf(context, liveItem('PATENTBB', { itemType: 'patent', creators: [person('Ada', 'Lovelace', 10)] }));
  assert.ok(health.missingPatentFields(withAttorney).includes('inventor'), 'only an inventor counts');
});

test('a patent whose creators could not be read is not reported missing an inventor', async () => {
  const context = await plugin();
  const item = liveItem('PATENTCC', { itemType: 'patent', creators: [person('Ada', 'Lovelace', 9)] });
  item.getCreators = () => { throw new Error("Item data not loaded and 'creators' not requested"); };
  const unread = await snapshotOf(context, item);
  assert.ok(!health.missingPatentFields(unread).includes('inventor'), 'unread is not none');
  assert.ok(health.missingPatentFields(unread).includes('patentNumber'), 'the fields that were read are still reported');
});

// A live item's getCreators() names no type, only its id (item.js:1361), and core cannot name it:
// that is the host's Zotero.CreatorTypes. So on a live item the inventor is unknown, not missing.
test('a live patent, whose creators carry only a type id, is not reported missing an inventor', () => {
  const live = liveItem('PATENTDD', { itemType: 'patent', creators: [person('Ada', 'Lovelace', 9)] });
  assert.ok(!health.missingPatentFields(live).includes('inventor'));
});

const DOI = '10.1038/s41586-021-03819-2';
const TITLE = 'Highly accurate protein structure prediction with AlphaFold';
const REGISTERED = Object.freeze({
  source: 'Crossref', type: 'journal-article', DOI, title: TITLE, date: '2021-07-15',
  publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589',
  creators: [
    { creatorType: 'author', firstName: 'John', lastName: 'Jumper' },
    { creatorType: 'author', firstName: 'Richard', lastName: 'Evans' },
    { creatorType: 'author', firstName: 'Alexander', lastName: 'Pritzel' }
  ]
});

test('the scan corrects a garbled author list on the kept record from the registrar', async () => {
  const context = await plugin();
  const journal = { title: TITLE, DOI, date: '2021', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589' };
  // The garbled shape a PDF import leaves, as Zotero stores it: the first surname alone, then each
  // surname with the NEXT person's initial, then a trailing initial.
  const garbled = [oneField('Jumper'), person('R.', 'Evans'), person('A.', 'Pritzel'), oneField('J.')];
  // Kept under Earliest Added, added first: this is about the correction reaching the kept record,
  // and the default would keep the confirmed twin instead (tests/kept-record.test.js).
  const added = (item, dateAdded) => Object.assign(item, { dateAdded });
  const items = [
    await snapshotOf(context, added(liveItem('KEPTREC1', { fields: { ...journal, url: `https://www.nature.com/articles/${DOI}` }, creators: garbled }), '2024-05-01 10:00:00')),
    await snapshotOf(context, added(liveItem('OTHERREC', { fields: { title: TITLE, DOI, date: '2021' }, creators: REGISTERED.creators.map((c) => person(c.firstName, c.lastName)) }), '2024-06-01 10:00:00'))
  ];
  const resolveRegistryRecords = async () => ({ records: new Map([[DOI, REGISTERED]]), unchecked: new Set() });
  const options = { resolveRegistryRecords, keptRecord: 'earliestAdded' };
  const plan = await health.createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options });
  const action = plan.actions.find(isMergeOffer);
  assert.ok(action, 'the pair is offered as a merge');
  const setCreators = action.changes.find((change) => change.kind === 'setCreators');
  assert.ok(setCreators, 'the kept record\'s authors are corrected before the merge');
  assert.equal(setCreators.itemRef.key, 'KEPTREC1');
  assert.deepEqual(setCreators.creators, REGISTERED.creators);
});

// A merge compares dates as Zotero stores them: the SQL part of the stored multipart date, read
// unformatted (getField(field, true), xpcom/data/item.js:300-305) through Zotero's own
// Zotero.Date.multipartToSQL (zotero/utilities 1dd38e27, date.js:690-700), "00" where unknown.
test('the snapshot carries the date as Zotero stores it, and nothing when it cannot be read', async () => {
  const context = await plugin();
  context.Zotero.Date = { ...context.Zotero.Date, multipartToSQL: (multi) => (multi ? `${multi}`.slice(0, 10) : '') };
  const stored = { date: '2026-05-00 May 2026' };
  const item = Object.assign(liveItem('AAAAAAAF', { fields: { date: 'May 2026' } }), {
    getField: (field, unformatted) => (unformatted ? stored[field] : ({ date: 'May 2026' })[field]) || ''
  });
  assert.equal((await snapshotOf(context, item)).dateSQL, '2026-05-00');
  const unreadable = Object.assign(liveItem('AAAAAAAG'), { getField: () => { throw new Error("Item data not loaded and 'itemData' not requested"); } });
  assert.equal((await snapshotOf(context, unreadable)).dateSQL, '');
});

// A merge keeps what a reference cites for the record's type (core/cited-fields.js), so the scan
// snapshot carries those fields beyond the merge's own, read under the type's own names.
test('the snapshot carries the cited fields of its type beyond the merge\'s own', async () => {
  const context = await plugin();
  const fields = { title: 'Folding in cells', university: 'MIT', thesisType: 'PhD thesis', place: 'Cambridge, MA' };
  const built = await snapshotOf(context, liveItem('AAAAAAAH', { fields, itemType: 'thesis' }));
  // Built in bootstrap's own realm, so compared by shape (a plain copy), not by prototype.
  assert.deepEqual(JSON.parse(JSON.stringify(built.citedFields)), { thesisType: 'PhD thesis', university: 'MIT', place: 'Cambridge, MA', accessDate: '', archive: '', archiveLocation: '' });
});
