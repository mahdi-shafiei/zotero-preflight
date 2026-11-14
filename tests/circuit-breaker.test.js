const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fetchJsonWithRetry,
  resetCircuitBreakers,
  circuitBreakerState,
  ServiceUnavailableError
} = require('../plugin/core/common');

// The last of four items still open. A host that hangs rather than refusing
// costs about 30 s per item serially at the shipped retries: 3 / timeoutMs: 10000 / concurrency: 1
// -- roughly 50 minutes for a 100-item selection -- and every item reports its own "lookup failed"
// row where one would say more.
//
// Three constraints, each with tests below, and each of them a measured hazard rather than a
// preference:
//
//   1. Count only the unavailability class. 401/402/403 throw the same error class, so counting
//      them means one expired USPTO key (ODP deletes a key unused for 90 days) opens the breaker
//      and the plugin reports EVERY patent as unavailable when the cause is one credential.
//   2. An open breaker must throw the same class, never return null. Returning null would make an
//      open breaker read as "no record", which is exactly the unavailable-as-absent defect this repository spent a
//      change removing.
//   3. A reset hook, because the state is module-level. `node --test` gives each test file its own
//      process -- measured, two files printed different pids -- so state cannot leak between
//      files, but it leaks freely between tests in one file.

const response = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

/** A fetch that always answers with one status, counting how many times it was asked. */
function counting(status, body) {
  const state = { calls: 0 };
  state.impl = async () => {
    state.calls += 1;
    return response(status, body);
  };
  return state;
}

const URL_A = 'https://api.openalex.org/works?filter=doi:x';
const URL_B = 'https://api.crossref.org/works/y';
// retries: 1 keeps each call to a single attempt, so "calls" counts calls and not attempts.
const opts = (impl, circuit) => ({ fetchImpl: impl, retries: 1, baseDelayMs: 1, timeoutMs: 50, circuit });

const expectUnavailable = async (promise, note) => {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ServiceUnavailableError, `${note}: expected ServiceUnavailableError, got ${error?.name}`);
    return true;
  }, note);
};

test.beforeEach(() => resetCircuitBreakers());

// CONTROL. Without this, every "the breaker opened" test below could pass because the fetch was
// never reached for some unrelated reason.
test('CONTROL: a healthy host is called, and the breaker records no failures', async () => {
  const fetcher = counting(200, { results: [] });
  const data = await fetchJsonWithRetry(URL_A, opts(fetcher.impl));
  assert.deepEqual(data, { results: [] });
  assert.equal(fetcher.calls, 1);
  assert.equal(circuitBreakerState('api.openalex.org').failures, 0);
  assert.equal(circuitBreakerState('api.openalex.org').open, false);
});

test('the breaker opens after the threshold of consecutive unavailable calls, and then stops calling', async () => {
  const fetcher = counting(503);
  const circuit = { failureThreshold: 3 };

  for (let i = 1; i <= 3; i += 1) {
    await expectUnavailable(fetchJsonWithRetry(URL_A, opts(fetcher.impl, circuit)), `call ${i}`);
  }
  assert.equal(fetcher.calls, 3, 'the first three calls must actually reach the host');
  assert.equal(circuitBreakerState('api.openalex.org').open, true);

  // The fourth fails without a request.
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(fetcher.impl, circuit)), 'call 4');
  assert.equal(fetcher.calls, 3, 'an open breaker must not call the host');
});

// Constraint 2.
test('an open breaker throws unavailability and never returns null', async () => {
  const fetcher = counting(503);
  const circuit = { failureThreshold: 1 };
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(fetcher.impl, circuit)), 'opening call');

  let settled = 'did not settle';
  try {
    settled = await fetchJsonWithRetry(URL_A, opts(fetcher.impl, circuit));
  } catch (error) {
    settled = error;
  }
  assert.ok(settled instanceof ServiceUnavailableError, `an open breaker returned ${JSON.stringify(settled)}`);
  assert.match(settled.message, /not being called/);
});

// Constraint 1, the one with a measured cost behind it.
test('credentials refusals never open the breaker', async () => {
  const circuit = { failureThreshold: 2 };
  for (const status of [401, 402, 403]) {
    resetCircuitBreakers();
    const refused = counting(status);
    for (let i = 0; i < 4; i += 1) {
      await expectUnavailable(fetchJsonWithRetry(URL_A, opts(refused.impl, circuit)), `HTTP ${status} call ${i}`);
    }
    assert.equal(refused.calls, 4, `HTTP ${status} must keep reaching the host`);
    assert.equal(circuitBreakerState('api.openalex.org').open, false, `HTTP ${status} opened the breaker`);
    assert.equal(circuitBreakerState('api.openalex.org').failures, 0, `HTTP ${status} counted as a failure`);
  }
});

// A decision stated rather than inherited: a 429 counts. The budget is per IP and
// shared with everything else on the machine, so a rate limit is the service saying stop, and
// continuing to ask is what holds the throttle open.
test('a rate limit counts toward the breaker', async () => {
  const limited = counting(429);
  const circuit = { failureThreshold: 2 };
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(limited.impl, circuit)), 'first 429');
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(limited.impl, circuit)), 'second 429');
  assert.equal(circuitBreakerState('api.openalex.org').open, true);
  assert.equal(limited.calls, 2);
});

test('a success resets the count, so intermittent failures never open it', async () => {
  const circuit = { failureThreshold: 3 };
  const bad = counting(503);
  const good = counting(200, { results: [] });

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'fail 1');
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'fail 2');
  assert.equal(circuitBreakerState('api.openalex.org').failures, 2);

  await fetchJsonWithRetry(URL_A, opts(good.impl, circuit));
  assert.equal(circuitBreakerState('api.openalex.org').failures, 0, 'a success must clear the run');

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'fail 3');
  assert.equal(circuitBreakerState('api.openalex.org').open, false);
});

// A 404 is the service answering "not here". That is a healthy service, so it clears the run as a
// 200 does -- otherwise a scan over records a registry genuinely lacks would open the breaker.
test('an answered absence is health, not failure', async () => {
  const circuit = { failureThreshold: 2 };
  const bad = counting(503);
  const absent = counting(404);

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'fail 1');
  assert.equal(await fetchJsonWithRetry(URL_A, opts(absent.impl, circuit)), null);
  assert.equal(circuitBreakerState('api.openalex.org').failures, 0);
  assert.equal(circuitBreakerState('api.openalex.org').open, false);
});

test('one host opening leaves the others alone', async () => {
  const circuit = { failureThreshold: 1 };
  const bad = counting(503);
  const good = counting(200, { results: [] });

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'open A');
  assert.equal(circuitBreakerState('api.openalex.org').open, true);
  assert.equal(circuitBreakerState('api.crossref.org').open, false);

  assert.deepEqual(await fetchJsonWithRetry(URL_B, opts(good.impl, circuit)), { results: [] });
  assert.equal(good.calls, 1, 'a different host must still be called');
});

// opossum's half-open: after resetTimeout, ONE trial runs; success closes, failure reopens. The
// clock is injected rather than slept on, because a test that sleeps for a timeout is the kind
// that fails on a loaded machine rather than on a defect.
test('after the reset window one trial runs, and succeeding closes the breaker', async () => {
  let clock = 1_000;
  const circuit = { failureThreshold: 1, resetMs: 500, now: () => clock };
  const bad = counting(503);
  const good = counting(200, { results: [] });

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'open it');
  assert.equal(circuitBreakerState('api.openalex.org').open, true);

  clock += 499;
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'still inside the window');
  assert.equal(bad.calls, 1, 'nothing may be called before the window elapses');

  clock += 2;
  assert.deepEqual(await fetchJsonWithRetry(URL_A, opts(good.impl, circuit)), { results: [] });
  assert.equal(good.calls, 1, 'the trial call must reach the host');
  assert.equal(circuitBreakerState('api.openalex.org').open, false, 'a successful trial closes it');
  assert.equal(circuitBreakerState('api.openalex.org').failures, 0);
});

test('a failing trial reopens the breaker for another full window', async () => {
  let clock = 1_000;
  const circuit = { failureThreshold: 1, resetMs: 500, now: () => clock };
  const bad = counting(503);

  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'open it');
  clock += 501;
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'the trial');
  assert.equal(bad.calls, 2, 'the trial must reach the host');
  assert.equal(circuitBreakerState('api.openalex.org').open, true, 'a failed trial reopens it');

  clock += 10;
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'after the failed trial');
  assert.equal(bad.calls, 2, 'the window must start again, so no further call goes out');
});

// Constraint 3.
test('resetCircuitBreakers clears every host, which is what keeps these tests independent', async () => {
  const circuit = { failureThreshold: 1 };
  const bad = counting(503);
  await expectUnavailable(fetchJsonWithRetry(URL_A, opts(bad.impl, circuit)), 'open A');
  await expectUnavailable(fetchJsonWithRetry(URL_B, opts(bad.impl, circuit)), 'open B');
  assert.equal(circuitBreakerState('api.openalex.org').open, true);
  assert.equal(circuitBreakerState('api.crossref.org').open, true);

  resetCircuitBreakers();
  assert.equal(circuitBreakerState('api.openalex.org').open, false);
  assert.equal(circuitBreakerState('api.crossref.org').open, false);
  assert.equal(circuitBreakerState('api.openalex.org').failures, 0);
});

// Constraint 2 again, but at the only level where it matters to a user: what the preview says.
// The tests above assert the error class; this one asserts that an open breaker reaches the
// preview as a FAILED lookup, never an absence: the distinction the whole fetch layer exists to keep.
// Driven through the production entry point rather than the helper, so the breaker is in the same
// path a command would put it in.
test('an open breaker reaches the preview as a failed lookup, never as "no match"', async () => {
  const { fetchOpenAlexMetadataForItem } = require('../plugin/core/openalex');
  const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');

  const down = async () => response(503);
  const item = {
    key: 'A',
    libraryID: 1,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'A paper', DOI: '10.1/x' }[field] || ''),
    getCreators: () => [],
    getTags: () => [],
    getCollections: () => []
  };
  const runtime = {
    fetchOpenAlexMetadataForItem: (metadata) => fetchOpenAlexMetadataForItem(metadata, { fetchImpl: down, timeoutMs: 50 })
  };

  for (let i = 0; i < 5; i += 1) await createOpenAlexUpdateRepairPlan([item], runtime);
  assert.equal(circuitBreakerState('api.openalex.org').open, true, 'the run above should have opened it');

  const plan = await createOpenAlexUpdateRepairPlan([item], runtime);
  const labels = plan.actions.map((action) => action.label);
  assert.deepEqual(labels, ['OpenAlex lookup failed']);
  assert.ok(
    !labels.some((label) => /no (openalex )?match/i.test(label)),
    'an open breaker must never read as absence'
  );
  assert.match(plan.actions[0].changes[0].reason, /is not being called/);
});

test('an unknown host is reported as one breaker, not as a crash', () => {
  const state = circuitBreakerState('nothing-has-asked-about-this-host');
  assert.equal(state.open, false);
  assert.equal(state.failures, 0);
});
