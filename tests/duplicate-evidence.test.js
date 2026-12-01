const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');
const { isMergeOffer } = require('./helpers/merge-offers');

// Measured 2026-11-30 on a 5,891-record collection holding every record Zotero's own Duplicate
// Items view flagged. Of the scan's 166 merge offers, ten were wrong, in three ways. Each case below
// is a synthetic replica of one of them; the identifiers are real registrations, the records are
// not the user's.
//
//   1. Two different bioRxiv deposits, both titled "bioRxiv", one boilerplate abstract: offered
//      as one record. The deposit veto exists, but only ran when both titles could tell papers
//      apart, so a placeholder title disarmed it.
//   2. A DOI stamped onto 113 unrelated records: the scan reports it as an impossible identifier,
//      and then kept the stamped record in each merge, trashing its clean twin, because any DOI
//      outranked none.
//   3. A preprint beside its published version, typed alike (both "preprint", or both
//      "conferencePaper"): offered as a plain merge, and twice the published record went to the
//      Trash. The classifier compared types, never the two DOIs.

const PLACEHOLDER_ABSTRACT = 'The growth of preprints in the life sciences has been reported widely, and this record carries the server landing text rather than its own abstract.';

function record(key, fields) {
  return {
    key,
    id: key.charCodeAt(0) * 1000 + key.charCodeAt(1) * 10 + key.charCodeAt(2),
    libraryID: 1,
    itemType: 'journalArticle',
    deleted: false,
    title: '',
    url: '',
    DOI: '',
    date: '',
    publicationTitle: '',
    venueField: '',
    abstractNote: '',
    extra: '',
    citationKey: '',
    tags: [],
    collections: ['COLL'],
    attachments: [],
    arxivId: '',
    ...fields
  };
}

const scan = (items) => createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 } });
const merges = (plan) => plan.actions.filter(isMergeOffer);
const groupOf = (plan, key) => plan.actions.find((action) => action.category === 'duplicates'
  && action.itemRefs.some((ref) => ref.key === key) && action.label !== 'Records sharing an impossible identifier');

// ------------------------------------------------------------------ 1. placeholder titles

test('two bioRxiv deposits sharing a placeholder title and abstract are not one record', async () => {
  const plan = await scan([
    record('AAA00001', { title: 'bioRxiv', date: '2019', DOI: '10.1101/2020.05.13.094953', abstractNote: PLACEHOLDER_ABSTRACT }),
    record('AAA00002', { title: 'bioRxiv', date: '2019', DOI: '10.1101/2020.03.23.002758', abstractNote: PLACEHOLDER_ABSTRACT })
  ]);
  assert.deepEqual(merges(plan), []);
  assert.equal(groupOf(plan, 'AAA00001'), undefined, 'no duplicate group at all: the only shared evidence is boilerplate');
});

// Not covered, on purpose: two PUBLISHED DOIs under a placeholder title. The veto's own docstring
// records that a published-DOI conflict alone fires on an article beside its own versioned DOI, and
// the measured case was the deposit one. Left for a measurement, not assumed.

test('CONTROL: a placeholder title does not stop one DOI grouping its two records', async () => {
  const plan = await scan([
    record('AAC00001', { title: 'bioRxiv', date: '2019', DOI: '10.1101/2020.05.13.094953', abstractNote: PLACEHOLDER_ABSTRACT }),
    record('AAC00002', { title: 'bioRxiv', date: '2019', DOI: '10.1101/2020.05.13.094953', abstractNote: PLACEHOLDER_ABSTRACT })
  ]);
  assert.equal(merges(plan).length, 1);
});

// ------------------------------------------------------------------ 2. an impossible identifier

// Eleven records carry one arXiv DOI -- more than a duplicate set can hold (MAX_DUPLICATE_SET_SIZE
// is 10) -- each with its own title and abstract, as a bibliography's references stamped with the
// citing paper's id are. One of them has a clean twin.
const STAMPED = '10.48550/arXiv.2505.06589';
const WGAN = 'Wasserstein generative adversarial networks for stable training';
const WGAN_ABSTRACT = 'We introduce a new algorithm named WGAN, an alternative to traditional GAN training, which improves the stability of learning and gets rid of mode collapse.';

function stampedLibrary() {
  const stamped = Array.from({ length: 10 }, (_, index) => record(`STP${String(index).padStart(5, '0')}`, {
    itemType: 'conferencePaper',
    title: `Unrelated reference number ${index} about topic ${index}`,
    date: `${2000 + index}`,
    DOI: STAMPED,
    abstractNote: `Reference ${index} studies a separate question entirely, with methods and results of its own that no other record here shares in any way.`
  }));
  // As the measured pair has them: the clean twin's Extra names the citing paper's arXiv id, which
  // marks it a preprint too, so "published" ties and the DOI decided -- for the stamped record.
  const wganStamped = record('WGANSTMP', {
    itemType: 'conferencePaper', title: WGAN, date: '2017', DOI: STAMPED, abstractNote: WGAN_ABSTRACT,
    url: 'https://proceedings.mlr.press/v70/arjovsky17a.html', extra: 'Registered title for this DOI: Optimal Transport for Machine Learners'
  });
  const wganClean = record('WGANCLEN', {
    itemType: 'conferencePaper', title: WGAN, date: '2017', abstractNote: WGAN_ABSTRACT,
    url: 'https://proceedings.mlr.press/v70/arjovsky17a.html', publicationTitle: 'International Conference on Machine Learning',
    extra: 'Reference [214] of "Optimal Transport for Machine Learners" (arXiv:2505.06589). Metadata from the author\'s BibTeX.'
  });
  return [...stamped, wganStamped, wganClean];
}

test('a merge never keeps the record that carries an impossible identifier', async () => {
  const plan = await scan(stampedLibrary());
  assert.ok(plan.actions.some((action) => action.label === 'Records sharing an impossible identifier'), 'the scan names the stamped DOI');
  const offer = merges(plan).find((action) => action.itemRefs.some((ref) => ref.key === 'WGANCLEN'));
  assert.ok(offer, JSON.stringify(plan.actions.map((action) => action.label)));
  const merge = offer.changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.equal(merge.survivor.key, 'WGANCLEN', 'the clean twin is kept');
  assert.deepEqual(merge.mergeFrom.map((ref) => ref.key), ['WGANSTMP']);
});

test('a merge never carries an impossible identifier onto the record it keeps', async () => {
  const plan = await scan(stampedLibrary());
  const offer = merges(plan).find((action) => action.itemRefs.some((ref) => ref.key === 'WGANCLEN'));
  const merge = offer.changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.equal(Object.hasOwn(merge.updates, 'DOI'), false, JSON.stringify(merge.updates));
});

// ------------------------------------------------------------------ 3. preprint beside published

const RINALMO = 'RiNALMo: General-Purpose RNA Language Models Can Generalize Well on Structure Prediction Tasks';
const RINALMO_ABSTRACT = 'While RNA has recently been recognized as an interesting small-molecule drug target, many challenges remain to be addressed before we take full advantage of it.';

test('two records typed preprint, one with an arXiv DOI and one with a journal DOI, merge into the journal one', async () => {
  const plan = await scan([
    record('RNAARXIV', { itemType: 'preprint', title: RINALMO, date: '2024', DOI: '10.48550/arxiv.2403.00043', abstractNote: RINALMO_ABSTRACT }),
    record('RNANATUR', { itemType: 'preprint', title: RINALMO, date: '2024', DOI: '10.1038/s41467-025-60872-5', abstractNote: RINALMO_ABSTRACT })
  ]);
  const offered = merges(plan);
  assert.equal(offered.length, 1, 'offered as the preprint merged into its published version');
  const merge = offered[0].changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.equal(merge.survivor.key, 'RNANATUR', 'the Nature Communications record must not go to the Trash as a duplicate');
  assert.deepEqual(merge.mergeFrom.map((ref) => ref.key), ['RNAARXIV']);
  assert.equal(offered[0].category, 'merges');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(offered[0].id));
  assert.equal(issue.evidence.duplicateClass, 'preprintAndPublished');
});

const AUTOPRESENT = 'AutoPresent: Designing Structured Visuals from Scratch';
const AUTOPRESENT_ABSTRACT = 'Designing structured visuals such as presentation slides is essential for communicative needs, necessitating both content creation and visual planning skills.';

test('two conference papers, one carrying an arXiv DOI, are a type correction, not a merge', async () => {
  const plan = await scan([
    record('APARXIV1', { itemType: 'conferencePaper', title: AUTOPRESENT, date: '2025', DOI: '10.48550/arXiv.2501.00912', abstractNote: AUTOPRESENT_ABSTRACT }),
    record('APCVPR01', { itemType: 'conferencePaper', title: AUTOPRESENT, date: '2025', DOI: '10.1109/CVPR52734.2025.00276', abstractNote: AUTOPRESENT_ABSTRACT })
  ]);
  assert.deepEqual(merges(plan), []);
  const group = groupOf(plan, 'APARXIV1');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(group.id));
  assert.equal(issue.evidence.duplicateClass, 'wrongType');
});

test('CONTROL: one work on two preprint servers is still offered as a merge', async () => {
  const plan = await scan([
    record('BCNARXIV', { itemType: 'preprint', title: 'BEACON: Benchmark for Comprehensive RNA Tasks and Language Models', date: '2024', DOI: '10.48550/arXiv.2406.10391', abstractNote: RINALMO_ABSTRACT }),
    record('BCNBIORX', { itemType: 'preprint', title: 'BEACON: Benchmark for Comprehensive RNA Tasks and Language Models', date: '2024', DOI: '10.1101/2024.06.22.600190', abstractNote: RINALMO_ABSTRACT })
  ]);
  assert.equal(merges(plan).length, 1);
});
