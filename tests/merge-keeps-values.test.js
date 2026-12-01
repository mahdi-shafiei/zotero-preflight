const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMergePlan, describeMergeCarry, mergeNoteHtml, MERGE_NOTE_HEADING } = require('../plugin/core/duplicates');

// A merge keeps the kept record's value wherever two records differ, and the other value went with
// the trashed record. Measured 2026-12-01 over a collection of 5,891 records: in 259 of 269 merge
// offers a trashed record held a value the merge discarded -- another link (137), lines of Extra
// (125), a date (75), an abstract (58), a title (14). The recorded decision: the merge keeps every
// value it would drop, in a note on the kept record, as zoplicate keeps a cross-type merge's lost
// fields (19f8b85, src/shared/duplicates/mergeItems.ts:54-72).

const BASE = {
  libraryID: 1, itemType: 'journalArticle', DOI: '10.1/x', title: 'A study of protein folding in cells',
  date: '2021', dateSQL: '2021-00-00', url: '', abstractNote: '', extra: '', publicationTitle: 'Nature',
  volume: '596', issue: '', pages: '', citationKey: '', tags: [], collections: [], creators: []
};
const kept = (fields = {}) => ({ ...BASE, key: 'KEPTREC1', dateAdded: '2025-01-01 10:00:00', ...fields });
const trashed = (fields = {}) => ({ ...BASE, key: 'TRSHREC1', dateAdded: '2023-01-01 10:00:00', ...fields });
const planOf = (keptFields, trashedFields) => buildMergePlan([kept(keptFields), trashed(trashedFields)]);
const dropped = (plan) => plan.carry.droppedValues.map(({ field, value }) => [field, value]);

// ------------------------------------------------------------------ what is kept in the note

test('a value only the trashed record holds, which the kept one holds differently, is kept for the note', () => {
  const plan = planOf({ url: 'https://example.org/article' }, { url: 'https://example.org/article.pdf' });
  assert.equal(plan.survivor.key, 'KEPTREC1');
  assert.deepEqual(dropped(plan), [['url', 'https://example.org/article.pdf']]);
  assert.deepEqual(plan.carry.droppedValues[0].from, { key: 'TRSHREC1', libraryID: 1 });
});

test('an abstract worded differently is kept whole', () => {
  const other = 'We introduce a model of folding that runs in seconds, and test it on two cell lines.';
  assert.deepEqual(dropped(planOf({ abstractNote: 'Folding is slow to simulate. We measure it in cells.' }, { abstractNote: other })), [['abstractNote', other]]);
});

test('the lines of Extra only the trashed record holds are kept, and no others', () => {
  const plan = planOf({ extra: 'PMID: 123\nSource: a curated list' }, { extra: 'PMID: 123\nCode: https://github.com/example/fold' });
  assert.deepEqual(dropped(plan), [['extra', 'Code: https://github.com/example/fold']]);
});

test('nothing is kept for the note where the kept record holds every value', () => {
  assert.deepEqual(dropped(planOf({ url: 'https://example.org/a' }, { url: 'https://example.org/a' })), []);
  assert.deepEqual(dropped(planOf({}, { url: 'https://example.org/a' })), [], 'a blank on the kept record is filled, not lost');
});

// ------------------------------------------------------------------ the same value, written another way

test('a title, journal or abstract that differs only in form is not kept for the note', () => {
  const cases = [
    [{ title: 'Deep learning of transcription factor–DNA binding' }, { title: 'Deep Learning of Transcription Factor-DNA Binding' }],
    [{ publicationTitle: 'Journal of visualized experiments : JoVE' }, { publicationTitle: 'Journal of Visualized Experiments' }],
    [{ abstractNote: 'Abstract Inferring directed networks is hard.' }, { abstractNote: 'Inferring directed networks is hard.' }],
    [{ abstractNote: 'Each model’s head is reused.' }, { abstractNote: "Each model's head is reused." }],
    [{ abstractNote: 'Folding is slow to simulate, and we measure it in cells across many conditions.' }, { abstractNote: 'Folding is slow to simulate, and we measure it in cells' }]
  ];
  for (const [keptFields, trashedFields] of cases) {
    assert.deepEqual(dropped(planOf(keptFields, trashedFields)), [], JSON.stringify(trashedFields));
  }
});

// Dates are compared as Zotero reads them: the SQL part of its stored multipart date
// (Zotero.Date.multipartToSQL, zotero/utilities 1dd38e27, date.js:690-700), "00" where unknown.
test('a date written another way on the same day is not kept for the note', () => {
  const plan = planOf({ date: '2026 Nov 19', dateSQL: '2026-11-19' }, { date: '2026-11-19', dateSQL: '2026-11-19' });
  assert.deepEqual(dropped(plan), []);
});

test('a different day is kept for the note', () => {
  const plan = planOf({ date: '2026-11-26', dateSQL: '2026-11-26' }, { date: '2026-11-19', dateSQL: '2026-11-19' });
  assert.deepEqual(dropped(plan), [['date', '2026-11-19']]);
});

// ------------------------------------------------------------------ a more precise date fills the kept one

test('a more precise date that agrees with the kept one fills it, and is not kept for the note', () => {
  const plan = planOf({ date: '2026', dateSQL: '2026-00-00' }, { date: '2026-05-14', dateSQL: '2026-05-14' });
  assert.equal(plan.updates.date, '2026-05-14');
  assert.deepEqual(dropped(plan), []);
});

test('CONTROL: a more precise date that disagrees fills nothing, and is kept for the note', () => {
  const plan = planOf({ date: '2026', dateSQL: '2026-00-00' }, { date: '2025-05-14', dateSQL: '2025-05-14' });
  assert.equal(plan.updates.date, undefined);
  assert.deepEqual(dropped(plan), [['date', '2025-05-14']]);
});

// A date fills between records of one type only, as mergeUpdates fills it (MERGE_UPDATE_SAME_TYPE_FIELDS):
// a preprint's posted day is not the day its article was published.
test('a more precise date fills only from a record of the same type', () => {
  const plan = buildMergePlan([kept({ date: '2026', dateSQL: '2026-00-00' }), trashed({ itemType: 'preprint', date: '2026-05-14', dateSQL: '2026-05-14' })]);
  assert.equal(plan.updates.date, undefined);
});

test('CONTROL: a less precise date on the trashed record fills nothing and is not kept', () => {
  const plan = planOf({ date: '2026-05-14', dateSQL: '2026-05-14' }, { date: '2026', dateSQL: '2026-00-00' });
  assert.equal(plan.updates.date, undefined);
  assert.deepEqual(dropped(plan), []);
});

// ------------------------------------------------------------------ the preview, and the note

test('the preview says the merge keeps the trashed record\'s values in a note, and which', () => {
  const plan = planOf({ url: 'https://example.org/article' }, { url: 'https://example.org/article.pdf', abstractNote: 'Another abstract entirely, about folding.' });
  const parts = describeMergeCarry(plan.carry);
  assert.ok(parts.some((part) => /^keep 1 value from the trashed record in a note: url "https:\/\/example\.org\/article\.pdf"$/.test(part)), parts.join(' | '));
});

test('the note lists each kept value under its field\'s name, from its record, escaped', () => {
  const html = mergeNoteHtml([
    { field: 'url', value: 'https://example.org/a?b=1&c=<2>', from: { key: 'TRSHREC1', libraryID: 1 }, fromName: 'A study <draft>' }
  ], { label: ({ field }) => ({ url: 'URL' })[field], escape: (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') });
  assert.ok(html.startsWith(`<h2>${MERGE_NOTE_HEADING}</h2>`), html);
  assert.match(html, /<li><strong>URL<\/strong>: https:\/\/example\.org\/a\?b=1&amp;c=&lt;2&gt; <em>\(from A study &lt;draft&gt;, TRSHREC1\)<\/em><\/li>/);
});

test('CONTROL: no note is built when nothing was dropped', () => {
  assert.equal(mergeNoteHtml([], { label: (f) => f, escape: (t) => t }), '');
});

// ------------------------------------------------------------------ the stored date reaches the planner

// A scan snapshot carries the stored date bootstrap read (dateSQL); a live item, as Reconcile
// Duplicates hands it, answers getField('date', true) with Zotero's multipart date, whose SQL part
// is its first ten characters (Zotero.Date.multipartToSQL, zotero/utilities 1dd38e27,
// date.js:668 and :690-700).
test('a merge entry holds the date as Zotero stores it, from a snapshot or a live item', () => {
  const { mergeGroupEntry } = require('../plugin/core/health');
  const live = (stored) => ({ key: 'LIVEITEM', libraryID: 1, itemType: 'journalArticle', dateAdded: '', getField: (field, unformatted) => (field === 'date' ? (unformatted ? stored : 'May 2026') : '') });
  assert.equal(mergeGroupEntry({ ...BASE, key: 'SNAPSHOT', dateSQL: '2026-05-00' }).dateSQL, '2026-05-00');
  assert.equal(mergeGroupEntry(live('2026-05-00 May 2026')).dateSQL, '2026-05-00');
  assert.equal(mergeGroupEntry(live('May 2026')).dateSQL, '', 'CONTROL: a date Zotero never parsed has no stored form');
});

// ------------------------------------------------------------------ the type's cited fields

// Beyond the merge's own fields, a merge keeps what a reference usually cites for the record's type
// (core/cited-fields.js): a blank on the kept record is filled from a record of the same type, and a
// value held differently goes into the note. Fields are named as the type names them.
const THESIS = {
  libraryID: 1, itemType: 'thesis', DOI: '10.1/t', title: 'Folding in cells', date: '2021', dateSQL: '2021-00-00',
  url: '', abstractNote: '', extra: '', publicationTitle: '', volume: '', issue: '', pages: '', citationKey: '',
  tags: [], collections: [], creators: [{ creatorType: 'author', firstName: 'Ann', lastName: 'Lee' }],
  citedFields: { thesisType: 'PhD thesis', university: '', place: 'Cambridge, MA', accessDate: '', archive: '', archiveLocation: '' }
};
const keptThesis = (cited = {}, fields = {}) => ({ ...THESIS, key: 'KEPTREC1', dateAdded: '2025-01-01 10:00:00', ...fields, citedFields: { ...THESIS.citedFields, ...cited } });
const trashedThesis = (cited = {}, fields = {}) => ({ ...THESIS, key: 'TRSHREC1', dateAdded: '2023-01-01 10:00:00', ...fields, citedFields: { ...THESIS.citedFields, ...cited } });

test('a cited field blank on the kept record is filled from a record of the same type', () => {
  const plan = buildMergePlan([keptThesis(), trashedThesis({ university: 'Massachusetts Institute of Technology' })]);
  assert.equal(plan.updates.university, 'Massachusetts Institute of Technology');
  assert.deepEqual(dropped(plan), []);
});

test('a cited field held differently is kept for the note, under its own name', () => {
  const plan = buildMergePlan([keptThesis(), trashedThesis({ place: 'Boston' })]);
  assert.equal(plan.updates.place, undefined);
  assert.deepEqual(dropped(plan), [['place', 'Boston']]);
});

test('a cited field written another way is not kept for the note', () => {
  const plan = buildMergePlan([keptThesis({ thesisType: 'PhD Thesis' }), trashedThesis({ thesisType: 'phd thesis' })]);
  assert.deepEqual(dropped(plan), []);
});

test('CONTROL: a cited number that differs only by a digit is kept for the note', () => {
  const report = (key, reportNumber) => ({ ...THESIS, itemType: 'report', key, dateAdded: key === 'KEPTREC1' ? '2025-01-01 10:00:00' : '2023-01-01 10:00:00', citedFields: { reportNumber } });
  assert.deepEqual(dropped(buildMergePlan([report('KEPTREC1', '12'), report('TRSHREC1', '123')])), [['reportNumber', '123']]);
});

test('a cited field fills only from a record of the same type', () => {
  const plan = buildMergePlan([keptThesis(), { ...trashedThesis({ university: 'MIT' }), itemType: 'report' }]);
  assert.equal(plan.updates.university, undefined);
});

test('a cited creator role the kept record lacks is kept for the note, and no creator is written', () => {
  const section = (key, creators, dateAdded) => ({ ...BASE, itemType: 'bookSection', key, dateAdded, creators, citedFields: {} });
  const plan = buildMergePlan([
    section('KEPTREC1', [{ creatorType: 'author', firstName: 'Ann', lastName: 'Lee' }], '2025-01-01 10:00:00'),
    section('TRSHREC1', [{ creatorType: 'author', firstName: 'A.', lastName: 'Lee' }, { creatorType: 'editor', firstName: 'Bo', lastName: 'Smith' }], '2023-01-01 10:00:00')
  ]);
  assert.deepEqual(plan.carry.droppedValues.map(({ field, kind, value }) => [field, kind, value]), [['editor', 'creator', 'Smith, Bo']]);
  assert.equal(plan.updates.creators, undefined);
});

test('the preview names a kept creator by role', () => {
  const parts = describeMergeCarry({ droppedValues: [{ field: 'editor', kind: 'creator', value: 'Smith, Bo', from: { key: 'TRSHREC1', libraryID: 1 } }] });
  assert.ok(parts.includes('keep 1 value from the trashed record in a note: editor "Smith, Bo"'), parts.join(' | '));
});

test('a merge entry carries its type\'s cited fields beyond the merge\'s own, from a snapshot or a live item', () => {
  const { mergeGroupEntry } = require('../plugin/core/health');
  const snapshot = { ...THESIS, key: 'SNAPSHOT', citedFields: { university: 'MIT', place: 'Cambridge', title: 'not a cited field beyond the merge' } };
  assert.deepEqual(mergeGroupEntry(snapshot).citedFields, { thesisType: '', university: 'MIT', place: 'Cambridge', accessDate: '', archive: '', archiveLocation: '' });
  const values = { university: 'MIT', thesisType: 'PhD thesis' };
  const live = { key: 'LIVEITEM', libraryID: 1, itemType: 'thesis', dateAdded: '', getField: (field) => values[field] || '' };
  assert.equal(mergeGroupEntry(live).citedFields.university, 'MIT');
  assert.equal(mergeGroupEntry(live).citedFields.thesisType, 'PhD thesis');
});
