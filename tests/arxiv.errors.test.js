const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchArxivMetadata, fetchCrossrefMetadata, enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

// A response that reports failure without a readable status cannot be classified, so it now
// reports unavailability rather than absence. These resolvers sit in a fallback chain
// whose every member is wrapped in safeResolve, so the chain still moves on to the next resolver;
// what changes is that a caller using one directly is told the service did not answer.
test('fetchArxivMetadata reports unavailability for a non-ok response', async () => {
  await assert.rejects(() => fetchArxivMetadata('2401.12345', {
    fetchImpl: async () => ({ ok: false, json: async () => ({}) })
  }), /unavailable/i);
  
});

// A response that reports failure without a readable status cannot be classified, so it now
// reports unavailability rather than absence. These resolvers sit in a fallback chain
// whose every member is wrapped in safeResolve, so the chain still moves on to the next resolver;
// what changes is that a caller using one directly is told the service did not answer.
test('fetchCrossrefMetadata reports unavailability for a non-ok response', async () => {
  await assert.rejects(() => fetchCrossrefMetadata('10.1/x', {
    fetchImpl: async () => ({ ok: false, json: async () => ({}) })
  }), /unavailable/i);
  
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
