const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchJsonWithRetry, resetCircuitBreakers } = require('../plugin/core/common');

// The circuit breaker in core/common.js keeps its state per host for the life of the
// process, and these tests drive consecutive failures against one host on purpose. Without
// this the breaker opens partway through the file and the later tests measure the breaker
// instead of what they were written for -- which is what happened when it was added:
// three tests here failed on 'is not being called' rather than on their own subject.
// `node --test` isolates files from each other, so only within-file state needs clearing.
test.beforeEach(() => resetCircuitBreakers());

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

// This asserted null for an exhausted HTTP 500, which is a conflation: a
// server that will not answer is not a record that is not there, and returning the same value for
// both is what let the updater tell the user their library needs nothing while OpenAlex was down.
// A transient status now reports unavailability once the attempts are spent.
test('fetchJsonWithRetry reports unavailability after retries are exhausted', async () => {
  await assert.rejects(
    () => fetchJsonWithRetry('http://x', {
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      retries: 2,
      baseDelayMs: 0
    }),
    (error) => {
      assert.equal(error.name, 'ServiceUnavailableError');
      assert.match(error.message, /HTTP 500/);
      return true;
    }
  );
});

test('fetchJsonWithRetry returns null for a status that will not change', async () => {
  let attempts = 0;
  const data = await fetchJsonWithRetry('http://x', {
    fetchImpl: async () => { attempts += 1; return { ok: false, status: 404, json: async () => ({}) }; },
    retries: 3,
    baseDelayMs: 0
  });
  assert.equal(data, null);
  assert.equal(attempts, 1, 'a 404 is an answer, so it is not retried');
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
