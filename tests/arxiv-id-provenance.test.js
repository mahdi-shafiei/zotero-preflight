const test = require('node:test');
const assert = require('node:assert/strict');

const { extractArxivId } = require('../plugin/core/arxiv');
const { similarityScore, fingerprintItem, areDuplicateCandidates } = require('../plugin/core/duplicates');

// `extractArxivId` searched the whole of `extra` for an arXiv id, so it would return one
// written inside a sentence -- where the id refers to some OTHER work.
//
// Measured on the library copy, and verified at the registry rather than read off titles:
//
//   10.1103/f3tj-r882   LINX, arXiv 2408.14538, Phys. Rev. D 112(6)
//   10.1103/wspy-s948   its companion paper, arXiv 2408.14531, same issue, same five authors
//
// Two distinct articles. Both library records carry a doi.org url and NO arXiv link; the id came
// from a curation note that is identical on both and names both papers --
// `Listed as: Papers: arXiv:2408.14538, arXiv:2408.14531` -- so both records got 2408.14538 and the
// scan offered to merge two published papers. A second case: a repository record whose note gives
// another paper's link as the project `Homepage:`.
//
// 1,757 of 54,967 ids came from prose this way. The rule now: the record's own url, or a STRUCTURED
// `extra` line, which is Zotero's own convention -- the field marker begins the line. A mention
// inside a sentence is a reference to a work, not an identifier of this record, which holds even
// when it names the right paper: of the 45 prose cases that also carried their own 10.48550 DOI,
// 42 named the same work, and for those the DOI already carries the identity.

test('the record\'s own url is still the first and best source', () => {
  for (const [url, expected] of [
    ['https://arxiv.org/abs/2401.12345v2', '2401.12345'],
    ['https://arxiv.org/pdf/2401.12345.pdf', '2401.12345'],
    ['https://arxiv.org/abs/hep-th/9901001', 'hep-th/9901001']
  ]) {
    assert.equal(extractArxivId({ url, extra: '' }), expected, `url: ${url}`);
  }
});

test('a structured extra line is Zotero\'s own convention and is still read', () => {
  for (const [extra, expected] of [
    ['arXiv:2401.12345', '2401.12345'],
    ['arXiv: 2401.12345', '2401.12345'],
    ['arXiv:2401.12345v3', '2401.12345'],
    ['arXiv:2401.12345 [cs.LG]', '2401.12345'],
    ['Citation Key: smith2024\narXiv:2401.12345', '2401.12345'],
    ['arXiv:hep-th/9901001v3', 'hep-th/9901001']
  ]) {
    assert.equal(extractArxivId({ url: '', extra }), expected, `extra: ${JSON.stringify(extra)}`);
  }
});

// The legacy form is its own case because a structured-line rule written for `NNNN.NNNNN` drops it
// and reds `tests/arxiv.test.js`. Measured while planning this: exactly one library record would
// have been lost to that mistake, and the test above would have caught it.
// The subject-class form (`math.GT/0309136`) is deliberately NOT asserted: `ARXIV_ID_PART` has
// never matched it, and the library holds **0** such records against 10 in the plain legacy form.
// Widening the patterns is a separate change from deciding where an id may be read FROM.
test('the legacy identifier form survives the structured-line rule', () => {
  assert.equal(extractArxivId({ url: '', extra: 'arXiv:hep-th/9901001v3' }), 'hep-th/9901001');
  assert.equal(extractArxivId({ url: 'https://arxiv.org/abs/hep-th/9901001' }), 'hep-th/9901001');
});

// The two shapes that caused the false merges, verbatim from the library.
const CURATION_NOTE = 'Listed in Awesome JAXtronomy (https://github.com/JAXtronomy/awesome-JAXtronomy) '
  + 'under "Awesome-JAXtronomy > Cosmology" as of 2026-09-30. '
  + 'Listed as: Papers: arXiv:2408.14538, arXiv:2408.14531 Metadata source: arxiv.';
const REPO_NOTE = 'Listed in Awesome Scientific Datasets and LLMs (https://github.com/x/y) under '
  + '"Scientific Models" as of 2026-09-30. Listed as: CareGPT | 7B | LLaMA-2 | 2024.05; '
  + 'created 2023-08-13. Archived. Homepage: https://arxiv.org/abs/2307.10512 '
  + 'Metadata source: github-api. Repository: WangRongsheng/CareGPT.';

test('an id inside a sentence is a reference to a work, not this record\'s identifier', () => {
  assert.equal(extractArxivId({ url: '', extra: CURATION_NOTE }), null, 'a note naming two papers');
  assert.equal(extractArxivId({ url: '', extra: REPO_NOTE }), null, 'another work\'s link as a Homepage');
  for (const extra of [
    'See also arXiv:2401.12345 for the companion paper.',
    'Supersedes https://arxiv.org/abs/2401.12345',
    'Paper(s): https://arxiv.org/abs/2501.14379, https://doi.org/10.1016/j.landig.2025.01'
  ]) {
    assert.equal(extractArxivId({ url: '', extra }), null, `prose: ${JSON.stringify(extra.slice(0, 44))}`);
  }
});

// The record's own url still wins even when prose is present, so a correctly captured record is
// never made worse by a note someone appended to it.
test('a url is read even when the extra also carries prose', () => {
  assert.equal(
    extractArxivId({ url: 'https://arxiv.org/abs/2401.12345', extra: CURATION_NOTE }),
    '2401.12345',
    'the record\'s own link is the identifier; the note is not'
  );
});

test('no identifier anywhere is still null', () => {
  assert.equal(extractArxivId({ url: 'https://example.com', extra: 'notes' }), null);
  assert.equal(extractArxivId({}), null);
});

// The missing limit, which is the whole reason this is a defect and not a tidy-up. The arXiv
// weight is 9 and the year 2, so an id plus a matching year reaches 11 against a threshold of 10 --
// no agreement of title, DOI or creator required. Five tests assert that an arXiv-id pair DOES
// group and none asserted a bound, so the pair below was offered as a merge.
test('the pair that was offered as a merge is withheld, because neither id survives', () => {
  const record = (title, doi, extra) => fingerprintItem({
    title, DOI: doi, year: '2025', abstractNote: '', ISBN: '', creators: [],
    arxivId: extractArxivId({ url: '', extra }) || ''
  });
  const linx = record('linx a fast differentiable nucleosynthesis package', '10.1103/f3tj-r882', CURATION_NOTE);
  const companion = record('cosmological parameter estimation from a joint likelihood', '10.1103/wspy-s948', CURATION_NOTE);

  assert.equal(linx.arxivId, '', 'the note must not supply an identifier');
  assert.equal(similarityScore(linx, companion), 2, 'title and DOI disagree, so only the year is left');
  assert.equal(areDuplicateCandidates(linx, companion), false, 'two distinct published papers');
});

// CONTROL: the same pair, with the id taken from each record's own url, still groups -- so the rule
// above withholds a prose id and not the arXiv signal itself.
test('CONTROL: a genuinely shared arXiv id in the url still groups the pair', () => {
  const record = (title, url) => fingerprintItem({
    title, DOI: '', year: '2025', abstractNote: '', ISBN: '', creators: [],
    arxivId: extractArxivId({ url, extra: '' }) || ''
  });
  const a = record('one arxiv deposit captured twice', 'https://arxiv.org/abs/2401.12345');
  const b = record('one arxiv deposit under its later title', 'https://arxiv.org/abs/2401.12345');

  assert.equal(a.arxivId, '2401.12345');
  assert.equal(similarityScore(a, b), 11, 'arxivId 9 + year 2');
  assert.equal(areDuplicateCandidates(a, b), true);
});
