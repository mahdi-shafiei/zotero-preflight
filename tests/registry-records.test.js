const test = require('node:test');
const assert = require('node:assert/strict');

const { crossrefWorkToRecord, dataciteToRecord, registryDoiOf } = require('../plugin/core/registry');

// Shaped as api.crossref.org/works answered on 2026-11-30 (`message.items[]`), trimmed to the
// fields read here. The author entries keep the keys Crossref sends beside the name, so a parser
// that reads the wrong one cannot pass by accident.
const ALPHAFOLD = Object.freeze({
  DOI: '10.1038/s41586-021-03819-2',
  type: 'journal-article',
  title: ['Highly accurate protein structure prediction with AlphaFold'],
  author: [
    { ORCID: 'https://orcid.org/0000-0001-6169-6580', 'authenticated-orcid': false, given: 'John', family: 'Jumper', sequence: 'first', affiliation: [] },
    { given: 'Richard', family: 'Evans', sequence: 'additional', affiliation: [] }
  ],
  issued: { 'date-parts': [[2021, 7, 15]] },
  'published-print': { 'date-parts': [[2021, 8, 26]] },
  'container-title': ['Nature'],
  volume: '596',
  issue: '7873',
  page: '583-589'
});

// Shaped as api.datacite.org/dois answered on 2026-11-30 (`data[]`) for an arXiv deposit.
const BEACON = Object.freeze({
  id: '10.48550/arxiv.2406.10391',
  type: 'dois',
  attributes: {
    doi: '10.48550/arxiv.2406.10391',
    titles: [{ title: 'BEACON: Benchmark for Comprehensive RNA Tasks and Language Models' }],
    creators: [
      { nameType: 'Personal', givenName: 'Yuchen', familyName: 'Ren', name: 'Ren, Yuchen', affiliation: [], nameIdentifiers: [] },
      { nameType: 'Personal', givenName: 'Zhiyuan', familyName: 'Chen', name: 'Chen, Zhiyuan', affiliation: [], nameIdentifiers: [] }
    ],
    publicationYear: 2024,
    container: {},
    publisher: 'arXiv',
    types: { resourceTypeGeneral: 'Preprint' }
  }
});

test('a Crossref work becomes a registry record with given and family names kept apart', () => {
  assert.deepEqual(crossrefWorkToRecord(ALPHAFOLD), {
    source: 'Crossref',
    type: 'journal-article',
    kind: 'published',
    versionLinks: [],
    DOI: '10.1038/s41586-021-03819-2',
    title: 'Highly accurate protein structure prediction with AlphaFold',
    creators: [
      { creatorType: 'author', firstName: 'John', lastName: 'Jumper' },
      { creatorType: 'author', firstName: 'Richard', lastName: 'Evans' }
    ],
    date: '2021-07-15',
    publicationTitle: 'Nature',
    volume: '596',
    issue: '7873',
    pages: '583-589'
  });
});

test('Crossref\'s markup is stripped from a title, and its entities decoded', () => {
  const record = crossrefWorkToRecord({ ...ALPHAFOLD, title: ['Gene regulation in <i>Drosophila</i> &amp; mice'] });
  assert.equal(record.title, 'Gene regulation in Drosophila & mice');
});

test('a Crossref author with only a name is a single-field creator', () => {
  const record = crossrefWorkToRecord({ ...ALPHAFOLD, author: [{ name: 'The AlphaFold Team', sequence: 'first', affiliation: [] }] });
  assert.deepEqual(record.creators, [{ creatorType: 'author', name: 'The AlphaFold Team' }]);
});

test('a partial Crossref date keeps only the parts it has', () => {
  assert.equal(crossrefWorkToRecord({ ...ALPHAFOLD, issued: { 'date-parts': [[2024]] } }).date, '2024');
  assert.equal(crossrefWorkToRecord({ ...ALPHAFOLD, issued: { 'date-parts': [[2024, 8]] } }).date, '2024-08');
  assert.equal(crossrefWorkToRecord({ ...ALPHAFOLD, issued: { 'date-parts': [[null]] } }).date, '');
});

test('a DataCite deposit becomes a registry record with given and family names kept apart', () => {
  assert.deepEqual(dataciteToRecord(BEACON), {
    source: 'DataCite',
    type: 'Preprint',
    kind: 'preprint',
    versionLinks: [],
    DOI: '10.48550/arxiv.2406.10391',
    title: 'BEACON: Benchmark for Comprehensive RNA Tasks and Language Models',
    creators: [
      { creatorType: 'author', firstName: 'Yuchen', lastName: 'Ren' },
      { creatorType: 'author', firstName: 'Zhiyuan', lastName: 'Chen' }
    ],
    date: '2024',
    publicationTitle: '',
    volume: '',
    issue: '',
    pages: ''
  });
});

test('a DataCite organisation is a single-field creator', () => {
  const record = dataciteToRecord({ ...BEACON, attributes: { ...BEACON.attributes, creators: [{ nameType: 'Organizational', name: 'CERN' }] } });
  assert.deepEqual(record.creators, [{ creatorType: 'author', name: 'CERN' }]);
});

test('a record is looked up by its DOI, or by arXiv\'s own DOI for an arXiv id', () => {
  assert.equal(registryDoiOf({ DOI: '10.1038/S41586-021-03819-2', arxivId: '2406.10391' }), '10.1038/s41586-021-03819-2');
  // arXiv registers every deposit at DataCite under 10.48550 (info.arxiv.org/help/doi).
  assert.equal(registryDoiOf({ DOI: '', arxivId: '2406.10391' }), '10.48550/arxiv.2406.10391');
  assert.equal(registryDoiOf({ DOI: '', arxivId: '' }), '');
});
