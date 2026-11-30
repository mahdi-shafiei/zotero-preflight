((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./preprints'), ...require('./openalex'), ...require('./arxiv') }
  : root.PaperReconcilerCore;
const { extractDoi, isPreprintDoi, isTestPrefixDoi, doiIdentityKey, extractArxivId } = core;

// Does a record's DOI name the same work as the record's OWN link?
//
// Two witnesses to which paper a record is, and nothing compared them: the url and extra were read
// for a DOI only when the DOI field was blank (core/health.js recoverableDoi). The 2026-11-29 audit
// of 1,870 library records a pipeline had resolved by title found 75 holding another paper's DOI,
// and the record's own link exposed them where a title check could not, because the resolver had
// written the wrong paper's title too. EYGFAKE2 held Gribov 2010's BMC DOI where its list linked
// Stuart 2019 in Cell; 3V3FAKE2 held Liu & Picard 1996's IEEE DOI beside a link to a Wiley SICI DOI.
//
// A conflict is reported and never repaired, and the report does not say which side is wrong: the
// record's own url can be the stale one. Agreement is read generously, because the
// noise measured on this library must not read as a conflict: a link DOI cut short of the
// field's, or carrying a viewer tail, a version or a file extension, agrees with it.

// What is NOT compared, each on measurement over a 185,189-record library (2026-11-29):
//
//   * An Elsevier PII in the link. A PII beside a DOI from another registrant looked like two
//     works, and on the library it never was: all 22 such records were society journals that
//     ScienceDirect hosts under the society's own prefix (JBC 10.1074, CSBJ 10.5936, J. Dairy Sci.
//     10.3168, Blood 10.1182 among them). A PII carries no registrant, so it cannot contradict one.
//   * ACM's `10.5555/...` ids. ACM's Digital Library prints them for papers it hosts from other
//     publishers under Crossref's testing prefix (core/preprints.js isTestPrefixDoi); they name no
//     work, and the record's own DOI is the proceedings'.
//   * An OUP reference work's book-level DOI (`10.1093/<work>/<isbn>.001.0001`) as the link of an
//     entry inside it: 9 Who's Who, Benezit and Grove entries linked their work that way.
const OUP_WORK_LEVEL_DOI_RX = /^10\.1093\/[^/]+\/[\d.]+\.001\.0001/;

// The record's own links: its url, and the lines list importers write as `Paper(s): <url>` or
// `Paper URL: <url>`. Only a line that announces itself as the field counts, the convention
// core/arxiv.js's extractArxivId holds: an identifier written inside a note is a reference to some
// work, not this record's.
const LINK_LINE_RX = /^[ \t]*(?:Paper\(s\)|Paper URL|Paper)[ \t]*:[ \t]*(\S+)/i;
const ARXIV_DOI_RX = /^10\.48550\/arxiv\.(.+)$/i;
const VERSION_RX = /v\d+$/i;

/**
 * The links a record carries for itself.
 *
 * @param {object} [record] url and extra, as strings
 * @returns {string[]}
 */
function ownLinks({ url = '', extra = '' } = {}) {
  const links = [`${url || ''}`.trim()];
  for (const line of `${extra || ''}`.split('\n')) {
    for (const part of line.split(' | ')) {
      const match = part.match(LINK_LINE_RX);
      if (match) links.push(match[1]);
    }
  }
  return [...new Set(links.filter(Boolean))];
}

// One DOI continues the other: equal, or one cut short of the other, or carrying a tail -- compared
// on letters and digits alone, because hosts rewrite a DOI's punctuation in their urls: the IET
// prints 10.1049/cp:20030692 as cp_20030692, Techniques de l'Ingenieur a-v1-re209 as a/v1/re209,
// and the Eurographics library drops the dot in STAG.20251327 (all measured on the library).
function doisAgree(left, right) {
  const a = left.replace(/[^a-z0-9]/g, '');
  const b = right.replace(/[^a-z0-9]/g, '');
  return a.startsWith(b) || b.startsWith(a);
}

// A nature.com article link spells no DOI, but its path is the DOI's suffix. Springer Nature hosts
// Palgrave's journals there under 10.1057, so the path is compared with the suffix, never mapped
// onto 10.1038, and on letters and digits as doisAgree compares every link -- which also lets
// Scientific Data's `sdata201625` agree with 10.1038/sdata.2016.25. Measured through the scan on a
// 185,201-record library (2026-11-29): 12 records disagree. On registry lookup 9 are real (3 hold
// another paper's DOI, 6 link another work), 2 are a related work's link (a dataset record linking
// its data descriptor, a poster linking the later paper), and 1 is a pre-2010 path for the same
// article. The search came back empty for a maintained tool that makes this comparison.
const NATURE_ARTICLE_RX = /(?:^|[/.])nature\.com\/articles\/([^/?#&\s]+)/i;
const NATURE_FILE_RX = /(?:\.e?pdf)?\.?$/i;

function natureArticleConflict(doi, link) {
  const match = link.match(NATURE_ARTICLE_RX);
  if (!match) return null;
  const path = match[1].replace(NATURE_FILE_RX, '');
  const suffix = doi.slice(doi.indexOf('/') + 1);
  return !path || doisAgree(suffix, path.toLowerCase()) ? null : { kind: 'Nature article', link, value: path };
}

function doiConflict(doi, link) {
  const found = doiIdentityKey(extractDoi(link) || '');
  if (!found) return natureArticleConflict(doi, link);
  // A preprint server's DOI in the link is a version pair, which the provenance check reports; an
  // arXiv DOI is compared as an arXiv id.
  if (isPreprintDoi(found) || isTestPrefixDoi(found) || OUP_WORK_LEVEL_DOI_RX.test(found)) return null;
  return doisAgree(doi, found) ? null : { kind: 'doi', link, value: found };
}

function arxivConflict(arxivId, link) {
  const found = extractArxivId({ url: link });
  if (!found) return null;
  return found.replace(VERSION_RX, '') === arxivId.replace(VERSION_RX, '') ? null : { kind: 'arxiv', link, value: found };
}

/**
 * Where the record's own links name a different work than its DOI.
 *
 * A record whose DOI is a preprint server's other than arXiv is not judged: its links to the
 * published version are a version pair, not a contradiction. An arXiv DOI is compared with arXiv
 * ids only, since a journal DOI in the link of an arXiv record is that same pairing.
 *
 * @param {object} [record] DOI, url and extra, as the record stores them
 * @returns {object[]} one { kind, link, value } per contradicting link; [] when none
 */
function linkConflicts(record = {}) {
  const doi = doiIdentityKey(`${record.DOI || ''}`);
  const judge = doi ? linkJudge(doi) : null;
  return judge ? ownLinks(record).map(judge).filter(Boolean) : [];
}

// The comparison a record's DOI calls for, as a function of one link, or null for none.
function linkJudge(doi) {
  const arxiv = doi.match(ARXIV_DOI_RX);
  if (arxiv) return (link) => arxivConflict(arxiv[1], link);
  if (isPreprintDoi(doi)) return null;
  return (link) => doiConflict(doi, link);
}

const linkIdentityApi = { ownLinks, linkConflicts };

if (typeof module !== 'undefined' && module.exports) module.exports = linkIdentityApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, linkIdentityApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
