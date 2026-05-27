const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fetchOpenAlexMetadata,
  fetchOpenAlexMetadataForItem,
  hydrateFromOpenAlexWork,
  hydrateZoteroMetadataFromOpenAlexWork
} = require('../plugin/core/openalex');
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

test('hydrateZoteroMetadataFromOpenAlexWork maps safe Zotero metadata fields', () => {
  const metadata = hydrateZoteroMetadataFromOpenAlexWork({
    display_name: 'OpenAlex Title',
    publication_date: '2024-05-20',
    language: 'en',
    ids: { doi: 'https://doi.org/10.1000/test' },
    primary_location: {
      landing_page_url: 'https://example.org/paper',
      source: { display_name: 'Journal of Tests' }
    },
    biblio: { volume: '12', issue: '3', first_page: '10', last_page: '20' },
    abstract_inverted_index: { Hello: [0], world: [1] },
    authorships: [
      { author: { display_name: 'Ada Lovelace' } },
      { author: { display_name: 'Alan Turing' } }
    ]
  });

  assert.deepEqual(metadata, {
    title: 'OpenAlex Title',
    date: '2024-05-20',
    DOI: '10.1000/test',
    url: 'https://example.org/paper',
    publicationTitle: 'Journal of Tests',
    volume: '12',
    issue: '3',
    pages: '10-20',
    language: 'en',
    abstractNote: 'Hello world',
    creators: [
      { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' },
      { firstName: 'Alan', lastName: 'Turing', creatorType: 'author' }
    ]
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

test('fetchOpenAlexMetadata retries transient API failures', async () => {
  let attempts = 0;
  const md = await fetchOpenAlexMetadata('10.1000/test', {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 2) return { ok: false, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          results: [{ display_name: 'Paper', publication_year: 2022, ids: { doi: 'https://doi.org/10.1000/test' } }]
        })
      };
    }
  });

  assert.equal(attempts, 2);
  assert.equal(md.title, 'Paper');
});

test('fetchOpenAlexMetadataForItem falls back to high-confidence title search', async () => {
  let requestedUrl = '';
  const md = await fetchOpenAlexMetadataForItem(
    { title: 'Exact Paper Title', year: '2024' },
    {
      fetchImpl: async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          json: async () => ({
            results: [
              {
                display_name: 'Different Paper',
                publication_year: 2024,
                ids: { doi: 'https://doi.org/10.1000/nope' }
              },
              {
                display_name: 'Exact Paper Title',
                publication_year: 2024,
                publication_date: '2024-01-01',
                ids: { doi: 'https://doi.org/10.1000/exact' }
              }
            ]
          })
        };
      }
    }
  );

  assert.ok(requestedUrl.includes('search=Exact%20Paper%20Title'));
  assert.equal(md.DOI, '10.1000/exact');
  assert.equal(md.matchSource, 'title');
});

test('fetchOpenAlexMetadataForItem rejects low-confidence title search matches', async () => {
  const md = await fetchOpenAlexMetadataForItem(
    { title: 'Exact Paper Title', year: '2024' },
    {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          results: [
            {
              display_name: 'Almost Paper Title',
              publication_year: 2024,
              ids: { doi: 'https://doi.org/10.1000/nope' }
            }
          ]
        })
      })
    }
  );

  assert.equal(md, null);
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
