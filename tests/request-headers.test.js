const test = require('node:test');
const assert = require('node:assert/strict');

const { withRequestHeaders, fetchJsonWithRetry } = require('../plugin/core/common');

// `withRequestHeaders` exists because the second argument `fetchBodyWithRetry` hands a fetchImpl is
// a REQUEST INIT (`{ signal }`), not the AbortSignal, and both services that send a key were
// re-deriving that contract separately. core/patents.js got it wrong -- it read the second argument
// as the signal and spread it back as `{ signal }` -- so every live USPTO call died with
// "member signal is not of type AbortSignal", retried three times, and reported an unreachable API.
// Measured against the live api.uspto.gov on 2026-11-09.
//
// These tests assert the contract directly, so the next caller that needs a header has something
// to read that is not another caller.

// What the real `fetch` does that a lookup-table fake does not: validate its second argument.
function recordingFetch() {
  const state = { calls: [] };
  state.impl = async (url, options) => {
    const request = new Request(url, options || undefined);
    state.calls.push({ url, options, sentHeaders: request.headers });
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' };
  };
  return state;
}

test('the wrapped fetch builds a request fetch accepts', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { 'X-API-KEY': 'k' });
  const controller = new AbortController();
  await wrapped('https://example.org/x', { signal: controller.signal });
  assert.equal(inner.calls.length, 1);
  assert.equal(inner.calls[0].sentHeaders.get('x-api-key'), 'k');
});

test('the request init it was given survives, signal included', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { accept: 'application/json' });
  const controller = new AbortController();
  await wrapped('https://example.org/x', { signal: controller.signal, method: 'GET' });
  assert.equal(inner.calls[0].options.signal, controller.signal, 'the timeout must still apply');
  assert.equal(inner.calls[0].options.method, 'GET');
});

test('headers already on the init are kept alongside the added ones', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { 'X-API-KEY': 'k' });
  await wrapped('https://example.org/x', { headers: { accept: 'application/json' } });
  assert.equal(inner.calls[0].sentHeaders.get('accept'), 'application/json');
  assert.equal(inner.calls[0].sentHeaders.get('x-api-key'), 'k');
});

// fetchBodyWithRetry passes `undefined` when there is no signal to pass, so this is a real input.
test('an absent request init is not a crash', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { 'X-API-KEY': 'k' });
  await wrapped('https://example.org/x');
  assert.equal(inner.calls[0].sentHeaders.get('x-api-key'), 'k');
});

test('a blank value is dropped rather than sent empty', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { 'X-API-KEY': '', accept: 'application/json' });
  await wrapped('https://example.org/x');
  assert.equal(inner.calls[0].sentHeaders.get('x-api-key'), null);
  assert.equal(inner.calls[0].sentHeaders.get('accept'), 'application/json');
});

// Not an optimisation: the OpenAlex path depends on it. A keyless request must reach the shared
// free budget unwrapped rather than carrying a header that says nothing.
test('CONTROL: with nothing left to add, the fetchImpl is returned unchanged', () => {
  const inner = recordingFetch();
  for (const headers of [{}, undefined, { 'X-API-KEY': '' }, { a: '   ', b: null }]) {
    assert.equal(withRequestHeaders(inner.impl, headers), inner.impl, JSON.stringify(headers ?? null));
  }
});

// The trap found while writing this: testing the header VALUE for emptiness instead of the key
// means `Bearer ` (non-blank once trimmed to `Bearer`) is sent on every keyless request. The
// decision belongs to the caller, before the value is built, and core/openalex.js makes it there.
test('CONTROL: a bearer header is never sent with nothing after "Bearer"', async () => {
  const { fetchOpenAlexMetadata } = require('../plugin/core/openalex');
  for (const apiKey of ['', '   ', undefined, null]) {
    const inner = recordingFetch();
    await fetchOpenAlexMetadata('10.1234/x', { fetchImpl: inner.impl, apiKey });
    const sent = inner.calls[0].sentHeaders.get('authorization');
    assert.equal(sent, null, `key ${JSON.stringify(apiKey)} must add no Authorization header`);
  }
});

test('with a key the bearer header is there, and the request is still valid', async () => {
  const { fetchOpenAlexMetadata } = require('../plugin/core/openalex');
  const inner = recordingFetch();
  await fetchOpenAlexMetadata('10.1234/x', { fetchImpl: inner.impl, apiKey: ' tok ' });
  assert.equal(inner.calls[0].sentHeaders.get('authorization'), 'Bearer tok');
});

// End to end through the layer that defines the contract, which is what neither caller's own tests
// were doing. If fetchBodyWithRetry ever changes what it passes, this fails rather than the
// services failing in production.
test('through the retry layer, a wrapped fetchImpl receives a valid init with the signal', async () => {
  const inner = recordingFetch();
  const wrapped = withRequestHeaders(inner.impl, { 'X-API-KEY': 'k' });
  const body = await fetchJsonWithRetry('https://example.org/x', { fetchImpl: wrapped, retries: 1, baseDelayMs: 1 });
  assert.deepEqual({ ...body }, { ok: true });
  assert.equal(inner.calls.length, 1);
  assert.ok(inner.calls[0].options.signal instanceof AbortSignal, 'the retry layer supplies a real signal');
  assert.equal(inner.calls[0].sentHeaders.get('x-api-key'), 'k');
});
