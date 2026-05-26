const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchArxivMetadata, fetchCrossrefMetadata, enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

function mockFetch(response) {
  return async () => ({ ok: true, json: async () => response });
}

test('fetchArxivMetadata maps arXiv API response shape', async () => {
  const data = await fetchArxivMetadata('2401.12345', {
    fetchImpl: mockFetch({
      title: 'Sample Paper',
      authors: ['Ada Lovelace', 'Alan Turing'],
      abstract: 'Summary'
    })
  });

  assert.deepEqual(data, {
    title: 'Sample Paper',
    creators: ['Ada Lovelace', 'Alan Turing'],
    abstractNote: 'Summary',
    arxivId: '2401.12345'
  });
});

test('fetchCrossrefMetadata maps DOI response shape', async () => {
  const data = await fetchCrossrefMetadata('10.1000/test', {
    fetchImpl: mockFetch({
      title: ['Crossref Title'],
      issued: { 'date-parts': [[2024]] },
      URL: 'https://doi.org/10.1000/test'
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
    year: '2025'
  });
});
