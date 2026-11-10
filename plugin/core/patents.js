((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./common')
  : root.PaperReconcilerCore;
const { isBlank, fetchJsonWithRetry } = core;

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
 * **Verified against USPTO's published JSON sample and nothing stronger.** Obtaining a key needs a
 * USPTO.gov account and a validated ID.me identity -- a video call with document submission for
 * anyone outside the United States -- so no live call has been made from here. The field names
 * below are quoted from that sample; if the live shape differs, this returns {} rather than
 * guesses, and the caller then has nothing to offer.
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
 * key must produce no request AND no finding that implies one failed. A key that has been revoked
 * -- they are deleted after 90 days unused -- answers 401, which the shared fetch layer reports as
 * unavailability rather than as an absence, so the preview says the lookup failed instead of
 * saying the patent does not exist.
 *
 * @param {string} patentNumber as the item stores it
 * @param {object} [options] fetchImpl, apiKey, retries, baseDelayMs
 * @returns {Promise<object|null>} mapped metadata, or null when not asked or not found
 */
async function fetchUsptoPatentMetadata(patentNumber, { fetchImpl = fetch, apiKey = '', retries = 3, baseDelayMs = 50 } = {}) {
  const key = `${apiKey ?? ''}`.trim();
  if (!key) return null;
  const number = usptoSearchNumber(patentNumber);
  if (!number) return null;

  const url = `${USPTO_SEARCH_URL}?q=${encodeURIComponent(`applicationMetaData.patentNumber:${number}`)}&limit=1`;
  const withKey = (requestUrl, signal) => fetchImpl(requestUrl, {
    headers: { [USPTO_API_KEY_HEADER]: key, accept: 'application/json' },
    ...(signal ? { signal } : {})
  });
  const data = await fetchJsonWithRetry(url, { fetchImpl: withKey, retries, baseDelayMs });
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
