const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchJsonWithRetry } = require('../plugin/core/common');

test('fetchJsonWithRetry retries until success', async () => {
  let n = 0;
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async () => {
      n += 1;
      if (n < 3) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    retries: 3,
    baseDelayMs: 0
  });
  assert.deepEqual(data, { ok: true });
  assert.equal(n, 3);
});

test('fetchJsonWithRetry returns null after retries exhausted', async () => {
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
    retries: 2,
    baseDelayMs: 0
  });
  assert.equal(data, null);
});
