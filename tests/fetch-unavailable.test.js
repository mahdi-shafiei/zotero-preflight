const test = require('node:test');
const assert = require('node:assert/strict');

const { fetchJsonWithRetry, fetchTextWithRetry, resetCircuitBreakers } = require('../plugin/core/common');
const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');

// The circuit breaker in core/common.js keeps its state per host for the life of the
// process, and these tests drive consecutive failures against one host on purpose. Without
// this the breaker opens partway through the file and the later tests measure the breaker
// instead of what they were written for -- which is what happened when it was added:
// three tests here failed on 'is not being called' rather than on their own subject.
// `node --test` isolates files from each other, so only within-file state needs clearing.
test.beforeEach(() => resetCircuitBreakers());

// Unavailable is not absent. fetchBodyWithRetry never looked at the status: `if (res.ok) return body`, and
// anything else fell through the retry loop to null. So an offline, rate-limited or erroring
// OpenAlex returned exactly what a reachable-but-empty OpenAlex returns, and
// fetchOpenAlexMetadataForItem mapped both to null -- whereupon the updater reported "No OpenAlex
// match" and the user was told their library needs nothing.
//
// The reporting chain beyond that point was already right: the updater's catch reports a failed
// status AND pushes a reportOnly action with an issue, so the preview would have shown the failure.
// Only the fetch layer had to tell absence from unavailability, which is why this change is small.
//
// A terminal status is also no longer retried. A 404 will not become a 200, and burning three
// attempts on it delays the scan for nothing.

const response = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

function countingFetch(status, body) {
  const state = { attempts: 0 };
  state.impl = async () => {
    state.attempts += 1;
    return response(status, body);
  };
  return state;
}

test('a reachable response is returned as before', async () => {
  const fetcher = countingFetch(200, { results: [{ id: 'W1' }] });
  const data = await fetchJsonWithRetry('https://api.openalex.org/works', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 });
  assert.deepEqual(data, { results: [{ id: 'W1' }] });
  assert.equal(fetcher.attempts, 1);
});

test('a reachable but empty response is absence, not unavailability', async () => {
  const fetcher = countingFetch(200, { results: [] });
  const data = await fetchJsonWithRetry('https://api.openalex.org/works', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 });
  assert.deepEqual(data, { results: [] });
});

// A 404 is an answer: this identifier is not there. Retrying it three times just delays the scan.
test('a terminal status returns null on the first attempt, without retrying', async () => {
  // 401 and 403 are NOT in this list, and were until the plugin started talking to a keyed API.
  // See the credentials test below.
  for (const status of [400, 404, 410, 422]) {
    const fetcher = countingFetch(status);
    const data = await fetchJsonWithRetry('https://api.openalex.org/works', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 });
    assert.equal(data, null, `HTTP ${status} should read as absence`);
    assert.equal(fetcher.attempts, 1, `HTTP ${status} should not be retried`);
  }
});

// A rate limit or a server error is not an absence, and saying so is the whole point.
test('a transient status is retried and then reported as unavailable', async () => {
  for (const status of [408, 425, 500, 502, 503, 504]) {
    // Six consecutive failures against one host, which is more than the breaker's threshold, so
    // each status is its own scenario rather than the sixth measuring the breaker the first five
    // opened. The subject here is how ONE call is classified.
    resetCircuitBreakers();
    const fetcher = countingFetch(status);
    await assert.rejects(
      () => fetchJsonWithRetry('https://api.openalex.org/works', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 }),
      (error) => {
        assert.match(error.message, /unavailable/i);
        assert.match(error.message, new RegExp(String(status)));
        assert.equal(error.name, 'ServiceUnavailableError');
        return true;
      },
      `HTTP ${status} should be reported as unavailable`
    );
    assert.equal(fetcher.attempts, 3, `HTTP ${status} should use every attempt`);
  }
});

// Rate limits. A 429 is unavailability that retrying makes worse: measured against
// export.arxiv.org on 2026-11-08, the throttle answers with a 14-byte HTML body, from the CDN
// rather than the API, and carries NO Retry-After -- so there is nothing to wait for and no stated
// time to wait. The plugin issues these requests one at a time (the OpenAlex updater awaits each
// item in turn, and the arXiv enrichment defaults to concurrency 1), so it cannot be breaching a
// per-second allowance on its own; a 429 reports a budget that a 50ms backoff does not restore.
// Across a library-sized scan the retries are what hold the throttle open.
//
// It is NOT terminal in the sense a 404 is. Returning null here would re-create exactly the defect
// this fixed: the user would be told their library needs nothing.
test('a rate limit is reported as unavailable on the first attempt, without retrying', async () => {
  const fetcher = countingFetch(429);
  await assert.rejects(
    () => fetchJsonWithRetry('https://api.openalex.org/works', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 }),
    (error) => {
      assert.equal(error.name, 'ServiceUnavailableError');
      assert.match(error.message, /unavailable/i);
      assert.match(error.message, /429/);
      return true;
    }
  );
  assert.equal(fetcher.attempts, 1, 'a rate limit must not be retried');
});

test('a rate limit is not reported as an absence', async () => {
  const fetcher = countingFetch(429);
  const outcome = await fetchTextWithRetry('https://export.arxiv.org/api/query', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 })
    .then((value) => ({ value }), (error) => ({ error }));
  assert.ok(outcome.error, 'a rate limit must not resolve at all, least of all to null');
  assert.equal(outcome.error.name, 'ServiceUnavailableError');
});

// Credentials are not content. 401 and 403 say "not you", which answers nothing about whether the
// record exists -- and returning null told the user their patent was not at the USPTO when the
// truth was that their key had expired (ODP deletes a key unused for 90 days). Not retried,
// because another attempt with the same credentials gets the same answer.
test('refused credentials are reported as unavailable, on the first attempt', async () => {
  // 402 included: OpenAlex bills for some calls, so a spent budget is reachable and is not an
  // absence either.
  for (const status of [401, 402, 403]) {
    const fetcher = countingFetch(status);
    await assert.rejects(
      () => fetchJsonWithRetry('https://api.uspto.gov/api/v1/patent/applications/search', { fetchImpl: fetcher.impl, retries: 3, baseDelayMs: 1 }),
      (error) => {
        assert.equal(error.name, 'ServiceUnavailableError');
        assert.match(error.message, /credentials or budget refused/);
        assert.match(error.message, new RegExp(String(status)));
        return true;
      },
      `HTTP ${status} must not read as absence`
    );
    assert.equal(fetcher.attempts, 1, `HTTP ${status} must not be retried`);
  }
});

test('a network failure is reported as unavailable too', async () => {
  let attempts = 0;
  const impl = async () => { attempts += 1; throw new Error('getaddrinfo ENOTFOUND'); };
  await assert.rejects(
    () => fetchTextWithRetry('https://api.openalex.org/works', { fetchImpl: impl, retries: 2, baseDelayMs: 1 }),
    /unavailable/i
  );
  assert.equal(attempts, 2);
});

test('the message names the host and not the query, which can carry a mailto', async () => {
  const fetcher = countingFetch(503);
  await assert.rejects(
    () => fetchJsonWithRetry('https://api.openalex.org/works?filter=doi:10.1/x&mailto=someone@example.com', { fetchImpl: fetcher.impl, retries: 1, baseDelayMs: 1 }),
    (error) => {
      assert.match(error.message, /api\.openalex\.org/);
      assert.ok(!error.message.includes('someone@example.com'), 'must not echo the mailto');
      return true;
    }
  );
});

// The end this defect is about: what the user is told.
test('an unavailable OpenAlex is previewed as a failed lookup, not as nothing to do', async () => {
  const item = {
    key: 'AAAAAAAA',
    libraryID: 1,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'Flux shifts in green algae', date: '2026-01-01' }[field] || ''),
    getCreators: () => []
  };
  const progress = [];
  const plan = await createOpenAlexUpdateRepairPlan([item], {
    scope: { kind: 'selection', libraryID: 1 },
    reportProgress: (entry) => progress.push(`${entry.status}: ${entry.message}`),
    fetchOpenAlexMetadataForItem: async () => { const error = new Error('OpenAlex unavailable: api.openalex.org responded 429'); error.name = 'ServiceUnavailableError'; throw error; }
  });

  assert.ok(progress.some((line) => line.startsWith('failed:')), `expected a failed status, got ${JSON.stringify(progress)}`);
  assert.ok(!progress.some((line) => /No OpenAlex match/.test(line)), 'must not report an absence');
  const failure = plan.actions.find((action) => /lookup failed/i.test(action.label));
  assert.ok(failure, 'the preview must carry the failed lookup as an action');
  assert.deepEqual(failure.changes.map((change) => change.kind), ['reportOnly']);
  assert.ok(plan.issues.some((issue) => /lookup failed/i.test(issue.title)));
});

test('CONTROL: a genuine absence is still reported as no match', async () => {
  const item = {
    key: 'BBBBBBBB',
    libraryID: 1,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'Flux shifts in green algae', date: '2026-01-01' }[field] || ''),
    getCreators: () => []
  };
  const progress = [];
  const plan = await createOpenAlexUpdateRepairPlan([item], {
    scope: { kind: 'selection', libraryID: 1 },
    reportProgress: (entry) => progress.push(`${entry.status}: ${entry.message}`),
    fetchOpenAlexMetadataForItem: async () => null
  });
  assert.ok(progress.some((line) => /No OpenAlex match/.test(line)), JSON.stringify(progress));
  assert.equal(plan.actions.length, 0);
});
