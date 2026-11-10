const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchOpenAlexMetadataForItem } = require('../plugin/core/openalex');

// OpenAlex changed under this plugin. The "polite pool" and its mailto parameter appear in neither
// the API overview nor the rate-limits-and-authentication page, and the live API's own meta.notice
// says: "No API key, so this request shares one free daily budget ($0.10) with everyone on your
// network's IP address". A free key raises that budget tenfold, raises the rate limit from 10 to
// 30 requests a second, and is required for cursor paging past the first page.
//
// So the mailto preference went and the key preference is wired. The key is OPTIONAL: blank still
// makes a working request, just a slower one on a shared budget.
//
// It travels as a bearer token rather than as a query parameter. OpenAlex documents both and says
// they "work identically", and a url ends up in debug logs and in preview rows -- which is why
// core/common.js already reduces a failed request to its host before reporting it.

function recordingFetch(body = { results: [] }) {
  const state = { calls: [] };
  state.impl = async (url, options) => {
    state.calls.push({ url, headers: options?.headers || null });
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return state;
}

const item = { DOI: '10.1103/physrevd.76.013009', title: 'Calculation of prompt diphoton production' };

test('a key is sent as a bearer token', async () => {
  const fetcher = recordingFetch();
  await fetchOpenAlexMetadataForItem(item, { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.equal(fetcher.calls.length, 1);
  assert.equal(fetcher.calls[0].headers.Authorization, 'Bearer secret-key');
});

test('CONTROL: the key never appears in the url', async () => {
  const fetcher = recordingFetch();
  await fetchOpenAlexMetadataForItem(item, { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.ok(!fetcher.calls[0].url.includes('secret-key'), fetcher.calls[0].url);
  assert.ok(!fetcher.calls[0].url.includes('api_key'), 'not even the parameter name');
});

test('CONTROL: with no key the request still goes, with no Authorization header', async () => {
  for (const apiKey of ['', '   ', undefined]) {
    const fetcher = recordingFetch();
    await fetchOpenAlexMetadataForItem(item, { fetchImpl: fetcher.impl, apiKey });
    assert.equal(fetcher.calls.length, 1, `a blank key must not stop the request: ${JSON.stringify(apiKey)}`);
    assert.equal(fetcher.calls[0].headers?.Authorization, undefined);
  }
});

test('CONTROL: a title search carries the key too, not only a DOI lookup', async () => {
  const fetcher = recordingFetch();
  await fetchOpenAlexMetadataForItem({ title: 'Some title', year: '2016' }, { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.equal(fetcher.calls[0].headers.Authorization, 'Bearer secret-key');
  assert.ok(!fetcher.calls[0].url.includes('secret-key'));
});
