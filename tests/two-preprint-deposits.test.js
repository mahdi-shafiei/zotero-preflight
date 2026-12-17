const test = require('node:test');
const assert = require('node:assert/strict');

const { findDuplicateCandidateGroups } = require('../plugin/core/health');
const { contradictsOnTitleAndIdentifier, fingerprintItem } = require('../plugin/core/duplicates');
const { comparableFromItem } = require('../plugin/core/health');

// Six unrelated arXiv preprints -- *Reformer*, *MLLM-FL*, *RANDONET*, *SINDybrid* and two
// more -- each with its own DOI, all carrying one 1,709-character abstract about the
// magnetophoresis of metal ions that belongs to none of them, were offered as a single `sameType`
// merge. Every guard missed it for its own reason: the frequency bound and the data-defect rule
// both want more than ten records and it has six; the classifier gate accepts what the classifier
// accepts; and the abstract-alone veto needs `conflictsOnPublishedIdentifier`, which exempts preprint DOIs -- so a
// library of preprints was the one place it could not reach.
//
// The exemption is right and stays: a preprint and its published version are SUPPOSED to carry
// different DOIs, and that is the class the repair pipeline exists for. What is added is narrower
// -- two DOIs from the SAME preprint registrar that are not versions of one deposit. Two arXiv
// deposits are two different submissions; nothing else about the veto changes.
//
// This is the shape rather than something simpler because each half alone fails, and both were
// re-measured: a title-difference veto alone destroys 315 groups the abstract route exists for, and a
// DOI-difference veto alone fires on `X` beside `X.full`, on versioned article DOIs, and on a
// journal beside its own preprint. Those all have AGREEING titles, so the title clause excludes
// them before the identifier clause is consulted.
//
// Measured on the library copy at `20fde52`: of 1,253 mergeable groups the rule withholds **6**,
// covering 20 records, and all six were read -- two LaSDI papers, five unrelated bioRxiv
// preprints, the six arXiv papers above, two interpretability papers, three unrelated bioRxiv
// preprints, and two battery papers with consecutive DOIs.

const ABSTRACT = 'We present a numerical investigation of the magnetophoresis of metal ions in porous media, combining lattice Boltzmann transport with a finite element treatment of the applied field.';

const record = (key, fields) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'preprint',
  deleted: false,
  title: '',
  url: '',
  DOI: '',
  date: '2024',
  year: '2024',
  abstractNote: ABSTRACT,
  extra: '',
  creators: [],
  tags: [],
  collections: [],
  attachments: [],
  ...fields
});

const print = (item) => fingerprintItem(comparableFromItem(item));
const shapes = (items) => findDuplicateCandidateGroups(items)
  .map((group) => group.map((item) => item.key).sort().join(','))
  .sort();

// The two arXiv deposits at the centre of this defect, cut to the smallest pair that reproduces it.
const TWO_DEPOSITS = () => [
  record('A1', { title: 'Reformer: the efficient transformer', DOI: '10.48550/arXiv.2001.04451' }),
  record('A2', { title: 'Randonet: shallow networks with random projections', DOI: '10.48550/arXiv.2406.05470' })
];

test('CONTROL: the pair reaches the threshold on the shared abstract alone', () => {
  const [a, b] = TWO_DEPOSITS().map(print);

  assert.equal(a.abstract, b.abstract, 'the fixture must share one abstract, or it tests nothing');
  assert.notEqual(a.title, b.title);
  assert.notEqual(a.doi, b.doi);
});

test('two deposits at one preprint registrar, with differing titles, are a contradiction', () => {
  const [a, b] = TWO_DEPOSITS().map(print);

  assert.equal(contradictsOnTitleAndIdentifier(a, b), true);
});

test('the scan forms no group from them', () => {
  assert.deepEqual(shapes(TWO_DEPOSITS()), []);
});

// Everything below is a control on what the rule must NOT touch.

test('a preprint beside its published version still groups, titles and DOIs differing', () => {
  const pair = [
    record('P1', { title: 'Kalman filtering on cell complexes', DOI: '10.48550/arXiv.2501.11111' }),
    record('P2', {
      itemType: 'journalArticle',
      title: 'Topological Kalman filtering on cell complexes',
      DOI: '10.1109/tsp.2025.3312345'
    })
  ];

  assert.deepEqual(shapes(pair), ['P1,P2'], 'the exemption for a preprint beside its publication is the reason the veto has one');
});

test('two versions of one deposit still group', () => {
  const pair = [
    record('V1', { title: 'Expert-guided multi-objective optimization', DOI: '10.1101/2025.06.03.656243' }),
    record('V2', { title: 'Expert-guided multi-objective optimization of synthetic routes', DOI: '10.1101/2025.06.03.656243v2' })
  ];

  assert.deepEqual(shapes(pair), ['V1,V2'], 'a version suffix is one deposit, not two');
});

test('deposits at different registrars still group, which is the preprint-to-preprint case', () => {
  const pair = [
    record('X1', { title: 'Image based phenotypic sorting of synthetic cells', DOI: '10.48550/arXiv.2502.22222' }),
    record('X2', { title: 'Image-based phenotypic sorting of synthetic cells and vesicles', DOI: '10.1101/2025.09.25.678515' })
  ];

  assert.deepEqual(shapes(pair), ['X1,X2']);
});

test('agreeing titles still group however the DOIs differ, which is the noise a DOI-only veto trips on', () => {
  const title = 'Screening and machine learning assisted prediction of translation';
  const pair = [
    record('N1', { title, DOI: '10.1101/2025.07.17.665026' }),
    record('N2', { title, DOI: '10.1101/2025.07.17.665026.full' })
  ];

  assert.deepEqual(shapes(pair), ['N1,N2'], 'one deposit and its full-text variant must survive');
});

test('a shared arXiv id still overrides the title-and-identifier veto', () => {
  // `arxivId` is a FIELD on the health snapshot, derived by bootstrap -- `comparableFromItem`
  // injects no reader and falls back to `item.arxivId`. A fixture that sets only the url
  // carries no id at all, which is how the first draft of this control failed for the wrong
  // reason.
  const pair = [
    record('S1', { title: 'Dynamic loss balancing for joint SOH prediction', DOI: '10.48550/arXiv.2607.18329', url: 'https://arxiv.org/abs/2607.18329', arxivId: '2607.18329' }),
    record('S2', { title: 'Physics guided masked multi task network for batteries', DOI: '10.48550/arXiv.2607.18330', url: 'https://arxiv.org/abs/2607.18329', arxivId: '2607.18329' })
  ];
  const [a, b] = pair.map(print);

  assert.equal(a.arxivId, b.arxivId, 'the fixture must give both records one arXiv id');
  assert.equal(contradictsOnTitleAndIdentifier(a, b), false, 'a shared arXiv id says these are one work, and that still wins');
});
