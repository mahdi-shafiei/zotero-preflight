const test = require('node:test');
const assert = require('node:assert/strict');

const {
  groupDuplicates,
  similarityScore,
  contradictsOnTitleAndIdentifier
} = require('../plugin/core/duplicates');

// An open item from an earlier audit, and the investigation changed what the fix is.
//
// `abstract` is weighted 10 against a threshold of 10, so an identical discriminating abstract
// groups a pair on its own, with no rejection step of any kind. The audit recorded that as "326 pairs
// sharing an abstract while carrying two different published DOIs" and proposed applying
// `conflictsOnPublishedIdentifier` to the route. Both halves of that were wrong.
//
// **The count was measured over the wrong corpus.** It ran `fingerprintItem` over every item,
// while the pipeline filters by `isDuplicateMergeCandidate` first -- which already excludes
// supplementary records. Through `findDuplicateCandidateGroups` the real figure is 188 groups.
//
// **And a DOI conflict alone is the wrong test.** Reading those 188: the conflict is mostly a
// DATA signal rather than evidence of two different papers --
//
//   10.64898/X          beside  10.64898/X.full         the same deposit, full-text variant
//   10.7554/elife.N     beside  10.7554/elife.N.1       the same article, versioned
//   10.1364/oe.586289   beside  10.1364/opticaopen...   a journal beside its own preprint
//   10.1029/2025ms004969 beside a MANGLED concatenation of two DOIs
//
// All of those should group, and a DOI veto breaks every one.
//
// What separates the false merges is that the TITLES also contradict. Measured over the groups the
// pipeline actually forms:
//
//   315 groups  titles differ, identifiers agree   <- the abstract is RIGHT: "Topological Kalman
//                                                     Filtering on Cell Complexes" beside "Kalman
//                                                     Filtering on Cell Complexes", a LaTeX-escaped
//                                                     title beside its twin, "Flexynesis:" beside
//                                                     "Flexynesis: Flexynesis:"
//    27 groups  titles differ AND identifiers conflict
//
// All 27 were read. 24 are false merges: twelve unrelated EMNLP papers sharing a boilerplate
// abstract, five different textbooks, an article grouped with its own two peer-review reports, two
// editions of one book, five supplementary parts of one paper. 3 would be wrongly split, and each
// of those traces to a preprint registrar the plugin does not know (10.1364/opticaopen, 10.25934)
// or to a title field holding an author list -- causes to fix at the source, not by weakening this.
//
// So it takes TWO contradictions to overturn an identical abstract, never one.

const LONG_ABSTRACT = 'The genetic architecture of nitrogen assimilation was mapped across sixty '
  + 'strains using flux balance analysis and isotope labelling of central carbon metabolism.';

const rec = (key, fields = {}) => ({
  key,
  libraryID: 1,
  title: 'A self adaptive weighting scheme for physics informed networks',
  year: '2024',
  DOI: '',
  ISBN: '',
  arxivId: '',
  abstractNote: LONG_ABSTRACT,
  creators: [],
  ...fields
});

const grouped = (a, b) => groupDuplicates([a, b]).length === 1;

// ------------------------------------------------------------------ the false merge

test('an identical abstract does not group a pair whose titles AND DOIs both contradict', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { title: 'Trojvlm backdoor attack against vision language models', DOI: '10.1007/978-3-031-73650-6_27' }),
    rec('BBBBBBBB', { title: 'Towards multi modal transformers in federated learning', DOI: '10.1007/978-3-031-72633-0_13' })
  ), false, 'two unrelated conference papers sharing a boilerplate abstract');
});

test('two editions of one book, and five different textbooks, stop being one group', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { title: 'Cell culture bioprocess engineering', ISBN: '9780817645823' }),
    rec('BBBBBBBB', { title: 'Cell culture bioprocess engineering second edition', ISBN: '9783540121794' })
  ), false);
});

test('an article does not absorb its own peer review reports', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { title: 'Synthetic dataset to study the performance of perovskite solar cells', DOI: '10.12688/f1000research.168996.2' }),
    rec('BBBBBBBB', { title: 'Peer review report for synthetic dataset to study perovskite performance', DOI: '10.5256/f1000research.189916.r426082' })
  ), false);
});

// ------------------------------------------------------------------ what must keep grouping

// 315 groups, and the route's entire reason for existing: an abstract catches the pair whose
// titles do not match exactly. Every one of these is a real pair from the library.
test('CONTROL: differing titles alone never stop the abstract, which is the route’s whole job', () => {
  const pairs = [
    ['Topological kalman filtering on cell complexes', 'Kalman filtering on cell complexes'],
    ['Foundations of Schrodinger bridges for generative modelling', 'Foundations of schr\\"odinger bridges for generative modelling'],
    ['Flexynesis a deep learning toolkit for bulk multi omics', 'Flexynesis Flexynesis a deep learning toolkit for bulk multi omics'],
    ['An encoding searching separation perspective on bi encoder search', 'Revisiting bi encoder neural search an encoding searching separation']
  ];
  for (const [left, right] of pairs) {
    assert.ok(
      grouped(rec('AAAAAAAA', { title: left }), rec('BBBBBBBB', { title: right })),
      `${left} / ${right}`
    );
  }
});

test('CONTROL: a version or full-text variant of one DOI still groups', () => {
  const variants = [
    ['10.64898/2026.05.20.726735', '10.64898/2026.05.20.726735.full'],
    ['10.7554/elife.109131', '10.7554/elife.109131.1'],
    ['10.12688/wellcomeopenres.16600.1', '10.12688/wellcomeopenres.16600.2']
  ];
  // Identical titles, because that is the shape these actually have in the library -- which is
  // precisely why none of them is among the 27. A DOI veto on its own would have split all three,
  // and that is the measurement that rejected the DOI veto. The first draft of this control gave
  // them DIFFERING titles, which is a shape the data does not contain: it invented the very
  // contradiction under test and then asserted the pair survived it.
  for (const [left, right] of variants) {
    assert.ok(grouped(
      rec('AAAAAAAA', { title: 'Large language model inference of macromolecular complexes', DOI: left }),
      rec('BBBBBBBB', { title: 'Large language model inference of macromolecular complexes', DOI: right })
    ), `${left} / ${right}`);
  }
});

test('CONTROL: a preprint beside its published version still groups', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { title: 'Protein bert a universal deep learning model of protein sequence', DOI: '10.1101/2021.05.24.445464' }),
    rec('BBBBBBBB', { title: 'Nadav Brandes Dan Ofer Yam Peleg and Michal Linial proteinbert', DOI: '10.1093/bioinformatics/btac020' })
  ), 'one side is a preprint registrar’s DOI, so the identifiers do not contradict');
});

// A shared arXiv id is a statement that these are one work, and it outranks a title difference.
// No pair on the measured library has this shape, so it is a correctness guard rather than a
// measured population -- but without it a preprint published twice would be split.
test('CONTROL: a shared arXiv id overrides the contradiction', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { title: 'Neural ordinary differential equations for irregular series', DOI: '10.1109/a.1', arxivId: '1806.07366' }),
    rec('BBBBBBBB', { title: 'A hierarchical treatment of irregular time series with neural odes', DOI: '10.1145/b.2', arxivId: '1806.07366' })
  ));
});

test('CONTROL: a title too generic to discriminate cannot contradict anything', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { title: 'Editorial', DOI: '10.1109/a.1' }),
    rec('BBBBBBBB', { title: 'Preface', DOI: '10.1145/b.2' })
  ), 'the discriminating-title floor gates the contradiction, as it gates the title route');
});

test('CONTROL: when the abstract is not the only evidence, nothing is withheld', () => {
  // A shared DOI is worth 10 on its own, so this pair never depended on the abstract.
  assert.ok(grouped(
    rec('AAAAAAAA', { title: 'One title entirely', DOI: '10.1/x' }),
    rec('BBBBBBBB', { title: 'Another title entirely', DOI: '10.1/x' })
  ));
});

test('CONTROL: a pair with no abstract in common is unaffected either way', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { title: 'Trojvlm backdoor attack against vision language models', DOI: '10.1007/a', abstractNote: LONG_ABSTRACT }),
    rec('BBBBBBBB', { title: 'Towards multi modal transformers', DOI: '10.1007/b', abstractNote: 'A different abstract entirely, long enough to be discriminating on its own terms.' })
  ), false, 'it never grouped: nothing reached the threshold');
});

// ------------------------------------------------------------------ the predicate itself

test('the contradiction is reported by its own predicate, so the reason is inspectable', () => {
  const left = { title: 'a discriminating title here', doi: '10.1109/a', isbn: '', arxivId: '' };
  const right = { title: 'a different discriminating title', doi: '10.1145/b', isbn: '', arxivId: '' };
  assert.equal(contradictsOnTitleAndIdentifier(left, right), true);
  assert.equal(contradictsOnTitleAndIdentifier(left, { ...right, title: left.title }), false, 'titles agree');
  assert.equal(contradictsOnTitleAndIdentifier(left, { ...right, doi: '10.1109/a' }), false, 'identifiers agree');
  assert.equal(contradictsOnTitleAndIdentifier(left, { ...right, doi: '10.48550/arxiv.1' }), false, 'a preprint DOI is no conflict');
  assert.equal(contradictsOnTitleAndIdentifier({ ...left, title: 'short' }, right), false, 'not discriminating');
});

test('CONTROL: the score and the weights are untouched by any of this', () => {
  const a = { title: 'a discriminating paper title', year: '2020', doi: '', arxivId: '', abstract: '' };
  assert.equal(similarityScore(a, { ...a }), 8);
  const withAbstract = { ...a, abstract: LONG_ABSTRACT.toLowerCase() };
  assert.equal(similarityScore(withAbstract, { ...withAbstract }), 18, 'abstract still carries 10');
});
