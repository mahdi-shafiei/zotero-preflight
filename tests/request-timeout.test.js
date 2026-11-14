const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { contextWithPrefs } = require('./helpers/bootstrap-context');
const { fetchJsonWithRetry, resetCircuitBreakers } = require('../plugin/core/common');
const { fetchArxivMetadata, fetchCrossrefMetadata } = require('../plugin/core/arxiv');
const { fetchOpenAlexMetadata, fetchOpenAlexMetadataForItem } = require('../plugin/core/openalex');
const { fetchUsptoPatentMetadata } = require('../plugin/core/patents');
const { enrichArxivMetadata } = require('../plugin/modules/arxiv');

// The circuit breaker in core/common.js keeps its state per host for the life of the
// process, and these tests drive consecutive failures against one host on purpose. Without
// this the breaker opens partway through the file and the later tests measure the breaker
// instead of what they were written for -- which is what happened when it was added:
// three tests here failed on 'is not being called' rather than on their own subject.
// `node --test` isolates files from each other, so only within-file state needs clearing.
test.beforeEach(() => resetCircuitBreakers());

// `extensions.paperReconciler.requestTimeoutMs` was declared in prefs.js, given a number input in
// Settings with min="1000", and read into readHealthOptions() -- and then consumed by nothing.
// Every network call used fetchBodyWithRetry's own parameter default of 10000 instead, so a user
// who raised the timeout for a slow connection, or lowered it to fail faster, changed nothing.
// The symptom was invisible because the preference's default equalled the hard-coded one.
//
// The fix threads timeoutMs the way apiKey, retries and baseDelayMs already travel: explicitly,
// through each fetch function's options. No module-level default, because that state would be
// shared across a whole test file and across every command in a session.

/** A fetch that never answers, with a handle to let it answer once the assertion is made. */
function hangingFetch() {
  const state = { attempts: 0, settle: null };
  state.impl = () => {
    state.attempts += 1;
    return new Promise((resolve) => {
      state.settle = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({ results: [] }),
        text: async () => ''
      });
    });
  };
  return state;
}

const elapsed = async (fn) => {
  const started = Date.now();
  try {
    await fn();
  } catch (error) {
    return { ms: Date.now() - started, error };
  }
  return { ms: Date.now() - started, error: null };
};

// CONTROL. fetchBodyWithRetry has honoured timeoutMs all along, so a failure here means the test
// itself is broken rather than the threading.
test('CONTROL: the helper underneath already gives up at timeoutMs', async () => {
  const fetcher = hangingFetch();
  const { ms, error } = await elapsed(() => fetchJsonWithRetry('https://api.openalex.org/works', {
    fetchImpl: fetcher.impl, retries: 2, baseDelayMs: 1, timeoutMs: 40
  }));
  assert.equal(error?.name, 'ServiceUnavailableError');
  assert.ok(ms < 2000, `gave up in ${ms}ms, so the control is sound`);
});

// CONTROL in the other direction: a timeout that is not passed must not be invented. If these
// functions quietly defaulted to something small, the tests above would pass for the wrong reason.
test('CONTROL: with no timeoutMs the call is still outstanding after 300ms', async () => {
  const fetcher = hangingFetch();
  const call = fetchArxivMetadata('2501.00001', { fetchImpl: fetcher.impl });
  const outcome = await Promise.race([
    call.then(() => 'settled', () => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('still waiting'), 300))
  ]);
  assert.equal(outcome, 'still waiting');
  fetcher.settle();
  await call.catch(() => {});
});

const CASES = [
  ['fetchArxivMetadata', (options) => fetchArxivMetadata('2501.00001', options)],
  ['fetchCrossrefMetadata', (options) => fetchCrossrefMetadata('10.1/x', options)],
  ['fetchOpenAlexMetadata', (options) => fetchOpenAlexMetadata('10.1/x', options)],
  ['fetchOpenAlexMetadataForItem', (options) => fetchOpenAlexMetadataForItem({ DOI: '10.1/x' }, options)],
  ['fetchUsptoPatentMetadata', (options) => fetchUsptoPatentMetadata('10000000', { apiKey: 'k', ...options })]
];

for (const [name, call] of CASES) {
  test(`${name} gives up at the timeout it is given`, async () => {
    const fetcher = hangingFetch();
    const { ms, error } = await elapsed(() => call({ fetchImpl: fetcher.impl, timeoutMs: 40 }));
    assert.equal(
      error?.name,
      'ServiceUnavailableError',
      `${name} should report unavailability, not absence, when the host never answers`
    );
    assert.ok(ms < 2000, `${name} waited ${ms}ms, so timeoutMs did not reach fetchBodyWithRetry`);
  });
}

// The duplicate command's enrichment reaches arXiv, Crossref and OpenAlex through this one entry
// point. Asserted on what the resolvers RECEIVE rather than on how long a hanging fetch takes:
// before the threading, an un-forwarded `fetchImpl` left the default resolvers calling the real
// global fetch, so a wall-clock assertion here passed over a live network request.
test('enrichArxivMetadata carries the request options down to the registries it calls', async () => {
  const seen = [];
  const record = async (_value, options) => {
    seen.push(options);
    return null;
  };
  const item = {
    key: 'A',
    libraryID: 1,
    itemType: 'preprint',
    getField: (field) => ({ title: 'A paper', url: 'https://arxiv.org/abs/2501.00001' }[field] || ''),
    getCreators: () => [],
    getTags: () => [],
    getCollections: () => []
  };

  await enrichArxivMetadata(item, {
    fetchArxiv: record,
    fetchCrossref: record,
    fetchOpenAlex: record,
    timeoutMs: 40
  });

  assert.ok(seen.length > 0, 'no resolver was called, so this test proves nothing');
  for (const options of seen) {
    assert.equal(options?.timeoutMs, 40, 'a resolver was called without the request options');
  }
});

// bootstrap reads the preference; core/common.js holds the fallback every call lands on when
// nothing is passed. Two numbers in two files that have to agree, or the shipped default silently
// changes depending on which path a call takes. The two `ok` assertions are the controls: an
// extractor that matched nothing would otherwise compare NaN with NaN and read as agreement.
test('the preference default and the fetch helper default are the same number', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
  const digits = '(\\d+)';
  const fromHelper = Number(new RegExp(`timeoutMs\\s*=\\s*${digits}`).exec(read('plugin', 'core', 'common.js'))?.[1]);
  const fromPrefs = Number(new RegExp(`requestTimeoutMs["']\\s*,\\s*${digits}`).exec(read('plugin', 'prefs.js'))?.[1]);
  const fromBootstrap = Number(new RegExp(`requestTimeoutMs["']\\s*,\\s*${digits}`).exec(read('plugin', 'bootstrap.js'))?.[1]);

  assert.ok(Number.isFinite(fromHelper) && fromHelper > 0, 'control: no default found in core/common.js');
  assert.ok(Number.isFinite(fromPrefs) && fromPrefs > 0, 'control: no default found in prefs.js');
  assert.ok(Number.isFinite(fromBootstrap) && fromBootstrap > 0, 'control: no default found in bootstrap.js');
  assert.equal(fromPrefs, fromHelper);
  assert.equal(fromBootstrap, fromHelper);
});

// A source check, not a behavioural one: the three fetchers are built inside command handlers
// that need a live Zotero pane to enter, so nothing short of the host tests can call them. What a
// script CAN catch is a fourth registry fetcher added later without the timeout, which is how this
// defect would come back. The counted control is what makes the zero-failures case meaningful.
test('every registry fetcher bootstrap builds is given the request timeout', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'bootstrap.js'), 'utf8');
  const reader = ['readRequest', 'TimeoutMs'].join('');
  const builders = ['enrichArxivMetadata', 'fetchOpenAlexMetadataForItem', 'fetchUsptoPatentMetadata'];

  const missing = [];
  let found = 0;
  for (const builder of builders) {
    // The call and the few lines after it, which is where its options object is written.
    const at = source.indexOf(`${builder}(`, source.indexOf(`'${builder}'`) + 1);
    if (at < 0) {
      missing.push(`${builder} is not called in bootstrap.js at all`);
      continue;
    }
    found += 1;
    if (!source.slice(at, at + 400).includes(reader)) missing.push(`${builder} is built without ${reader}`);
  }

  assert.equal(found, builders.length, 'control: a builder was not located, so this test proves nothing');
  assert.deepEqual(missing, []);
});

test('readRequestTimeoutMs returns the stored preference, and the declared default without one', () => {
  const stored = contextWithPrefs({ 'extensions.paperReconciler.requestTimeoutMs': 2500 });
  assert.equal(stored.readRequestTimeoutMs(), 2500);
  assert.equal(contextWithPrefs({}).readRequestTimeoutMs(), 10000);
});

// A timeout of zero or less means "no timeout" in withTimeout, and a user cannot reach it: the
// Settings input carries min="1000". Asserted so that a later change to the input, or a direct
// pref edit, cannot silently turn every registry call into one that waits forever.
test('a non-positive timeout is passed through as no timeout rather than as an instant failure', async () => {
  const fetcher = hangingFetch();
  const call = fetchOpenAlexMetadata('10.1/x', { fetchImpl: fetcher.impl, timeoutMs: 0 });
  const outcome = await Promise.race([
    call.then(() => 'settled', () => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('still waiting'), 200))
  ]);
  assert.equal(outcome, 'still waiting');
  fetcher.settle();
  await call.catch(() => {});
});
