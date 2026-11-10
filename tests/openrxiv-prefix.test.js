const test = require('node:test');
const assert = require('node:assert/strict');

const { isPreprintDoi, preprintSourceFromDoi, PREPRINT_SOURCES } = require('../plugin/core/preprints');
const { recordVerdict, EVIDENCE_TIERS, classifyDuplicateGroup } = require('../plugin/core/duplicate-classes');
const { conflictsOnPublishedIdentifier, isTitleAndCreatorMatch } = require('../plugin/core/duplicates');

// The identifier veto left two registrars unsettled and refused to guess them. They were checked at the registrar,
// and the answers decided three of them against being added.
//
//   10.64898   openRxiv (Crossref member 54368). 60 sampled works are all `posted-content` /
//              `preprint`, institution bioRxiv (46) or medRxiv (14). bioRxiv's and medRxiv's DOI
//              prefix since openRxiv took over their operation. ADDED.
//   10.1364    Optica Publishing Group. `10.1364/opticaopen.*` IS `posted-content`/`preprint`,
//              but the same prefix carries Optics Express and the rest of their journals, so the
//              PREFIX cannot say which. Not added -- and only 1 record in the library carries it,
//              which is not enough to justify a suffix mechanism the model does not have.
//   10.25934   Vivli. resourceTypeGeneral `Project`, resourceType `Data Request`. Not a preprint
//              server at all, so the identifier veto splitting its two same-titled records was right.
//   10.25949   Macquarie University. `Dissertation` / `Thesis` -- an institutional repository.
//   10.57844   Astera Institute. `Other` / `Article`, not a preprint. 124 of its 137 records here
//              are TYPED preprint, which is the Zotero Connector guessing, not the registrar
//              saying so -- exactly the signal an earlier audit showed cannot be trusted.
//
// The library's own itemType is what nominated these; the registrar is what settled them. Four of
// the five nominations were wrong, which is the whole reason the rule is to ask the registrar.

test('openRxiv’s prefix is a preprint registrar’s, and it reads as bioRxiv', () => {
  for (const doi of [
    '10.64898/2026.05.20.726735',
    '10.64898/2026.09.25.754573.full',
    'https://doi.org/10.64898/2026.06.02.729723'
  ]) {
    assert.ok(isPreprintDoi(doi), doi);
  }
  assert.equal(preprintSourceFromDoi('10.64898/2026.05.20.726735'), 'biorxiv');
});

// The convention this follows, stated in the module: a prefix serving two servers sits on ONE of
// them and the host tells them apart. 10.1101 already does exactly this for bioRxiv and medRxiv.
test('the prefix sits on bioRxiv alone, as 10.1101 does, because it serves medRxiv too', () => {
  assert.deepEqual([...PREPRINT_SOURCES.biorxiv.doiPrefixes].sort(), ['10.1101', '10.64898']);
  assert.deepEqual([...PREPRINT_SOURCES.medrxiv.doiPrefixes], [], 'the host is what identifies medRxiv');
});

// Negative knowledge, recorded so the next reader does not re-nominate these from the itemType
// counts. Each was checked at its registry and the registry did not confirm a preprint server.
test('CONTROL: the four prefixes checked and NOT confirmed stay out', () => {
  const rejected = {
    '10.1364/opticaopen.30741737.v1': 'Optica: the prefix also carries their journals',
    '10.1364/oe.586289': 'Optics Express, same prefix',
    '10.25934/pr00012126': 'Vivli, a Data Request',
    '10.25949/32764719': 'Macquarie University, a thesis',
    '10.57844/arcadia-gsbx-phd2': 'Astera Institute, Other/Article'
  };
  for (const [doi, why] of Object.entries(rejected)) {
    assert.equal(isPreprintDoi(doi), false, `${doi} -- ${why}`);
  }
});

test('CONTROL: every prefix that was already recognised still is', () => {
  for (const doi of [
    '10.48550/arXiv.1512.03385', '10.1101/2023.03.15.532863', '10.26434/chemrxiv-2025-f1hgn',
    '10.2139/ssrn.1', '10.21203/rs.3.rs-6209794/v1', '10.20944/preprints202604.0428.v1',
    '10.36227/techrxiv.176800434', '10.22541/au.1', '10.31234/osf.io/x', '10.32388/qeios.1', '10.7287/peerj.1'
  ]) {
    assert.ok(isPreprintDoi(doi), doi);
  }
  for (const doi of ['10.1038/s41586-025-08628-5', '10.1016/j.jcp.2022.111722', '10.1109/tcad.2025.3531776']) {
    assert.equal(isPreprintDoi(doi), false, doi);
  }
});

// ------------------------------------------------------------------ what the addition reaches

// 2,638 of the 2,716 records carrying this prefix are typed preprint; the other 78 are not, and
// those are now mis-typing candidates at tier 1 -- the registrar's own statement about its
// identifier, not an inference from the record's fields.
test('a journalArticle carrying an openRxiv DOI is now a tier-1 mis-typing candidate', () => {
  const verdict = recordVerdict({ key: 'A', libraryID: 1, itemType: 'journalArticle', DOI: '10.64898/2026.05.20.726735' });
  assert.equal(verdict.says, 'preprint');
  assert.equal(verdict.tier, EVIDENCE_TIERS.REGISTRAR);
  assert.equal(verdict.contradicted, true);
});

test('CONTROL: an openRxiv DOI beside a real venue is still a published paper', () => {
  const verdict = recordVerdict({
    key: 'A', libraryID: 1, itemType: 'journalArticle',
    DOI: '10.64898/2026.05.20.726735', publicationTitle: 'Nature Methods', pages: '1-12'
  });
  assert.equal(verdict.says, 'published', 'published evidence still outranks the identifier');
});

test('an openRxiv preprint beside its published record is now the preprintAndPublished class', () => {
  const group = classifyDuplicateGroup([
    { key: 'A', libraryID: 1, itemType: 'preprint', DOI: '10.64898/2026.05.20.726735' },
    { key: 'B', libraryID: 1, itemType: 'journalArticle', DOI: '10.1038/s42256-024-00975-8', publicationTitle: 'Nature Machine Intelligence' }
  ]);
  assert.equal(group.kind, 'preprintAndPublished');
  assert.equal(group.mergeable, false);
});

// An earlier measurement found this pair shape the commonest thing a DOI veto would have broken. With the
// prefix recognised they do not conflict at all, so neither veto can reach them.
test('two openRxiv DOIs, one a full-text variant, no longer read as conflicting publications', () => {
  const fp = (doi) => ({ doi, isbn: '', year: '', title: 'a discriminating title here', arxivId: '' });
  assert.equal(
    conflictsOnPublishedIdentifier(fp('10.64898/2026.05.20.726735'), fp('10.64898/2026.05.20.726735.full')),
    false
  );
});

// The consequence the prefix change shipped and did not record: recognising a prefix WIDENS the title
// route, because `isPreprintDoi` is read by `conflictsOnPublishedIdentifier` and by
// `yearsTooFarApart`, and `isTitleAndCreatorMatch` consults both. So every pair carrying such a
// DOI loses two vetoes at once.
//
// Measured on the library copy, one instrument held constant across three trees: the title route
// groups 5,983 pairs at the two earlier trees and 6,082 from `5207f28` -- **+99 pairs, +43 of them same-type
// and so mergeable** -- and 185 of today's pairs have a 10.64898 DOI on one side.
//
// The existing test above covers TWO openRxiv DOIs. The shape that actually removed the veto for
// those 185 is ONE openRxiv DOI beside a published one, and nothing covered it. This is a
// characterisation test, not a red-first one: the behaviour already ships. Its worth is the
// control -- take the prefix away and it fails, which is what makes the widening visible to the
// next person who adds a prefix.
const titleRoutePair = (doi) => ({
  title: 'a discriminating title here',
  doi,
  isbn: '',
  year: '2026',
  arxivId: '',
  abstract: '',
  creators: ['lovelace|a']
});

test('one openRxiv DOI beside a published one lets the title route group the pair', () => {
  const preprint = titleRoutePair('10.64898/2026.05.20.726735');
  const published = titleRoutePair('10.1038/s41586-025-08628-5');

  assert.equal(
    conflictsOnPublishedIdentifier(preprint, published),
    false,
    'one side being a preprint registrar\'s DOI is what stops this counting as a conflict'
  );
  assert.equal(
    isTitleAndCreatorMatch(preprint, published),
    true,
    'so the title route reaches a pair it would otherwise have vetoed -- the prefix widened it by 99'
  );
});

// The guard that keeps the widening bounded: two genuinely published DOIs still conflict, so the
// route is wider only for pairs a registrar explains.
test('CONTROL: two published DOIs still conflict, so the title route still vetoes them', () => {
  const left = titleRoutePair('10.1038/s41586-025-08628-5');
  const right = titleRoutePair('10.1234/some.other.journal');

  assert.equal(conflictsOnPublishedIdentifier(left, right), true);
  assert.equal(isTitleAndCreatorMatch(left, right), false);
});

// And the year veto, the second of the two the prefix removed: a preprint explains a gap of more than one
// year, so the same pair groups across a three-year gap where two published records would not.
test('the year veto is the other one a recognised prefix removes', () => {
  const preprint = { ...titleRoutePair('10.64898/2026.05.20.726735'), year: '2023' };
  const published = titleRoutePair('10.1038/s41586-025-08628-5');
  assert.equal(isTitleAndCreatorMatch(preprint, published), true, 'a preprint explains the gap');

  const publishedOld = { ...titleRoutePair('10.1038/s41586-022-00000-0'), year: '2023' };
  assert.equal(
    isTitleAndCreatorMatch(publishedOld, published),
    false,
    'two published records three years apart are two records'
  );
});
