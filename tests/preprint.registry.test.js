const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectPreprintSource,
  extractPreprintContext,
  fetchPreprintMetadata,
  PREPRINT_SOURCES
} = require('../plugin/core/preprints');

test('detectPreprintSource identifies arxiv, biorxiv, medrxiv, chemrxiv, osf, ssrn', () => {
  assert.equal(detectPreprintSource({ url: 'https://arxiv.org/abs/2401.12345', extra: '' }), 'arxiv');
  assert.equal(detectPreprintSource({ url: 'https://www.biorxiv.org/content/10.1101/2024.01.01.123456v1', extra: '' }), 'biorxiv');
  assert.equal(detectPreprintSource({ url: 'https://www.medrxiv.org/content/10.1101/2024.05.15.24307420v2', extra: '' }), 'medrxiv');
  assert.equal(detectPreprintSource({ url: 'https://chemrxiv.org/engage/chemrxiv/article-details/abc', extra: 'DOI:10.26434/chemrxiv-2024-xyz' }), 'chemrxiv');
  assert.equal(detectPreprintSource({ url: 'https://osf.io/abcd1', extra: '' }), 'osf');
  assert.equal(detectPreprintSource({ url: 'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=1234567', extra: '' }), 'ssrn');
});

test('extractPreprintContext derives source identifiers', () => {
  const ctx = extractPreprintContext({
    url: 'https://www.biorxiv.org/content/10.1101/2024.01.01.123456v1',
    extra: 'DOI: 10.1101/2024.01.01.123456'
  });
  assert.equal(ctx.source, 'biorxiv');
  assert.equal(ctx.doi, '10.1101/2024.01.01.123456');
});

test('fetchPreprintMetadata delegates to crossref for DOI-backed sources', async () => {
  const md = await fetchPreprintMetadata(
    { source: 'medrxiv', doi: '10.1101/2024.05.15.24307420' },
    {
      fetchCrossref: async (doi) => ({ title: 'Preprint Title', DOI: doi, year: '2024' })
    }
  );
  assert.equal(md.title, 'Preprint Title');
  assert.equal(md.DOI, '10.1101/2024.05.15.24307420');
});

test('registry exports supported sources', () => {
  for (const s of ['arxiv', 'biorxiv', 'medrxiv', 'chemrxiv', 'osf', 'ssrn']) {
    assert.ok(PREPRINT_SOURCES[s]);
  }
});
