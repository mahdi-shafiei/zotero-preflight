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

function firstTagText(xml, tagName) {
  const match = xml.match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return match ? compactXmlText(match[1]) : '';
}

function parseArxivAtomWithDom(xml, arxivId) {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const entry = doc.getElementsByTagName('entry')[0];
  if (!entry) return null;
  const text = (tagName) => compactXmlText(entry.getElementsByTagName(tagName)[0]?.textContent || '');
  const creators = Array.from(entry.getElementsByTagName('author'))
    .map((author) => compactXmlText(author.getElementsByTagName('name')[0]?.textContent || ''))
    .filter(Boolean);
  return { title: text('title'), creators, abstractNote: text('summary'), arxivId };
}

function parseArxivAtomWithRegex(xml, arxivId) {
  const entry = xml.match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/i)?.[1];
  if (!entry) return null;
  const creators = Array.from(entry.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi))
    .map((match) => firstTagText(match[1], 'name'))
    .filter(Boolean);
  return {
    title: firstTagText(entry, 'title'),
    creators,
    abstractNote: firstTagText(entry, 'summary'),
    arxivId
  };
}

function parseArxivAtomMetadata(xml, arxivId) {
  return parseArxivAtomWithDom(xml, arxivId) || parseArxivAtomWithRegex(xml, arxivId);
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
