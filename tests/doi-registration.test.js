const test = require('node:test');
const assert = require('node:assert/strict');

const { checkDoiRegistration, createDoiRegistrationPlan } = require('../plugin/modules/doi-registration');
const { resetCircuitBreakers } = require('../plugin/core/common');

// Whether a DOI is registered is a question a registry answers, and where a registry can answer a
// heuristic must not decide, so it is asked of doi.org's handle API rather than guessed from the
// DOI's shape. Measured 2026-11-29: a cut DOI (`10.1038/nmeth`, `10.1103/physreve`), an ACM
// `10.5555` id, a Centre Mersenne item id and a 2026 Nature Machine Intelligence DOI that was
// never deposited all pass every DOI pattern tried -- Crossref's own regex, Zotero's cleanDOI --
// and every one answers 404 / responseCode 100.
//
// The verdict logic is Zotero DOI Manager's (bwiernik/zotero-shortdoi, MPL-2.0,
// zoteroshortdoi.js L724-760 at bf70d0b): HTTP 404, or HTTP 200 with responseCode 200, is a DOI
// that is not registered; anything else is not a verdict. The DOI Foundation documents the codes:
// 1 success, 100 handle not found (HTTP 404), 200 values not found ("DOI Resolution
// Documentation" section 5, 2020-07-04). Unlike DOI Manager this tags nothing and rewrites nothing: a
// finding is report-only.
//
// A lookup that fails is not an absence. A 429, a 5xx or a timeout reads "could not check",
// never "not registered" -- the defect Cioffi et al.'s clean_dois.py has (Scientometrics 2022).

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fakeFetch = (answers) => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const doi = decodeURIComponent(url.slice('https://doi.org/api/handles/'.length));
    const answer = answers[doi];
    if (answer instanceof Error) throw answer;
    return answer || response(404, { responseCode: 100, handle: doi });
  };
  return { fetchImpl, calls };
};
const REGISTERED = (doi) => response(200, { responseCode: 1, handle: doi, values: [{ type: 'URL' }] });

const item = (key, DOI) => ({ key, id: key, libraryID: 1, itemType: 'journalArticle', title: `Record ${key}`, DOI });
const runtime = (fetchImpl, extra = {}) => ({ fetchImpl, paceMs: 0, retries: 1, ...extra });
const titlesOf = (plan) => plan.issues.map((issue) => issue.title);

test.beforeEach(() => resetCircuitBreakers());

test('a registered DOI reads registered', async () => {
  const { fetchImpl, calls } = fakeFetch({ '10.1038/nmeth.4324': REGISTERED('10.1038/nmeth.4324') });
  assert.equal(await checkDoiRegistration('10.1038/nmeth.4324', runtime(fetchImpl)), 'registered');
  assert.equal(calls[0], 'https://doi.org/api/handles/10.1038%2Fnmeth.4324');
});

test('a 404 reads not registered', async () => {
  const { fetchImpl } = fakeFetch({});
  assert.equal(await checkDoiRegistration('10.1038/nmeth', runtime(fetchImpl)), 'unregistered');
});

test('responseCode 200 (the handle exists, with no values) reads not registered, as DOI Manager has it', async () => {
  const { fetchImpl } = fakeFetch({ '10.1000/novalues': response(200, { responseCode: 200, handle: '10.1000/novalues' }) });
  assert.equal(await checkDoiRegistration('10.1000/novalues', runtime(fetchImpl)), 'unregistered');
});

for (const [name, answer] of [['a 429', response(429, {})], ['a 500', response(500, {})], ['a network failure', new Error('connection reset')],
  ['an unexpected responseCode', response(200, { responseCode: 2 })]]) {
  test(`CONTROL: ${name} is not a verdict`, async () => {
    const { fetchImpl } = fakeFetch({ '10.1000/x': answer });
    await assert.rejects(checkDoiRegistration('10.1000/x', runtime(fetchImpl)), (error) => error.name === 'ServiceUnavailableError');
  });
}

test('the plan reports each record whose DOI is registered nowhere, and nothing else', async () => {
  const { fetchImpl } = fakeFetch({ '10.1038/nmeth.4324': REGISTERED('10.1038/nmeth.4324') });
  const plan = await createDoiRegistrationPlan([item('GOODDOI1', '10.1038/nmeth.4324'), item('CUTDOI01', '10.1038/nmeth')], runtime(fetchImpl));
  assert.deepEqual(titlesOf(plan), ['DOI is registered nowhere']);
  assert.deepEqual(plan.actions[0].itemRefs.map((ref) => ref.key), ['CUTDOI01']);
  assert.ok(plan.actions.every((action) => action.changes.every((change) => change.kind === 'reportOnly')), 'report only');
  assert.equal(plan.issues[0].evidence.reason, 'doi.org has no record of 10.1038/nmeth');
});

test('a lookup that fails is reported as unchecked, never as unregistered', async () => {
  const { fetchImpl } = fakeFetch({ '10.1000/busy': response(429, {}) });
  const plan = await createDoiRegistrationPlan([item('BUSYDOI1', '10.1000/busy')], runtime(fetchImpl));
  assert.deepEqual(titlesOf(plan), ['DOI registration could not be checked']);
});

test('one DOI held by several records is asked about once', async () => {
  const { fetchImpl, calls } = fakeFetch({});
  const plan = await createDoiRegistrationPlan([item('SAMEDOI1', '10.1000/same'), item('SAMEDOI2', 'https://doi.org/10.1000/SAME')], runtime(fetchImpl));
  assert.equal(calls.length, 1);
  assert.equal(plan.actions.length, 2, 'each record is reported');
});

test('a record with no DOI is not asked about', async () => {
  const { fetchImpl, calls } = fakeFetch({});
  const progress = [];
  const plan = await createDoiRegistrationPlan([item('NODOI001', '')], runtime(fetchImpl, { reportProgress: (event) => progress.push(event.status) }));
  assert.equal(calls.length, 0);
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(progress, ['skipped']);
});

test('progress names each outcome', async () => {
  const { fetchImpl } = fakeFetch({ '10.1000/ok': REGISTERED('10.1000/ok'), '10.1000/busy': response(429, {}) });
  const progress = [];
  await createDoiRegistrationPlan([item('A0000001', '10.1000/ok'), item('A0000002', '10.1000/gone'), item('A0000003', '10.1000/busy')],
    runtime(fetchImpl, { reportProgress: (event) => progress.push(event.status) }));
  assert.deepEqual(progress, ['registered', 'unregistered', 'failed']);
});

test('a cancelled run stops asking', async () => {
  const { fetchImpl, calls } = fakeFetch({});
  let cancelled = false;
  await createDoiRegistrationPlan([item('C0000001', '10.1000/one'), item('C0000002', '10.1000/two')],
    runtime(fetchImpl, { reportProgress: () => { cancelled = true; }, isCancelled: () => cancelled }));
  assert.equal(calls.length, 1);
});

test('lookups are paced, one at a time', async () => {
  const { fetchImpl } = fakeFetch({});
  const waits = [];
  await createDoiRegistrationPlan([item('P0000001', '10.1000/one'), item('P0000002', '10.1000/two'), item('P0000003', '10.1000/three')],
    runtime(fetchImpl, { paceMs: 300, sleepImpl: async (ms) => { waits.push(ms); } }));
  assert.deepEqual(waits, [300, 300], 'a pause between lookups, none before the first');
});
