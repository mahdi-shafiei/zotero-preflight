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

test('fetchJsonWithRetry retries thrown network failures', async () => {
  let attempts = 0;
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 2) throw new Error('temporary network failure');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    retries: 2,
    baseDelayMs: 0
  });

  assert.deepEqual(data, { ok: true });
  assert.equal(attempts, 2);
});

test('fetchJsonWithRetry retries body parsing failures', async () => {
  let attempts = 0;
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 2) {
        return { ok: true, status: 200, json: async () => { throw new Error('invalid json'); } };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    retries: 2,
    baseDelayMs: 0
  });

  assert.deepEqual(data, { ok: true });
  assert.equal(attempts, 2);
});

test('fetchJsonWithRetry times out hung fetch attempts and retries', async () => {
  const signals = [];
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async (_url, options = {}) => {
      signals.push(options.signal);
      if (signals.length === 1) return new Promise(() => {});
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    retries: 2,
    baseDelayMs: 0,
    timeoutMs: 5
  });

  assert.deepEqual(data, { ok: true });
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
});
