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
  assert.equal(preprintMarkerSource({}), '');
});

test('the url is named first when more than one field carries a marker', () => {
  const item = { url: 'https://arxiv.org/abs/2301.00001', DOI: '10.48550/arXiv.2301.00001', extra: 'SSRN' };
  assert.equal(preprintMarkerSource(item), 'url');
});

test('hasPreprintMarker still answers what it always did', () => {
  assert.equal(hasPreprintMarker({ url: 'https://arxiv.org/abs/2301.00001' }), true);
  assert.equal(hasPreprintMarker({ url: 'https://www.researchsquare.com/article/rs-2749688/v1' }), true);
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

// ------------------------------------------------------- what marks a preprint: its link or its DOI

// The marker asks the plugin's one list of preprint servers (core/preprints.js PREPRINT_SOURCES),
// whose hosts and DOI prefixes were each checked against the server's registrar. It used to match
// server NAMES with its own regex, which disagreed with that list on 690 of 3,937 DOIs and 26 of
// 5,732 links over a 5,891-record collection: it could not see a bioRxiv, openRxiv or Research
// Square DOI (no server name in "10.1101/..."), nor researchsquare.com or preprints.org, and it
// took Zenodo software DOIs for preprints, which the list leaves out on purpose.
test('a link or DOI the preprint server list knows is a marker', () => {
  for (const url of [
    'https://www.researchsquare.com/article/rs-2749688/v1',
    'https://www.preprints.org/manuscript/202508.1640/v1',
    'https://doi.org/10.1101/2023.03.15.532863',
    'https://zenodo.org/records/5043706',
    'https://www.medrxiv.org/content/10.1101/2020.04.01.20050000v1'
  ]) assert.equal(preprintMarkerSource({ url }), 'url', url);
  for (const DOI of ['10.1101/2023.03.15.532863', '10.64898/2026.05.20.726735', '10.21203/rs.3.rs-2749688/v1', '10.48550/arXiv.2301.00001']) {
    assert.equal(preprintMarkerSource({ DOI }), 'DOI', DOI);
  }
});

test('CONTROL: a DOI the list does not hold is not a marker, by link or by field', () => {
  for (const DOI of ['10.5281/zenodo.5043706', '10.17605/OSF.IO/ABCDE', '10.1038/s41586-024-00001-0']) {
    assert.equal(preprintMarkerSource({ DOI }), '', DOI);
    assert.equal(preprintMarkerSource({ url: `https://doi.org/${DOI}` }), '', DOI);
  }
  // A link carrying a DOI leads where the DOI resolves, whatever its path spells.
  assert.equal(preprintMarkerSource({ url: 'https://onlinelibrary.wiley.com/doi/10.1002/anie.202300001' }), '');
});

// Extra is free text: curation notes ("Reference [n] of ... (arXiv:2505.06589)"), citation-count
// lines naming "Semantic Scholar/arXiv", and Zotero's own `arXiv:<id> [<category>]` line, which its
// arXiv translator writes on the journal article itself (arXiv.org.js:399-412). None of it is a
// link a reader follows or a DOI a citation resolves, which is the hazard this marker reports.
const EXTRA_LINES = [
  'arXiv:1512.03385 [cs.CV]', 'arXiv: 1706.03762', 'arXiv:hep-th/9901001', 'arXiv:2301.00001v2 [astro-ph.CO]',
  'Posted to bioRxiv first', 'Research Square deposit', '12 citations (Semantic Scholar/arXiv) [2024-05-01]',
  'Reference [3] of \'Optimal Transport for Machine Learners\' (arXiv:2505.06589)'
];

test('Extra is never a preprint marker', () => {
  for (const line of EXTRA_LINES) {
    const item = { itemType: 'journalArticle', extra: `${line}\nCitation Key: smith2026` };
    assert.equal(preprintMarkerSource(item), '', line);
    assert.equal(hasPreprintMarker(item), false, line);
  }
});

test('CONTROL: beside any Extra, a preprint link or DOI still is', () => {
  assert.equal(preprintMarkerSource({ extra: 'Posted to bioRxiv first', url: 'https://arxiv.org/abs/1512.03385' }), 'url');
  assert.equal(preprintMarkerSource({ extra: 'arXiv:1512.03385', DOI: '10.48550/arXiv.1512.03385' }), 'DOI');
});

// A record whose venue is a preprint server's name, or bioRxiv's publisher, has no venue: it is a
// preprint typed as an article (core/duplicate-classes.js reads the venue the same way), so it is
// not a published record to report. A real venue beside a preprint DOI is: the DOI a citation
// resolves leads to the preprint.
test('a real venue beside a preprint DOI is reported, naming the DOI', async () => {
  const found = titled(await scan({ ...PUBLISHED_WITH_PROVENANCE, url: '', DOI: '10.1101/2023.03.15.532863', publicationTitle: 'Nature Methods' }), FINDING);
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.markerFound, 'DOI');
});

test('CONTROL: a server or its publisher named as the venue is not a published record', async () => {
  for (const publicationTitle of ['bioRxiv', 'Cold Spring Harbor Laboratory', 'arXiv', 'Research Square']) {
    const plan = await scan({ ...PUBLISHED_WITH_PROVENANCE, url: '', DOI: '10.1101/2023.03.15.532863', publicationTitle });
    assert.deepEqual(titled(plan, FINDING), [], publicationTitle);
  }
});

test('a published record carrying only Zotero\'s arXiv line is not reported for provenance', async () => {
  const found = titled(await scan({ ...PUBLISHED_WITH_PROVENANCE, url: 'https://www.nature.com/articles/x', extra: 'arXiv:2301.00001 [cs.LG]' }), FINDING);
  assert.deepEqual(found, []);
});
