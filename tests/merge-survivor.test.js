const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildMergePlan,
  MERGE_UPDATE_FIELDS,
  MERGE_UPDATE_ALWAYS_FIELDS,
  MERGE_UPDATE_SAME_TYPE_FIELDS
} = require('../plugin/core/duplicates');
const { comparableFromItem, mergeableFromItem } = require('../plugin/core/health');

// Two defects, measured together because they are the same defect seen from two sides: the merge
// planner was handed a projection that did not contain the data it was allowed to carry, and then
// picked which record to keep by where it happened to sit in the selection.
//
// Measured before this change, on a pair where B holds everything and A holds a title:
//
//   comparable keys: key, libraryID, title, DOI, year, arxivId, abstractNote
//   MERGE_UPDATE_FIELDS: title, DOI, url, abstractNote, date, extra
//   plan.updates: {"DOI":"10.1/x"}
//   survivor: {"key":"A"}            <- A then B
//   survivor: {"key":"B"}            <- B then A, same two records
//
// So B's venue, volume, pages, date, url and extra were all readable on the item and none of them
// reached the plan. THREE of the six fields the planner was allowed to carry -- url, date and
// extra -- could never be populated at all, because the group entries are comparables and a
// comparable does not have them. And the survivor flipped with the input order:
// `groupDuplicates` seeds each component at the lowest input index and `buildMergePlan` does
// `const [survivor, ...others] = group`, so which record went to the trash was decided by Zotero's
// selection order.
//
// Which record survives is now the user's preference (core/duplicates.js, keptRecordOrder; its
// rules are tested in tests/kept-record.test.js). Without a registrar the default reads, in order:
//
// 1. A published record beats a preprint. Losing the published record is the expensive error -- it
//    is the citable one -- and the preprint's identifiers are carried onto it.
// 2. The more recently added record beats the older one (decided 2026-12-01). Its DOI and fields are
//    not lost: `updates` carries whatever it lacks from the others.
// 3. Lexicographic item reference, so the outcome is stable rather than merely different. A field
//    count is not consulted: more fields filled is no evidence that a record's values are right.
//
// Type-specific fields are carried only between records of the SAME item type. A non-blank value
// read off the donor proves the field exists for the donor's type, and equal types then prove it
// exists for the survivor's -- without this plugin needing Zotero's field tables, and without the
// preview being able to promise a write the applier would refuse. title, DOI and abstractNote are
// carried regardless, which is what they already did.

const snapshot = (key, fields = {}) => ({
  key,
  libraryID: 1,
  itemType: fields.itemType || 'journalArticle',
  dateAdded: fields.dateAdded || '',
  usedFieldCount: fields.usedFieldCount,
  getField: (field) => `${fields[field] ?? ''}`
});

const ADDED_EARLIER = '2023-01-01 10:00:00';
const ADDED_LATER = '2025-01-01 10:00:00';

const entry = (key, fields) => {
  const item = snapshot(key, fields);
  return { ...comparableFromItem(item), ...mergeableFromItem(item) };
};

const planFor = (entries) => buildMergePlan(entries);
const survivorOf = (entries) => buildMergePlan(entries).survivor.key;

// Every ordering of a group must give the same answer; that is the whole point of the survivor rule.
function survivorInEveryOrder(entries) {
  const keys = new Set();
  const permute = (rest, acc) => {
    if (!rest.length) { keys.add(survivorOf(acc)); return; }
    rest.forEach((candidate, index) => permute([...rest.slice(0, index), ...rest.slice(index + 1)], [...acc, candidate]));
  };
  permute(entries, []);
  assert.equal(keys.size, 1, `the survivor depends on input order: ${[...keys].join(', ')}`);
  return [...keys][0];
}

// ------------------------------------------------------------------ who survives

test('a published record survives, not the preprint of it', () => {
  const published = entry('PUB', { title: 'Deep residual learning', date: '2016', publicationTitle: 'CVPR' });
  const preprint = entry('PRE', { title: 'Deep residual learning', date: '2015', itemType: 'preprint', DOI: '10.48550/arxiv.1512.03385' });
  assert.equal(survivorInEveryOrder([published, preprint]), 'PUB');
});

// The preprint marker is not only the item type: a journalArticle whose url points at arXiv is one
// in practice, and hasPreprintMarker already knew how to say so.
test('an arXiv record is recognised as the preprint even when it is typed as an article', () => {
  const published = entry('PUB', { title: 'T', date: '2016', publicationTitle: 'CVPR' });
  const preprint = entry('PRE', { title: 'T', date: '2015', url: 'https://arxiv.org/abs/1512.03385' });
  assert.equal(survivorInEveryOrder([published, preprint]), 'PUB');
});

// Zotero's arXiv line in Extra is where the work was first posted, not a mark that this record is
// the preprint: Zotero's translator writes it on the journal article itself. Two published records
// of one work, one carrying the line, are equal on `published`, and the next criterion decides.
test('a published record carrying Zotero\'s arXiv line is not taken for the preprint', () => {
  const withLine = entry('ZLINE', { title: 'T', DOI: '10.1/x', publicationTitle: 'CVPR', extra: 'arXiv:1512.03385 [cs.CV]', dateAdded: ADDED_LATER });
  const without = entry('AWITHOUT', { title: 'T', DOI: '10.1/x', publicationTitle: 'CVPR', dateAdded: ADDED_EARLIER });
  assert.equal(withLine.isPreprint, false);
  assert.equal(survivorInEveryOrder([withLine, without]), 'ZLINE', 'the more recently added, as for any two published records');
});

// Keyed against the answer each time, so the item key cannot be what passes it.
test('with neither a preprint, the more recently added record survives, DOI or not', () => {
  const olderWithDoi = entry('AOLDDOI', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_EARLIER });
  const newerWithout = entry('ZNEWNODOI', { title: 'T', dateAdded: ADDED_LATER });
  assert.equal(survivorInEveryOrder([olderWithDoi, newerWithout]), 'ZNEWNODOI');
  assert.equal(planFor([olderWithDoi, newerWithout]).updates.DOI, '10.1/x', 'the DOI is carried onto it');
});

// The fuller record sorts last by key here, so a field count deciding the tie would show.
test('equal on every rule, the first by key survives, whatever its field count', () => {
  const sparse = entry('ASPARSE', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_LATER, usedFieldCount: 3 });
  const full = entry('ZFULL', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_LATER, usedFieldCount: 7 });
  assert.equal(survivorInEveryOrder([sparse, full]), 'ASPARSE');
});

// Stability is the minimum the survivor rule owes: two records that are equally good must not swap survivors
// because the user clicked them in a different order.
test('records of equal quality still yield one stable survivor', () => {
  const a = entry('AAAA', { title: 'T', DOI: '10.1/x' });
  const b = entry('BBBB', { title: 'T', DOI: '10.1/x' });
  assert.equal(survivorInEveryOrder([a, b]), 'AAAA');
});

test('the rule holds across a group of three', () => {
  const preprint = entry('APRE', { title: 'T', itemType: 'preprint', dateAdded: '2026-01-01 10:00:00' });
  const older = entry('BOLDER', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_EARLIER });
  const newer = entry('ZNEWER', { title: 'T', DOI: '10.1/x', publicationTitle: 'CVPR', pages: '1-9', dateAdded: ADDED_LATER });
  const plan = planFor([preprint, older, newer]);
  assert.equal(survivorInEveryOrder([preprint, older, newer]), 'ZNEWER', 'published first, though the preprint is newest');
  assert.deepEqual(plan.mergeFrom.map((ref) => ref.key).sort(), ['APRE', 'BOLDER']);
});

test('CONTROL: a single-record group still plans that record as the survivor', () => {
  const plan = planFor([entry('ONLY', { title: 'T' })]);
  assert.equal(plan.survivor.key, 'ONLY');
  assert.deepEqual(plan.mergeFrom, []);
});

// ------------------------------------------------------------------ what a merge carries

// Which way the data flows is now decided by the survivor rule, not by the order: the record that
// survives is the one that keeps its own values, so a field is carried only where the survivor
// outranks the donor and is nevertheless missing that field. Here the survivor wins on its date
// added while the donor holds the venue.
test('venue data reaches the survivor, which it could not before', () => {
  const survivor = entry('KEEP', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_LATER });
  const donor = entry('GONE', { title: 'T', publicationTitle: 'CVPR', volume: '1', issue: '2', pages: '770-778', dateAdded: ADDED_EARLIER });
  const { updates } = planFor([survivor, donor]);
  assert.equal(planFor([survivor, donor]).survivor.key, 'KEEP', 'the more recently added survives');
  assert.equal(updates.publicationTitle, 'CVPR');
  assert.equal(updates.volume, '1');
  assert.equal(updates.issue, '2');
  assert.equal(updates.pages, '770-778');
});

// url, date and extra were in MERGE_UPDATE_FIELDS all along and could never be populated.
test('the three fields that were listed but unreachable are now carried', () => {
  const survivor = entry('KEEP', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_LATER });
  const donor = entry('GONE', { title: 'T', url: 'https://example.org/x', date: '2016-05-01', extra: 'PMID: 123', dateAdded: ADDED_EARLIER });
  const { updates } = planFor([survivor, donor]);
  assert.equal(updates.url, 'https://example.org/x');
  assert.equal(updates.date, '2016-05-01');
  assert.equal(updates.extra, 'PMID: 123');
});

test('CONTROL: a value the survivor already has is never replaced', () => {
  const survivor = entry('KEEP', { title: 'Kept title', DOI: '10.1/keep', publicationTitle: 'Nature', pages: '1-2' });
  const donor = entry('GONE', { title: 'Other title', DOI: '10.1/other', publicationTitle: 'Science', pages: '3-4' });
  assert.deepEqual(planFor([survivor, donor]).updates, {}, 'a merge fills blanks; it does not overwrite');
});

test('CONTROL: the first donor to hold a value wins, deterministically', () => {
  const survivor = entry('AAAA', { title: 'T', DOI: '10.1/x' });
  const first = entry('BBBB', { title: 'T', pages: '1-9' });
  const second = entry('CCCC', { title: 'T', pages: '11-19' });
  assert.equal(planFor([survivor, first, second]).updates.pages, '1-9');
  assert.equal(planFor([survivor, second, first]).updates.pages, '1-9', 'donor order must not decide it');
});

// A field that exists on one item type and not another: a non-blank value proves the field is
// valid for the donor's type, and equal types prove it is valid for the survivor's. Without this
// the preview would offer a write that Zotero's setField refuses, inside the merge transaction.
test('a type-specific field is not carried between records of different types', () => {
  const survivor = entry('BOOK', { title: 'T', DOI: '10.1/x', itemType: 'book' });
  const donor = entry('ART', { title: 'T', DOI: '10.1/x', publicationTitle: 'CVPR', volume: '1', pages: '1-9' });
  const { updates } = planFor([survivor, donor]);
  assert.equal(updates.publicationTitle, undefined, 'publicationTitle is not a book field');
  assert.equal(updates.volume, undefined);
  assert.equal(updates.pages, undefined);
});

test('a field valid on every regular type is carried whatever the types are', () => {
  const survivor = entry('BOOK', { title: '', DOI: '10.1/x', itemType: 'book', dateAdded: ADDED_LATER });
  const donor = entry('ART', { title: 'Carried anyway', abstractNote: 'Also carried.', dateAdded: ADDED_EARLIER });
  const { updates } = planFor([survivor, donor]);
  assert.equal(planFor([survivor, donor]).survivor.key, 'BOOK');
  assert.equal(updates.title, 'Carried anyway');
  assert.equal(updates.abstractNote, 'Also carried.');
});

test('CONTROL: matching types do carry the type-specific fields', () => {
  const survivor = entry('A', { title: 'T', DOI: '10.1/x', itemType: 'conferencePaper' });
  const donor = entry('B', { title: 'T', itemType: 'conferencePaper', pages: '770-778' });
  assert.equal(planFor([survivor, donor]).updates.pages, '770-778');
});

// ------------------------------------------------------------------ the two sides of the contract

test('every field the planner can emit is one the applier accepts', () => {
  const { assertSafeUpdateFields } = require('../plugin/modules/duplicates-runtime');
  for (const field of MERGE_UPDATE_FIELDS) {
    assert.doesNotThrow(() => assertSafeUpdateFields({ [field]: 'x' }), `the applier refuses ${field}`);
  }
  assert.throws(() => assertSafeUpdateFields({ itemType: 'book' }), /unsafe merge field/);
});

test('the two field sets partition the allowlist, with nothing missing or doubled', () => {
  const union = [...MERGE_UPDATE_ALWAYS_FIELDS, ...MERGE_UPDATE_SAME_TYPE_FIELDS];
  assert.deepEqual([...union].sort(), [...MERGE_UPDATE_FIELDS].sort());
  assert.equal(new Set(union).size, union.length, 'a field must be in exactly one set');
});

test('mergeableFromItem reads every mergeable field, and the item type with it', () => {
  const projected = mergeableFromItem(snapshot('A', { title: 'T', pages: '1-9', itemType: 'conferencePaper' }));
  assert.equal(projected.itemType, 'conferencePaper');
  assert.equal(projected.pages, '1-9');
  for (const field of MERGE_UPDATE_FIELDS) {
    assert.ok(field in projected, `${field} is allowed to be carried but is not projected`);
  }
});

// The pair the whole change is about, with both halves acting at once: the published record keeps
// its identity and gains what only the preprint had. Not its DOI: a DOI names one version, so the
// arXiv DOI is kept in the merge's note (core/duplicates.js droppedValues), not written onto the
// CVPR record, where a citation would print it and the registrar check would verify the published
// record against the arXiv one (decided 2026-12-01: a DOI fills only between records of one type).
test('a preprint merged into its published article: the article survives, and the preprint\'s DOI is kept in the note', () => {
  const published = entry('PUB', {
    title: 'Deep residual learning for image recognition',
    date: '2016',
    publicationTitle: 'CVPR',
    pages: '770-778'
  });
  const preprint = entry('PRE', {
    title: 'Deep residual learning for image recognition',
    date: '2015',
    itemType: 'preprint',
    DOI: '10.48550/arxiv.1512.03385',
    abstractNote: 'Deeper neural networks are more difficult to train.'
  });
  const plan = planFor([preprint, published]);
  assert.equal(plan.survivor.key, 'PUB', 'the citable record is the one kept');
  assert.equal(plan.updates.DOI, undefined, 'the DOI field keeps naming the published version');
  assert.ok(plan.carry.droppedValues.some(({ field, value }) => field === 'DOI' && value === '10.48550/arxiv.1512.03385'), 'the identifier is kept, not lost');
  assert.equal(plan.updates.abstractNote, 'Deeper neural networks are more difficult to train.');
  assert.equal(plan.updates.publicationTitle, undefined, 'the survivor already has its venue');
  assert.equal(plan.updates.date, undefined, "and keeps its own year rather than the preprint's");
});

// Caught while writing mergeableFromItem: it projected every field through cleanString, which
// collapses all whitespace including newlines. Extra is a line-per-fact field -- Zotero's own
// "Citation Key:" and "PMID:" lines live there -- and an abstract has paragraphs. Flattening
// either on the way through a merge would be silent data loss in the one place that writes to the
// user's library, so the projection carries field values verbatim.
test('a multi-line field is carried intact, not flattened', () => {
  const extra = 'Citation Key: he2016deep\nPMID: 12345678\nOpenAlex DOI: 10.1/x';
  const abstractNote = 'First paragraph.\n\nSecond paragraph, after a blank line.';
  const survivor = entry('KEEP', { title: 'T', DOI: '10.1/x', dateAdded: ADDED_LATER });
  const donor = entry('GONE', { title: 'T', extra, abstractNote, dateAdded: ADDED_EARLIER });
  const { updates } = planFor([survivor, donor]);
  assert.equal(updates.extra, extra, 'the lines of Extra are the data');
  assert.equal(updates.abstractNote, abstractNote);
});
