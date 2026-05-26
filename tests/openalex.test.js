const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchOpenAlexMetadata, hydrateFromOpenAlexWork } = require('../plugin/core/openalex');
const { enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

function mockFetch(response) {
  return async () => ({ ok: true, json: async () => response });
}

test('hydrateFromOpenAlexWork maps key fields', () => {
  const metadata = hydrateFromOpenAlexWork({
    display_name: 'OpenAlex Title',
    publication_year: 2023,
    ids: { doi: 'https://doi.org/10.1000/test' },
    primary_location: { landing_page_url: 'https://example.org/paper' }
  });

  assert.deepEqual(metadata, {
    title: 'OpenAlex Title',
    year: '2023',
    DOI: '10.1000/test',
    url: 'https://example.org/paper'
  });
});

test('fetchOpenAlexMetadata looks up by DOI and maps response', async () => {
  const md = await fetchOpenAlexMetadata('10.1000/test', {
    fetchImpl: mockFetch({
      results: [{ display_name: 'Paper', publication_year: 2022, ids: { doi: 'https://doi.org/10.1000/test' } }]
    })
  });

  assert.equal(md.title, 'Paper');
  assert.equal(md.DOI, '10.1000/test');
  assert.equal(md.year, '2022');
});

test('enrichMetadataFromResolvers uses OpenAlex fallback for DOI when crossref missing', async () => {
  const out = await enrichMetadataFromResolvers(
    { title: '', DOI: '10.1000/test', extra: '' },
    {
      fetchArxiv: async () => null,
      fetchCrossref: async () => null,
      fetchOpenAlex: async () => ({ title: 'From OpenAlex', DOI: '10.1000/test', year: '2024' })
    }
  );

  assert.equal(out.title, 'From OpenAlex');
  assert.equal(out.year, '2024');
});
