const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchArxivMetadata, fetchCrossrefMetadata, enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

function mockFetch(response) {
  return async () => ({ ok: true, json: async () => response });
}

test('fetchArxivMetadata queries arXiv Atom API and maps response shape', async () => {
  let requestedUrl = '';
  const data = await fetchArxivMetadata('2401.12345', {
    fetchImpl: async (url) => {
      requestedUrl = url;
      return {
        ok: true,
        text: async () => `<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry>
              <id>http://arxiv.org/abs/2401.12345v2</id>
              <title> Sample
                Paper </title>
              <summary> Summary
                text </summary>
              <author><name>Ada Lovelace</name></author>
              <author><name>Alan Turing</name></author>
            </entry>
          </feed>`
      };
    }
  });

  assert.equal(requestedUrl, 'https://export.arxiv.org/api/query?id_list=2401.12345&max_results=1');
  assert.equal(data.title, 'Sample Paper');
  assert.deepEqual(data.creators, ['Ada Lovelace', 'Alan Turing']);
  assert.equal(data.abstractNote, 'Summary text');
  assert.equal(data.arxivId, '2401.12345');
  // This was a deepEqual over the whole object, so adding a field to the parser broke it even
  // though every property it cared about was unchanged -- the repo's own rule about comparing
  // properties rather than whole objects. The feed here carries no arxiv:doi, and the empty
  // string is the parser saying so; see tests/arxiv-published-doi.test.js.
  assert.equal(data.DOI, '', 'a feed without arxiv:doi reports no DOI');
});

test('fetchCrossrefMetadata maps Crossref works message response shape', async () => {
  const data = await fetchCrossrefMetadata('10.1000/test', {
    fetchImpl: mockFetch({
      status: 'ok',
      message: {
        title: ['Crossref Title'],
        issued: { 'date-parts': [[2024]] },
        URL: 'https://doi.org/10.1000/test'
      }
    })
  });

  assert.deepEqual(data, {
    title: 'Crossref Title',
    year: '2024',
    url: 'https://doi.org/10.1000/test',
    DOI: '10.1000/test'
  });
});

test('enrichMetadataFromResolvers merges non-empty fields from arXiv and crossref', async () => {
  const base = { title: 'Old', DOI: '10.1000/test', extra: 'arXiv:2401.12345' };
  const out = await enrichMetadataFromResolvers(base, {
    fetchArxiv: async () => ({ title: 'Arxiv Title', abstractNote: 'Abstract' }),
    fetchCrossref: async () => ({ year: '2025', title: '' })
  });

  assert.deepEqual(out, {
    title: 'Arxiv Title',
    DOI: '10.1000/test',
    extra: 'arXiv:2401.12345',
    abstractNote: 'Abstract',
    year: '2025',
    // The registry-confirmed published DOI travels beside the merged fields rather than inside
    // them, because mergeNonBlank would overwrite the item's own DOI with it. Empty here: arXiv
    // returned no `arxiv:doi`, and an empty answer is "unknown", never "not published".
    publishedDoi: ''
  });
});
