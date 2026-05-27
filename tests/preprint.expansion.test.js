const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPreprintSource, PREPRINT_SOURCES, fetchPreprintMetadata } = require('../plugin/core/preprints');

test('detect additional preprint sources', () => {
  assert.equal(detectPreprintSource({ url: 'https://www.researchsquare.com/article/rs-12345/v1' }), 'researchsquare');
  assert.equal(detectPreprintSource({ url: 'https://www.authorea.com/users/1/articles/2' }), 'authorea');
  assert.equal(detectPreprintSource({ url: 'https://hal.science/hal-01234567v1' }), 'hal');
  assert.equal(detectPreprintSource({ url: 'https://zenodo.org/records/12345' }), 'zenodo');
});

test('registry includes expanded sources', () => {
  for (const s of ['researchsquare','authorea','hal','zenodo']) assert.ok(PREPRINT_SOURCES[s]);
});

test('expanded DOI-backed sources dispatch to crossref', async () => {
  const md = await fetchPreprintMetadata({ source: 'researchsquare', doi: '10.21203/rs.3.rs-12345/v1' }, {
    fetchCrossref: async (doi) => ({ DOI: doi, title: 'RS' })
  });
  assert.equal(md.title, 'RS');
});
