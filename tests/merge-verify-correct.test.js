const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// A merge corrects first, where the DOI's registrar holds a record of the paper, and merges second.
// Measured 2026-11-30 against the registrars, over the 153 DOIs held by a collection's merge offers:
// every DOI resolved; 106 of the records held a PDF import's garbled author list (a single-field
// first creator, then every initial shifted by one) that the registrar's record lists correctly; 6
// held an earlier version's title under a DOI that spans versions, which is not an error. The
// cases below are replicas of those, with public metadata.

const DOI = '10.1038/s41586-021-03819-2';
const TITLE = 'Highly accurate protein structure prediction with AlphaFold';
const CLEAN_AUTHORS = [
  { creatorType: 'author', firstName: 'John', lastName: 'Jumper' },
  { creatorType: 'author', firstName: 'Richard', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'Alexander', lastName: 'Pritzel' }
];
// The garbled shape a PDF import leaves: the first surname alone, then each surname with the NEXT
// person's initial, then a trailing initial.
const GARBLED_AUTHORS = [
  { creatorType: 'author', name: 'Jumper' },
  { creatorType: 'author', firstName: 'R.', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'A.', lastName: 'Pritzel' },
  { creatorType: 'author', name: 'J.' }
];

const REGISTERED = Object.freeze({
  source: 'Crossref', type: 'journal-article', DOI, title: TITLE, creators: CLEAN_AUTHORS,
  date: '2021-07-15', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589'
});

function snapshot(key, fields) {
  return {
    key, id: key.charCodeAt(0) * 100 + key.charCodeAt(1), libraryID: 1, itemType: 'journalArticle', deleted: false,
    title: TITLE, url: '', DOI, date: '2021', publicationTitle: '', venueField: 'publicationTitle', abstractNote: '',
    extra: '', citationKey: '', tags: [], collections: [], attachments: [], arxivId: '', creators: CLEAN_AUTHORS,
    dateAdded: '2024-05-01 10:00:00', ...fields
  };
}

// The kept record is the fuller one and already holds the journal fields, so a case changes only
// what it names; each case varies what it holds. These cases are about what the registrar corrects
// on the record kept, not which record is kept, so they run under Earliest Added with the kept
// record added first: under the default a confirmed twin would be kept instead of a garbled record
// (tests/kept-record.test.js holds that rule).
const kept = (fields = {}) => snapshot('KEPTREC1', {
  url: `https://www.nature.com/articles/${DOI}`, publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589', ...fields
});
const other = (fields = {}) => snapshot('OTHERREC', { dateAdded: '2024-06-01 10:00:00', ...fields });
const KEEP_THE_FIRST_ADDED = 'earliestAdded';

function resolver(records = [REGISTERED], { unchecked = [] } = {}) {
  const asked = [];
  const resolve = async (dois) => {
    asked.push([...dois]);
    return { records: new Map(records.map((record) => [record.DOI, record])), unchecked: new Set(unchecked) };
  };
  return { asked, resolve };
}

async function scanWith(items, resolveRegistryRecords) {
  const options = { resolveRegistryRecords, keptRecord: KEEP_THE_FIRST_ADDED };
  const plan = await createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options });
  const action = plan.actions.find((candidate) => candidate.label === 'Merge duplicate records');
  assert.ok(action, 'the pair is offered as a merge');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(action.id));
  return { plan, action, issue, kinds: action.changes.map((change) => change.kind) };
}

const changeOf = (action, kind) => action.changes.find((change) => change.kind === kind);

// ------------------------------------------------------------------ what is corrected

test('a garbled author list on the kept record is corrected from the registrar before the merge', async () => {
  const { action, kinds } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver().resolve);
  assert.deepEqual(kinds, ['setCreators', 'mergeDuplicateItems']);
  const creators = changeOf(action, 'setCreators');
  assert.equal(creators.itemRef.key, 'KEPTREC1');
  assert.deepEqual(creators.creators, CLEAN_AUTHORS);
  assert.equal(creators.source, 'Crossref');
});

test('a garbled list whose surnames the registrar does not share is left alone', async () => {
  const stranger = { ...REGISTERED, creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'author', firstName: 'Alan', lastName: 'Turing' }] };
  const { kinds } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver([stranger]).resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
});

test('a clean author list the registrar agrees with is not rewritten', async () => {
  const { kinds } = await scanWith([kept(), other()], resolver().resolve);
  assert.ok(!kinds.includes('setCreators'));
});

test('a truncated title is completed from the registrar, and a blank venue filled', async () => {
  const { action } = await scanWith([kept({ title: 'Highly accurate protein structure prediction', publicationTitle: '', issue: '' }), other({ title: 'Highly accurate protein structure prediction' })], resolver().resolve);
  const replaced = action.changes.find((change) => change.kind === 'setFields' && change.overwrite);
  const filled = action.changes.find((change) => change.kind === 'setFields' && !change.overwrite);
  assert.deepEqual(replaced.fields, { title: TITLE });
  assert.equal(filled.fields.publicationTitle, 'Nature');
  assert.equal(filled.fields.issue, '7873');
});

test('a venue still reading "arXiv" is replaced by the journal\'s name', async () => {
  const { action } = await scanWith([kept({ publicationTitle: 'arXiv preprint arXiv:2101.00001' }), other()], resolver().resolve);
  const replaced = action.changes.find((change) => change.kind === 'setFields' && change.overwrite);
  assert.equal(replaced.fields.publicationTitle, 'Nature');
});

test('a correction wins over what the merge would carry from the trashed record', async () => {
  const { action } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other({ publicationTitle: 'Nat.' })], resolver().resolve);
  assert.equal(changeOf(action, 'mergeDuplicateItems').updates.publicationTitle, undefined);
});

test('journal fields are not written onto a record that is not a journal article', async () => {
  const preprint = { ...REGISTERED, type: 'posted-content', publicationTitle: '' };
  const { action } = await scanWith([kept({ itemType: 'preprint', venueField: '', volume: '' }), other({ itemType: 'preprint', venueField: '' })], resolver([{ ...preprint, publicationTitle: 'Nature' }]).resolve);
  const writes = action.changes.filter((change) => change.kind === 'setFields').flatMap((change) => Object.keys(change.fields));
  assert.ok(!writes.includes('publicationTitle') && !writes.includes('volume'), JSON.stringify(writes));
});

// ------------------------------------------------------------------ what is not

test('a later version\'s title under a DOI that spans versions corrects nothing', async () => {
  // A title that merely extends the held one is a completion (the truncation case above); a
  // retitled version is not, and is left alone.
  const retitled = { ...REGISTERED, title: 'Structure prediction across the proteome reaches experimental accuracy' };
  const { kinds, issue } = await scanWith([kept(), other()], resolver([retitled]).resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
  assert.match(issue.detail, /registered record .* has a different title, so nothing is corrected from it/, issue.detail);
});

test('a registrar that could not be reached corrects nothing, and the offer says so', async () => {
  const { kinds, issue } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver([], { unchecked: [DOI] }).resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
  assert.match(issue.detail, /could not be checked against its registrar/, issue.detail);
});

test('a DOI no registrar holds corrects nothing, and the offer says so', async () => {
  const { kinds, issue } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver([]).resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
  assert.match(issue.detail, /no registrar holds/, issue.detail);
});

test('without a resolver the scan checks nothing and offers what it offered before', async () => {
  const { kinds, issue } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], undefined);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
  assert.doesNotMatch(issue.detail, /registrar/);
});

// ------------------------------------------------------------------ how it is asked and shown

test('the registrars are asked once, for the merge offers\' identifiers only', async () => {
  const unrelated = snapshot('LONEREC1', { DOI: '10.1000/alone', title: 'A paper with no twin in this collection at all' });
  const { asked, resolve } = resolver();
  await scanWith([kept(), other(), unrelated], resolve);
  assert.deepEqual(asked, [[DOI]]);
});

test('the offer says what was checked and what it corrects', async () => {
  const { issue } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver().resolve);
  assert.match(issue.detail, /Checked against the registered record at Crossref: corrects the authors\./, issue.detail);
});

test('the preview names the registrar a correction comes from', async () => {
  const { plan } = await scanWith([kept({ creators: GARBLED_AUTHORS }), other()], resolver().resolve);
  const view = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions)
    .find((candidate) => candidate.label === 'Merge duplicate records');
  assert.match(view.changeSummary, /^replace creators with 3 names \(from the registered record at Crossref\); keep /, view.changeSummary);
});

// ------------------------------------------------------------------ Reconcile Duplicates

// The command reads live items, whose getCreators() returns Zotero's own records: a single-field
// name is fieldMode 1 with the text in lastName, not `{name}` as a snapshot has it.
function liveItem(key, { creators, fields = {} }) {
  const all = {
    title: TITLE, DOI, date: '2021', url: '', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589',
    abstractNote: '', extra: '', ...fields
  };
  return {
    key, id: key.charCodeAt(0), libraryID: 1, itemType: 'journalArticle', deleted: false, dateAdded: '2024-05-01 10:00:00',
    getField: (name) => all[name] || '', getCreators: () => creators, getTags: () => [], getCollections: () => [],
    isRegularItem: () => true, isTopLevelItem: () => true
  };
}
const ZOTERO_GARBLED = [
  { firstName: '', lastName: 'Jumper', fieldMode: 1, creatorTypeID: 8 },
  { firstName: 'R.', lastName: 'Evans', fieldMode: 0, creatorTypeID: 8 },
  { firstName: 'A.', lastName: 'Pritzel', fieldMode: 0, creatorTypeID: 8 },
  { firstName: '', lastName: 'J.', fieldMode: 1, creatorTypeID: 8 }
];
const ZOTERO_CLEAN = CLEAN_AUTHORS.map(({ firstName, lastName }) => ({ firstName, lastName, fieldMode: 0, creatorTypeID: 8 }));

test('Reconcile Duplicates corrects a garbled list held in Zotero\'s own creator records', async () => {
  const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
  const { resolve } = resolver();
  const plan = await createDuplicateRepairPlan([
    liveItem('KEPTREC1', { creators: ZOTERO_GARBLED, fields: { url: `https://www.nature.com/articles/${DOI}`, abstractNote: 'An abstract the kept record holds.' } }),
    { ...liveItem('OTHERREC', { creators: ZOTERO_CLEAN, fields: { publicationTitle: '', volume: '', issue: '', pages: '' } }), dateAdded: '2024-06-01 10:00:00' }
  ], { scope: { kind: 'selection', libraryID: 1 }, resolveRegistryRecords: resolve, keptRecord: KEEP_THE_FIRST_ADDED });
  const action = plan.actions.find((candidate) => candidate.label === 'Merge duplicate records');
  assert.deepEqual(action.changes.map((change) => change.kind), ['setCreators', 'mergeDuplicateItems']);
  assert.equal(changeOf(action, 'setCreators').itemRef.key, 'KEPTREC1');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(action.id));
  assert.match(issue.detail, /Checked against the registered record at Crossref: corrects the authors\./, issue.detail);
});

// Measured 2026-11-30 on the real scan, whose snapshot does not read creators yet: every verified
// offer was given a setCreators, 138 of them, because an absent list read as an empty one and an
// empty list may be filled. A record whose authors were never read is not a record without them.
test('authors the scan never read are not "filled" from the registrar', async () => {
  const unread = (fields) => { const item = kept(fields); delete item.creators; return item; };
  const otherUnread = () => { const item = other(); delete item.creators; return item; };
  const { kinds } = await scanWith([unread(), otherUnread()], resolver().resolve);
  assert.ok(!kinds.includes('setCreators'), JSON.stringify(kinds));
});

test('CONTROL: a record read with no authors is filled from the registrar', async () => {
  const { action } = await scanWith([kept({ creators: [] }), other({ creators: [] })], resolver().resolve);
  assert.deepEqual(changeOf(action, 'setCreators')?.creators, CLEAN_AUTHORS);
  assert.equal(changeOf(action, 'setCreators').overwrite, false);
});

// Measured 2026-11-30: four kept records held a placeholder title ("ESMC (paper)", "Vermeer
// (paper)") that a title comparison can neither confirm nor refute, so the registrar's record was
// never accepted and the placeholder was kept. A placeholder is no evidence; the authors are.
test('a placeholder title is replaced from the registrar when the authors confirm the paper', async () => {
  const { action, issue } = await scanWith([kept({ title: 'AlphaFold (paper)' }), other({ title: 'AlphaFold (paper)' })], resolver().resolve);
  const replaced = action.changes.find((change) => change.kind === 'setFields' && change.overwrite);
  assert.deepEqual(replaced?.fields, { title: TITLE }, JSON.stringify(action.changes.map((change) => change.kind)));
  assert.match(issue.detail, /corrects the title/, issue.detail);
});

// The ordinary citation form: initials for every given name. The surnames are the evidence, and an
// initial in place of a given name does not take them out of the comparison.
test('a placeholder title is replaced when authors held in citation form confirm the paper', async () => {
  const cited = CLEAN_AUTHORS.map((author) => ({ ...author, firstName: `${author.firstName[0]}.` }));
  const { action } = await scanWith([kept({ title: 'AlphaFold (paper)', creators: cited }), other({ title: 'AlphaFold (paper)', creators: cited })], resolver().resolve);
  const replaced = action.changes.find((change) => change.kind === 'setFields' && change.overwrite);
  assert.deepEqual(replaced?.fields, { title: TITLE }, JSON.stringify(action.changes.map((change) => change.kind)));
});

test('a placeholder title is left when the authors do not confirm the paper', async () => {
  const stranger = { ...REGISTERED, creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'author', firstName: 'Alan', lastName: 'Turing' }] };
  const { kinds } = await scanWith([kept({ title: 'AlphaFold (paper)' }), other({ title: 'AlphaFold (paper)' })], resolver([stranger]).resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
});

test('a placeholder title is left when the authors were never read', async () => {
  const unread = (item) => { delete item.creators; return item; };
  const { kinds } = await scanWith([unread(kept({ title: 'AlphaFold (paper)' })), unread(other({ title: 'AlphaFold (paper)' }))], resolver().resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
});

// Measured 2026-11-30: in all four placeholder groups the kept record was the placeholder AND had
// no authors, while the other record held the same DOI, the paper's title and its authors. The
// question is whether the registrar's record is the paper of the group's DOI, and a record that
// holds that same DOI and confirms it answers it.
test('another record holding the same DOI confirms the registrar\'s record for the kept one', async () => {
  const placeholder = kept({ title: 'AlphaFold (paper)', creators: [], publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589' });
  const { action } = await scanWith([placeholder, other()], resolver().resolve);
  const replaced = action.changes.find((change) => change.kind === 'setFields' && change.overwrite);
  assert.deepEqual(replaced?.fields, { title: TITLE });
  assert.deepEqual(changeOf(action, 'setCreators')?.creators, CLEAN_AUTHORS);
  assert.equal(changeOf(action, 'setCreators').itemRef.key, 'KEPTREC1');
});

test('a record holding a different DOI confirms nothing for the kept one', async () => {
  const placeholder = kept({ title: 'AlphaFold (paper)', creators: [] });
  const elsewhere = other({ DOI: '10.1000/another-paper' });
  const { kinds } = await scanWith([placeholder, elsewhere, other({ key: 'THIRDREC', id: 9, DOI: '10.1000/another-paper' })], resolver().resolve);
  assert.ok(!kinds.includes('setCreators') && !kinds.includes('setFields'), JSON.stringify(kinds));
});

// Measured 2026-11-30: three kept records held an EARLIER version's title ("Learning cell fate
// landscapes ...") under a DOI whose registrar holds the latest ("STORIES: ..."), with authors added
// since. Another record holding the latest title confirmed the DOI, and the kept record was given
// the latest version's authors under the earliest version's title -- a record of no version at all.
// Another record may confirm the DOI only for a kept record whose title is a placeholder, which
// belongs to no version.
test('a kept record holding another version\'s title takes nothing from the registrar', async () => {
  const earlierVersion = kept({ title: 'Protein structure prediction reaches experimental accuracy in a blind assessment', creators: CLEAN_AUTHORS.slice(0, 2) });
  const { kinds, issue } = await scanWith([earlierVersion, other()], resolver().resolve);
  assert.deepEqual(kinds, ['mergeDuplicateItems']);
  assert.match(issue.detail, /has a different title, so nothing is corrected from it/, issue.detail);
});

// The merge keeps in a note what the kept record, as the merge leaves it, does not hold
// (core/duplicates.js droppedValues). Measured 2026-12-01: three offers noted every author of the
// trashed record because the comparison read the kept record's empty list, while the registrar's
// correction writes those authors onto it before the merge.
test('the note compares against the authors the registrar writes onto the kept record', async () => {
  const { action, kinds } = await scanWith([kept({ creators: [] }), other()], resolver().resolve);
  assert.ok(kinds.includes('setCreators'), 'the registrar fills the kept record\'s authors');
  const merge = changeOf(action, 'mergeDuplicateItems');
  assert.deepEqual(merge.plan.carry.droppedValues.filter((value) => value.kind === 'creator'), []);
});

test('CONTROL: without the registrar, the kept record\'s missing authors are kept in the note', async () => {
  const { action } = await scanWith([kept({ creators: [] }), other()], resolver([], { unchecked: [DOI] }).resolve);
  const merge = changeOf(action, 'mergeDuplicateItems');
  assert.deepEqual(merge.plan.carry.droppedValues.filter((value) => value.kind === 'creator').map((value) => value.value), ['Jumper, John; Evans, Richard; Pritzel, Alexander']);
});
