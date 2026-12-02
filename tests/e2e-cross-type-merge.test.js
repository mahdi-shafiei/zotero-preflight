const test = require('node:test');
const assert = require('node:assert/strict');

const { assessCrossTypeMerge, CROSS_TYPE_MERGE_SEED } = require('../plugin/modules/e2e-driver');
const { MERGE_NOTE_HEADING, PREPRINT_STAGE_HEADING } = require('../plugin/core/duplicates');
const { isPreprintDoi } = require('../plugin/core/preprints');
const { citedFieldsOf } = require('../plugin/core/cited-fields');

// The cross-type merge leg applies a Merges offer -- a preprint merged into its published version
// -- in a real Zotero, which only the host can do: the merge keeps a journal article and trashes a
// record of another type, so the node fakes cannot show that Zotero accepts it. What
// readCrossTypeMergeOutcome stores for a merge that did everything: P (published) is kept as a
// journal article with its own DOI, R (the preprint) is trashed, and R's tag, DOI and archive ID
// reach P.
function passing(overrides = {}) {
  return {
    ran: true,
    planned: true,
    category: 'merges',
    summary: { applied: 1, failed: 0 },
    published: 'P',
    preprint: 'R',
    survivor: 'P',
    survivorType: 'journalArticle',
    survivorDoi: CROSS_TYPE_MERGE_SEED.publishedDoi,
    deleted: ['R'],
    replacedRecorded: true,
    survivorTags: [CROSS_TYPE_MERGE_SEED.preprintTag],
    survivorExtra: CROSS_TYPE_MERGE_SEED.arxivLine,
    mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><h3>${PREPRINT_STAGE_HEADING}</h3><ul><li><strong>DOI</strong>: ${CROSS_TYPE_MERGE_SEED.preprintDoi} <em>(from a title, R)</em></li>`
      + `<li><strong>Archive ID</strong>: ${CROSS_TYPE_MERGE_SEED.archiveID} <em>(from a title, R)</em></li></ul>`],
    // The host's own strings, read in the run, which the titles are checked against.
    stageTitles: { generic: ['PDF', 'Full Text', 'Full Text PDF'], submitted: 'Submitted Version' },
    keptPdfTitle: 'PDF',
    movedPdfTitle: 'Submitted Version',
    movedPdfParent: 'P',
    ...overrides
  };
}

test('a merge that kept the published record and carried the preprint\'s tag, DOI and archive ID passes', () => {
  assert.equal(assessCrossTypeMerge(passing()), true);
});

// The pair is the class the Merges category offers: a preprint on a preprint server's DOI beside a
// record whose DOI is no preprint server's, under one title.
test('the seed is a preprint DOI beside a published DOI', () => {
  assert.equal(isPreprintDoi(CROSS_TYPE_MERGE_SEED.preprintDoi), true);
  assert.equal(isPreprintDoi(CROSS_TYPE_MERGE_SEED.publishedDoi), false);
});

// A journal article holds no archive ID, so the preprint's can only survive in the note.
// The preprint carries Zotero's own arXiv line, which the merge copies to the kept record as it stands.
test('the seeded preprint carries Zotero\'s arXiv line', () => {
  const { arxivExtraLine } = require('../plugin/core/arxiv');
  assert.equal(arxivExtraLine(CROSS_TYPE_MERGE_SEED.arxivLine), CROSS_TYPE_MERGE_SEED.arxivLine);
});

test('the preprint\'s archive ID is a field the kept journal article cannot hold', () => {
  assert.ok(citedFieldsOf('preprint').fields.includes('archiveID'));
  assert.equal(citedFieldsOf('journalArticle').fields.includes('archiveID'), false);
});

for (const [what, overrides] of [
  ['the merge was not planned', { planned: false }],
  ['the offer was not in the Merges category', { category: 'duplicates' }],
  ['the apply failed', { summary: { applied: 0, failed: 1 } }],
  ['the preprint was kept', { survivor: 'R' }],
  ['the kept record changed type', { survivorType: 'preprint' }],
  ['the kept record took the preprint\'s DOI', { survivorDoi: CROSS_TYPE_MERGE_SEED.preprintDoi }],
  ['the preprint was not trashed', { deleted: [] }],
  ['the merge-tracking relation was not added', { replacedRecorded: false }],
  ['the preprint\'s tag was dropped', { survivorTags: [] }],
  ['no note kept the preprint\'s values', { mergeNotes: [] }],
  ['the note lost the preprint\'s DOI', { mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><ul><li>${CROSS_TYPE_MERGE_SEED.archiveID}</li></ul>`] }],
  ['the note lost the preprint\'s archive ID', { mergeNotes: [`<h2>${MERGE_NOTE_HEADING}</h2><ul><li>${CROSS_TYPE_MERGE_SEED.preprintDoi}</li></ul>`] }],
  ['the merge wrote two notes', { mergeNotes: [passing().mergeNotes[0], passing().mergeNotes[0]] }],
  ['the preprint\'s values are not under their heading', { mergeNotes: [passing().mergeNotes[0].replace(`<h3>${PREPRINT_STAGE_HEADING}</h3>`, '')] }],
  ['the kept record did not gain the arXiv line', { survivorExtra: '' }],
  ['the moved PDF kept its generic title', { movedPdfTitle: 'PDF' }],
  ['the kept record\'s own PDF was retitled', { keptPdfTitle: 'Submitted Version' }],
  ['the preprint\'s PDF did not move to the kept record', { movedPdfParent: 'R' }],
  ['the host gave no strings to check against', { stageTitles: null }]
]) {
  test(`the leg fails when ${what}`, () => {
    assert.equal(assessCrossTypeMerge(passing(overrides)), false);
  });
}

test('the leg fails open where the host cannot seed it, which the e2e script refuses', () => {
  assert.equal(assessCrossTypeMerge({ ran: false, reason: 'no host' }), true);
});
