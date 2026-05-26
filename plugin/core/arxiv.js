const { mergeNonBlank, safeResolve, fetchJsonWithRetry } = require('./common');
const { extractPreprintContext, fetchPreprintMetadata } = require('./preprints');
const { fetchOpenAlexMetadata } = require('./openalex');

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

async function fetchArxivMetadata(arxivId, { fetchImpl = fetch } = {}) {
  const data = await fetchJsonWithRetry(`https://api.arxiv.org/v1/papers/${encodeURIComponent(arxivId)}`, { fetchImpl, retries: 3, baseDelayMs: 50 });
  if (!data) return null;
  return { title: data.title || '', creators: data.authors || [], abstractNote: data.abstract || '', arxivId };
}

async function fetchCrossrefMetadata(doi, { fetchImpl = fetch } = {}) {
  const data = await fetchJsonWithRetry(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { fetchImpl, retries: 3, baseDelayMs: 50 });
  if (!data) return null;
  const year = data?.issued?.['date-parts']?.[0]?.[0];
  return {
    title: Array.isArray(data.title) ? (data.title[0] || '') : (data.title || ''),
    year: year ? String(year) : '',
    url: data.URL || '',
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

module.exports = { extractArxivId, buildArxivPdfUrl, mergeArxivMetadata, fetchArxivMetadata, fetchCrossrefMetadata, enrichMetadataFromResolvers };
