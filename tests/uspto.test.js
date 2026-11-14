const test = require('node:test');
const assert = require('node:assert/strict');

const { patentMetadataFromUspto, fetchUsptoPatentMetadata, usptoSearchNumber } = require('../plugin/core/patents');
const { resetCircuitBreakers } = require('../plugin/core/common');

// The USPTO half of patent support, behind a key.
//
// Getting a key is not "sign up": the Open Data Portal requires a USPTO.gov account AND a
// validated ID.me identity, which for anyone outside the United States means a video call with
// document submission; keys unused for 90 days are deleted. So the feature has to be completely
// inert without one -- no request, and no finding that implies a request failed -- and it has to
// treat a revoked key as unavailability rather than as "this patent does not exist".
//
// The response fixture below is USPTO's own published JSON sample from
// https://data.uspto.gov/apis/patent-file-wrapper/search, trimmed to the fields a Zotero patent
// record can take. Using their sample rather than an invented one matters here because NO LIVE
// CALL HAS BEEN MADE: a key is required to make one, and the mapping below is therefore verified
// against the publisher's documented shape and nothing stronger. That limit is stated in the PR
// and in the module.

const SAMPLE = {
  count: 1,
  patentFileWrapperDataBag: [
    {
      applicationNumberText: '18045436',
      applicationMetaData: {
        filingDate: '2022-10-10',
        grantDate: '2024-06-04',
        patentNumber: '12000000',
        inventionTitle: 'LABELED NUCLEOTIDE ANALOGS, REACTION MIXTURES, AND METHODS AND SYSTEMS FOR SEQUENCING',
        firstInventorName: 'Lubomir SEBO',
        firstApplicantName: 'Pacific Biosciences of California, Inc.',
        inventorBag: [
          { firstName: 'Lubomir', lastName: 'SEBO', inventorNameText: 'Lubomir SEBO' },
          { firstName: 'Gene', lastName: 'SHEN', inventorNameText: 'Gene SHEN' }
        ],
        applicantBag: [{ applicantNameText: 'Pacific Biosciences of California, Inc.' }]
      }
    }
  ]
};

// ------------------------------------------------------------------ the number the API wants

// Zotero holds "US10000000B2"; the API's own sample carries patentNumber "12000000" -- bare
// digits, no country code and no kind code. Searching with the stored form would find nothing.
test('the stored patent number is reduced to the digits the API indexes', () => {
  assert.equal(usptoSearchNumber('US10000000B2'), '10000000');
  assert.equal(usptoSearchNumber('US 10,000,000 B2'), '10000000');
  assert.equal(usptoSearchNumber('12000000'), '12000000');
});

test('CONTROL: a non-US patent is not looked up at a US office', () => {
  assert.equal(usptoSearchNumber('EP1234567A1'), '');
  assert.equal(usptoSearchNumber('WO2020123456A1'), '');
});

test('CONTROL: nothing usable yields nothing', () => {
  for (const value of ['', '   ', 'US', 'not a number', undefined]) {
    assert.equal(usptoSearchNumber(value), '');
  }
});

// ------------------------------------------------------------------ the mapping

test("USPTO's own sample maps onto the fields a Zotero patent carries", () => {
  const mapped = patentMetadataFromUspto(SAMPLE);
  assert.equal(mapped.applicationNumber, '18045436');
  assert.equal(mapped.filingDate, '2022-10-10');
  assert.equal(mapped.issueDate, '2024-06-04');
  assert.equal(mapped.assignee, 'Pacific Biosciences of California, Inc.');
  assert.deepEqual(mapped.creators, [
    { firstName: 'Lubomir', lastName: 'SEBO', creatorType: 'inventor' },
    { firstName: 'Gene', lastName: 'SHEN', creatorType: 'inventor' }
  ]);
});

// The response carries an inventionTitle, in capitals. Writing that over a title a human curated
// would be a downgrade, and the field policy would accept it as "not shorter", so it is not
// mapped at all. The same response carries no abstract, so the 25 items missing one stay missing.
test('CONTROL: the title is deliberately not mapped, and there is no abstract to map', () => {
  const mapped = patentMetadataFromUspto(SAMPLE);
  assert.equal(mapped.title, undefined, 'an ALL CAPS title is not an improvement');
  assert.equal(mapped.abstractNote, undefined, 'the search response carries none');
});

test('CONTROL: a response with nothing in it maps to nothing, rather than to empty fields', () => {
  for (const response of [null, undefined, {}, { count: 0, patentFileWrapperDataBag: [] }, { patentFileWrapperDataBag: null }]) {
    assert.deepEqual(patentMetadataFromUspto(response), {}, `must be empty for ${JSON.stringify(response)}`);
  }
});

test('CONTROL: a record missing the parts we want yields only the parts it has', () => {
  const sparse = { count: 1, patentFileWrapperDataBag: [{ applicationNumberText: '18045436', applicationMetaData: {} }] };
  assert.deepEqual(patentMetadataFromUspto(sparse), { applicationNumber: '18045436' });
});

// ------------------------------------------------------------------ the key gate

// This fake CONSTRUCTS A REAL REQUEST from what the module passes, and that is the whole point of
// it. The previous version read `options.headers` out of a plain object and returned a canned body,
// so it could not see a malformed request init -- and a malformed init is exactly what shipped:
// `core/common.js` hands fetchImpl a request init (`{ signal }`), and this module read that second
// argument as though it were the AbortSignal itself. Every live call died with
// `Failed to construct 'Request': member signal is not of type AbortSignal`, retried three times,
// and surfaced as "lookup failed". Thirteen tests passed throughout, because the fake accepted
// anything. A fake must model the one behaviour the call depends on; here that behaviour is
// `fetch` VALIDATING its second argument.
function countingFetch(body) {
  const state = { calls: [] };
  state.impl = async (url, options) => {
    const request = new Request(url, options || undefined);
    state.calls.push({
      url,
      // The raw object as passed, so a test can still assert the documented header NAME -- Headers
      // normalizes case, which would quietly weaken that assertion.
      headers: options?.headers || null,
      sentHeaders: request.headers,
      hasSignal: Boolean(options?.signal)
    });
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return state;
}

// The regression test for the defect above. It asserts the shape of the request rather than the
// outcome, because the outcome was indistinguishable from an unreachable API.
test('the request it builds is one fetch will actually accept', async () => {
  const fetcher = countingFetch(SAMPLE);
  const result = await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.equal(fetcher.calls.length, 1, 'constructing the Request must not have thrown');
  assert.equal(fetcher.calls[0].sentHeaders.get('x-api-key'), 'secret-key');
  assert.equal(result.applicationNumber, '18045436');
});

// The retry layer wraps every attempt in a timeout and passes the signal through the request init.
// A wrapper that drops it silently removes the timeout from this call path only, which is the kind
// of loss that shows up as a hung command rather than as a failure.
test('the timeout signal the retry layer supplies survives the wrapper', async () => {
  const fetcher = countingFetch(SAMPLE);
  await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.equal(fetcher.calls[0].hasSignal, true, 'the request init still carries the AbortSignal');
  assert.ok(fetcher.calls[0].sentHeaders.get('accept').includes('application/json'));
});

// The whole point of the gate: without a key, nothing happens at all. Not a request that fails,
// not a finding that says a lookup failed -- nothing, because no lookup was attempted.
test('with no key there is no request', async () => {
  const fetcher = countingFetch(SAMPLE);
  for (const apiKey of ['', '   ', undefined, null]) {
    const result = await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: fetcher.impl, apiKey });
    assert.equal(result, null, `must not look up with key ${JSON.stringify(apiKey)}`);
  }
  assert.deepEqual(fetcher.calls, [], 'not one request was made');
});

test('with a key the request carries it in the header the API documents', async () => {
  const fetcher = countingFetch(SAMPLE);
  const result = await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.equal(fetcher.calls.length, 1);
  assert.match(fetcher.calls[0].url, /^https:\/\/api\.uspto\.gov\/api\/v1\/patent\/applications\/search/);
  assert.equal(fetcher.calls[0].headers['X-API-KEY'], 'secret-key', 'the header name USPTO documents');
  assert.equal(result.applicationNumber, '18045436');
});

test('CONTROL: the key is sent as a header, never in the query string', async () => {
  const fetcher = countingFetch(SAMPLE);
  await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: fetcher.impl, apiKey: 'secret-key' });
  assert.ok(!fetcher.calls[0].url.includes('secret-key'), 'a url travels into logs and previews');
});

test('CONTROL: a patent number the API cannot be asked about is not asked about', async () => {
  const fetcher = countingFetch(SAMPLE);
  assert.equal(await fetchUsptoPatentMetadata('EP1234567A1', { fetchImpl: fetcher.impl, apiKey: 'k' }), null);
  assert.deepEqual(fetcher.calls, [], 'a European patent is not a USPTO question');
});

// Measured live on 2026-11-09: a key the API will not accept answers 403, with the body "Forbidden"
// -- not the 401 this file and the module both used to assume. The point of the test is the CLASS,
// since 401, 402 and 403 are handled identically, so both digits are asserted rather than the
// assumption being swapped for a second guess.
test('a key the API refuses is reported as unavailable, not as a patent that does not exist', async () => {
  for (const status of [403, 401]) {
    const impl = async () => ({ ok: false, status, json: async () => ({}), text: async () => 'Forbidden' });
    await assert.rejects(
      () => fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: impl, apiKey: 'refused', retries: 1, baseDelayMs: 1 }),
      (error) => {
        assert.equal(error.name, 'ServiceUnavailableError', `HTTP ${status}`);
        assert.match(error.message, /credentials or budget refused/);
        return true;
      }
    );
  }
});

// RETRACTED, in place, because the first version of this comment was wrong. It read "the fourth
// request in a short burst answers 429", from a single observation. A paced probe then made 45
// sequential requests at three pacings -- back-to-back (reaching ~4 req/s attempted), 250ms apart
// and 1s apart -- and got **zero** 429s. The lone 429 has never reproduced.
//
// What USPTO actually documents (data.uspto.gov/apis/api-rate-limits, read 2026-11-09): burst is 1,
// "meaning you should not run any requests in parallel at all for the same API key"; the per-second
// rate is "4 to 15" depending on call type; and a 429 comes from submitting more than one request
// at a time or exceeding the weekly quota (5 million calls for this category). So the trigger is
// PARALLELISM, which the plan builder structurally cannot do -- see the contract test below.
//
// The handling is still worth pinning: a 429 is unavailability, not absence, so a rate-limited
// lookup says it failed rather than that the patent does not exist. Not retried, which also
// satisfies USPTO's "we strongly discourage automatic retries, without at least 5 second delay".
test('a rate limit is unavailability too, and is not retried', async () => {
  let attempts = 0;
  const impl = async () => { attempts += 1; return { ok: false, status: 429, json: async () => ({}), text: async () => '' }; };
  await assert.rejects(
    () => fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: impl, apiKey: 'k', retries: 3, baseDelayMs: 1 }),
    (error) => {
      assert.equal(error.name, 'ServiceUnavailableError');
      assert.match(error.message, /rate limited, not retried/);
      return true;
    }
  );
  assert.equal(attempts, 1, 'a 429 must cost exactly one request, not three');
});

test('a revoked key is reported as unavailable, not as a patent that does not exist', async () => {
  const impl = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
  await assert.rejects(
    () => fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: impl, apiKey: 'revoked', retries: 1, baseDelayMs: 1 }),
    (error) => {
      assert.equal(error.name, 'ServiceUnavailableError');
      assert.match(error.message, /api\.uspto\.gov/);
      return true;
    }
  );
});

test('CONTROL: a patent the API does not hold is an absence, and returns nothing', async () => {
  const impl = async () => ({ ok: true, status: 200, json: async () => ({ count: 0, patentFileWrapperDataBag: [] }), text: async () => '{}' });
  assert.equal(await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: impl, apiKey: 'k' }), null);
});

// The shape the live API actually sends for an absence, measured 2026-11-09: a patent number the
// index does not hold answers 404 with {"code":"404","message":"Not Found","detailedMessage":"No
// matching records found, refine your search criteria and try again"} -- not the 200-with-count-0
// the fixture above models. Both return null, so nothing was broken, but only one of them is what
// happens. TRANSIENT_HTTP_STATUSES excludes 404 deliberately ("a 404 will not become a 200"), so
// this must cost one request and be reported as absence rather than as a failed lookup.
test('a 404 is the absence the live API sends, and costs exactly one request', async () => {
  let attempts = 0;
  const impl = async () => {
    attempts += 1;
    return {
      ok: false,
      status: 404,
      json: async () => ({ code: '404', message: 'Not Found', detailedMessage: 'No matching records found, refine your search criteria and try again' }),
      text: async () => '{"code":"404"}'
    };
  };
  assert.equal(await fetchUsptoPatentMetadata('US12000000B2', { fetchImpl: impl, apiKey: 'k', retries: 3, baseDelayMs: 1 }), null);
  assert.equal(attempts, 1, 'an absence must not burn the retries');
});

// ------------------------------------------------------------------ the gate, where it shows

const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');

// The circuit breaker in core/common.js keeps its state per host for the life of the
// process, and these tests drive consecutive failures against one host on purpose. Without
// this the breaker opens partway through the file and the later tests measure the breaker
// instead of what they were written for -- which is what happened when it was added:
// three tests here failed on 'is not being called' rather than on their own subject.
// `node --test` isolates files from each other, so only within-file state needs clearing.
test.beforeEach(() => resetCircuitBreakers());

const patentItem = (fields = {}) => ({
  key: 'AAAAAAAA',
  libraryID: 1,
  itemType: 'patent',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => `${({ title: 'A method for something', patentNumber: 'US12000000B2', ...fields })[field] ?? ''}`,
  getCreators: () => fields.creators || []
});

// What "does nothing at all" has to mean: no request, and nothing in the preview that reads as a
// failed or empty lookup against USPTO.
test('with no key the patent takes the OpenAlex path and USPTO is never mentioned', async () => {
  const progress = [];
  let openAlexAsked = 0;
  const plan = await createOpenAlexUpdateRepairPlan([patentItem()], {
    scope: { kind: 'selection', libraryID: 1 },
    reportProgress: (entry) => progress.push(`${entry.status}: ${entry.message}`),
    fetchOpenAlexMetadataForItem: async () => { openAlexAsked += 1; return null; }
    // no fetchPatentMetadataForItem, which is what a blank key produces
  });
  assert.equal(openAlexAsked, 1, 'the item is still looked at, exactly as before');
  assert.ok(!progress.some((line) => /USPTO/i.test(line)), JSON.stringify(progress));
  assert.ok(!JSON.stringify(plan).includes('USPTO'), 'nothing in the preview mentions a source that was never asked');
  assert.deepEqual(plan.actions, [], 'and no finding at all');
});

test('with a key the patent is asked about at USPTO, and the fill is previewed', async () => {
  const progress = [];
  const plan = await createOpenAlexUpdateRepairPlan([patentItem()], {
    scope: { kind: 'selection', libraryID: 1 },
    reportProgress: (entry) => progress.push(`${entry.status}: ${entry.message}`),
    fetchOpenAlexMetadataForItem: async () => { throw new Error('a patent is not an OpenAlex record'); },
    fetchPatentMetadataForItem: async () => patentMetadataFromUspto(SAMPLE)
  });
  assert.ok(progress.some((line) => /USPTO/i.test(line)), JSON.stringify(progress));
  const fields = plan.actions.flatMap((a) => a.changes).find((c) => c.kind === 'setFields')?.fields || {};
  assert.equal(fields.filingDate, '2022-10-10');
  assert.equal(fields.assignee, 'Pacific Biosciences of California, Inc.');
  assert.equal(fields.applicationNumber, '18045436');
  assert.equal(fields.title, undefined, 'the capitalised title is still not offered');
});

test('CONTROL: a non-patent item is never sent to USPTO, key or no key', async () => {
  const article = { ...patentItem(), itemType: 'journalArticle' };
  let patentAsked = 0;
  await createOpenAlexUpdateRepairPlan([article], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => null,
    fetchPatentMetadataForItem: async () => { patentAsked += 1; return null; }
  });
  assert.equal(patentAsked, 0);
});

// An earlier lesson, applied at the moment of adding to an allowlist: three of the six entries in
// MERGE_UPDATE_FIELDS were unreachable for years because nothing asserted that a listed field
// could actually be carried. One assertion per field added here.
test('every patent field added to the allowlist can actually be carried', async () => {
  const incoming = { assignee: 'Example Corp', filingDate: '2022-10-10', applicationNumber: '18045436', issueDate: '2024-06-04' };
  const plan = await createOpenAlexUpdateRepairPlan([patentItem()], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => null,
    fetchPatentMetadataForItem: async () => incoming
  });
  const fields = plan.actions.flatMap((a) => a.changes).find((c) => c.kind === 'setFields')?.fields || {};
  for (const [field, value] of Object.entries(incoming)) {
    assert.equal(fields[field], value, `${field} is allowed but does not arrive`);
  }
});

test('the inventors USPTO returns are offered as creators', async () => {
  const plan = await createOpenAlexUpdateRepairPlan([patentItem()], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => null,
    fetchPatentMetadataForItem: async () => patentMetadataFromUspto(SAMPLE)
  });
  const setCreators = plan.actions.flatMap((a) => a.changes).find((c) => c.kind === 'setCreators');
  assert.ok(setCreators, 'the item has no creators, so two inventors is longer');
  assert.deepEqual(setCreators.creators.map((c) => c.creatorType), ['inventor', 'inventor']);
});

// ------------------------------------------------------------------ one request at a time

// USPTO's documented burst limit is 1: "you should not run any requests in parallel at all for the
// same API key", and submitting more than one at a time is the documented cause of a 429
// (data.uspto.gov/apis/api-rate-limits, read 2026-11-09). A paced probe found no rate ceiling at
// the pattern this plugin uses -- 45 sequential requests, zero 429s -- so no throttle is warranted.
// What IS warranted is holding the property the measurement depended on.
//
// createOpenAlexUpdateRepairPlan is a `for` loop with `await` inside, so it is sequential today and
// nothing says it must stay that way. runBoundedTasks exists in this codebase with a `concurrency`
// preference, and routing patents through it with concurrency > 1 would make 429s the documented
// outcome rather than a possibility. These tests fail if that happens.
test('patent lookups are made one at a time, never in parallel', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const items = ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD', 'EEEEEEEE'].map((key) => ({
    key,
    libraryID: 1,
    itemType: 'patent',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => `${({ title: `Patent ${key}`, patentNumber: `US1200000${key[0]}B2` })[field] ?? ''}`,
    getCreators: () => []
  }));

  await createOpenAlexUpdateRepairPlan(items, {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => null,
    fetchPatentMetadataForItem: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // A real request yields to the event loop; without an await here a parallel caller would
      // look sequential because nothing ever interleaves.
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return null;
    }
  });

  assert.equal(maxInFlight, 1, 'USPTO documents a burst limit of 1 per API key');
});

// The same property stated the other way: the lookups must not overlap in time. A max-in-flight
// count of 1 can also be produced by a loop that happens to await, so this asserts the ordering
// that a parallel implementation could not produce.
test('each patent lookup finishes before the next begins', async () => {
  const events = [];
  const items = ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'].map((key) => ({
    key,
    libraryID: 1,
    itemType: 'patent',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => `${({ title: `Patent ${key}`, patentNumber: 'US12000000B2' })[field] ?? ''}`,
    getCreators: () => []
  }));

  await createOpenAlexUpdateRepairPlan(items, {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => null,
    fetchPatentMetadataForItem: async (item) => {
      events.push(`start:${item.key}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      events.push(`end:${item.key}`);
      return null;
    }
  });

  assert.deepEqual(events, [
    'start:AAAAAAAA', 'end:AAAAAAAA',
    'start:BBBBBBBB', 'end:BBBBBBBB',
    'start:CCCCCCCC', 'end:CCCCCCCC'
  ], 'a start must never follow a start');
});
