const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchArxivMetadata, fetchCrossrefMetadata, enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

test('fetchArxivMetadata returns null for non-ok responses', async () => {
  const result = await fetchArxivMetadata('2401.12345', {
    fetchImpl: async () => ({ ok: false, json: async () => ({}) })
  });
  assert.equal(result, null);
});

test('fetchCrossrefMetadata returns null for non-ok responses', async () => {
  const result = await fetchCrossrefMetadata('10.1/x', {
    fetchImpl: async () => ({ ok: false, json: async () => ({}) })
  });
  assert.equal(result, null);
});

test('enrichMetadataFromResolvers tolerates resolver failures and keeps base metadata', async () => {
  const base = { title: 'Keep', DOI: '10.1/x', extra: 'arXiv:2401.12345' };
  const out = await enrichMetadataFromResolvers(base, {
    fetchArxiv: async () => { throw new Error('network'); },
    fetchCrossref: async () => ({ title: 'Crossref Title' })
  });
  assert.equal(out.title, 'Crossref Title');
  assert.equal(out.DOI, '10.1/x');
});
