((root) => {
const DOI_RX = /(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/i;

const PREPRINT_SOURCES = Object.freeze({
  arxiv: { doiBacked: false },
  biorxiv: { doiBacked: true },
  medrxiv: { doiBacked: true },
  chemrxiv: { doiBacked: true },
  osf: { doiBacked: false },
  ssrn: { doiBacked: false },
  techrxiv: { doiBacked: true },
  researchsquare: { doiBacked: true },
  authorea: { doiBacked: true },
  hal: { doiBacked: false },
  zenodo: { doiBacked: true }
});

function normalizePreprintDoi(doi) {
  if (!doi) return null;
  return doi.toLowerCase().replace(/[.\s]+$/g, '').replace(/v\d+$/i, '').replace(/[.\s]+$/g, '');
}
function extractDoi(text = '') { const m = text.match(DOI_RX); return normalizePreprintDoi(m?.[1] || null); }

function detectPreprintSource({ url = '', extra = '' } = {}) {
  const u = `${url} ${extra}`.toLowerCase();
  if (u.includes('arxiv.org') || u.includes('arxiv:')) return 'arxiv';
  if (u.includes('biorxiv.org')) return 'biorxiv';
  if (u.includes('medrxiv.org')) return 'medrxiv';
  if (u.includes('chemrxiv.org') || (extractDoi(extra || '') || '').startsWith('10.26434/chemrxiv')) return 'chemrxiv';
  if (u.includes('osf.io')) return 'osf';
  if (u.includes('techrxiv.org')) return 'techrxiv';
  if (u.includes('researchsquare.com')) return 'researchsquare';
  if (u.includes('authorea.com')) return 'authorea';
  if (u.includes('hal.science')) return 'hal';
  if (u.includes('zenodo.org')) return 'zenodo';
  if (u.includes('ssrn.com') || u.includes('papers.ssrn.com')) return 'ssrn';
  return null;
}

function extractPreprintContext({ url = '', extra = '' } = {}, { extractArxivId } = {}) {
  const source = detectPreprintSource({ url, extra });
  return { source, arxivId: source === 'arxiv' && extractArxivId ? extractArxivId({ url, extra }) : null, doi: extractDoi(`${url}\n${extra}`) };
}

async function fetchPreprintMetadata(context, { fetchArxiv, fetchCrossref } = {}) {
  if (!context?.source) return null;
  if (context.source === 'arxiv' && context.arxivId && fetchArxiv) return fetchArxiv(context.arxivId);
  if (PREPRINT_SOURCES[context.source]?.doiBacked && context.doi && fetchCrossref) return fetchCrossref(context.doi);
  return null;
}

const preprintsApi = { PREPRINT_SOURCES, normalizePreprintDoi, extractDoi, detectPreprintSource, extractPreprintContext, fetchPreprintMetadata };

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
