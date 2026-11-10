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
  fetchOpenAlexMetadata,
  normalizePreprintDoi,
  doiIdentityKey,
  isPreprintDoi
} = core;

const ARXIV_ID_PART = '([a-z\\-]+\\/\\d{7}|\\d{4}\\.\\d{4,5})';
const ARXIV_PATTERNS = [
  new RegExp(`arxiv\\.org\\/abs\\/${ARXIV_ID_PART}(?:v\\d+)?`, 'i'),
  new RegExp(`arxiv\\.org\\/pdf\\/${ARXIV_ID_PART}(?:v\\d+)?\\.pdf`, 'i'),
  new RegExp(`arxiv\\s*:\\s*${ARXIV_ID_PART}(?:v\\d+)?`, 'i')
];

/**
 * The arXiv id a record carries in its url or its `extra`, lower-cased.
 *
 * Both fields are searched for every pattern in turn, because the Connector puts the id in
 * either depending on where it captured the record.
 *
 * @param {object} [item] url and extra, as strings
 * @returns {string|null}
 */
function extractArxivId({ url = '', extra = '' } = {}) {
  for (const pattern of ARXIV_PATTERNS) {
    const fromUrl = url.match(pattern);
    if (fromUrl?.[1]) return fromUrl[1].toLowerCase();
    const fromExtra = extra.match(pattern);
    if (fromExtra?.[1]) return fromExtra[1].toLowerCase();
  }
  return null;
}

/**
 * The PDF address for an arXiv id.
 *
 * @param {string} arxivId
 * @returns {string}
 */
function buildArxivPdfUrl(arxivId) {
  return `https://arxiv.org/pdf/${arxivId}.pdf`;
}

/**
 * Overlay a registry's answer onto an item's own metadata.
 *
 * A thin name over `mergeNonBlank`, and it OVERWRITES: the incoming value wins wherever it is
 * not blank. Safe only because nothing built here is ever written -- the enrichment feeds
 * detection, and the comparable builder fills blanks only.
 *
 * @param {object} current
 * @param {object} incoming
 * @returns {object} a new object
 */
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

/**
 * Ask arXiv about one deposit and parse the Atom entry.
 *
 * Raises rather than returning null when export.arxiv.org never answers, through
 * `fetchTextWithRetry` -- no answer is not the same as no record.
 *
 * @param {string} arxivId
 * @param {object} [options] fetchImpl
 * @returns {Promise<object|null>} parsed metadata, or null for an empty body
 * @throws {ServiceUnavailableError} when arXiv never answered
 */
async function fetchArxivMetadata(arxivId, { fetchImpl = fetch } = {}) {
  const url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}&max_results=1`;
  const xml = await fetchTextWithRetry(url, { fetchImpl, retries: 3, baseDelayMs: 50 });
  if (!xml) return null;
  return parseArxivAtomMetadata(xml, arxivId);
}

/**
 * Ask Crossref about one DOI.
 *
 * Takes the first title Crossref offers, since its `title` is an array and a work with several
 * is a work with one title and alternates.
 *
 * @param {string} doi
 * @param {object} [options] fetchImpl
 * @returns {Promise<object|null>} title, year, url and DOI, or null for an empty body
 * @throws {ServiceUnavailableError} when Crossref never answered
 */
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

/**
 * One stated DOI, as a published-DOI linkage or nothing.
 *
 * A DOI from no preprint registrar is a published DOI. Returned as `doiIdentityKey` -- the key the
 * duplicate classifier matches a linkage ON -- and NOT as `normalizePreprintDoi`, which strips any
 * trailing version: a published DOI ending in a version is a different registration from the same
 * DOI without one, so stripping it would hand the classifier a key that matches nothing or, worse,
 * the wrong record. The version-stripping form is still what the preprint-side checks below use,
 * because an arXiv DOI really is versioned.
 *
 * @param {string} value a DOI as a registry stated it
 * @returns {string} the linkage key, or '' when this is no published DOI
 */
function publishedDoiFrom(value) {
  const raw = `${value || ''}`;
  const doi = normalizePreprintDoi(raw) || '';
  return !doi || isPreprintDoi(doi) ? '' : doiIdentityKey(raw);
}

/**
 * The DOI a registry says this preprint was published under, or ''.
 *
 * Tier 2 of the duplicate classifier's evidence (see core/duplicate-classes.js): a registry
 * STATING that a preprint became a particular published record, as opposed to fields that merely
 * look like it. Two sources, in order of what they are entitled to say:
 *
 *   arXiv    the entry's `arxiv:doi`, which is arXiv's own statement about its own deposit. Asked
 *            first and trusted outright, and when it answers OpenAlex is not asked at all.
 *   OpenAlex a work queried by the preprint's DOI comes back carrying the PUBLISHED doi, because
 *            OpenAlex holds a preprint and its published version as one work.
 *
 * Three things it must never do, each with a test:
 *
 *   * Treat a preprint-registrar DOI as published. arXiv mints a DOI for every deposit, so
 *     `arxiv:doi` can echo `10.48550/arXiv…` back -- that is "this is the preprint", not "this is
 *     where it appeared". isPreprintDoi filters it, and the same filter catches OpenAlex returning
 *     the DOI it was handed.
 *   * Read an empty answer as a denial. `publishedDoiFromAtom`'s own note says absence here is not
 *     evidence that there is no published version, so '' means unknown and nothing may cache it as
 *     a negative.
 *   * Cost a request for a record that is not a preprint. The whole selection runs through this.
 *
 * @param {object} base the item's own metadata: url, DOI, extra
 * @param {object} [resolvers] fetchArxiv / fetchOpenAlex overrides
 * @returns {Promise<string>} a normalized published DOI, or ''
 */
async function publishedDoiFromRegistries(base = {}, { fetchArxiv = fetchArxivMetadata, fetchOpenAlex = fetchOpenAlexMetadata } = {}) {
  const context = extractPreprintContext({ url: base.url || '', extra: base.extra || '' }, { extractArxivId });
  const ownDoi = normalizePreprintDoi(`${base.DOI || ''}`) || '';
  // No preprint context and no preprint DOI means there is nothing to ask about, and asking would
  // spend a request per selected item to learn that.
  if (!context?.source && !isPreprintDoi(ownDoi)) return '';

  // arXiv is STATING where its own deposit was published, so its answer counts even when the item
  // already carries that DOI -- which is the usual shape, because core (like Zotero) will not group
  // a pair whose DOIs conflict, so a preprint sitting beside its published record is generally
  // already holding the published DOI. Requiring the stated DOI to differ from the item's own made
  // this yield nothing for exactly those groups.
  if (context?.source === 'arxiv' && context.arxivId) {
    const fromArxiv = publishedDoiFrom((await safeResolve(fetchArxiv, context.arxivId))?.DOI);
    if (fromArxiv) return fromArxiv;
  }

  // OpenAlex is different in kind: it is handed a DOI, so a DOI coming back is not news by itself.
  // It is worth asking only when what we would ask with is a PREPRINT's identifier, in which case
  // a published DOI in the reply is the linkage. With a published DOI already in hand there is no
  // preprint to link from, and asking would spend a request to learn nothing.
  const queryDoi = isPreprintDoi(ownDoi) ? ownDoi : (isPreprintDoi(context?.doi || '') ? context.doi : '');
  if (!queryDoi) return '';
  return publishedDoiFrom((await safeResolve(fetchOpenAlex, queryDoi))?.DOI);
}

/**
 * What the registries say about one record, as metadata for comparison only.
 *
 * Nothing here is written. This once setField its answers onto the live item, so a
 * registry-derived title replaced a curated one when the merge saved the survivor, behind a
 * preview that listed only the merge plan's own updates. It returns the metadata instead,
 * and `findDuplicateGroups` folds it into the comparable where the allow-list fills blanks only.
 *
 * `publishedDoi` travels BESIDE the merged fields rather than in them, because the merge
 * overwrites and a preprint in a class-A group generally already holds the published DOI, so
 * there would be no blank to fill.
 *
 * @param {object} base the item's own metadata
 * @param {object} [resolvers] fetchArxiv / fetchCrossref / fetchOpenAlex overrides
 * @returns {Promise<object>} the merged metadata, plus `publishedDoi`
 */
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
  // Beside the merged metadata rather than in it. This enrichment fills blanks and never overrules
  // the library, so a preprint already carrying `10.48550/arXiv…` keeps it and a published DOI
  // merged in here would be dropped -- in precisely the case the duplicate classifier needs it.
  // The field is additive: the comparable builder reads a fixed list and ignores this one.
  //
  // arXiv has already been asked above, so its answer is reused rather than re-fetched, and
  // OpenAlex is consulted only when arXiv had nothing to say.
  // The preprint source's own answer, reused rather than re-requested -- and this covers a
  // non-arXiv source too, whose answer came from Crossref above. It carried a second copy of the
  // published-DOI rule, which had diverged: it also required the stated DOI to DIFFER from the
  // item's own, which is the condition the split removed, because a preprint beside its published
  // record generally already holds that DOI (neither core nor Zotero groups a pair whose DOIs
  // conflict). The condition was dead as well as wrong -- the fallback below supplied the linkage
  // anyway -- so the rule now lives in exactly one place.
  merged.publishedDoi = publishedDoiFrom(preprintData?.DOI)
    || await publishedDoiFromRegistries(base, { fetchArxiv: async () => preprintData, fetchOpenAlex });
  return merged;
}

const arxivApi = {
  publishedDoiFrom,
  publishedDoiFromRegistries,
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
