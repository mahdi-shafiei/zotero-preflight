((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates'), ...require('../core/health') }
  : root.PaperReconcilerCore;
const { fetchJsonWithRetry, ServiceUnavailableError, sleep, itemRef, itemRefKey, normalizeDoi, getField,
  createRepairPlan, planRecordsFromItems, validateRepairPlan, reportOnlyAction, pushReport } = core;

// Whether a DOI is registered at all, asked of the registry that knows: doi.org's handle API.
//
// Where a registry can answer, a heuristic must not pretend to, and the
// shapes measured on a 185,201-record library show why: a cut DOI (`10.1038/nmeth`,
// `10.1103/physreve`), an ACM `10.5555` id, a Centre Mersenne item id and a 2026 Nature Machine
// Intelligence DOI that was never deposited all pass every DOI pattern tried (Crossref's 2015
// regex, Zotero's cleanDOI) and all answer 404 / responseCode 100 here. Crossref's works API is
// not the question: it answers 404 for every DataCite DOI (Zenodo, arXiv) too.
//
// The verdict logic is Zotero DOI Manager's (bwiernik/zotero-shortdoi, MPL-2.0,
// zoteroshortdoi.js L724-760 at bf70d0b): HTTP 404, or HTTP 200 with responseCode 200, is a DOI
// with no registration; any other answer is no verdict. The codes are the DOI Foundation's: 1
// success, 100 handle not found (HTTP 404), 200 values not found ("DOI Resolution Documentation"
// section 5). Unlike DOI Manager nothing is tagged or rewritten: a finding is report-only.
//
// A lookup that fails is not an absence. fetchJsonWithRetry settles a 404 as an answered
// absence (null) and raises ServiceUnavailableError for a 429, a 5xx after its retries, a timeout
// and an open circuit breaker, so those read "could not check" and never "not registered".
const DOI_HANDLE_API = 'https://doi.org/api/handles/';
const HANDLE_FOUND = 1;
const HANDLE_VALUES_NOT_FOUND = 200;
// doi.org publishes no rate limit. Sequential and paced, as the other lookups here are, at a pace
// that keeps a 500-record selection near four minutes.
const DEFAULT_PACE_MS = 500;

/**
 * Ask doi.org whether a DOI is registered.
 *
 * @param {string} doi a normalized DOI
 * @param {object} [options] fetchImpl, timeoutMs, retries
 * @returns {Promise<'registered'|'unregistered'>}
 * @throws {ServiceUnavailableError} when doi.org could not be asked or gave no verdict
 */
async function checkDoiRegistration(doi, { fetchImpl = fetch, timeoutMs, retries = 2 } = {}) {
  const body = await fetchJsonWithRetry(`${DOI_HANDLE_API}${encodeURIComponent(doi)}`, { fetchImpl, timeoutMs, retries });
  if (body === null) return 'unregistered';
  if (body?.responseCode === HANDLE_FOUND) return 'registered';
  if (body?.responseCode === HANDLE_VALUES_NOT_FOUND) return 'unregistered';
  throw new ServiceUnavailableError(`doi.org answered responseCode ${body?.responseCode}, which is not a verdict`);
}

function registrationLookup(runtime = {}) {
  return {
    request: { fetchImpl: runtime.fetchImpl || fetch, timeoutMs: runtime.timeoutMs, retries: runtime.retries },
    paceMs: Number.isFinite(runtime.paceMs) ? runtime.paceMs : DEFAULT_PACE_MS,
    pause: typeof runtime.sleepImpl === 'function' ? runtime.sleepImpl : sleep,
    reportProgress: typeof runtime.reportProgress === 'function' ? runtime.reportProgress : () => {},
    isCancelled: typeof runtime.isCancelled === 'function' ? runtime.isCancelled : () => false,
    verdicts: new Map()
  };
}

// One DOI's verdict, asked once however many records hold it: 'registered', 'unregistered', or
// the error that kept it from being asked.
async function verdictFor(doi, lookup) {
  if (!lookup.verdicts.has(doi)) {
    if (lookup.verdicts.size && lookup.paceMs > 0) await lookup.pause(lookup.paceMs);
    try {
      lookup.verdicts.set(doi, await checkDoiRegistration(doi, lookup.request));
    } catch (error) {
      if (!(error instanceof ServiceUnavailableError)) throw error;
      lookup.verdicts.set(doi, error);
    }
  }
  return lookup.verdicts.get(doi);
}

function registrationReport(item, doi, verdict) {
  const refKey = itemRefKey(itemRef(item));
  if (verdict === 'unregistered') {
    return reportOnlyAction(`doi-unregistered-${refKey}`, 'metadata', 'warning', item, 'DOI is registered nowhere',
      `doi.org has no record of ${doi}, so the DOI is cut, mistyped or was never deposited. Find the record's real DOI at its source.`,
      `doi.org has no record of ${doi}`);
  }
  return reportOnlyAction(`doi-unchecked-${refKey}`, 'metadata', 'info', item, 'DOI registration could not be checked',
    `doi.org could not be asked about ${doi}; nothing is known about it. Check again later.`, `${verdict?.message || verdict}`);
}

async function checkOneItem(item, index, lookup, sink) {
  const doi = normalizeDoi(getField(item, 'DOI'));
  if (!doi) {
    lookup.reportProgress({ item, index, status: 'skipped', message: 'No DOI' });
    return;
  }
  const verdict = await verdictFor(doi, lookup);
  const status = typeof verdict === 'string' ? verdict : 'failed';
  lookup.reportProgress({ item, index, status, message: status === 'failed' ? `${verdict.message}` : doi });
  if (verdict !== 'registered') pushReport(sink, registrationReport(item, doi, verdict));
}

/**
 * The report-only plan for checking a selection's DOIs at doi.org.
 *
 * SEQUENTIAL and paced: one lookup in flight, as every other registry lookup in this plugin.
 *
 * @param {object[]} [items] live items or snapshots
 * @param {object} [runtime] fetchImpl, timeoutMs, retries, paceMs, sleepImpl, reportProgress, isCancelled, scope
 * @returns {Promise<object>} a repair plan whose every action is report-only
 */
async function createDoiRegistrationPlan(items = [], runtime = {}) {
  const lookup = registrationLookup(runtime);
  const sink = { issues: [], actions: [] };
  for (let index = 0; index < items.length; index += 1) {
    if (lookup.isCancelled()) break;
    await checkOneItem(items[index], index, lookup, sink);
  }
  const plan = createRepairPlan({
    id: `doi-registration-${Date.now()}`,
    scope: { kind: runtime.scope?.kind || 'selection', libraryID: items[0]?.libraryID ?? null, itemCount: items.length },
    issues: sink.issues,
    actions: sink.actions,
    records: planRecordsFromItems(items, sink)
  });
  validateRepairPlan(plan);
  return plan;
}

const api = { checkDoiRegistration, createDoiRegistrationPlan };

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
