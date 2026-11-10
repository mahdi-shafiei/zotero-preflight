const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PREPRINT_SOURCES,
  detectPreprintSource,
  isPreprintDoi,
  preprintSourceFromDoi
} = require('../plugin/core/preprints');

// The registry already knew eleven servers, but `detectPreprintSource` read the url and extra
// only, with a single DOI test (ChemRxiv). Measured on the maintainer's library: 325 records typed
// conferencePaper or journalArticle are really preprints, and for many the ONLY evidence is the DOI
// -- 10.48550/arXiv…, 10.1101/…, 10.2139/ssrn… -- because the Zotero Connector captured a venue and
// a type but no preprint url. Those records were invisible to this module.
//
// The prefixes below are registrar prefixes, not inferences: 10.48550 arXiv · 10.1101 Cold Spring
// Harbor (bioRxiv and medRxiv both) · 10.26434 ChemRxiv · 10.36227 TechRxiv · 10.21203 Research
// Square · 10.2139 SSRN · 10.31234/10.31235/10.31223/10.31219 the OSF preprint servers ·
// 10.20944 Preprints.org · 10.22541 Authorea · 10.32388 Qeios · 10.7287 PeerJ Preprints.

test('a registrar DOI prefix identifies a preprint with no url at all', () => {
  for (const doi of [
    '10.48550/arXiv.2301.00001',
    '10.1101/2023.03.15.532863',
    '10.26434/chemrxiv-2023-abcde',
    '10.36227/techrxiv.12345678',
    '10.21203/rs.3.rs-1234567/v1',
    '10.2139/ssrn.4567890',
    '10.31234/osf.io/abcde',
    '10.31235/osf.io/abcde',
    '10.31223/X5ABCD',
    '10.31219/osf.io/abcde',
    '10.20944/preprints202301.0001.v1',
    '10.22541/au.123456789.12345678/v1',
    '10.32388/ABCDEF',
    '10.7287/peerj.preprints.1234v1'
  ]) {
    assert.equal(isPreprintDoi(doi), true, doi);
  }
});

test('a journal or conference DOI is not a preprint DOI', () => {
  for (const doi of [
    '10.1038/s41586-023-05769-3',
    '10.1016/j.cell.2019.05.027',
    '10.1145/3589335.3651526',
    '10.1088/2632-2153/acdb30',
    '10.1007/s00778-025-00949-1',
    '10.1126/science.aaf2403'
  ]) {
    assert.equal(isPreprintDoi(doi), false, doi);
  }
});

// The trap this measurement surfaced before the code was written. Zenodo is a general-purpose
// repository: the library's own `computerProgram` records carry 10.5281 DOIs, and treating that
// prefix as preprint evidence would relabel genuine software as a mis-typed preprint -- turning
// the classifier's class C (never merge) into class B (fix the type and merge). Zenodo stays host-detected.
test('CONTROL: a Zenodo DOI is not evidence of a preprint', () => {
  assert.equal(isPreprintDoi('10.5281/zenodo.21703792'), false);
  assert.equal(isPreprintDoi('10.5281/zenodo.19702877'), false);
  // Still a preprint source when the URL says so, exactly as before.
  assert.equal(detectPreprintSource({ url: 'https://zenodo.org/records/12345' }), 'zenodo');
});

// OSF mints 10.17605 for projects and registrations, which are not preprints.
test('CONTROL: an OSF project DOI is not a preprint DOI, though its preprint servers are', () => {
  assert.equal(isPreprintDoi('10.17605/OSF.IO/ABCDE'), false);
  assert.equal(isPreprintDoi('10.31234/osf.io/abcde'), true);
});

test('a version suffix and odd casing do not hide the prefix', () => {
  assert.equal(isPreprintDoi('10.48550/ARXIV.2301.00001V3'), true);
  assert.equal(isPreprintDoi('  10.48550/arXiv.2301.00001  '), true);
  assert.equal(isPreprintDoi('https://doi.org/10.48550/arXiv.2301.00001'), true);
});

test('CONTROL: nothing, or something that is not a DOI, is not a preprint DOI', () => {
  for (const value of ['', null, undefined, 'not a doi', '10.', 'arXiv:2301.00001', {}, 42]) {
    assert.equal(isPreprintDoi(value), false, JSON.stringify(value));
  }
});

test('the source is named from the DOI where the prefix belongs to one server', () => {
  assert.equal(preprintSourceFromDoi('10.48550/arXiv.2301.00001'), 'arxiv');
  assert.equal(preprintSourceFromDoi('10.2139/ssrn.4567890'), 'ssrn');
  assert.equal(preprintSourceFromDoi('10.21203/rs.3.rs-1234567'), 'researchsquare');
  assert.equal(preprintSourceFromDoi('10.1038/s41586-023-05769-3'), null);
});

// Cold Spring Harbor registers 10.1101 for bioRxiv AND medRxiv, so the DOI alone cannot say which.
// The registry answers the question it can answer rather than guessing the one it cannot.
test('a prefix two servers share names one of them, and the host decides', () => {
  assert.equal(isPreprintDoi('10.1101/2023.03.15.532863'), true);
  assert.equal(preprintSourceFromDoi('10.1101/2023.03.15.532863'), 'biorxiv');
  assert.equal(
    detectPreprintSource({ url: 'https://www.medrxiv.org/content/10.1101/2023.03.15.532863v1' }),
    'medrxiv',
    'the host is what distinguishes them'
  );
});

test('detectPreprintSource now accepts a doi, and the url still wins when both are present', () => {
  assert.equal(detectPreprintSource({ doi: '10.48550/arXiv.2301.00001' }), 'arxiv');
  assert.equal(detectPreprintSource({ doi: '10.2139/ssrn.4567890' }), 'ssrn');
  assert.equal(
    detectPreprintSource({ url: 'https://www.biorxiv.org/content/10.1101/x', doi: '10.48550/arXiv.1' }),
    'biorxiv',
    'a url is a stronger statement than a prefix'
  );
  assert.equal(detectPreprintSource({ doi: '10.1038/s41586-023-05769-3' }), null);
});

// Nothing that worked before may stop working: these are the existing suites' own cases.
test('CONTROL: url detection is unchanged for every server already registered', () => {
  const cases = {
    'https://arxiv.org/abs/2301.00001': 'arxiv',
    'https://www.biorxiv.org/content/10.1101/2023.01.01.000001v1': 'biorxiv',
    'https://www.medrxiv.org/content/10.1101/2023.01.01.23000001v1': 'medrxiv',
    'https://chemrxiv.org/engage/chemrxiv/article-details/abc': 'chemrxiv',
    'https://osf.io/abcde/': 'osf',
    'https://www.techrxiv.org/articles/preprint/x/12345678': 'techrxiv',
    'https://www.researchsquare.com/article/rs-12345/v1': 'researchsquare',
    'https://www.authorea.com/users/1/articles/2': 'authorea',
    'https://hal.science/hal-01234567v1': 'hal',
    'https://zenodo.org/records/12345': 'zenodo',
    'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1': 'ssrn'
  };
  for (const [url, expected] of Object.entries(cases)) {
    assert.equal(detectPreprintSource({ url }), expected, url);
  }
});

test('every registered source still declares whether it is DOI-backed', () => {
  for (const [name, entry] of Object.entries(PREPRINT_SOURCES)) {
    assert.equal(typeof entry.doiBacked, 'boolean', name);
  }
  // The servers an earlier audit named as missing are now registered.
  for (const added of ['preprintsorg', 'qeios', 'peerj', 'scielopreprints']) {
    assert.ok(PREPRINT_SOURCES[added], `${added} should be registered`);
  }
});
