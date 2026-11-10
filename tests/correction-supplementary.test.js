const test = require('node:test');
const assert = require('node:assert/strict');

const { isCorrectionNotice, isSupplementaryRecord, isDuplicateMergeCandidate } = require('../plugin/core/health');
const { isComparableZoteroItem } = require('../plugin/modules/duplicates');

// These two recognisers keep a correction notice and a publisher's supplementary record out of
// merge candidacy. Consolidating the candidacy predicates made them gate BOTH commands, where
// before they gated only the health scan, so their coverage now matters twice over. Measured
// before this change: isCorrectionNotice caught 8 of 16 published conventions, and
// isSupplementaryRecord caught 2 of 8 because it read only the DOI and never the title.
//
// The direction of failure is asymmetric and the asymmetry decides the design. Excluding a record
// costs a merge that will not be proposed -- a missed match the user can still make by hand.
// FAILING to exclude one lets an erratum be merged into the article it corrects, which destroys
// the distinction between them in a write. So coverage should be generous, and the cost of that
// generosity -- a real article wrongly excluded -- is what the false-positive guards below pin.

const item = (title, doi = '') => ({
  key: 'K',
  libraryID: 1,
  itemType: 'journalArticle',
  getField: (field) => ({ title, DOI: doi }[field] || '')
});

// Every entry is a convention a publisher actually uses, not a hypothetical.
const CORRECTION_TITLES = [
  'Erratum: Flux shifts in green algae',
  'Erratum to "Flux shifts in green algae"',
  'Erratum regarding previously published articles',
  'Corrigendum: Flux shifts in green algae',
  'Corrigendum to Flux shifts in green algae',
  'Correction: Flux shifts in green algae',
  'Correction to: Flux shifts in green algae',
  'Publisher Correction: Flux shifts in green algae',
  'Author Correction: Flux shifts in green algae',
  'Retraction: Flux shifts in green algae',
  'Retraction notice to: Flux shifts in green algae',
  'Retracted: Flux shifts in green algae',
  'Withdrawn: Flux shifts in green algae',
  'Expression of concern: Flux shifts in green algae',
  'Editorial expression of concern: Flux shifts in green algae',
  'Addendum: Flux shifts in green algae'
];

test('every published correction convention is recognised', () => {
  for (const title of CORRECTION_TITLES) {
    assert.equal(isCorrectionNotice(item(title)), true, `must recognise: ${title}`);
  }
});

// The precision guards. "Correction" is the one notice word that is also an ordinary noun at the
// start of a research title, so it needs a separator before it counts; the others do not occur
// that way. A pattern keyed on a word alone catches real articles.
test('a research article whose title merely begins with one of those words is not a notice', () => {
  for (const title of [
    'Correction of refractive error in children: a trial',
    'Correction factors for atmospheric attenuation',
    'Corrections to the Standard Model at one loop',
    'Retraction of consent in clinical research ethics',
    'Addenda and corrigenda in early modern printing'
  ]) {
    assert.equal(isCorrectionNotice(item(title)), false, `must not flag the article: ${title}`);
  }
});

test('CONTROL: an ordinary title is not a notice', () => {
  assert.equal(isCorrectionNotice(item('Flux shifts in green algae under N limitation')), false);
  assert.equal(isCorrectionNotice(item('')), false);
});

const SUPPLEMENTARY = [
  ['Supplementary material for Flux shifts', ''],
  ['Supplementary data for Flux shifts', ''],
  ['Supplementary information', ''],
  ['Supplementary Figures and Tables', ''],
  ['Supporting information', ''],
  ['Supporting Information for Flux shifts', ''],
  ['Data Supplement', ''],
  ['Appendix A. Supplementary data', ''],
  ['Flux shifts in green algae', '10.1021/acs.jcim.6c00286.s001'],
  ['Flux shifts in green algae', '10.1371/journal.pone.0123456.s002'],
  ['Flux shifts in green algae', '10.7554/elife.12345.sa1'],
  ['Flux shifts in green algae', '10.1109/tpami.2026.3726307/mm1']
];

test('a supplementary record is recognised by its title as well as its DOI', () => {
  for (const [title, doi] of SUPPLEMENTARY) {
    assert.equal(isSupplementaryRecord(item(title, doi)), true, `must recognise: ${title} ${doi}`);
  }
});

// "Supplementary motor area" is a brain region, so a leading "supplementary" cannot be enough on
// its own -- the noun that follows is what distinguishes the record from the research.
test('a research article about something supplementary is not a supplementary record', () => {
  for (const title of [
    'Supplementary motor area activation during bimanual movement',
    'Supplementary feeding in preterm infants: a randomised trial',
    'Supporting young carers in secondary education',
    'Supplementary cementitious materials in low-carbon concrete'
  ]) {
    assert.equal(isSupplementaryRecord(item(title)), false, `must not flag the article: ${title}`);
  }
});

// Springer writes "Retraction Note to:" and the pattern accepted only "notice", so four real
// retraction notices in the measured corpus fell through -- a near-miss rather than a missing
// convention. These are corrections, so they belong here and not with the referring records.
test('a retraction NOTE is a correction notice, as a retraction notice already was', () => {
  for (const title of [
    'Retraction Note: ILF-LSTM: enhanced loss function in LSTM',
    'Retraction Note to: Engineering Bacillus licheniformis as a platform',
    'Retraction note: low phytate soybean using CRISPR-cas 9',
    'Correction note to: Flux shifts in green algae',
    'Retraction notes: Flux shifts in green algae'
  ]) {
    assert.equal(isCorrectionNotice(item(title)), true, `must flag the notice: ${title}`);
  }
});

// The guard the separator exists for: "note" must mark the title as being ABOUT another work, so a
// real article opening with the word is untouched. Measured: two such titles in the corpus.
test('CONTROL: an article whose title merely contains "note" is not a correction notice', () => {
  for (const title of [
    'Note on the John Transform for Object Classification',
    'Notes on the geometry of metabolic networks',
    'A note on retraction rates in the life sciences',
    'Noteworthy retractions of 2025'
  ]) {
    assert.equal(isCorrectionNotice(item(title)), false, `must not flag the article: ${title}`);
  }
});

test('CONTROL: an ordinary article with an ordinary DOI is not supplementary', () => {
  assert.equal(isSupplementaryRecord(item('Flux shifts in green algae', '10.1038/s41586-025-08628-5')), false);
  assert.equal(isSupplementaryRecord(item('Flux shifts in green algae', '')), false);
});

// The narrowing that consolidating the candidacy predicates introduced, pinned here because it was
// never stated: the standalone command now excludes what the health scan has always excluded.
test('both commands refuse a correction notice and a supplementary record', () => {
  const live = (title, doi) => ({
    ...item(title, doi),
    deleted: false,
    isRegularItem: () => true,
    isTopLevelItem: () => true
  });
  for (const [title, doi] of [['Erratum: Flux shifts in green algae', ''], ['Supporting information', ''], ['Flux shifts', '10.1021/acs.jcim.6c00286.s001']]) {
    assert.equal(isDuplicateMergeCandidate(live(title, doi)), false, `scan must refuse: ${title}`);
    assert.equal(isComparableZoteroItem(live(title, doi)), false, `standalone must refuse: ${title}`);
  }
});

test('CONTROL: both commands still accept an ordinary article', () => {
  const live = {
    ...item('Flux shifts in green algae', '10.1/x'),
    deleted: false,
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
  assert.equal(isDuplicateMergeCandidate(live), true);
  assert.equal(isComparableZoteroItem(live), true);
});
