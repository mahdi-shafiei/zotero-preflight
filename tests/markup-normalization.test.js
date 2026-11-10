const test = require('node:test');
const assert = require('node:assert/strict');

const { findDuplicateCandidateGroups, createHealthScan } = require('../plugin/core/health');
const { isDiscriminatingTitle } = require('../plugin/core/duplicates');
const { normalizeComparisonText } = require('../plugin/core/common');

// 140 characters of real prose, comfortably over ABSTRACT_INDEX_MIN_LENGTH (80) once
// normalized, so the abstract earns a bucket key and its weight decides the group.
const LONG_ABSTRACT = 'The genetic architecture of nitrogen assimilation was mapped across '
  + 'sixty strains using flux balance analysis and isotope labelling.';

function item(fields) {
  return {
    libraryID: 1,
    itemType: 'journalArticle',
    date: '2026',
    creators: [{ lastName: 'He', firstName: 'K' }],
    attachments: [],
    tags: [],
    collections: [],
    extra: '',
    ...fields
  };
}

const groupCount = (...items) => findDuplicateCandidateGroups(items).length;

// The defect this change exists to fix, measured in the audit: markup in an abstract broke
// duplicate detection twice over -- the `abstract:` bucket key is built from the normalized
// length plus its hash, so the pair never shared a bucket, and the abstract weight would not
// have matched if it had. Structured abstracts are where the markup is.
test('an abstract wrapped in structured markup groups with its unmarked twin', () => {
  const marked = item({ key: 'A', title: 'Nitrogen assimilation', abstractNote: `<h4>Background</h4>${LONG_ABSTRACT}` });
  const clean = item({ key: 'B', title: 'Nitrogen assimilation', abstractNote: `Background ${LONG_ABSTRACT}` });
  assert.equal(groupCount(marked, clean), 1);
});

test('CONTROL: two unmarked identical abstracts still group', () => {
  const first = item({ key: 'C', title: 'Nitrogen assimilation', abstractNote: LONG_ABSTRACT });
  const second = item({ key: 'D', title: 'Nitrogen assimilation', abstractNote: LONG_ABSTRACT });
  assert.equal(groupCount(first, second), 1);
});

test('CONTROL: two genuinely different abstracts do not group', () => {
  const first = item({ key: 'E', title: 'Nitrogen assimilation', abstractNote: LONG_ABSTRACT });
  const second = item({ key: 'F', title: 'Carbon assimilation', abstractNote: LONG_ABSTRACT.replace('nitrogen', 'carbon') });
  assert.equal(groupCount(first, second), 0);
});

test('inline markup in an abstract groups with its unmarked twin', () => {
  const marked = item({ key: 'G', title: 'T', abstractNote: LONG_ABSTRACT.replace('nitrogen', '<i>nitrogen</i>') });
  const clean = item({ key: 'H', title: 'T', abstractNote: LONG_ABSTRACT });
  assert.equal(groupCount(marked, clean), 1);
});

// The guard on the fix itself. Stripping markup makes two titles compare equal that did not
// before, so it must not become a new route to a merge on its own.
//
// `item()` above gives every record the same creator, and the title route made an equal discriminating title
// plus one agreeing creator a route to a group. These two tests are about MARKUP, so they now
// withhold the creator agreement: otherwise they measure the title route and say nothing about
// markup, which is what they are for. The arithmetic they used to rest on -- title (6) plus year
// (2) is 8, under the threshold of 10 -- still holds and is still the only thing markup can
// affect, since the title route is not a score.
const OTHER_AUTHOR = [{ lastName: 'Okafor', firstName: 'Ngozi' }];

test('stripping title markup does not by itself manufacture a merge', () => {
  const marked = item({ key: 'I', title: 'Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation' });
  const clean = item({ key: 'J', title: 'Flux shifts in Chlamydomonas reinhardtii under N limitation', creators: OTHER_AUTHOR });
  assert.equal(groupCount(marked, clean), 0);
});

test('CONTROL: identical unmarked titles and years do not group either', () => {
  const first = item({ key: 'K', title: 'Flux shifts in Chlamydomonas reinhardtii under N limitation' });
  const second = item({ key: 'L', title: 'Flux shifts in Chlamydomonas reinhardtii under N limitation', creators: OTHER_AUTHOR });
  assert.equal(groupCount(first, second), 0);
});

// And what markup-stripping DOES reach now, so the pair above is not read as the whole story: the
// same two titles with a creator in common are a group, by the title route rather than the score.
test('equal titles after markup stripping, with a creator in common, are a group', () => {
  const marked = item({ key: 'I2', title: 'Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation' });
  const clean = item({ key: 'J2', title: 'Flux shifts in Chlamydomonas reinhardtii under N limitation' });
  assert.equal(groupCount(marked, clean), 1);
});

// A DOI or an arXiv id already carried these pairs over the threshold before the change, so
// they must still group: the fix is required to widen nothing that already worked.
test('a DOI pair still groups regardless of title markup', () => {
  const marked = item({ key: 'M', DOI: '10.1038/s41586-025-08628-5', title: '<i>Chlamydomonas</i> sp.' });
  const clean = item({ key: 'N', DOI: '10.1038/s41586-025-08628-5', title: 'Chlamydomonas sp.' });
  assert.equal(groupCount(marked, clean), 1);
});

test('an arXiv-id pair still groups regardless of title markup', () => {
  const marked = item({ key: 'O', arxivId: '2501.00123', title: '<i>Chlamydomonas</i> sp.' });
  const clean = item({ key: 'P', arxivId: '2501.00123', title: 'Chlamydomonas sp.' });
  assert.equal(groupCount(marked, clean), 1);
});

// MIN_DISCRIMINATING_TITLE_WORDS must survive sanitizing. Before the change the tag letters
// padded the word count ("i preface i" is three words); after it, the real one-word title is
// visible and must still be refused as non-discriminating.
test('markup no longer pads a title past the discriminating-word floor', () => {
  assert.equal(normalizeComparisonText('<i>Preface</i>'), 'preface');
  assert.equal(isDiscriminatingTitle(normalizeComparisonText('<i>Preface</i>')), false);
  assert.equal(isDiscriminatingTitle(normalizeComparisonText('<i>Preface to the volume</i>')), true);
});

test('two items titled only "Preface" do not group on title and year', () => {
  const first = item({ key: 'Q', title: '<i>Preface</i>' });
  const second = item({ key: 'R', title: 'Preface' });
  assert.equal(groupCount(first, second), 0);
});

// The length thresholds the audit flagged. An abstract that is mostly markup falls below
// ABSTRACT_INDEX_MIN_LENGTH once stripped and loses its bucket key -- which is the threshold
// doing its job, not a regression: a 30-character abstract is not a safe merge fingerprint.
test('a short abstract padded with markup does not become a merge fingerprint', () => {
  const short = 'Nitrogen assimilation was mapped.';
  const padded = `<p></p><div></div><span></span>${short}<p></p><div></div>`;
  assert.ok(padded.length > 80, 'fixture must exceed the threshold before stripping');
  const first = item({ key: 'S', title: 'T', abstractNote: padded });
  const second = item({ key: 'T', title: 'T', abstractNote: short });
  assert.equal(groupCount(first, second), 0);
});

// Extracted PDF text carries no markup, so sanitizing must be a no-op on the attachment
// path: the short-full-text classification has to land exactly where it did before.
test('attachment full-text classification is unchanged for unmarked text', async () => {
  const shortText = 'Only a few indexed words here.';
  const plan = await createHealthScan({
    items: [item({
      key: 'U',
      DOI: '10.1/x',
      title: 'Paper with a thin index',
      attachments: [{ key: 'U1', libraryID: 1, contentType: 'application/pdf', text: shortText, path: 'a.pdf' }]
    })],
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 }
  });
  assert.ok(plan.issues.some((issue) => issue.title === 'Short full-text index'));
  assert.ok(!plan.issues.some((issue) => issue.title === 'Missing full-text index'));
});
