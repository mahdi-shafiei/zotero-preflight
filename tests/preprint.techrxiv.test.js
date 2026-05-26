const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PREPRINT_SOURCES,
  detectPreprintSource,
  extractPreprintContext,
  fetchPreprintMetadata
} = require('../plugin/core/preprints');

test('detectPreprintSource identifies techrxiv URLs', () => {
  assert.equal(
    detectPreprintSource({ url: 'https://www.techrxiv.org/users/123/articles/987654-sample', extra: '' }),
    'techrxiv'
  );
});

test('extractPreprintContext parses DOI from TechRxiv metadata', () => {
  const ctx = extractPreprintContext({
    url: 'https://www.techrxiv.org/users/123/articles/987654-sample',
    extra: 'DOI: 10.36227/techrxiv.12345678.v1'
  });
  assert.equal(ctx.source, 'techrxiv');
  assert.equal(ctx.doi, '10.36227/techrxiv.12345678');
});

test('fetchPreprintMetadata dispatches TechRxiv to crossref', async () => {
  const md = await fetchPreprintMetadata(
    { source: 'techrxiv', doi: '10.36227/techrxiv.12345678' },
    { fetchCrossref: async (doi) => ({ DOI: doi, title: 'TechRxiv Paper' }) }
  );
  assert.equal(md.title, 'TechRxiv Paper');
  assert.equal(md.DOI, '10.36227/techrxiv.12345678');
});

test('registry exports techrxiv source', () => {
  assert.ok(PREPRINT_SOURCES.techrxiv);
});
