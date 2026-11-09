((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('./common'), ...require('./preprints'), ...require('./openalex') }
  : root.PaperReconcilerCore;
const {
  mergeNonBlank,
  safeResolve,
  sanitizeFieldText,
  fetchJsonWithRetry,
  fetchTextWithRetry,
  extractDoi,
  extractPreprintContext,
  fetchPreprintMetadata,
  fetchOpenAlexMetadata
} = core;

const ARXIV_ID_PART = '([a-z\\-]+\\/\\d{7}|\\d{4}\\.\\d{4,5})';
const ARXIV_PATTERNS = [
  new RegExp(`arxiv\\.org\\/abs\\/${ARXIV_ID_PART}(?:v\\d+)?`, 'i'),
  new RegExp(`arxiv\\.org\\/pdf\\/${ARXIV_ID_PART}(?:v\\d+)?\\.pdf`, 'i'),
  new RegExp(`arxiv\\s*:\\s*${ARXIV_ID_PART}(?:v\\d+)?`, 'i')
];

function extractArxivId({ url = '', extra = '' } = {}) {
  for (const pattern of ARXIV_PATTERNS) {
    const fromUrl = url.match(pattern);
    if (fromUrl?.[1]) return fromUrl[1].toLowerCase();
    const fromExtra = extra.match(pattern);
    if (fromExtra?.[1]) return fromExtra[1].toLowerCase();
  }
  return null;
}

function buildArxivPdfUrl(arxivId) {
  return `https://arxiv.org/pdf/${arxivId}.pdf`;
}

function mergeArxivMetadata(current, incoming) {
  return mergeNonBlank(current, incoming);
}

// CDATA unwrapping stays here because it is an XML transport concern. Everything after it --
// tag stripping, entity decoding, whitespace collapsing -- is core/common.js's
// sanitizeFieldText, so this module no longer carries a second entity table. Delegating also
// gains tag stripping, which an arXiv title or summary carrying publisher markup kept before.
function compactXmlText(text = '') {
  return sanitizeFieldText(`${text}`.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
}

/**
 * The DOI the author registered for the published version of a preprint.
 *
 * Read through extractDoi rather than taken as given. arXiv's API manual contradicts itself about
 * the shape -- its section 5.2 table calls this "a url for the resolved DOI" while its own example
 * in 3.3.2.4 is a bare identifier, and the record measured on 2026-11-09 is bare and mixed-case --
 * so the value is matched for a DOI inside whatever arrives and lowercased to the form every
 * reader of it compares. A field holding "to appear", or holding nothing, yields ''.
 *
 * The field is author-supplied and often absent: of three records measured, only one carried it,
 * and the one that did not was a paper published at CVPR. **Absence here is not evidence that
 * there is no published version**, and nothing may report it as such -- that is the
 * absence-versus-unavailability trap one level in.
 *
 * `arxiv:journal_ref` is deliberately not read. "Phys.Rev.D76:013009,2007" is a citation string,
 * not a venue name, so there is no field to map it to and nothing would consume it.
 *
 * @param {string} text the raw element text, or ''
 * @returns {string} a normalized DOI, or '' when the field is absent or holds no DOI
 */
function publishedDoiFromAtom(text = '') {
  return extractDoi(compactXmlText(text)) || '';
}

function firstTagText(xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return match ? compactXmlText(match[1]) : '';
}

/**
 * The metadata of an arXiv Atom response, read from the single entry it carries.
 *
 * There were two implementations of this, chosen by host capability: a DOM one that returned null
 * when `typeof DOMParser === 'undefined'`, and this one as its fallback. Node has no DOMParser and
 * Zotero has one, so the test suite exercised only this path while the product ran only the other.
 * **The tested implementation was never the shipped one**, and no gate in this repository could
 * have noticed them diverging -- the same two-implementations-one-contract shape as the PDF
 * fingerprint and the comparable builder, resolved the same way.
 *
 * Before the DOM path was removed, this one was checked against a THIRD reading of the same
 * documents -- Python's namespace-aware xml.etree, which is neither implementation -- over the
 * three responses fetched from export.arxiv.org on 2026-11-09: 0704.0001 (carries arxiv:doi and
 * journal_ref), 1512.03385 (carries neither, and an `&amp;` inside its summary) and 2501.00001.
 * Title, creators, abstractNote and DOI were identical on all three. Agreement with an independent
 * parser says the document is read correctly; comparing the two implementations to each other
 * could only ever have said they agree.
 *
 * Entity decoding, CDATA unwrapping and whitespace collapsing are compactXmlText's, which this is
 * now solely responsible for calling; tests/arxiv-parser.test.js pins each.
 *
 * @param {string} xml the Atom response body
 * @param {string} arxivId the identifier the response was requested for
 * @returns {object|null} the parsed metadata, or null when the response carries no entry
 */
function parseArxivAtomMetadata(xml, arxivId) {
  const entry = xml.match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/i)?.[1];
  if (!entry) return null;
  const creators = Array.from(entry.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi))
    .map((match) => firstTagText(match[1], 'name'))
    .filter(Boolean);
  return {
    title: firstTagText(entry, 'title'),
    creators,
    abstractNote: firstTagText(entry, 'summary'),
    arxivId,
    DOI: publishedDoiFromAtom(firstTagText(entry, 'arxiv:doi'))
  };
}

async function fetchArxivMetadata(arxivId, { fetchImpl = fetch } = {}) {
  const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}&max_results=1`;
  const xml = await fetchTextWithRetry(url, { fetchImpl, retries: 3, baseDelayMs: 50 });
  if (!xml) return null;
  return parseArxivAtomMetadata(xml, arxivId);
}

async function fetchCrossrefMetadata(doi, { fetchImpl = fetch } = {}) {
  const data = await fetchJsonWithRetry(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { fetchImpl, retries: 3, baseDelayMs: 50 });
  if (!data) return null;
  const work = data.message || data;
  const year = work?.issued?.['date-parts']?.[0]?.[0];
  return {
    title: Array.isArray(work.title) ? (work.title[0] || '') : (work.title || ''),
    year: year ? String(year) : '',
    url: work.URL || '',
    DOI: doi
  };
}

async function enrichMetadataFromResolvers(base, { fetchArxiv = fetchArxivMetadata, fetchCrossref = fetchCrossrefMetadata, fetchOpenAlex = fetchOpenAlexMetadata } = {}) {
  let merged = { ...base };
  const context = extractPreprintContext({ url: base.url || '', extra: base.extra || '' }, { extractArxivId });
  const preprintData = await safeResolve((ctx) => fetchPreprintMetadata(ctx, { fetchArxiv, fetchCrossref }), context);
  merged = mergeArxivMetadata(merged, preprintData);
  if (base.DOI && (!preprintData || preprintData.DOI?.toLowerCase() !== base.DOI.toLowerCase())) {
    merged = mergeArxivMetadata(merged, await safeResolve(fetchCrossref, base.DOI));
  }
  if (base.DOI && (!merged.title || !merged.year)) {
    merged = mergeArxivMetadata(merged, await safeResolve(fetchOpenAlex, base.DOI));
  }
  return merged;
}

const arxivApi = {
  extractArxivId,
  buildArxivPdfUrl,
  mergeArxivMetadata,
  parseArxivAtomMetadata,
  fetchArxivMetadata,
  fetchCrossrefMetadata,
  enrichMetadataFromResolvers
};

if (typeof module !== 'undefined' && module.exports) module.exports = arxivApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, arxivApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
