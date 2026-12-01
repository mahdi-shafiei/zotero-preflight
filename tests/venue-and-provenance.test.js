const test = require('node:test');
const assert = require('node:assert/strict');

const {
  preprintMarkerSource,
  hasPreprintMarker,
  createHealthScan
} = require('../plugin/core/health');

// Section AD, the leftover. Two findings in the scan asked about an item's VENUE through a
// `publicationTitle` read that is not base-mapped, and neither had a single test.
//
// Measured against Zotero's resource/schema/global/schema.json version 44, of 40 item types:
//
//   LITERAL publicationTitle (3):   journalArticle, magazineArticle, newspaperArticle
//   BASE-MAPPED to another name (10):
//     blogPost (blogTitle), bookSection (bookTitle), conferencePaper (proceedingsTitle),
//     dictionaryEntry (dictionaryTitle), encyclopediaArticle (encyclopediaTitle),
//     forumPost (forumTitle), presentation (sessionTitle), radioBroadcast (programTitle),
//     tvBroadcast (programTitle), webpage (websiteTitle)
//   no venue at all (27):           book, patent, thesis, dataset, software, preprint, ...
//
// `item.getField('publicationTitle')` without `includeBaseMapped` returns '' for all ten
// base-mapped types (xpcom/data/item.js:272-287), so both findings were wrong in both directions:
//
//   * "Preprint-to-published candidate" required a venue it could only read on 3 of 40 types, and
//     could never fire on a `preprint` -- which is what made its name misleading.
//   * "Missing venue" fired on EVERY type, so a conferencePaper holding a proceedingsTitle was
//     reported as having no venue, and a book or a patent was reported as missing a field its
//     type does not have.
//
// The host now answers both schema questions on the snapshot -- `publicationTitle` read with base
// mapping, and `venueField` naming the type's own venue field -- so the core stays free of a
// hard-coded type table, which the fail-closed type-change rule forbids.

const ref = { key: 'AAAAAAAA', libraryID: 1 };

function snapshot(fields = {}) {
  const { venueField, itemType = 'journalArticle', ...rest } = fields;
  return {
    key: ref.key,
    libraryID: 1,
    deleted: false,
    itemType,
    ...(venueField === undefined ? {} : { venueField }),
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => `${rest[field] ?? ''}`,
    getCreators: () => [],
    getTags: () => [],
    getCollections: () => []
  };
}

const scan = (fields) => createHealthScan({
  items: [snapshot(fields)],
  scope: { kind: 'selection', libraryID: 1 }
});

const titled = (plan, title) => plan.issues.filter((issue) => issue.title === title);

// ------------------------------------------------------- where the marker was found

test('the marker source names the field it was found in', async () => {
  assert.equal(preprintMarkerSource({ url: 'https://arxiv.org/abs/2301.00001' }), 'url');
  assert.equal(preprintMarkerSource({ DOI: '10.48550/arXiv.2301.00001' }), 'DOI');
  assert.equal(preprintMarkerSource({ extra: 'Related: bioRxiv deposit' }), 'extra');
  assert.equal(preprintMarkerSource({}), '');
});

test('the url is named first when more than one field carries a marker', () => {
  const item = { url: 'https://arxiv.org/abs/2301.00001', DOI: '10.48550/arXiv.2301.00001', extra: 'SSRN' };
  assert.equal(preprintMarkerSource(item), 'url');
});

test('hasPreprintMarker still answers what it always did', () => {
  assert.equal(hasPreprintMarker({ url: 'https://arxiv.org/abs/2301.00001' }), true);
  assert.equal(hasPreprintMarker({ extra: 'Research Square deposit' }), true);
  assert.equal(hasPreprintMarker({ url: 'https://example.org/x', extra: 'none', DOI: '10.1038/x' }), false);
});

// The old implementation joined extra, url and DOI with a space and matched the regex once over
// the result, so a two-word marker could match ACROSS the boundary between two fields. Nothing
// in the library can mean anything by that, and a per-field read cannot produce it.
test('CONTROL: a marker split across two fields is no longer a match', () => {
  const item = { url: 'https://example.org/research', extra: 'square metres of data' };
  assert.equal(preprintMarkerSource(item), '');
  assert.equal(hasPreprintMarker(item), false);
});

test('CONTROL: an ordinary record with no preprint provenance matches nothing', () => {
  for (const item of [
    { url: 'https://www.nature.com/articles/s41586-024-00001-0' },
    { DOI: '10.1038/s41586-024-00001-0' },
    { extra: 'PMID: 12345678\nCitation Key: smith2026' },
    { url: 'https://halifax.example.org/papers' }
  ]) {
    assert.equal(preprintMarkerSource(item), '', JSON.stringify(item));
  }
});

// ------------------------------------------------------- published record, preprint provenance

const PUBLISHED_WITH_PROVENANCE = Object.freeze({
  itemType: 'journalArticle',
  venueField: 'publicationTitle',
  title: 'A method for something',
  DOI: '10.1038/s41586-024-00001-0',
  publicationTitle: 'Nature',
  url: 'https://arxiv.org/abs/2301.00001'
});

const FINDING = 'Published record with preprint provenance';

test('a published record still pointing at a preprint server is reported', async () => {
  const found = titled(await scan(PUBLISHED_WITH_PROVENANCE), FINDING);
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.markerFound, 'url');
  assert.equal(found[0].evidence.venue, 'Nature');
  assert.equal(found[0].evidence.venueField, 'publicationTitle');
});

// The whole point of the rework: the gate now fires on the ten types whose venue lives under
// another name, because the host reads it base-mapped and says which field it is.
test('a venue held under another field name is seen', async () => {
  const found = titled(await scan({
    ...PUBLISHED_WITH_PROVENANCE,
    itemType: 'conferencePaper',
    venueField: 'proceedingsTitle',
    publicationTitle: 'Proceedings of Everything'
  }), FINDING);
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.venueField, 'proceedingsTitle');
  assert.equal(found[0].evidence.venue, 'Proceedings of Everything');
});

// Identity, not provenance. A `preprint` carrying preprint markers is just a preprint; the
// conversion to journalArticle is offered on the OpenAlex path, which has the evidence.
test('CONTROL: a preprint is never reported here, whatever it carries', async () => {
  const plan = await scan({
    ...PUBLISHED_WITH_PROVENANCE,
    itemType: 'preprint',
    venueField: '',
    publicationTitle: ''
  });
  assert.deepEqual(titled(plan, FINDING), []);
});

test('CONTROL: without a venue there is nothing published to reconcile', async () => {
  const plan = await scan({ ...PUBLISHED_WITH_PROVENANCE, publicationTitle: '' });
  assert.deepEqual(titled(plan, FINDING), []);
});

test('CONTROL: without a DOI the record is not established as published', async () => {
  const plan = await scan({ ...PUBLISHED_WITH_PROVENANCE, DOI: '' });
  assert.deepEqual(titled(plan, FINDING), []);
});

test('CONTROL: a published record with no preprint provenance is not reported', async () => {
  const plan = await scan({
    ...PUBLISHED_WITH_PROVENANCE,
    url: 'https://www.nature.com/articles/s41586-024-00001-0'
  });
  assert.deepEqual(titled(plan, FINDING), []);
});

test('the old title is gone, so a stale expectation fails loudly', async () => {
  const plan = await scan(PUBLISHED_WITH_PROVENANCE);
  assert.deepEqual(titled(plan, 'Preprint-to-published candidate'), []);
});

// ------------------------------------------------------- the venue a type actually has

test('a venue-bearing type with no venue is reported, naming its own field', async () => {
  const found = titled(await scan({
    itemType: 'conferencePaper',
    venueField: 'proceedingsTitle',
    title: 'A paper',
    date: '2026'
  }), 'Missing venue');
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.field, 'proceedingsTitle');
  assert.match(found[0].detail, /proceedingsTitle/);
});

// The false positive this rework removes: the venue is there, under its own name.
test('CONTROL: a type whose venue is held under another name is not reported as missing', async () => {
  const plan = await scan({
    itemType: 'conferencePaper',
    venueField: 'proceedingsTitle',
    title: 'A paper',
    date: '2026',
    publicationTitle: 'Proceedings of Everything'
  });
  assert.deepEqual(titled(plan, 'Missing venue'), []);
});

// The other false positive: 27 of 40 types have no venue field at all, and were all reported.
test('CONTROL: a type with no venue field is not asked for one', async () => {
  for (const itemType of ['book', 'patent', 'thesis', 'dataset', 'software', 'preprint']) {
    const plan = await scan({ itemType, venueField: '', title: 'A thing', date: '2026' });
    assert.deepEqual(titled(plan, 'Missing venue'), [], itemType);
  }
});

// Fail closed. A caller that does not answer the schema question gets no venue finding rather
// than a guess -- the same rule the type conversion follows for its preview wording.
test('CONTROL: a snapshot that does not say is not asked about its venue', async () => {
  const plan = await scan({ itemType: 'journalArticle', title: 'A paper', date: '2026' });
  assert.deepEqual(titled(plan, 'Missing venue'), []);
});

// Missing title and missing date are not venue questions and must still fire for every type.
test('CONTROL: the title and date findings are untouched', async () => {
  const plan = await scan({ itemType: 'book', venueField: '' });
  assert.equal(titled(plan, 'Missing title').length, 1);
  assert.equal(titled(plan, 'Missing date').length, 1);
});

// ------------------------------------------------------- Zotero's arXiv line in Extra

// Zotero's arXiv translator writes `arXiv:<id> [<category>]` into Extra on a journal article
// (arXiv.org.js:399-412), and Zotero leaves it as free text: `arXiv` normalises to no field and no
// CSL variable in schema 44, so it is neither cited nor followed. It records where the work was
// first posted, which is not the hazard this finding reports -- a url a reader follows, or a DOI a
// citation resolves, that leads to the preprint. Measured 2026-12-01 over a 5,891-record collection:
// 109 published records carried the line and 32 of them were reported for it alone.
const ARXIV_LINES = ['arXiv:1512.03385 [cs.CV]', 'arXiv: 1706.03762', 'arXiv:hep-th/9901001', 'arXiv:2301.00001v2 [astro-ph.CO]'];

test('Zotero\'s arXiv line in Extra is not a preprint marker', () => {
  for (const line of ARXIV_LINES) {
    const item = { itemType: 'journalArticle', extra: `${line}\nCitation Key: smith2026` };
    assert.equal(preprintMarkerSource(item), '', line);
    assert.equal(hasPreprintMarker(item), false, line);
  }
});

test('CONTROL: other preprint-server text in Extra, a preprint url and a preprint DOI still are', () => {
  assert.equal(preprintMarkerSource({ extra: 'arXiv:1512.03385 [cs.CV]\nPosted to bioRxiv first' }), 'extra');
  assert.equal(preprintMarkerSource({ extra: 'Preprint at arXiv, see the abstract page' }), 'extra');
  assert.equal(preprintMarkerSource({ extra: 'arXiv:1512.03385 [cs.CV]', url: 'https://arxiv.org/abs/1512.03385' }), 'url');
  assert.equal(preprintMarkerSource({ extra: 'arXiv:1512.03385', DOI: '10.48550/arXiv.1512.03385' }), 'DOI');
});

test('a published record carrying only Zotero\'s arXiv line is not reported for provenance', async () => {
  const found = titled(await scan({ ...PUBLISHED_WITH_PROVENANCE, url: 'https://www.nature.com/articles/x', extra: 'arXiv:2301.00001 [cs.LG]' }), FINDING);
  assert.deepEqual(found, []);
});
