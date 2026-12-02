((root) => {
// A DOI inside free text -- a url, an `extra` line, an arXiv element -- where whatever follows it
// is not part of it, so a character class bounds the match. The class is Crossref's common one
// ("matches 74.4M" of 74.9M DOIs, crossref.org/blog/dois-and-matching-regular-expressions, 2015)
// plus `<` and `>`: Wiley's SICI-form DOIs carry both, and that post gives 10.1002 a pattern of
// its own, `[^\s]+`, because early Wiley DOIs fall outside the common class. Without them a SICI
// DOI was cut at its first `<`. A field that holds a DOI is read without any class (health.js).
const DOI_RX = /(10\.\d{4,9}\/[-._;()/:<>A-Z0-9]+)/i;

/**
 * Decode the escapes a DOI arrives in, as Zotero's own cleanDOI does before matching
 * (zotero/utilities utilities.js:485-500, at the commit Zotero 10.0.9 pins): a url is
 * URI-decoded whole, and any other text has a `%3C` ... `%3E` pair decoded to `<` ... `>`.
 *
 * @param {string} [text]
 * @returns {string}
 */
function decodeDoiEscapes(text = '') {
  let decoded = `${text ?? ''}`;
  if (/^https?:/.test(decoded)) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch (error) {
      // An invalid escape sequence: the host matches the text as it stands, and so does this.
      if (!(error instanceof URIError)) throw error;
    }
  }
  const opening = decoded.indexOf('%3C');
  if (opening !== -1 && opening < decoded.indexOf('%3E')) decoded = decoded.replace(/%3C/g, '<').replace(/%3E/g, '>');
  return decoded;
}

// Each server carries the host fragments that identify it and the DOI prefixes its registrar mints.
//
// The DOI prefixes are the addition. Detection used to read the url and `extra` only, with a
// single prefix test for ChemRxiv, which left a record invisible whenever the Zotero Connector
// captured a type and a venue but no preprint url -- measured on the maintainer's library as 325 records
// typed conferencePaper or journalArticle that are really preprints.
//
// `hosts` ORDER IS THE ORIGINAL CASCADE'S ORDER and must stay that way: it is what decides between
// two servers when a url mentions both.
//
// Two sources deliberately carry NO prefix:
//   * zenodo -- 10.5281 is a general-purpose repository prefix. This library's own computerProgram
//     records carry Zenodo DOIs, so treating the prefix as preprint evidence would relabel genuine
//     software as a mis-typed preprint. Host detection only, as before.
//   * scielopreprints -- 10.1590 covers SciELO's journals too, so the preprint server's own host is
//     the only safe signal.
// And medrxiv shares 10.1101 with bioRxiv (both are Cold Spring Harbor), so the prefix sits on
// bioRxiv alone and the host is what tells them apart. 10.64898 is the same case one generation on:
// it is openRxiv's prefix (Crossref member 54368, the operator bioRxiv and medRxiv moved to), and
// 60 sampled works under it are all `posted-content`/`preprint` with institution bioRxiv (46) or
// medRxiv (14). It therefore sits on bioRxiv beside 10.1101, by the same convention.
//
// This prefix was left unsettled rather than guessed, and the checking is why four other
// candidates are NOT here. Each was nominated by this library's own itemType counts and refused by
// its registry: 10.1364 is Optica Publishing Group, whose prefix carries Optics Express as well as
// the `opticaopen.*` preprints, so the prefix cannot say which (and one record here uses it);
// 10.25934 is Vivli, resourceType `Data Request`; 10.25949 is Macquarie University, a thesis
// repository; 10.57844 is the Astera Institute, `Other`/`Article`, though 124 of its 137 records
// here are TYPED preprint -- the Connector guessing, which is exactly the signal a measurement showed cannot
// be trusted. Four of five nominations were wrong, which is why the rule is to ask the registrar.
const PREPRINT_SOURCES = Object.freeze({
  arxiv: { doiBacked: false, hosts: ['arxiv.org', 'arxiv:'], doiPrefixes: ['10.48550'] },
  biorxiv: { doiBacked: true, hosts: ['biorxiv.org'], doiPrefixes: ['10.1101', '10.64898'] },
  medrxiv: { doiBacked: true, hosts: ['medrxiv.org'], doiPrefixes: [] },
  chemrxiv: { doiBacked: true, hosts: ['chemrxiv.org'], doiPrefixes: ['10.26434'] },
  osf: { doiBacked: false, hosts: ['osf.io'], doiPrefixes: ['10.31234', '10.31235', '10.31223', '10.31219'] },
  techrxiv: { doiBacked: true, hosts: ['techrxiv.org'], doiPrefixes: ['10.36227'] },
  researchsquare: { doiBacked: true, hosts: ['researchsquare.com'], doiPrefixes: ['10.21203'] },
  authorea: { doiBacked: true, hosts: ['authorea.com'], doiPrefixes: ['10.22541'] },
  hal: { doiBacked: false, hosts: ['hal.science'], doiPrefixes: [] },
  zenodo: { doiBacked: true, hosts: ['zenodo.org'], doiPrefixes: [] },
  ssrn: { doiBacked: false, hosts: ['ssrn.com'], doiPrefixes: ['10.2139'] },
  preprintsorg: { doiBacked: true, hosts: ['preprints.org'], doiPrefixes: ['10.20944'] },
  qeios: { doiBacked: true, hosts: ['qeios.com'], doiPrefixes: ['10.32388'] },
  peerj: { doiBacked: true, hosts: ['peerj.com/preprints'], doiPrefixes: ['10.7287'] },
  scielopreprints: { doiBacked: true, hosts: ['preprints.scielo.org'], doiPrefixes: [] }
});

/**
 * A preprint DOI reduced for comparison, with any version suffix removed.
 *
 * Strips a trailing `vN` because an arXiv or bioRxiv deposit really is versioned and `…568918`
 * and `…568918v2` are one record. That makes it the WRONG normalizer for a published DOI,
 * where a version is part of a distinct registration -- `doiIdentityKey` is that one.
 *
 * @param {string|null} doi
 * @returns {string|null} null for a blank input, so a caller cannot mistake it for ""
 */
function normalizePreprintDoi(doi) {
  if (!doi) return null;
  return doi.toLowerCase().replace(/[.\s]+$/g, '').replace(/v\d+$/i, '').replace(/[.\s]+$/g, '');
}
/**
 * The first DOI in a block of text, normalized as a preprint DOI.
 *
 * Used on a url and `extra` together, where a DOI is often the only identifier a captured
 * record carries.
 *
 * @param {string} [text]
 * @returns {string|null}
 */
function extractDoi(text = '') { const m = decodeDoiEscapes(text).match(DOI_RX); return normalizePreprintDoi(m?.[1] || null); }

/**
 * The server whose registrar minted this DOI, where one prefix belongs to one server.
 *
 * @param {string} value a DOI, or any text containing one
 * @returns {string|null} a key of PREPRINT_SOURCES, or null
 */
function preprintSourceFromDoi(value = '') {
  const doi = extractDoi(`${value ?? ''}`);
  if (!doi) return null;
  for (const [name, entry] of Object.entries(PREPRINT_SOURCES)) {
    for (const prefix of entry.doiPrefixes || []) {
      if (doi.startsWith(`${prefix}/`)) return name;
    }
  }
  return null;
}

/**
 * Whether a DOI was minted by a preprint server's registrar.
 *
 * The question the duplicate classifier asks: a record typed journalArticle whose DOI is
 * 10.48550/arXiv… is a preprint wearing the wrong type, whatever its other fields claim.
 *
 * @param {string} value a DOI, or any text containing one
 * @returns {boolean}
 */
function isPreprintDoi(value = '') {
  return preprintSourceFromDoi(value) !== null;
}

// Crossref's testing prefix: "a prefix that we use for testing" (G. Bilder, "DOI-like strings and
// fake DOIs", Crossref blog, 2016-06-29), where 10.5555/12345678 is registered to a fake article in
// a fake journal. ACM's Digital Library also prints `10.5555/<id>` for papers it cross-lists from
// other publishers, and those ids answer 404 at doi.org. Registered or not, a 10.5555 value names
// no real work.
const TEST_DOI_PREFIX = '10.5555';

/**
 * Whether a DOI sits under Crossref's testing prefix.
 *
 * @param {string} value a DOI, or any text containing one
 * @returns {boolean}
 */
function isTestPrefixDoi(value = '') {
  const doi = extractDoi(`${value ?? ''}`);
  return Boolean(doi) && doi.toLowerCase().startsWith(`${TEST_DOI_PREFIX}/`);
}

/**
 * Which preprint server a record came from, by url, then by DOI.
 *
 * A url is a stronger statement than a prefix -- it names the server that served the record, while
 * a prefix only names who registered the identifier -- so hosts are tried first and in their
 * original order.
 *
 * @param {object} [input] url, extra and doi; any may be absent
 * @returns {string|null}
 */
function detectPreprintSource({ url = '', extra = '', doi = '' } = {}) {
  const u = `${url} ${extra}`.toLowerCase();
  for (const [name, entry] of Object.entries(PREPRINT_SOURCES)) {
    if ((entry.hosts || []).some((host) => u.includes(host))) return name;
  }
  // Only a DOI the caller passed EXPLICITLY. Extracting one out of url/extra here would silently
  // widen the existing consumer: core/arxiv.js:143 calls this with {url, extra} alone, so a record
  // carrying a preprint DOI in `extra` and no preprint url would start resolving as a preprint and
  // reach fetchCrossref, enriching records the enrichment never touched before. That is the
  // "widens what a repair touches" half of this repository's product rule, and a blast-radius
  // sweep is what caught it. The duplicate classifier passes `doi` on purpose.
  return preprintSourceFromDoi(doi);
}

/**
 * Whether a link leads to a preprint.
 *
 * A link that carries a DOI leads where that DOI resolves, so the DOI decides, by `isPreprintDoi`
 * -- the rule core/link-identity.js's doiConflict applies to a record's own links. The server
 * list's hosts are matched as fragments of the whole text (`detectPreprintSource`), so they are
 * asked only of a link with no DOI: an OSF project's DOI, 10.17605/OSF.IO/..., spells the osf.io
 * host inside a doi.org link that leads to no preprint. A doi.org link to a bioRxiv or ChemRxiv
 * DOI names no server host, and the DOI test is what sees it.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isPreprintLink(url = '') {
  const value = `${url ?? ''}`.trim();
  if (!value) return false;
  const doi = extractDoi(value);
  if (doi) return isPreprintDoi(doi);
  return detectPreprintSource({ url: value }) !== null;
}

// A server name in a venue field is not a journal. The Zotero Connector writes publicationTitle
// "arXiv" onto records it also types journalArticle, and 123 of one library's journalArticle
// records were preprints for exactly that reason.
const SERVER_AS_VENUE_RX = /^(arxiv|biorxiv|medrxiv|chemrxiv|techrxiv|research\s*square|ssrn|osf|preprints?(\.org)?|authorea|zenodo|qeios|peerj\s*preprints)\b/i;
// bioRxiv's records name their publisher, Cold Spring Harbor Laboratory, and capture tools write it
// where the journal goes. Over a 5,891-record collection, 64 journalArticle records name it as their
// venue and every one holds a dated bioRxiv DOI. Matched whole, so its journals ("Cold Spring Harbor
// Perspectives in Biology") and its symposia stay venues.
const SERVER_PUBLISHER_AS_VENUE_RX = /^cold\s+spring\s+harbor\s+laboratory(\s+(press|preprints))?$/i;

/**
 * Whether a venue value only names a preprint server, or bioRxiv's publisher, rather than a venue.
 *
 * @param {string} value a venue field's value
 * @returns {boolean}
 */
function isServerNameVenue(value = '') {
  const venue = `${value ?? ''}`.trim();
  return SERVER_AS_VENUE_RX.test(venue) || SERVER_PUBLISHER_AS_VENUE_RX.test(venue);
}

/**
 * What a record says about being a preprint: the server, an arXiv id, and a DOI.
 *
 * `extractArxivId` is injected because only the host can read it off a live item, and it is
 * asked for only when the server is arXiv -- the id means nothing elsewhere.
 *
 * @param {object} [item] url and extra, as strings
 * @param {object} [resolvers] extractArxivId
 * @returns {{source: string|null, arxivId: string|null, doi: string|null}}
 */
function extractPreprintContext({ url = '', extra = '' } = {}, { extractArxivId } = {}) {
  const source = detectPreprintSource({ url, extra });
  return { source, arxivId: source === 'arxiv' && extractArxivId ? extractArxivId({ url, extra }) : null, doi: extractDoi(`${url}\n${extra}`) };
}

/**
 * Ask the right registry about a preprint, or nobody.
 *
 * arXiv is asked by id; a DOI-backed server is asked through Crossref by DOI. A record with no
 * detected server returns null without a request, because the whole selection runs through
 * this and a lookup per item costs a request to learn nothing.
 *
 * @param {object} context from extractPreprintContext
 * @param {object} [resolvers] fetchArxiv, fetchCrossref
 * @returns {Promise<object|null>} the registry's metadata, or null when nobody was asked
 */
async function fetchPreprintMetadata(context, { fetchArxiv, fetchCrossref } = {}) {
  if (!context?.source) return null;
  if (canAskArxiv(context, fetchArxiv)) return fetchArxiv(context.arxivId);
  if (canAskCrossref(context, fetchCrossref)) return fetchCrossref(context.doi);
  return null;
}

function canAskArxiv(context, fetchArxiv) {
  return Boolean(context.source === 'arxiv' && context.arxivId && fetchArxiv);
}

// A DOI-backed server is asked through Crossref, by the DOI the context carries.
function canAskCrossref(context, fetchCrossref) {
  return Boolean(PREPRINT_SOURCES[context.source]?.doiBacked && context.doi && fetchCrossref);
}

const preprintsApi = { PREPRINT_SOURCES, normalizePreprintDoi, decodeDoiEscapes, extractDoi, isPreprintDoi, isTestPrefixDoi, preprintSourceFromDoi, detectPreprintSource, isPreprintLink, isServerNameVenue, extractPreprintContext, fetchPreprintMetadata };

if (typeof module !== 'undefined' && module.exports) module.exports = preprintsApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, preprintsApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
