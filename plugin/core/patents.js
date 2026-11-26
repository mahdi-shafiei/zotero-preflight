((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./common')
  : root.PaperReconcilerCore;
const { isBlank, fetchJsonWithRetry, withRequestHeaders } = core;

// Documented at https://data.uspto.gov/apis/patent-file-wrapper/search. The key goes in a header,
// which the API documents as `-H 'X-API-KEY: <YOUR_API_KEY>'`; it is deliberately never put in the
// query string, because a url travels into debug logs and into preview rows.
const USPTO_SEARCH_URL = 'https://api.uspto.gov/api/v1/patent/applications/search';
const USPTO_API_KEY_HEADER = 'X-API-KEY';

/**
 * The digits the USPTO index holds, from the number a Zotero item stores.
 *
 * Zotero holds `US10000000B2`; USPTO's own response sample carries `"patentNumber": "12000000"` --
 * bare digits, no country code and no kind code -- so searching with the stored form finds
 * nothing. A non-US patent returns '' rather than a number: a European publication is not a
 * question this office can answer, and asking anyway would spend a request to learn that.
 *
 * @param {string} patentNumber as the item stores it
 * @returns {string} the digits to search for, or '' when this is not a US patent number
 */
function usptoSearchNumber(patentNumber = '') {
  const raw = `${patentNumber ?? ''}`.toUpperCase().replace(/[\s,-]/g, '');
  const match = raw.match(/^(US)?(\d{6,})([A-Z]\d?)?$/);
  return match ? match[2] : '';
}

function inventorCreator(inventor = {}) {
  const firstName = `${inventor.firstName || ''}`.trim();
  const lastName = `${inventor.lastName || ''}`.trim();
  if (firstName && lastName) return { firstName, lastName, creatorType: 'inventor' };
  const name = `${inventor.inventorNameText || ''}`.trim();
  // Single-field, the way core/openalex.js does for a name it cannot split with confidence.
  return name ? { lastName: name, creatorType: 'inventor', fieldMode: 1 } : null;
}

/**
 * The parts of a USPTO search response a Zotero patent record can take.
 *
 * **Verified against the live API on 2026-11-09**, not only against USPTO's published JSON sample.
 * Two granted patents were fetched with a real key -- US10000000 (application 14643719, filed
 * 2015-03-10, granted 2018-06-19, Raytheon Company, inventor Joseph Marron) and US9000000
 * (13797259, 2013-03-12, 2015-04-07, WIPERFILL HOLDINGS LLC, Matthew Carroll) -- and every field
 * name below was present with the shape assumed here, `applicationMetaData.patentNumber` included,
 * as bare digits. If a future shape differs this still returns {} rather than guesses, and the
 * caller then has nothing to offer.
 *
 * Two live observations that are not in the sample. The search response carries no abstract under
 * any key, which is why the items lacking one keep lacking it -- that was an assumption and is now
 * a measurement. And `inventorBag[]` entries carry `firstName`/`lastName` separately as well as
 * `inventorNameText`, so the split path is the one that runs and the single-field fallback is for
 * a record that omits them.
 *
 * Two fields in the response are deliberately NOT mapped. `inventionTitle` arrives in capitals,
 * and the field policy would accept it as "corroborating and not shorter" and so overwrite a
 * title a human curated. And the search response carries no abstract at all, so the items that
 * lack one keep lacking it.
 *
 * @param {object} response the parsed JSON body
 * @returns {object} Zotero patent fields, and `creators`; empty when the response holds no record
 */
function patentMetadataFromUspto(response) {
  const record = response?.patentFileWrapperDataBag?.[0];
  if (!record) return {};
  const meta = record.applicationMetaData || {};
  const out = {};

  const assign = (field, value) => { if (!isBlank(value)) out[field] = `${value}`.trim(); };
  assign('applicationNumber', record.applicationNumberText);
  assign('filingDate', meta.filingDate);
  // Zotero's issueDate is the patent's own date field; USPTO calls it the grant date.
  assign('issueDate', meta.grantDate);
  // The response has no `assignee`. `firstApplicantName` is the APPLICANT, which for a modern US
  // patent is normally the company the rights are assigned to -- close enough to offer, behind a
  // preview, and named here so the next reader knows it is an interpretation rather than a copy.
  assign('assignee', meta.firstApplicantName || meta.applicantBag?.[0]?.applicantNameText);

  const creators = (meta.inventorBag || []).map(inventorCreator).filter(Boolean);
  if (creators.length) out.creators = creators;
  return out;
}

/**
 * Ask USPTO about a patent, or do nothing at all.
 *
 * Returns null without making a request when there is no key, which is the whole gate: a blank
 * key must produce no request AND no finding that implies one failed.
 *
 * A key the API will not accept answers **403** -- measured live on 2026-11-09 with a deliberately
 * invalid key, where this previously claimed 401. Both are in the shared layer's
 * UNAUTHORIZED_HTTP_STATUSES, so either is reported as unavailability rather than as an absence and
 * the preview says the lookup failed instead of saying the patent does not exist. The digit was
 * wrong; the handling was not. A key deleted after 90 days unused was not tested, because
 * producing one takes 90 days.
 *
 * **A 429 does not gate this in practice, and an earlier note here claiming it did was wrong.**
 * That note read "the fourth request in a short burst answered 429", from one observation. A paced
 * probe on 2026-11-09 then made 45 sequential requests at three pacings -- back-to-back (reaching
 * about 4 requests a second attempted), 250ms apart and 1s apart -- and got **zero** 429s. The lone
 * 429 has never reproduced, so "a patent-heavy library will not enrich in one pass" was a wrong
 * conclusion drawn from a single measurement and is withdrawn.
 *
 * What USPTO documents (data.uspto.gov/apis/api-rate-limits) is a **burst limit of 1** -- "you
 * should not run any requests in parallel at all for the same API key" -- a per-second rate of "4
 * to 15" by call type, and a weekly quota of 5 million for this category. A 429 comes from
 * submitting more than one request at a time or exceeding that quota. So the constraint that
 * matters is concurrency, not pacing, and the caller satisfies it structurally: the plan builder
 * looks items up one at a time, with two tests holding that property. No throttle is warranted; a
 * delay added here would slow every lookup to buy nothing that was ever measured.
 *
 * A 429 is still handled, because the quota is real: it is not retried, which also satisfies
 * USPTO's "we strongly discourage automatic retries, without at least 5 second delay", and it is
 * reported as unavailability so the preview says the lookup failed rather than that the patent
 * does not exist.
 *
 * A patent number the index does not hold answers **404** with "No matching records found", not a
 * 200 with an empty result set. TRANSIENT_HTTP_STATUSES excludes 404, so that costs one request and
 * reads as absence.
 *
 * @param {string} patentNumber as the item stores it
 * @param {object} [options] fetchImpl, apiKey, retries, baseDelayMs, timeoutMs
 * @returns {Promise<object|null>} mapped metadata, or null when not asked or not found
 */
async function fetchUsptoPatentMetadata(patentNumber, { fetchImpl = fetch, apiKey = '', retries = 3, baseDelayMs = 50, timeoutMs } = {}) {
  const key = `${apiKey ?? ''}`.trim();
  if (!key) return null;
  const number = usptoSearchNumber(patentNumber);
  if (!number) return null;

  const url = `${USPTO_SEARCH_URL}?q=${encodeURIComponent(`applicationMetaData.patentNumber:${number}`)}&limit=1`;
  // The retry layer's second argument is a request init, not the signal. This wrapper merges into
  // it rather than rebuilding it, which is what keeps the timeout attached; see withRequestHeaders.
  const withKey = withRequestHeaders(fetchImpl, { [USPTO_API_KEY_HEADER]: key, accept: 'application/json' });
  const data = await fetchJsonWithRetry(url, { fetchImpl: withKey, retries, baseDelayMs, timeoutMs });
  return patentMetadataOrNull(data);
}

// A search answer as patent metadata, or null when it holds nothing this plugin maps.
function patentMetadataOrNull(data) {
  if (!data) return null;
  const mapped = patentMetadataFromUspto(data);
  return Object.keys(mapped).length ? mapped : null;
}

const patentsApi = { usptoSearchNumber, patentMetadataFromUspto, fetchUsptoPatentMetadata };

if (typeof module !== 'undefined' && module.exports) module.exports = patentsApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, patentsApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
