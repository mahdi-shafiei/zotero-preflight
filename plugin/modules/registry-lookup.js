((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/registry') }
  : root.PaperReconcilerCore;
const { fetchJsonWithRetry, crossrefWorkToRecord, dataciteToRecord } = core;
// The shared pause, read by property: the lookup's own option of the same name overrides it in tests.
const defaultSleep = core.sleep;

// DOIs per request. Measured 2026-11-30: one Crossref works?filter=doi:… request over 20 DOIs
// returned all 20, and one DataCite query over 3 returned all 3. A larger batch was not tested, so
// none is assumed.
const REGISTRY_BATCH_SIZE = 20;
// One request at a time, a second apart: Crossref's public pool allows a filtered query once a
// second with one in flight (its own rate-limit page, and the `public-array` headers it sends), and
// DataCite's unidentified limit of 500 requests per five minutes is looser. No contact address is
// sent, so these are the anonymous limits.
const REGISTRY_PACE_MS = 1000;
const CROSSREF_WORKS_URL = 'https://api.crossref.org/works';
const DATACITE_DOIS_URL = 'https://api.datacite.org/dois';
// A comma separates Crossref's filter values and a double quote ends DataCite's, so a DOI holding
// either cannot be asked in a batch. It is reported unchecked rather than asked wrongly.
const UNBATCHABLE_DOI_RX = /[,"]/;

function batchesOf(list, size) {
  const batches = [];
  for (let start = 0; start < list.length; start += size) batches.push(list.slice(start, start + size));
  return batches;
}

function crossrefUrl(batch) {
  return `${CROSSREF_WORKS_URL}?rows=${batch.length}&filter=${encodeURIComponent(batch.map((doi) => `doi:${doi}`).join(','))}`;
}

function dataciteUrl(batch) {
  const query = batch.map((doi) => `doi:"${doi}"`).join(' OR ');
  return `${DATACITE_DOIS_URL}?page[size]=${batch.length}&query=${encodeURIComponent(query)}`;
}

// Each service's items, as registry records.
const SERVICES = Object.freeze({
  crossref: { url: crossrefUrl, items: (body) => body?.message?.items || [], toRecord: crossrefWorkToRecord },
  datacite: { url: dataciteUrl, items: (body) => body?.data || [], toRecord: dataciteToRecord }
});

// An unreachable service, as fetchJsonWithRetry raises it. Compared by name rather than by class,
// because a value made in one of Zotero's script realms fails `instanceof` in another.
const isUnreachable = (error) => error?.name === 'ServiceUnavailableError';

// One request at a time, a pause before every request but the first.
function pacedRequests({ sleep = defaultSleep, paceMs = REGISTRY_PACE_MS } = {}) {
  let sent = 0;
  return async (send) => {
    if (sent > 0) await sleep(paceMs);
    sent += 1;
    return send();
  };
}

async function askService(service, dois, { request, fetchOptions, records, unchecked }) {
  for (const batch of batchesOf(dois, REGISTRY_BATCH_SIZE)) {
    try {
      const body = await request(() => fetchJsonWithRetry(service.url(batch), fetchOptions));
      for (const item of service.items(body)) {
        const record = service.toRecord(item);
        if (record.DOI) records.set(record.DOI, record);
      }
    } catch (error) {
      if (!isUnreachable(error)) throw error;
      for (const doi of batch) unchecked.add(doi);
    }
  }
}

function distinctDois(dois = []) {
  return [...new Set(dois.map((doi) => `${doi || ''}`.trim().toLowerCase()).filter(Boolean))];
}

/**
 * The registrar's record for each DOI: Crossref first, then DataCite for the DOIs Crossref does not
 * hold.
 *
 * A DOI neither holds is simply absent. A DOI whose service could not be reached is `unchecked`,
 * never absent: an unreachable registrar has said nothing about it, and a merge must not read that
 * as "the record is unregistered" (fetchJsonWithRetry's contract). A DOI Crossref never
 * answered for is not asked of DataCite either, because "not at Crossref" is what sends it there.
 *
 * @param {string[]} dois DOIs in any case, repeats and blanks allowed
 * @param {object} [options] fetchImpl, timeoutMs, retries, sleep, paceMs
 * @returns {Promise<{records: Map<string, object>, unchecked: Set<string>}>} records keyed by
 *   lower-case DOI
 */
async function lookupRegistryRecords(dois = [], { fetchImpl, timeoutMs, retries = 2, sleep, paceMs } = {}) {
  const records = new Map();
  const unchecked = new Set();
  const wanted = distinctDois(dois);
  for (const doi of wanted.filter((value) => UNBATCHABLE_DOI_RX.test(value))) unchecked.add(doi);
  const context = { request: pacedRequests({ sleep, paceMs }), fetchOptions: { fetchImpl, timeoutMs, retries }, records, unchecked };
  const askable = wanted.filter((doi) => !unchecked.has(doi));
  await askService(SERVICES.crossref, askable, context);
  await askService(SERVICES.datacite, askable.filter((doi) => !records.has(doi) && !unchecked.has(doi)), context);
  return { records, unchecked };
}

const registryLookupApi = { lookupRegistryRecords, REGISTRY_BATCH_SIZE };
Object.assign(root, registryLookupApi);
if (typeof module !== 'undefined' && module.exports) module.exports = registryLookupApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// core/metadata.js for why this is not `globalThis`.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
