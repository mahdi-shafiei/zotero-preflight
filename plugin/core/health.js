((root) => {
const duplicatesCore = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  // ./duplicate-classes for classifyDuplicateGroup, which gates the merge offer below, and for the
  // words a refused group is reported in. It loads before this file in bootstrap's script list and
  // never requires it back, so the namespace holds it in Zotero and this require resolves it under
  // Node. ./link-identity likewise, for the DOI-versus-own-link finding.
  // ./registry for the check against a DOI's registrar that corrects a record before a merge.
  ? { ...require('./common'), ...require('./duplicates'), ...require('./preprints'), ...require('./duplicate-classes'), ...require('./link-identity'), ...require('./registry') }
  : root.PaperReconcilerCore;

const {
  isBlank,
  decodeDoiEscapes,
  extractDoi,
  sanitizeFieldText,
  normalizeComparisonText,
  hashText,
  isDiscriminatingAbstract,
  isDiscriminatingTitle,
  PDF_TEXT_FINGERPRINT_MIN_LENGTH,
  pdfTextFingerprint,
  attachmentTextSignals,
  rawHashFingerprint,
  groupDuplicates,
  connectedComponents,
  buildMergePlan,
  describeMergeOffer,
  mergeCorrectionChanges,
  registryDoiOf,
  describeVerification,
  MERGE_UPDATE_FIELDS,
  citedFieldsBeyondMerge,
  MERGE_OFFER_KINDS,
  OVERLAPPING_OFFER_REASON,
  SAFE_PART_FIRST_REASON,
  itemRef,
  itemRefKey,
  getAttachmentField,
  classifyDuplicateGroup,
  duplicateClassWording,
  MAX_DUPLICATE_SET_SIZE,
  linkConflicts,
  isTestPrefixDoi,
  EVIDENCE_TIERS,
  isPreprintDoi,
  isPreprintLink,
  isServerNameVenue
} = duplicatesCore;

const ALLOWED_ACTION_KINDS = Object.freeze([
  'setFields',
  'setCreators',
  'setItemType',
  'mergeDuplicateItems',
  'trashItems',
  'reparentChildren',
  'mergeAttachmentMetadata',
  'addTags',
  'removeTags',
  'addToReviewCollection',
  'removeExtraLines',
  'reportOnly'
]);
const ALLOWED_ACTION_KIND_SET = new Set(ALLOWED_ACTION_KINDS);
// The DOI in a value that IS one -- a DOI field, a DOI-shaped tag, a DOI a service returned. Past
// `10.NNNN/` every non-space character belongs to the DOI, as Zotero's own cleanDOI reads it
// (zotero/utilities utilities.js:501); the artifacts a url bolts on are removed by name in
// stripDoiUrlArtifacts instead. A character class here cut every Wiley SICI DOI at its first `<`,
// and the safe, pre-ticked Normalize DOI repair then wrote the shortened value over the real one.
const DOI_RX = /10\.\d{4,9}\/\S*[^\s.,]/;
// Rules ported from the maintainer's earlier DOI pipeline, where each is recorded as a
// bug that shipped. Its mechanism does not transfer (it reads a Zotero SQLite copy offline
// and emits an RDF to re-import, creating new items beside the originals); the rules do.
//
// "URLs bolt things onto the end that are not part of the DOI: a bioRxiv version, a file
// extension, a viewer segment or a query string. Left in place these produce DOIs that
// resolve nowhere."
const DOI_VIEWER_SEGMENT_RX = /\/(?:full|abstract|long|pdf|epdf|meta|supplemental)\/?$/i;
// A chain of them, stripped whole: one pass took `.pdf` off `.full.pdf` and left `.full`, a DOI
// that resolves nowhere, and a bioRxiv `.full.pdf+html` kept all three.
const DOI_FILE_EXTENSION_RX = /(?:\.(?:pdf|full|abstract|xml|html?|epub)|\+html)+$/i;
// Only the bioRxiv dated shape carries a strippable version, so a DOI that merely ends in
// something like "v1" keeps it.
const BIORXIV_VERSIONED_DOI_RX = /\d{4}\.\d{2}\.\d{2}\.\d+v\d+$/;
// zdb.py EXPECT: the types where a DOI is normally expected. Reporting a missing DOI on a
// webpage or a piece of software is noise in a preview a human has to read.
const DOI_EXPECTED_TYPES = Object.freeze(new Set([
  'journalArticle', 'conferencePaper', 'preprint', 'bookSection', 'dataset',
  'report', 'thesis', 'book', 'encyclopediaArticle'
]));
// "Correction notices share their title with the original article." They would otherwise
// be merge candidates on title and year alone.
// A correction notice announces itself in its title, but the vocabulary splits in two and the
// split is what keeps real articles out. "Erratum", "corrigendum" and "expression of concern" are
// only ever notice labels, so a leading occurrence is enough. "Correction", "retraction",
// "retracted", "withdrawn" and "addendum" are also ordinary English, and the previous pattern
// flagged "Correction of refractive error in children" because of it -- so those require the
// separator that marks the title as being ABOUT another work: a colon, "to", "regarding", "notice",
// or nothing at all when the word is the whole title.
//
// Coverage is generous on purpose. Excluding a record costs a merge that is not proposed, which a
// user can still make by hand; failing to exclude one lets an erratum be merged into the article it
// corrects, which destroys the distinction in a write.
const CORRECTION_LABEL_RX = /^\s*(?:(?:publisher|author|editorial)\s+)?(?:errat(?:um|a)|corrigend(?:um|a)|expression\s+of\s+concern)\b/i;
// `note` sits beside `notice` because Springer writes "Retraction Note to:" and the pattern took
// only the latter, so four real retraction notices in the measured corpus fell through. It is a
// SEPARATOR here, not a leading word: "Note on the John Transform for Object Classification" is a
// real article and cannot match, because the separator only ever follows one of the words above.
const CORRECTION_REFERRING_RX = /^\s*(?:(?:publisher|author|editorial)\s+)?(?:correction|retraction|retracted|withdrawn|addend(?:um|a))\s*(?::|\bto\b|\bregarding\b|\bnotices?\b|\bnotes?\b|$)/i;

// An earlier list held fifteen conventions; its target kept the six LABEL kinds and dropped the referring
// ones with no reason recorded. They are a different class and so they get their own recogniser:
// a peer review report, a decision letter, a recommendation, a comment and a reply are records
// ABOUT another work, not corrections to it. Putting them through isCorrectionNotice would make
// the scan tell the user that "Comment on ..." is an erratum.
//
// The split below is measured, not stylistic. Each phrase was swept over all 184,802 titles and
// every match read:
//
//   * The publisher conventions have no ordinary sense as the opening of a research title, so a
//     leading occurrence is enough. "Comment on" and "Reply to" are in this group on evidence --
//     all 23 matches of the two patterns as they stand here were referring records (14 for
//     `comments? on`, 9 for `repl(y|ies) to`), including "Reply to Lesho and Clifford" and
//     "Comment on article by chkrebtii, ...", which carry no quoted title to key on.
//     This once read "22 of 22", a number neither run produced -- 23 is what the patterns
//     below match, 20 was the earlier bare-singular pair, and 22 was typed between the two.
//   * "Review of" and "Review for" DO have an ordinary sense: a bare rule matches 28 titles of
//     which 23 are real review ARTICLES ("Review of Industrial Robot Stiffness Identification").
//     So those require a referenced work -- a quoted title or an author list -- which keeps all 13
//     referring ones and leaves all 23 articles alone.
//
// 71 titles match in total, all 71 genuine; 20 were already excluded through eLife's supplementary
// DOI suffix, so 51 are newly held out of merge candidacy, and 0 duplicate groups change today.
// The benefit is not zero though, and that is why this is here: an F1000 peer review report and
// the article it reviews share an identical 1,084-character abstract and score 12 against a
// threshold of 10, held apart ONLY by their conflicting DOIs. Blank the report's DOI and
// `areDuplicateCandidates` returns true, both are journalArticle, the group classifies `sameType`
// and MERGEABLE -- a review report merged into the article it reviews, one absent field away.
const REFERENCED_WORK = '(?:["\'‘’“”«»`]|(?:\\S+\\s+)?et\\s+al\\b)';
const REFERRING_RECORD_PATTERNS = Object.freeze([
  ['a peer review report', /^\s*peer\s+review\s+report\s+for\b/i],
  ['a reviewer report', /^\s*reviewer\s+#?\d+\b/i],
  ['an editorial decision letter', /^\s*decision\s+letter\b/i],
  ['an eLife assessment', /^\s*elife\s+assessment\b/i],
  ['a recommendation of another work', /^\s*faculty\s+opinions\s+recommendation\s+of\b/i],
  ['a comment on another work', /^\s*comments?\s+on\b/i],
  ['a reply to another work', /^\s*repl(?:y|ies)\s+to\b/i],
  ['a review of another work', new RegExp(`^\\s*review\\s+(?:for|of)\\s*:?\\s*${REFERENCED_WORK}`, 'i')]
]);
// "ACS deposits <doi>.s001 for supporting information and IEEE deposits <doi>/mm1 for
// video. They inherit the article's title but carry no authors."
// A supplementary DOI suffix is a PUBLISHER convention, so each one is anchored to the registrant
// prefix that uses it. A suffix-only rule cannot work: ACS deposits 10.1021/....s001 for supporting
// information and 10.1198/tech.2004.s749 is a real Technometrics ARTICLE whose own identifier ends
// the same way, three digits and all, so digit count cannot separate them and the unanchored rule
// held a real article out of duplicate candidacy with no finding to explain it.
//
// Widening .s\d{3,} to .s\d+ earlier enlarged that class rather than fixing it, and the corpus
// check that reported zero false positives did not catch it, because records carrying such DOIs are
// rare in a type:article sample. The cost of anchoring is the mirror image: a genuine supplementary
// record from a publisher not listed here is no longer caught by its DOI. The title route below is
// publisher-agnostic and catches those, and the direction of the remaining error is a merge that
// gets proposed for review rather than one silently withheld.
//
// ACS mints supporting information as `<doi>.s00N`, and 300 of 300 sampled 10.1021 DOIs are a
// single segment, none containing `/suppl_file/`. That path is pubs.acs.org's URL for a supporting
// file, `/doi/suppl/<doi>/suppl_file/<name>`, which an importer copied into the DOI field: the
// 2026-11-29 audit's NLSFAKE2 held `10.1021/acs.jproteome.7b00595/suppl_file/pr7b00595_si_001`, and
// Normalize DOI offered to write it, safe, from the URL form. It is not a DOI at all, so it is
// recognised here, with its article as the parent, rather than repaired.
const ACS_SUPPLEMENT_FILE_RX = /^10\.1021\/[^/]+\/suppl_file\/.+$/i;
const SUPPLEMENTARY_DOI_PATTERNS = Object.freeze([
  /^10\.1021\/.+\.s\d{3}$/i,            // ACS supporting information
  ACS_SUPPLEMENT_FILE_RX,               // ACS supporting-information FILE path (see below)
  /^10\.1109\/.+\/mm\d+$/i,             // IEEE multimedia deposit
  /^10\.7554\/elife\.\d+(?:\.\d+)?\.sa\d+$/i, // eLife decision letter / sub-article
  /^10\.1371\/.+\.s\d{3}$/i             // PLOS supporting information
]);
// figshare was in this list and came out of it on measurement. 10.6084/m9.figshare.* is a
// REPOSITORY prefix, not a supplementary suffix convention: of three such records it newly caught
// in a 1,000-DOI sample, one was a supporting file ("File S1. Centroid protein sequences.") and two
// were standalone datasets a user may well want de-duplicated. The other four entries each encode a
// documented per-publisher suffix; a repository prefix encodes nothing about the record's role.

function hasSupplementaryDoi(doi) {
  return SUPPLEMENTARY_DOI_PATTERNS.some((pattern) => pattern.test(doi));
}

// The same conventions read backwards. A supplementary suffix is minted ON the article's own
// identifier, so the parent is the identifier with the suffix removed -- which turns a record that
// was merely excluded from merge candidacy into one that names the article it belongs to. Those
// records "inherit the article's title but carry no authors", so without this a library that
// imported supporting information holds dead entries.
const SUPPLEMENTARY_PARENT_PATTERNS = Object.freeze([
  /^(10\.1021\/[^/]+)\/suppl_file\/.+$/i,
  /^(10\.1021\/.+)\.s\d{3}$/i,
  /^(10\.1371\/.+)\.s\d{3}$/i,
  /^(10\.1109\/.+)\/mm\d+$/i,
  /^(10\.7554\/elife\.\d+(?:\.\d+)?)\.sa\d+$/i
]);

// What a publisher URL leaves after the DOI when the DOI is cut out of it. Each shape is anchored
// to the registrant whose URLs produce it, for the reason the supplementary patterns are: a rule
// on the shape alone cuts real DOIs. Measured on Crossref samples, a `10.1093/<segment>/<digits>`
// rule mis-cuts 132 of 390 real OUP DOIs (OED and ODNB components such as 10.1093/oed/9829002802),
// and an unanchored numeric-tail rule cuts 10.1209/0295-5075/91/18001 and
// 10.1002/jbmr.4793/v2/decision1. Of the 390 OUP DOIs none has a third segment, so the OUP rule
// requires two segments before the article id; in 700 sampled DOIs none contained `&`.
//
// Kept out of normalizeDoi deliberately. Normalize DOI is a safe, pre-ticked overwrite, and a
// tail removed there would be a write nobody looked at; 1c93a44 exists because the DOI rules cut
// real DOIs short. A tail is reported instead (addDoiTailIssue).
const DOI_TAIL_PATTERNS = Object.freeze([
  /^(10\.1093\/[^/]+\/[^/]+)\/\d+(?:\/.*)?$/i, // OUP: the article id after the DOI, as academic.oup.com URLs carry it
  /^(10\.1371\/[^&]+)&[a-z][\w-]*=.*$/i       // PLOS: a query parameter joined on with "&"
]);

/**
 * The DOI a value holds before a recognised URL tail, or null when it carries none.
 *
 * @param {string} doi a normalized DOI
 * @returns {string|null}
 */
function doiTailParent(doi = '') {
  for (const pattern of DOI_TAIL_PATTERNS) {
    const match = `${doi}`.match(pattern);
    if (match) return match[1];
  }
  return null;
}

/**
 * The DOI of the article a supplementary record belongs to.
 *
 * @param {unknown} doi a DOI, raw or normalized
 * @returns {string|null} the parent DOI, or null when this is not a supplementary identifier
 */
function supplementaryParentDoi(doi) {
  const normalized = normalizeDoi(doi || '');
  for (const pattern of SUPPLEMENTARY_PARENT_PATTERNS) {
    const match = normalized.match(pattern);
    if (match) return match[1];
  }
  return null;
}
// The DOI convention covers only some publishers, so the title has to be read as well -- this
// recogniser previously looked at the DOI alone, and caught 2 of 8 real shapes because of it. The
// noun after "supplementary" is what distinguishes the record from the research: "supplementary
// motor area" is a brain region and "supplementary cementitious materials" are concrete.
const SUPPLEMENTARY_TITLE_RX = /^\s*(?:(?:appendix\s+\w+\.?\s*)?supplement(?:ary|al)?\s+(?:material|data|information|file|figure|table|note|method|appendix)|supporting\s+information|data\s+supplement)/i;
// A doi.org arXiv URL, matched as a whole URL. Searching for "48550" alone also matches
// innocent items: a PubMed id (24855027), a journal article id (S0021925819348550).
const ARXIV_DOI_URL_RX = /^https?:\/\/(?:dx\.)?doi\.org\/10\.48550\/arxiv[./](.+)$/i;
const ARXIV_NEW_ID_RX = /^\d{4}\.\d{4,5}$/;
const ARXIV_OLD_ID_RX = /^[a-z][a-z-]+(?:\.[A-Z]{2})?\/\d{7}$/;
const DEFAULT_REVIEW_COLLECTION = 'Paper Reconciler Review';
const DEFAULT_YIELD_EVERY = 10;
const DEFAULT_MAX_DUPLICATE_BUCKET_SIZE = 500;
const DEFAULT_MAX_ISSUES = 5000;
const DEFAULT_MAX_ACTIONS = 5000;

function cleanString(value) {
  return `${value ?? ''}`.replace(/\s+/g, ' ').trim();
}

/**
 * One field from a live Zotero item or from a snapshot of one.
 *
 * Tries `getField` first and falls back to the plain property, so the same scan code reads a
 * host item and a prepared snapshot. A throwing stub is treated as a stub with nothing.
 *
 * @param {object} [item]
 * @param {string} field
 * @returns {string}
 */
function getField(item = {}, field) {
  try {
    if (typeof item.getField === 'function') return item.getField(field) || '';
  } catch (_error) {
    return '';
  }
  return item[field] || '';
}

// Zotero's UI is single threaded, so every per-item phase has to hand control back. The phase
// name travels with the yield: without it, "the scan yields" can be true overall while one
// phase starves the event loop for its entire pass, which is how the metadata phase went
// unnoticed.
/**
 * Hand control back to the UI every `yieldEvery` items, when a caller asked for it.
 *
 * Does nothing without an `onYield`, so core stays free of any assumption that it is running
 * inside a window. A library scan of 184,802 items is why this exists at all.
 *
 * @param {number} index the item just processed
 * @param {object} [options] yieldEvery, onYield
 * @param {string} [phase] named in the callback so a progress dialog can say where it is
 * @returns {Promise<void>}
 */
async function maybeYield(index, options = {}, phase = 'scan') {
  const yieldEvery = Number(options.yieldEvery || DEFAULT_YIELD_EVERY);
  if (!options.onYield || !yieldEvery || yieldEvery <= 0) return;
  if (index > 0 && index % yieldEvery === 0) await options.onYield(index, phase);
}

// A whole-library pass that is not a per-item phase -- bucketing every record, scoring every
// bucket -- is written once, as a generator that yields the units of work each step did, and run
// by one of the two drivers below. The scan runs it yielding; the exported synchronous helpers run
// it straight through. Splitting a long loop into steps that hand control back is the standard
// remedy for a long main-thread task (web.dev, "Optimize long tasks"), and the generator is what
// lets both callers share one loop rather than keep a synchronous and an asynchronous copy.
//
// It exists because two such passes ran unyielded at the head of the duplicate phase. Measured in
// Node over 50,000 synthetic records: one 9.7 s stretch without a yield, of a 43 s scan, on a
// machine at load average 19-22. In Zotero 10.0.6 the same library showed one stall of ~20 s.

/**
 * Run a stepwise pass to the end without handing control back.
 *
 * @param {Generator<number, *>} steps
 * @returns {*} the pass's return value
 */
function runSteps(steps) {
  for (let next = steps.next(); ; next = steps.next()) if (next.done) return next.value;
}

/**
 * Run a stepwise pass, calling `onYield` each time another `yieldEvery` units of work are done.
 *
 * A step reports how many units it did -- a record bucketed, or every record of a bucket scored --
 * so control comes back after at most `yieldEvery` units plus the one step that crossed the line.
 * Counted in units of work, not milliseconds, as `maybeYield` is.
 *
 * @param {Generator<number, *>} steps
 * @param {object} [options] yieldEvery, onYield
 * @param {string} phase named in the callback
 * @returns {Promise<*>} the pass's return value
 */
async function runStepsYielding(steps, options = {}, phase) {
  const yieldEvery = Number(options.yieldEvery || DEFAULT_YIELD_EVERY);
  if (!options.onYield || !yieldEvery || yieldEvery <= 0) return runSteps(steps);
  let done = 0;
  for (let next = steps.next(); ; next = steps.next()) {
    if (next.done) return next.value;
    const before = done;
    done += next.value;
    if (Math.floor(done / yieldEvery) > Math.floor(before / yieldEvery)) await options.onYield(done, phase);
  }
}

function isAttachmentLike(item = {}) {
  return item.itemType === 'attachment'
    || item.itemTypeID === 'attachment'
    || !isBlank(item.attachmentContentType)
    || !isBlank(item.contentType);
}

// Zotero's own definition: an item is regular unless it is a note, an attachment or an annotation
// (Zotero.Item.prototype.isRegularItem, xpcom/data/item.js:2448, Zotero 10.0.6). A health snapshot
// is plain data, so the isRegularItem() test below never runs on one, and the type has to be read
// from the snapshot itself. Without this, Scan Current Library -- whose search returns every item
// level -- judged each note and annotation as a bibliographic record and reported it as missing a
// title, a date, a PDF and a citation key.
const NON_REGULAR_ITEM_TYPES = new Set(['note', 'attachment', 'annotation']);

function isRegularItemSnapshot(item = {}) {
  if (!item?.key || item.deleted) return false;
  if (liveItemSaysNotRegular(item)) return false;
  if (NON_REGULAR_ITEM_TYPES.has(item.itemType) || NON_REGULAR_ITEM_TYPES.has(item.itemTypeID)) return false;
  return !isAttachmentLike(item);
}

// A live Zotero item answers for itself; a snapshot has no such methods and is judged by its type.
function liveItemSaysNotRegular(item) {
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) return true;
  return typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem();
}

function stripDoiUrlArtifacts(doi = '') {
  let next = `${doi}`.split('?')[0].split('#')[0];
  next = next.replace(DOI_VIEWER_SEGMENT_RX, '');
  next = next.replace(DOI_FILE_EXTENSION_RX, '');
  if (BIORXIV_VERSIONED_DOI_RX.test(next)) next = next.replace(/v\d+$/, '');
  return stripTrailingPunctuation(next);
}

const OPENING_BRACKET_OF = Object.freeze({ ')': '(', ']': '[', '}': '{' });

// Punctuation a sentence or a wrapper leaves on a DOI. A closing bracket is dropped only when the
// DOI never opened it: `10.30848/PJB2021-4(11)` ends in its own `)`, and stripping every trailing
// `)` cut it to `(11`. Zotero's cleanDOI makes the same distinction by looking for the opener
// before the DOI (zotero/utilities utilities.js:507-520); here the text before it is gone, so the
// count is taken inside the DOI.
function stripTrailingPunctuation(doi) {
  let next = doi;
  for (;;) {
    const last = next.slice(-1);
    const opening = OPENING_BRACKET_OF[last];
    const isLoosePunctuation = last !== '' && '.,;:'.includes(last);
    const isUnopenedBracket = Boolean(opening) && next.split(last).length > next.split(opening).length;
    if (!isLoosePunctuation && !isUnopenedBracket) return next;
    next = next.slice(0, -1);
  }
}

/**
 * A DOI reduced to the form two DOIs are compared in.
 *
 * Strips the doi.org prefix, a `doi:` label and the artifacts publishers bolt on (`.pdf`,
 * `/full`, `/abstract`), and lower-cases. Strips a bioRxiv-shaped version suffix but
 * deliberately NOT any other trailing `vN`, because outside that convention a version is part
 * of a distinct registration (tests/ported-rules.test.js).
 *
 * @param {string} [value]
 * @returns {string}
 */
function normalizeDoi(value = '') {
  const raw = decodeDoiEscapes(`${value || ''}`)
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  const match = raw.match(DOI_RX);
  return stripDoiUrlArtifacts(match ? match[0] : raw).toLowerCase();
}

/**
 * Should this item type carry a DOI?
 *
 * Fails OPEN for an unknown type: a finding is kept rather than dropped, since a missing DOI is
 * worth reporting on anything. `expectsIsbn` fails closed, and the asymmetry is deliberate.
 *
 * @param {object} [item]
 * @returns {boolean}
 */
function expectsDoi(item = {}) {
  const itemType = cleanString(item.itemType || '');
  // An unknown type fails open: keep reporting, rather than silently dropping a finding.
  return itemType ? DOI_EXPECTED_TYPES.has(itemType) : true;
}

// Twelve item types carry an ISBN field, measured from Zotero's own schema
// (resource/schema/global/schema.json, version 44): audioRecording, book, bookSection,
// computerProgram, conferencePaper, dictionaryEntry, encyclopediaArticle, map, report, standard,
// thesis, videoRecording. Carrying the field is not the same as normally having a value, exactly
// as with DOI, where 37 types carry the field and this plugin expects one on nine. A thesis or a
// report rarely has an ISBN, so reporting its absence would be noise in a preview a human reads.
const ISBN_EXPECTED_TYPES = Object.freeze(new Set([
  'book', 'bookSection', 'encyclopediaArticle', 'dictionaryEntry'
]));

// Ported from Zotero.Utilities.cleanISBN
// (chrome/content/zotero/xpcom/translate/modules/utilities/utilities.js:435), so this plugin and
// the host agree about what an ISBN is -- the same reason the tag allowlist in core/common.js was
// taken from Zotero's utilities_internal.js. Ported rather than called because core/ holds no host
// references and is tested outside Zotero.
const ISBN_DASHES_RX = /[\x2D\xAD\u2010-\u2015\u2043\u2212]+/g;
const ISBN_CANDIDATE_RX = /\b(?:97[89]\s*(?:\d\s*){9}\d|(?:\d\s*){9}[\dX])\b/g;

function isbnChecksumHolds(isbn) {
  if (isbn.length === 10) {
    let sum = 0;
    for (let i = 0; i < 9; i += 1) sum += isbn[i] * (10 - i);
    sum += isbn[9] === 'X' ? 10 : isbn[9] * 1;
    return sum % 11 === 0;
  }
  let sum = 0;
  for (let i = 0; i < 12; i += 2) sum += isbn[i] * 1;
  for (let i = 1; i < 12; i += 2) sum += isbn[i] * 3;
  sum += isbn[12] * 1;
  return sum % 10 === 0;
}

/**
 * The first valid ISBN in a string, normalized, or ''.
 *
 * One function serves as both norm_isbn and first_isbn because of the detail the host's
 * implementation gets right: when a candidate's checksum fails, the scan resumes at index + 1
 * rather than past the whole match, so a valid ISBN overlapping an invalid one is still found.
 *
 * @param {string} value an ISBN, or free text containing one
 * @returns {string} the ISBN with dashes and spaces removed, or '' when none validates
 */
function firstIsbn(value = '') {
  const text = `${value ?? ''}`.toUpperCase().replace(ISBN_DASHES_RX, '');
  const pattern = new RegExp(ISBN_CANDIDATE_RX.source, 'g');
  let match = pattern.exec(text);
  while (match) {
    const isbn = match[0].replace(/\s+/g, '');
    if (isbnChecksumHolds(isbn)) return isbn;
    pattern.lastIndex = match.index + 1;
    match = pattern.exec(text);
  }
  return '';
}

/**
 * The item's own ISBN, normalized, or '' when it does not validate.
 *
 * @param {string} value
 * @returns {string}
 */
function normalizeIsbn(value = '') {
  return firstIsbn(value);
}

/**
 * Should this item type carry an ISBN?
 *
 * Fails CLOSED, unlike `expectsDoi`: guessing that an unrecognised type wants an ISBN is a guess
 * about a type we know nothing about.
 *
 * @param {object} [item]
 * @returns {boolean}
 */
function expectsIsbn(item = {}) {
  // Fails CLOSED, unlike expectsDoi: a missing DOI is worth reporting on anything, but guessing
  // that an unrecognised type should carry an ISBN is a guess about a type we know nothing about.
  return ISBN_EXPECTED_TYPES.has(cleanString(item.itemType || ''));
}

// A scraped page title carries the site's name after a separator. The hazard is a legitimate
// title that contains one -- "Deep learning - a review" -- so a trailing segment is removed only
// when the item's OWN url corroborates it as a site name. That is evidence the item already
// carries, rather than a list of publisher names to maintain and to be wrong about.
const TITLE_SEPARATOR_RX = /\s+[-|\u2013\u2014]\s+/;
const TITLE_SEPARATOR_RX_TRAILING = /\s+[-|\u2013\u2014]\s*$/;
// Below three letters a token matches almost any host by accident.
const MEANINGFUL_TOKEN_LENGTH = 3;

function hostLetters(url = '') {
  const host = `${url ?? ''}`.match(/^[a-z]+:\/\/([^/?#]+)/i)?.[1] || '';
  return host.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function segmentCorroboratedByHost(segment, letters) {
  const tokens = `${segment}`.toLowerCase().match(/[a-z0-9]+/g) || [];
  const meaningful = tokens.filter((token) => token.length >= MEANINGFUL_TOKEN_LENGTH);
  if (!meaningful.length) return false;
  return meaningful.every((token) => letters.includes(token));
}

/**
 * A page title with the site name the scraper appended removed.
 *
 * Applied up to three times, because a title can carry more than one.
 *
 * @param {string} title
 * @param {string} [url] the item's own url, which is what corroborates a segment as a site name
 * @returns {string}
 */
function cleanPageTitle(title = '', url = '') {
  let cleaned = `${title ?? ''}`;
  const letters = hostLetters(url);
  if (!letters) return cleaned;
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = cleaned.split(TITLE_SEPARATOR_RX);
    if (parts.length < 2) break;
    const tail = parts[parts.length - 1];
    if (!segmentCorroboratedByHost(tail, letters)) break;
    const kept = cleaned.slice(0, cleaned.length - tail.length).replace(TITLE_SEPARATOR_RX_TRAILING, '');
    // Never strip the whole title: a page whose title IS the site name keeps it.
    if (!kept.trim()) break;
    cleaned = kept;
  }
  return cleaned;
}

// The hosts that mint a patent number into a URL. Anchored the way the supplementary-DOI
// suffixes are anchored to their registrants: a bare "US 10,000,000" in prose is not matched,
// because the cost of a false positive is writing someone else's patent number into a record.
const PATENT_URL_HOSTS = Object.freeze([
  'patents.google.com', 'worldwide.espacenet.com', 'register.epo.org',
  'patents.uspto.gov', 'ppubs.uspto.gov', 'patentimages.storage.googleapis.com'
]);
// Country code, number, optional kind code. At least six digits: a US grant is seven or eight, an
// application eleven, an EP publication seven, so anything shorter is not one of these.
const PATENT_NUMBER_RX = /\b([A-Z]{2})[\s-]?((?:\d[\s,]?){6,})([A-Z]\d?)?\b/;
// A labelled line in Extra, rather than free text, for the same reason the url is anchored.
const PATENT_EXTRA_LINE_RX = /^[ \t]*(?:patent|publication)\s*(?:number|no\.?)\s*[:=]\s*(.+)$/im;

function normalizePatentNumber(value = '') {
  const match = `${value ?? ''}`.toUpperCase().match(PATENT_NUMBER_RX);
  if (!match) return '';
  const digits = match[2].replace(/[\s,]/g, '');
  if (digits.length < 6) return '';
  return `${match[1]}${digits}${match[3] || ''}`;
}

/**
 * The patent number the item already carries somewhere other than its own field.
 *
 * The url first, being the less ambiguous of the two: a patent site's URL names exactly one
 * patent, where Extra is free text a person has typed.
 *
 * @param {object} item a Zotero item or a scan snapshot
 * @returns {string} a normalized patent number, or ''
 */
function patentNumberFrom(item = {}) {
  const fromUrl = patentNumberFromUrl(`${getField(item, 'url') || item.url || ''}`);
  if (fromUrl) return fromUrl;
  const labelled = `${getExtra(item)}`.match(PATENT_EXTRA_LINE_RX)?.[1];
  return labelled ? normalizePatentNumber(labelled) : '';
}

// The number in a patent office's own url, or '' for any other host.
function patentNumberFromUrl(url) {
  const host = url.match(/^[a-z]+:\/\/([^/?#]+)/i)?.[1]?.toLowerCase() || '';
  if (!PATENT_URL_HOSTS.includes(host)) return '';
  return normalizePatentNumber(decodeURIComponent(url.slice(url.indexOf(host) + host.length)));
}

// The fields that identify a patent. `place` and `legalStatus` are deliberately absent: both are
// missing on every one of the 58 items measured, neither identifies the patent, and a gap every
// record shares teaches the reader to skip the row. `abstractNote` is absent because a missing
// abstract is already reported for every item type.
const PATENT_IDENTIFYING_FIELDS = Object.freeze(['patentNumber', 'assignee', 'issuingAuthority', 'filingDate']);

// Whether the creators say who invented it: true, false, or null for unknown. Read from a scan
// snapshot, whose creators carry the type's NAME (bootstrap's safeGetCreators). A snapshot whose
// creators could not be read has none, and a live item's getCreators() carries only
// creatorTypeID (Zotero 10.0.9, item.js:1361), which core cannot name. Both are unknown, and an
// unknown inventor is not a missing one.
function hasInventor(item = {}) {
  if (!Array.isArray(item.creators)) return null;
  return item.creators.some((creator) => creator?.creatorType === 'inventor');
}

/**
 * Which of a patent's identifying fields it does not have.
 *
 * Returns [] for anything that is not a patent, so the caller does not have to ask twice.
 *
 * @param {object} item
 * @returns {string[]} in a fixed order, so the finding reads the same way every scan
 */
function missingPatentFields(item = {}) {
  if (cleanString(item.itemType || getField(item, 'itemType')) !== 'patent') return [];
  const missing = [];
  if (isBlank(getField(item, 'patentNumber') || item.patentNumber)) missing.push('patentNumber');
  if (hasInventor(item) === false) missing.push('inventor');
  missing.push(...missingIdentifyingFields(item));
  return missing;
}

// The identifying fields other than the number, which is asked first and separately.
function missingIdentifyingFields(item) {
  return PATENT_IDENTIFYING_FIELDS.filter((field) => field !== 'patentNumber' && isBlank(getField(item, field) || item[field]));
}

/**
 * Is this record a correction, retraction or withdrawal notice rather than an article?
 *
 * Gates merge candidacy, so a false positive silently holds a real article out of merging for
 * ever -- which is why both patterns are anchored at `^` and per-convention rather than keying
 * on a word anywhere in a title. A measurement found that the seven REFERRING conventions ("Comment
 * on", "Reviewer #N", "Decision letter") are not matched; the six label conventions all are.
 *
 * @param {object} [item] a live item or a snapshot; the title is what is read
 * @returns {boolean}
 */
function isCorrectionNotice(item = {}) {
  const title = `${getField(item, 'title') || item.title || ''}`;
  return CORRECTION_LABEL_RX.test(title) || CORRECTION_REFERRING_RX.test(title);
}

/**
 * Which referring convention does this record's title announce, if any?
 *
 * Returns the kind rather than a boolean so the finding can say which convention it matched --
 * a row that reads "the title marks this as a correction" about a peer review report teaches the
 * reader to stop reading the rows.
 *
 * @param {object} [item] a live item or a snapshot; the title is what is read
 * @returns {string} the kind, or '' when the title announces none
 */
function referringRecordKind(item = {}) {
  const title = `${getField(item, 'title') || item.title || ''}`;
  if (isBlank(title)) return '';
  for (const [kind, pattern] of REFERRING_RECORD_PATTERNS) {
    if (pattern.test(title)) return kind;
  }
  return '';
}

/**
 * Is this record about another work rather than being that work?
 *
 * Gates merge candidacy beside `isCorrectionNotice` and `isSupplementaryRecord`, so a false
 * positive silently holds a real article out of merging for ever. That is why "Review of" needs a
 * referenced work and "Comment on" does not: see the measurement above the patterns.
 *
 * @param {object} [item] a live item or a snapshot
 * @returns {boolean}
 */
function isReferringRecord(item = {}) {
  return Boolean(referringRecordKind(item));
}

/**
 * Is this record supporting information rather than the article itself?
 *
 * A supplementary DOI suffix is a PUBLISHER convention, so each pattern is anchored to the
 * registrant prefix that uses it -- a suffix-only rule held a real Technometrics article out of
 * merging. The title is read as well, because the DOI convention covers only some
 * publishers.
 *
 * @param {object} [item]
 * @returns {boolean}
 */
function isSupplementaryRecord(item = {}) {
  if (hasSupplementaryDoi(normalizeDoi(getField(item, 'DOI') || item.DOI || ''))) return true;
  return SUPPLEMENTARY_TITLE_RX.test(`${getField(item, 'title') || item.title || ''}`);
}

// SUPP_TITLE, for attachments. The attachment checks read content type and nothing else, so a
// correctly filed paper carrying `article.pdf` and `article_supp1.pdf` was reported as having
// "multiple PDFs that do not appear to be duplicates".
//
// Three signals, the ones measured on real attachments: a `_suppN` marker, the media and archive extensions, and a
// leading "Supplementary"/"Supporting Information" phrase. The phrase check REUSES
// SUPPLEMENTARY_TITLE_RX rather than restating it, because that regex's precision was paid for --
// it requires the noun that separates the supplement from the research, so "Supplementary motor
// area activation" stays a paper.
//
// A `_supp` with letters after it is not a marker: `data_support.pdf` must not match, which is why
// the digits are followed by a boundary rather than left open.
const SUPPLEMENTARY_FILENAME_RX = /_supp(?:lement(?:ary|al)?)?\d*(?:\b|_|\.)/i;
const SUPPLEMENTARY_FILE_EXTENSION_RX = /\.(?:mp4|avi|mov|zip)$/i;

/**
 * Whether an attachment is supplementary material rather than the document itself.
 *
 * Reads the title through getAttachmentField, not health.js's getField: a snapshot keeps its
 * attachment title under `fields` (bootstrap's zoteroAttachmentToHealthSnapshot) and getField only
 * looks at the top level, so it would read every snapshot title as blank.
 *
 * @param {object} attachment a Zotero attachment or its snapshot
 * @returns {boolean}
 */
function isSupplementaryAttachment(attachment = {}) {
  const title = `${getAttachmentField(attachment, 'title') ?? ''}`;
  if (SUPPLEMENTARY_TITLE_RX.test(title)) return true;

  // Zotero's attachmentFilename is '' for a linked URL, which has no stored path
  // (xpcom/data/item.js:3601), so the url carries the extension in that case.
  const filename = `${attachment.filename ?? attachment.attachmentFilename ?? ''}`;
  const url = `${getAttachmentField(attachment, 'url') ?? ''}`;

  if (SUPPLEMENTARY_FILENAME_RX.test(filename) || SUPPLEMENTARY_FILENAME_RX.test(title)) return true;
  return [filename, url].some(hasSupplementaryExtension);
}

// A query string or fragment sits after the extension in a url and would otherwise hide it.
function hasSupplementaryExtension(candidate) {
  return SUPPLEMENTARY_FILE_EXTENSION_RX.test(`${candidate}`.split(/[?#]/)[0]);
}

/**
 * The attachment a merge should keep: never a supplement over the document, then the largest.
 *
 * Size alone is the wrong rule. A supplement is often the bigger file -- scanned figures, a
 * combined appendix -- so picking by size can propose trashing the article and keeping its
 * supplement. The merge is behind a preview either way; the preview should not be offering that.
 *
 * @param {Array} entries attachments, or wrappers around them
 * @param {function} [pick] reads the attachment out of an entry
 * @returns {*} the entry to keep
 */
function preferredAttachmentKeep(entries, pick = (entry) => entry) {
  return [...entries].sort((a, b) => {
    const supplementary = Number(isSupplementaryAttachment(pick(a))) - Number(isSupplementaryAttachment(pick(b)));
    if (supplementary !== 0) return supplementary;
    return attachmentSize(pick(b)) - attachmentSize(pick(a));
  })[0];
}

// Excluding any of these kinds from merge candidacy fails toward NOT merging, so a false positive
// costs a missed merge rather than a bad write.
/**
 * May this record take part in duplicate detection at all?
 *
 * A regular top-level item that is none of the three things which share a title with a work
 * without being it: a correction notice, supporting information, or a record about another work.
 * This is the pipeline's corpus, and measuring over every item instead is what made an earlier
 * retracted "326 pairs" figure wrong.
 *
 * @param {object} [item]
 * @returns {boolean}
 */
function isDuplicateMergeCandidate(item = {}) {
  return isRegularItemSnapshot(item)
    && !isCorrectionNotice(item)
    && !isSupplementaryRecord(item)
    && !isReferringRecord(item);
}

/**
 * The arXiv id inside a doi.org URL, when there is a parseable one.
 *
 * Returns `{ unparseable }` rather than null for text that looks like an arXiv DOI but does not
 * yield a valid id, so a caller can report a malformed identifier instead of silently finding
 * nothing.
 *
 * @param {string} [url]
 * @returns {{id: string}|{unparseable: string}|null}
 */
function arxivIdFromDoiUrl(url = '') {
  const match = `${url}`.trim().match(ARXIV_DOI_URL_RX);
  if (!match) return null;
  const raw = match[1];
  const id = raw.replace(/[>)\].,;:'"]+$/, '').replace(/v\d+$/i, '');
  if (ARXIV_NEW_ID_RX.test(id) || ARXIV_OLD_ID_RX.test(id)) return { id };
  return { unparseable: raw };
}

function validDoi(value = '') {
  return DOI_RX.test(`${value}`);
}

function normalizeTag(tag) {
  return typeof tag === 'string' ? tag : (tag?.tag || tag?.name || '');
}

function tagType(tag) {
  return typeof tag === 'string' ? undefined : tag?.type;
}

function getTags(item = {}) {
  if (typeof item.getTags === 'function') return item.getTags().map(normalizeTag).filter(Boolean);
  return (item.tags || []).map(normalizeTag).filter(Boolean);
}

function getTagEntries(item = {}) {
  if (typeof item.getTags === 'function') return item.getTags();
  return item.tags || [];
}

function getCollections(item = {}) {
  if (typeof item.getCollections === 'function') return item.getCollections() || [];
  return item.collections || [];
}

const CITATION_KEY_LINE_RX = /^Citation Key:\s*(.+)$/i;
// The alphabet the plugin writes keys in, and so the one it accepts: a key outside it is reported
// as malformed and replaced.
const WELL_FORMED_CITATION_KEY_RX = /^[A-Za-z0-9:_-]+$/;

/**
 * Whether a citation key is in the alphabet the plugin writes and accepts.
 *
 * @param {string} key
 * @returns {boolean}
 */
function isWellFormedCitationKey(key) {
  return WELL_FORMED_CITATION_KEY_RX.test(key);
}

/**
 * One line of `extra` without the carriage return a CRLF line ending leaves on it.
 *
 * Extra is split on "\n" alone, so a line keeps its "\r" when it is written back and the other
 * lines are stored exactly as they were; the "\r" is dropped only to compare.
 *
 * @param {string} line
 * @returns {string}
 */
function extraLineText(line) {
  return line.replace(/\r$/, '');
}

/**
 * A citation key stored as a `Citation Key:` line in `extra`; see citationKeyOf for the field.
 *
 * Matched per line and case-insensitively, because `extra` holds one labelled field per line and
 * the label's capitalisation varies by importer.
 *
 * @param {string} [extra]
 * @returns {string} the key, or "" when there is none
 */
function parseCitationKey(extra = '') {
  for (const line of `${extra || ''}`.split('\n')) {
    const match = extraLineText(line).match(CITATION_KEY_LINE_RX);
    if (match) return match[1].trim();
  }
  return '';
}

/**
 * The `Citation Key:` lines in `extra` that hold `key`, exactly as written.
 *
 * Matched with parseCitationKey's rule -- the label begins the line, any case -- and compared
 * exactly, because BibTeX keys are case-sensitive. The lines are returned verbatim so a removal
 * can name them in the preview and find them again in the live value.
 *
 * @param {string} extra
 * @param {string} key
 * @returns {string[]}
 */
function extraLinesWithCitationKey(extra, key) {
  if (!key) return [];
  return citationKeyLinesWhere(extra, (lineKey) => lineKey === key);
}

/**
 * The `Citation Key:` lines in `extra` whose key is outside the plugin's alphabet, as written.
 *
 * @param {string} extra
 * @returns {string[]}
 */
function malformedCitationKeyLines(extra) {
  return citationKeyLinesWhere(extra, (lineKey) => !isWellFormedCitationKey(lineKey));
}

// The `Citation Key:` lines whose trimmed key satisfies `accepts`, verbatim and without "\r".
function citationKeyLinesWhere(extra, accepts) {
  return `${extra || ''}`.split('\n').map(extraLineText).filter((line) => {
    const match = line.match(CITATION_KEY_LINE_RX);
    return Boolean(match) && accepts(match[1].trim());
  });
}

/**
 * `extra` without the named lines, or null when any of them is no longer there.
 *
 * The removal is previewed line by line, so it must be applied the same way: against the value
 * Extra holds when the repair is applied, keeping anything written since the scan. A line that
 * has gone means the record is not what was previewed, and that is refused rather than reported
 * as a write.
 *
 * @param {string} extra the current value
 * @param {string[]} lines the lines to remove
 * @returns {string|null}
 */
function extraWithoutLines(extra, lines) {
  const current = `${extra || ''}`.split('\n');
  const present = new Set(current.map(extraLineText));
  if (!lines.every((line) => present.has(line))) return null;
  const removing = new Set(lines);
  return current.filter((line) => !removing.has(extraLineText(line))).join('\n');
}

/**
 * The citation key Zotero itself would use for an item, and where it is held.
 *
 * Zotero 10 has a real `citationKey` field. Its bundled global schema (version 44, in 10.0.6's
 * omni.ja) lists it on 37 of 40 item types -- all but annotation, attachment and note -- and maps
 * the CSL variable `citation-key` onto it. A `Citation Key:` line in Extra is the spelling the key
 * had before the field existed: Zotero.Schema.migrateExtraFields moves such a line into the field
 * after a schema update, and Zotero.Utilities.Internal.extractExtraFields promotes an Extra value
 * only while the field is empty. So the field wins when both are set, and Extra is read only as a
 * fallback, never ignored -- a record keyed only there has a key.
 *
 * `fieldKey` and `extraKey` are both returned so a record holding two different keys can be
 * reported (reportConflictingCitationKeys) rather than silently judged by one of them.
 *
 * @param {object} item a snapshot or a live item
 * @returns {{ key: string, source: 'field' | 'extra' | '', fieldKey: string, extraKey: string }}
 */
function citationKeyOf(item = {}) {
  const fieldKey = `${getField(item, 'citationKey') || ''}`.trim();
  const extraKey = parseCitationKey(getExtra(item));
  if (fieldKey) return { key: fieldKey, source: 'field', fieldKey, extraKey };
  if (extraKey) return { key: extraKey, source: 'extra', fieldKey, extraKey };
  return { key: '', source: '', fieldKey, extraKey };
}

/**
 * Report a record whose native citation key and Extra `Citation Key:` line disagree.
 *
 * Zotero uses the field and leaves the line in place once the field is set, so anything still
 * reading the line cites the record under a key Zotero no longer answers to. Which of the two the
 * user's manuscripts cite is theirs to say, so nothing is written: on the maintainer's library
 * copy 54 of the 109 records holding both keys hold two different ones. Compared exactly, since
 * BibTeX keys are case-sensitive.
 *
 * @param {object} ref the item reference
 * @param {{ fieldKey: string, extraKey: string }} keys from citationKeyOf
 * @param {object} issues the issue sink
 * @param {object} actions the action sink
 * @returns {void}
 */
function reportConflictingCitationKeys(ref, { fieldKey, extraKey }, issues, actions) {
  if (!fieldKey || !extraKey || fieldKey === extraKey) return;
  // A malformed Extra key is one the plugin would itself replace, so beside a well-formed field
  // key it is superseded rather than a rival (offerMalformedCitationKeyLineRemoval).
  if (isWellFormedCitationKey(fieldKey) && !isWellFormedCitationKey(extraKey)) return;
  const actionID = `citation-conflict-${itemRefKey(ref)}`;
  actions.push(makeAction(actionID, 'citationKeys', 'safe', 'Report conflicting citation keys', [ref], [
    { kind: 'reportOnly', itemRef: ref, reason: `Citation Key field "${fieldKey}" differs from Extra "${extraKey}"` }
  ]));
  issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'warning', [ref], 'Conflicting citation keys',
    'The Citation Key field and the Citation Key line in Extra hold different keys; Zotero uses the field.',
    { fieldKey, extraKey }, [actionID]));
}

/**
 * The write that gives an item a new citation key.
 *
 * It goes to the native field, because that is where Zotero reads one. Appending a line to Extra
 * was the old write, and on a record whose key was native it added a second, different key: on
 * the maintainer's library copy 54 records already hold two. `overwrite` is set only when the
 * field itself held the key being replaced, so the preview says "replace" exactly when a value the
 * record had is discarded. A line in Extra holding the replaced key is removed by the same action
 * (citationKeyLineRemoval), or it would survive as a second, different key.
 *
 * @param {object} ref the item reference
 * @param {string} key the key to write
 * @param {boolean} replacesField whether the native field currently holds a key
 * @returns {object} a setFields change
 */
function citationKeyChange(ref, key, replacesField) {
  return { kind: 'setFields', itemRef: ref, fields: { citationKey: key }, overwrite: replacesField };
}

/**
 * The change removing superseded `Citation Key:` lines from Extra, as a list of zero or one.
 *
 * @param {object} ref the item reference
 * @param {string[]} lines from extraLinesWithCitationKey
 * @returns {object[]}
 */
function citationKeyLineRemoval(ref, lines) {
  return lines.length ? [{ kind: 'removeExtraLines', itemRef: ref, lines }] : [];
}

/**
 * Offer to remove Extra lines that repeat the record's native citation key.
 *
 * Zotero reads the field and leaves the line behind once the field is set
 * (Zotero.Utilities.Internal.extractExtraFields skips a field that already has a value), so the
 * line says nothing the field does not. Removing it loses nothing, which is why the action is
 * `safe`; it is still previewed, line by line. On the maintainer's library copy 55 of the 109
 * records holding both keys hold the same one twice. A line holding a DIFFERENT key is left to
 * reportConflictingCitationKeys.
 *
 * @param {object} ref the item reference
 * @param {string} citationKey the field's key
 * @param {string[]} lines the Extra lines holding that key
 * @param {object} issues the issue sink
 * @param {object} actions the action sink
 * @returns {void}
 */
function offerRedundantCitationKeyLineRemoval(ref, citationKey, lines, issues, actions) {
  if (!lines.length) return;
  const actionID = `citation-redundant-line-${itemRefKey(ref)}`;
  actions.push(makeAction(actionID, 'citationKeys', 'safe', 'Remove redundant Citation Key line', [ref],
    citationKeyLineRemoval(ref, lines)));
  issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'info', [ref], 'Redundant citation key line',
    'Extra repeats the key already in the Citation Key field, which is the one Zotero uses.',
    { citationKey }, [actionID]));
}

/**
 * Offer to remove Extra lines holding a malformed key beside a well-formed native one.
 *
 * 0.2.0's "Add replacement citation key" filled the field for a malformed key held only in Extra
 * and left the line, so those records read as holding two conflicting keys. A key outside the
 * plugin's alphabet is one it has already judged unfit and replaced, so beside a well-formed field
 * key the line is superseded. On the maintainer's library copy no record is in this state today
 * (all 54 conflicts are between two well-formed keys); two hold a malformed key only in Extra, so
 * a 0.2.0 replacement of either would produce it. The action is `safe`, so it is selected by
 * default; the preview names each line it removes, since such a key may still be one a manuscript
 * cites -- biblatex accepts `doi:10.1137/...`, one of the two.
 *
 * @param {object} ref the item reference
 * @param {string} citationKey the field's well-formed key
 * @param {string} extra the item's Extra
 * @param {object} issues the issue sink
 * @param {object} actions the action sink
 * @returns {void}
 */
function offerMalformedCitationKeyLineRemoval(ref, citationKey, extra, issues, actions) {
  const lines = malformedCitationKeyLines(extra);
  if (!lines.length) return;
  const actionID = `citation-malformed-line-${itemRefKey(ref)}`;
  actions.push(makeAction(actionID, 'citationKeys', 'safe', 'Remove malformed Citation Key line', [ref],
    citationKeyLineRemoval(ref, lines)));
  issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'info', [ref], 'Superseded malformed citation key line',
    'Extra holds a citation key with unsupported characters beside the Citation Key field, which Zotero uses.',
    { citationKey, malformedKeys: lines.map(parseCitationKey) }, [actionID]));
}

function getExtra(item = {}) {
  return getField(item, 'extra') || item.extra || '';
}

function extractExtraLine(extra = '', label = '') {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = `${extra || ''}`.match(new RegExp(`^${escaped}:\\s*(.+)$`, 'im'));
  return match ? match[1].trim() : '';
}

/**
 * Which field carries preprint provenance, or '' for none.
 *
 * Only a link a reader follows and a DOI a citation resolves can lead to the preprint, so only
 * those two are read, each against the plugin's one list of preprint servers
 * (core/preprints.js): `isPreprintLink` and `isPreprintDoi`. Extra is free text -- curation notes,
 * citation-count lines, Zotero's own `arXiv:<id>` line -- and none of it leads anywhere.
 *
 * The fields are read one at a time, and the url first because it is the least ambiguous; naming
 * the field is the evidence a reader needs: "the url still points at arXiv" is actionable where
 * "there is a marker somewhere" is not.
 *
 * @param {object} item
 * @returns {string} 'url', 'DOI', or ''
 */
function preprintMarkerSource(item = {}) {
  if (isPreprintLink(getField(item, 'url') || item.url || '')) return 'url';
  if (isPreprintDoi(getField(item, 'DOI') || item.DOI || '')) return 'DOI';
  return '';
}

/**
 * Does anything about this record mark it as a preprint?
 *
 * The companion predicate to `preprintMarkerSource`, which names WHERE the marker was found;
 * this only asks whether one exists.
 *
 * @param {object} [item]
 * @returns {boolean}
 */
function hasPreprintMarker(item = {}) {
  return preprintMarkerSource(item) !== '';
}

/**
 * The name of the venue field this item's TYPE actually has, when the host has said.
 *
 * Measured against schema version 44: of 40 item types only 3 hold a literal `publicationTitle`
 * (journalArticle, magazineArticle, newspaperArticle); 10 hold it under another name
 * (proceedingsTitle, bookTitle, websiteTitle, ...); and 27 have no venue field at all. So "is the
 * venue blank" is a question about the type, and the type table belongs to Zotero rather than
 * here -- bootstrap puts the answer on the snapshot.
 *
 * `null` means the caller did not say, and a venue question is then not asked at all. Guessing
 * would produce exactly the two false positives this replaced.
 *
 * @param {object} item
 * @returns {string|null} the field name, '' for a type with no venue, or null when unstated
 */
function venueFieldName(item = {}) {
  return typeof item.venueField === 'string' ? item.venueField : null;
}

function nearTagKey(tag = '') {
  return normalizeComparisonText(tag).replace(/\b(and|the|of)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Reduce a title to the ASCII words a citation key may be built from.
 *
 * A citation key is a BibTeX and LaTeX interchange value, where non-ASCII keys are poorly
 * supported and Zotero's own Better BibTeX transliterates. The comparison key keeps letters of
 * every script -- correctly, for comparison -- and building a citation key on it directly made the
 * plugin write keys like `氢气交换的速率-2026` that its own validity check, /^[A-Za-z0-9:_-]+$/ in
 * addCitationKeyIssues, then called malformed. Every scan proposed another suffix, forever.
 *
 * So the generator restricts to ASCII rather than the check accepting more. The comparison
 * normalizer's fold runs first, so an accented Latin title still yields letters -- "Méthodes"
 * becomes "methodes" rather than being dropped. A title with no ASCII content yields '', and
 * makeCitationKey falls back to `item-<year>`: uninformative but valid and stable, which is what
 * such a title produced before the comparison key began keeping every script. Romanising Chinese
 * or Cyrillic would need a transliteration table this repository has no basis to invent; a
 * maintained package is the way to do it, and none is vendored here.
 *
 * @param {unknown} text a title, or any value
 * @returns {string} lowercase ASCII words joined by single spaces, possibly empty
 */
function asciiKeyText(text = '') {
  return normalizeComparisonText(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Hands out citation keys no record holds: a base, else the base with the first free -2, -3, ...
 *
 * The search used to start again at -2 for every key, so k records sharing one base cost about
 * k*k/2 lookups -- 192 s for a health scan of 50,000 synthetic records sharing a title prefix. A real
 * library reaches that shape with no coincidence of titles: every title with no ASCII content falls
 * back to the one base `item-<year>`. So the next suffix to try is remembered per base. That changes
 * no key, because `taken` only grows: once a key is reserved or handed out it stays taken, so every
 * suffix below the remembered one is still taken. The cost is two lookups a key.
 *
 * @param {Set<string>} [taken] keys already held; filled in as keys are reserved and handed out
 * @returns {{reserve: function(string): void, allocate: function(string): string}}
 */
function createCitationKeyAllocator(taken = new Set()) {
  const nextSuffix = new Map();
  return {
    reserve(key) {
      taken.add(key);
    },
    allocate(base) {
      let candidate = base;
      let suffix = nextSuffix.get(base) ?? 2;
      while (taken.has(candidate)) {
        candidate = `${base}-${suffix}`;
        suffix += 1;
      }
      nextSuffix.set(base, suffix);
      taken.add(candidate);
      return candidate;
    }
  };
}

function makeCitationKey(item = {}, allocator = createCitationKeyAllocator()) {
  const title = asciiKeyText(getField(item, 'title') || item.title || item.key || 'item');
  const year = citationKeyYear(item);
  return allocator.allocate(`${(title.split(' ').slice(0, 3).join('-') || 'item')}-${year}`);
}

function citationKeyYear(item) {
  return `${getField(item, 'date') || item.date || ''}`.match(/\d{4}/)?.[0] || 'nodate';
}

function makeAction(id, category, risk, label, itemRefs, changes) {
  return { id, category, risk, label, itemRefs, changes };
}

function makeIssue(id, category, severity, itemRefs, title, detail, evidence, actionIDs = []) {
  return { id, category, severity, itemRefs, title, detail, evidence, actionIDs };
}

function summarize(issues, actions, { truncated = false, totalIssues = issues.length, totalActions = actions.length } = {}) {
  const byCategory = {};
  for (const issue of issues) byCategory[issue.category] = (byCategory[issue.category] || 0) + 1;
  const summary = { issueCount: issues.length, actionCount: actions.length, byCategory };
  if (truncated) Object.assign(summary, { truncated, totalIssues, totalActions });
  return summary;
}

/**
 * Assemble a plan from its issues and actions, with the summary computed rather than passed.
 *
 * The one constructor every planner goes through, so a plan always has the same shape by the
 * time a preview or an applier sees it. `records` is a Map of labels and is duck-typed on read
 * for the realm reason above.
 *
 * @param {object} [options] id, scope, issues, actions, validate, truncated, totals, records
 * @returns {object} the plan
 * @throws {Error} when validation is on and the plan is malformed
 */
function createRepairPlan(options = {}) {
  const { id, scope, issues, actions, validate, truncated, totalIssues, totalActions, byRule, records } = planOptionsWithDefaults(options);
  const plan = {
    id,
    scope: planScopeOf(scope),
    summary: summarize(issues, actions, { truncated, totalIssues: totalIssues ?? issues.length, totalActions: totalActions ?? actions.length }),
    issues,
    actions
  };
  if (truncated) plan.truncated = true;
  // Per rule, how many actions the scan found and how many the plan kept. Only the health scan
  // builds this; the other planners never cap, so they have nothing to report.
  if (Array.isArray(byRule)) plan.summary.byRule = byRule;
  // A Map rather than a plain object: the keys are arbitrary strings from the database, and this
  // never crosses the chrome window boundary -- the dialog reads the model, which is built here
  // and carries only strings.
  //
  // Duck-typed, not `instanceof Map`. A Map built in one realm fails `instanceof` in another, and
  // this plugin crosses realms routinely: every module is loaded by loadSubScript into the
  // plugin's sandbox, and the node tests run bootstrap.js in a vm. `instanceof` would have made
  // the labels silently absent -- the preview falling back to database keys, which is the defect
  // this map exists to fix, reappearing only where the realms differ.
  if (isRecordMap(records) && records.size) plan.records = records;
  if (validate) validateRepairPlan(plan);
  return plan;
}

function planOptionsWithDefaults({ id = `scan-${Date.now()}`, scope = {}, issues = [], actions = [], validate = true, truncated = false, totalIssues, totalActions, byRule = null, records = null } = {}) {
  return { id, scope, issues, actions, validate, truncated, totalIssues, totalActions, byRule, records };
}

function planScopeOf(scope) {
  return {
    kind: scope.kind || 'selection',
    libraryID: scope.libraryID ?? null,
    itemCount: scope.itemCount ?? 0
  };
}

/**
 * Does this action write nothing at all?
 *
 * A report-only action is a finding the user fixes by hand: applyRepairPlan skips it, so it is
 * never a write however it is ticked.
 *
 * @param {object} [action]
 * @returns {boolean}
 */
function isReportOnlyAction(action = {}) {
  const changes = action.changes || [];
  return changes.length > 0 && changes.every((change) => change.kind === 'reportOnly');
}

// The cap was one budget for the whole plan, first come first served, and the scan runs its
// metadata rules first. Measured on a 184,802-record library at the shipped caps: 5,000 actions,
// every one of them `metadata`, 0 merge offers and 207 applicable actions in the whole visible
// plan, because metadata's own 38,066 actions overflowed the cap before addDuplicateIssues pushed
// anything. Raising the cap changed nothing while any earlier rule's total still exceeded it.
//
// So the cap is per rule now: each rule -- a category plus a label -- keeps up to `maxActions`
// actions and up to `maxIssues` of the findings that explain them, and counts the rest. No rule is
// crowded out by one that ran earlier, and each rule's total and shown count travel in the summary
// so the preview can say what it left out. Two whole-plan budgets were tried first and measured on
// a synthetic 50,000-record scan: applicable-first shared the slots among applicable rules and
// listed no report-only finding at all, and an even share across every rule would list about 300
// of that library's 1,236 merge offers. Under the cap the plan is unchanged, in its original order.
//
// Memory is bounded by the number of rules times the cap, and the buffers are the result.
function makeCollector(options = {}) {
  const maxIssues = Number.isFinite(Number(options.maxIssues)) ? Number(options.maxIssues) : DEFAULT_MAX_ISSUES;
  const maxActions = Number.isFinite(Number(options.maxActions)) ? Number(options.maxActions) : DEFAULT_MAX_ACTIONS;
  const stats = { totalIssues: 0, totalActions: 0, truncated: false };
  const rules = new Map();
  const ruleOfAction = new Map();
  const actions = [];
  const issues = [];
  const orphans = { rule: 'findings without an action', issues: 0 };

  return {
    stats,
    addAction(action) {
      stats.totalActions += 1;
      const rule = collectorRuleFor(rules, action);
      rule.total += 1;
      if (rule.shown >= maxActions) {
        stats.truncated = true;
        return false;
      }
      rule.shown += 1;
      ruleOfAction.set(action.id, rule);
      actions.push(action);
      return true;
    },
    // An issue is kept while it explains a kept action, and counts against that action's rule.
    addIssue(issue) {
      stats.totalIssues += 1;
      const owner = issueOwner(issue, ruleOfAction, orphans);
      if (!owner || owner.issues >= maxIssues) {
        stats.truncated = true;
        return false;
      }
      owner.issues += 1;
      issues.push(issue);
      return true;
    },
    finish() {
      return { actions, issues, truncated: stats.truncated, byRule: ruleSummaries(rules) };
    }
  };
}

/**
 * The rule an action belongs to: its category and its label, as `category / label`.
 *
 * The one definition. The preview groups rows by it, the scan's per-rule cap counts by it, the
 * apply's progress window draws a bar per rule and the benchmark reports per rule. Four copies of
 * this used to exist, and the progress window's keyed by label alone, so two rules sharing a label
 * in different categories would have shared a bar.
 *
 * @param {{category?: string, label?: string}} action a repair action, or a preview view of one
 * @returns {string}
 */
function ruleNameOf(action) {
  return `${action.category} / ${action.label}`;
}

// The collector's bucket for an action's rule, created on first use.
function collectorRuleFor(rules, action) {
  const reportOnly = isReportOnlyAction(action);
  const rule = ruleNameOf(action);
  const key = `${reportOnly ? 'report' : 'apply'}\u0000${rule}`;
  if (!rules.has(key)) {
    rules.set(key, { rule, category: action.category, label: action.label, reportOnly, total: 0, shown: 0, issues: 0 });
  }
  return rules.get(key);
}

// The rule an issue counts against: its first kept action's, or the orphans' when it names none.
function issueOwner(issue, ruleOfAction, orphans) {
  const actionIDs = issue.actionIDs || [];
  return actionIDs.length
    ? actionIDs.map((id) => ruleOfAction.get(id)).find(Boolean)
    : orphans;
}

function ruleSummaries(rules) {
  return [...rules.values()].map(({ rule, category, label, reportOnly, total, shown }) => ({
    rule, category, label, reportOnly, total, shown
  }));
}

// Every field on a change that names an item, so a ref cannot slip through unvalidated by
// arriving under a key this list forgot. `trash` and `mergeFrom` hold arrays.
const REF_FIELDS = Object.freeze(['itemRef', 'survivor', 'keep']);
const REF_LIST_FIELDS = Object.freeze(['itemRefs', 'mergeFrom', 'trash']);

function assertRefHasKey(ref, where) {
  if (!ref || typeof ref !== 'object' || !ref.key) {
    throw new Error(`repair plan ${where} requires a key on every item reference`);
  }
}

/**
 * What identifies a record to a person, as opposed to what addresses it in the database.
 *
 * `itemRef` is `{key, libraryID}` and nothing else, because that is all an applier needs. The
 * preview inherited it and showed the user `1:AAAAAAAA`, which is not a record they can recognise
 * -- and the row it appeared in was sometimes an offer to move that record to the trash. The title
 * is sanitized because a publisher's markup travels in it; see sanitizeFieldText.
 *
 * @param {object} item a Zotero item, an attachment, or a scan snapshot of either
 * @returns {{title: string, year: string, itemType: string}}
 */
function itemLabel(item = {}) {
  if (isAttachmentLike(item)) return { title: attachmentName(item), year: '', itemType: 'attachment' };
  const year = yearOf(item);
  return {
    title: sanitizeFieldText(cleanString(getField(item, 'title') || item.title || '')),
    year: cleanString(year),
    itemType: cleanString(item.itemType || getField(item, 'itemType') || '')
  };
}

// An attachment by its file, which is what tells two PDFs of one paper apart: they are usually both
// titled "Full Text PDF". A scan snapshot keeps the title under `fields` (bootstrap.js), so reading
// `item.title` named every attachment by its database key instead.
function attachmentName(attachment = {}) {
  const name = cleanString(attachment.filename || attachment.fields?.title || getField(attachment, 'title') || attachment.title || '');
  const size = byteSize(attachment.size);
  return name && size ? `${name}, ${size}` : name;
}

function byteSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What tells one record apart from another that shares its title: its DOI, the site its link is
 * on, and how many attachments it has.
 *
 * Kept apart from `itemLabel`, whose shape is a contract (tests/preview-content.test.js), and
 * merged beside it into the plan's records, which is where the preview reads a record from.
 *
 * @param {object} item a Zotero item or a scan snapshot
 * @returns {{DOI: string, host: string, attachmentCount: number|null}}
 */
function recordFacts(item = {}) {
  if (isAttachmentLike(item)) return { DOI: '', host: '', attachmentCount: null };
  return { DOI: cleanString(getField(item, 'DOI') || item.DOI || ''), host: urlHost(getField(item, 'url') || item.url), attachmentCount: attachmentCountOf(item) };
}

function urlHost(url) {
  try {
    return url ? new URL(`${url}`).host : '';
  } catch (_error) {
    return '';
  }
}

function attachmentCountOf(item) {
  if (Array.isArray(item.attachments)) return item.attachments.length;
  return typeof item.getAttachments === 'function' ? (item.getAttachments() || []).length : null;
}

/**
 * A record as a person reads it: its title in quotes, then its year, or `fallback` with no title.
 *
 * The one formatter for "which record" in text a user reads -- the preview's rows, the merge text
 * fallback, a finding's Why. It was written out twice before, and a third place named records by
 * database key instead, and a key is not a record anyone can recognise.
 *
 * @param {{title?: string, year?: string}|null|undefined} label an itemLabel() result
 * @param {string} [fallback] what to show when there is no title, usually the item ref key
 * @returns {string}
 */
function recordName(label, fallback = '') {
  if (!label?.title) return fallback;
  return label.year ? `"${label.title}" (${label.year})` : `"${label.title}"`;
}

// The `year` field where the item has one, else the first four-digit year in its date.
function yearOf(item) {
  return getField(item, 'year') || `${getField(item, 'date') || item.date || ''}`.match(/\d{4}/)?.[0] || '';
}

// Every ref the plan names anywhere, so the preview cannot be handed a row it has no label for.
// It reads the same REF_FIELDS / REF_LIST_FIELDS the validator does, for the same reason: a ref
// arriving under a key one of these lists forgot would silently come back as a bare database key.
// See createRepairPlan on why this is not `instanceof Map`.
/**
 * Is this a Map-like carrying the plan's record labels?
 *
 * Duck-typed, never `instanceof Map`. A Map built in another realm fails `instanceof` here, and
 * this plugin crosses realms routinely -- every module is loaded by loadSubScript and the node
 * tests run bootstrap in a vm. `instanceof` would make the labels silently absent and every
 * preview row fall back to a database key.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isRecordMap(value) {
  return Boolean(value) && typeof value.get === 'function' && typeof value.size === 'number';
}

function planRefKeys(plan = {}) {
  const keys = new Set();
  const add = (ref) => { if (ref?.key) keys.add(itemRefKey(ref)); };
  for (const action of plan.actions || []) visitActionRefs(action, add);
  for (const issue of plan.issues || []) for (const ref of issue.itemRefs || []) add(ref);
  return keys;
}

function visitActionRefs(action, visit) {
  for (const ref of action.itemRefs || []) visit(ref);
  for (const change of action.changes || []) {
    for (const field of REF_FIELDS) visit(change[field]);
    for (const field of REF_LIST_FIELDS) for (const ref of change[field] || []) visit(ref);
  }
}

/**
 * Labels for the records a plan mentions, keyed by itemRefKey.
 *
 * Restricted to what the plan names rather than to everything scanned, because a library-sized
 * selection would otherwise carry thousands of labels no preview row would ever read.
 *
 * @param {object[]} items the items the plan was built from; their `attachments` are indexed too
 * @param {object} plan the built repair plan
 * @returns {Map<string, {title: string, year: string, itemType: string}>}
 */
function planRecordsFromItems(items = [], plan = {}) {
  const wanted = planRefKeys(plan);
  const records = new Map();
  const consider = (candidate, fallbackLibraryID = null) => {
    if (!candidate?.key) return;
    const key = itemRefKey({ key: candidate.key, libraryID: candidate.libraryID ?? fallbackLibraryID });
    if (!wanted.has(key) || records.has(key)) return;
    records.set(key, { ...itemLabel(candidate), ...recordFacts(candidate) });
  };
  for (const item of items || []) {
    consider(item);
    for (const attachment of item?.attachments || []) consider(attachment, item.libraryID ?? null);
  }
  return records;
}

/**
 * Refuse a plan that an applier could not honestly act on.
 *
 * The boundary between every planner and every applier. It rejects a keyless ref -- which would
 * otherwise be shown as a preview row and throw on apply -- and holds the contract that a type
 * change is its own action's first change, because two mechanisms depend on that and both fail
 * quietly.
 *
 * @param {object} plan
 * @returns {object} the same plan
 * @throws {Error} naming the first violation
 */
function validateRepairPlan(plan) {
  if (!plan || typeof plan !== 'object') throw new Error('repair plan is required');
  if (!plan.scope?.kind) throw new Error('repair plan requires scope.kind');
  for (const action of plan.actions || []) validateRepairAction(action);
  return true;
}

function validateRepairAction(action) {
  if (!action.id) throw new Error('repair action requires id');
  // The plan is the boundary between every planner and every applier, and it was validated for
  // scope, id and change kind but never for the refs it carries. itemRefKey exists in several
  // copies that agree on any ref with a key and disagree only without one -- core throws, a
  // driver returns 'local:undefined', the dialog renders 'local:unknown'. A keyless ref would
  // therefore have been shown to the user as a row and then thrown on apply. Rejecting it here
  // makes those branches unreachable, which is the fix; consolidating the copies would only
  // have made them agree about a plan that should never have been built.
  for (const ref of action.itemRefs || []) assertRefHasKey(ref, `action ${action.id}`);
  // A type change has to be an action's first change, and this is a contract rather than a
  // comment because two separate mechanisms depend on it and both fail quietly.
  //
  // Zotero resolves a field NAME against the item's current type -- bootstrap's
  // resolveZoteroField reads item.itemTypeID -- and applyChange walks an action's changes in
  // order, so a setFields placed before the type change resolves against the type being left
  // behind. And the applier saves its touched items in the order they were touched, while
  // Zotero throws "Cannot change type in loadIn mode" (item.js:455) when a child is written
  // before the parent's new type is persisted; touching the parent first is what orders those
  // saves. One rule removes both.
  assertTypeChangeFirst(action);
  for (const change of action.changes || []) validateRepairChange(change, action.id);
}

function assertTypeChangeFirst(action) {
  const changes = action.changes || [];
  for (let index = 1; index < changes.length; index += 1) {
    if (changes[index]?.kind === 'setItemType') {
      throw new Error(`setItemType must be the first change in action ${action.id}`);
    }
  }
}

function validateRepairChange(change, actionID) {
  if (!ALLOWED_ACTION_KIND_SET.has(change.kind)) {
    throw new Error(`unsupported repair action kind: ${change.kind}`);
  }
  for (const field of REF_FIELDS) {
    if (change[field] !== undefined) assertRefHasKey(change[field], `${change.kind}.${field}`);
  }
  for (const field of REF_LIST_FIELDS) {
    if (change[field] === undefined) continue;
    for (const ref of change[field]) assertRefHasKey(ref, `${change.kind}.${field}`);
  }
  // A removal with nothing to remove would apply as a successful write of nothing.
  if (change.kind === 'removeExtraLines' && !hasLinesToRemove(change)) {
    throw new Error(`removeExtraLines requires lines in action ${actionID}`);
  }
}

function hasLinesToRemove(change) {
  return Boolean(Array.isArray(change.lines) && change.lines.length && change.lines.every((line) => typeof line === 'string'));
}

function normalizeScope(scope, items) {
  return {
    kind: scope?.kind || 'selection',
    libraryID: scope?.libraryID ?? items.find((item) => item.libraryID !== undefined)?.libraryID ?? null,
    itemCount: scope?.itemCount ?? items.length
  };
}

/**
 * A DOI the item already carries somewhere other than its DOI field.
 *
 * @param {object} item
 * @returns {{ doi: string, source: string }|null}
 */
function recoverableDoi(item = {}) {
  for (const source of ['url', 'extra']) {
    const value = getField(item, source) || item[source] || '';
    const found = extractDoi(`${value}`);
    if (found && validDoi(normalizeDoi(found))) return { doi: normalizeDoi(found), source };
  }
  return null;
}

/**
 * Report a blank DOI on a type that expects one: recoverable from the item's own url or extra,
 * or else missing.
 *
 * @param {object} item
 * @param {object} ref
 * @param {string} refKey
 * @param {object[]} issues
 * @param {object[]} actions
 * @returns {void}
 */
function addBlankDoiIssue(item, ref, refKey, issues, actions) {
  // The item may already carry its DOI in the url or in extra, where a translator left it.
  // core/preprints.js could always extract it; nothing asked. An identifier taken from the
  // item's own URL is authoritative, so it is proposed without a corroborating lookup -- only
  // a title-searched result can silently return the wrong paper. The action is risk "review"
  // all the same, because it writes a field, and the preview is where the user sees it.
  const recovered = recoverableDoi(item);
  if (recovered) {
    const actionID = `metadata-recover-doi-${refKey}`;
    actions.push(makeAction(actionID, 'metadata', 'review', 'Fill DOI from the item', [ref], [
      { kind: 'setFields', itemRef: ref, fields: { DOI: recovered.doi }, overwrite: false }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'DOI can be recovered', `The item has no DOI, but one appears in its ${recovered.source}.`, { field: 'DOI', recovered: recovered.doi, source: recovered.source }, [actionID]));
  } else {
    const actionID = `metadata-missing-doi-${refKey}`;
    actions.push(makeAction(actionID, 'metadata', 'safe', 'Report missing DOI', [ref], [
      { kind: 'reportOnly', itemRef: ref, reason: 'missing DOI' }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'Missing DOI', 'The item has no DOI.', { field: 'DOI' }, [actionID]));
  }
}

async function addMetadataIssues(items, issues, actions, options = {}) {
  const groups = { byDoi: new Map(), byUrl: new Map() };
  const regularItems = items.filter(isRegularItemSnapshot);
  for (let itemIndex = 0; itemIndex < regularItems.length; itemIndex += 1) {
    await maybeYield(itemIndex, options, 'metadata');
    addItemMetadataIssues(regularItems[itemIndex], groups, issues, actions);
  }
  addDuplicateDoiIssues(groups.byDoi, issues, actions);
  addSharedLinkIssues(groups.byUrl, issues, actions);
}

// Every metadata rule, for one item, in the order the plan lists their findings.
function addItemMetadataIssues(item, groups, issues, actions) {
  const ref = itemRef(item);
  const target = { ref, refKey: itemRefKey(ref), issues, actions };
  const rawDoi = getField(item, 'DOI') || item.DOI || '';
  const normalizedDoi = normalizeDoi(rawDoi);
  addDoiFormIssues(item, target, rawDoi, normalizedDoi);
  if (!isBlank(normalizedDoi) && validDoi(normalizedDoi)) {
    appendToGroup(groups.byDoi, normalizedDoi, ref);
    const url = sharedLinkKey(storedField(item, 'url'));
    if (url) appendToGroup(groups.byUrl, url, { ref, doi: normalizedDoi });
  }
  addIsbnIssues(item, target);
  addPatentIssues(item, target);
  addPageTitleIssue(item, target);
  addYearPrefixedTitleIssue(item, target);
  addBlankTitleAndDateIssues(item, target);
  addMissingVenueIssue(item, target);
  addArxivDoiUrlIssues(item, target);
  addCorrectionNoticeIssue(item, target);
  addReferringRecordIssue(item, target);
  addSupplementaryRecordIssue(item, target, rawDoi, normalizedDoi);
  addOpenAlexMismatchIssue(item, target, rawDoi);
  addPreprintProvenanceIssue(item, target, rawDoi);
  addLinkConflictIssue(item, target, rawDoi);
}

// The DOI and the record's own link name different works (core/link-identity.js). Reported only:
// one of the two belongs to another paper, and nothing here can tell which.
function addLinkConflictIssue(item, target, rawDoi) {
  const conflicts = linkConflicts({ DOI: rawDoi, url: storedField(item, 'url'), extra: storedField(item, 'extra') });
  if (!conflicts.length) return;
  const named = conflicts.map((conflict) => `${conflict.kind} ${conflict.value}`).join(', ');
  reportMetadataFinding(target, {
    id: 'link-conflict', label: 'Report DOI that disagrees with its own link', reason: `DOI ${rawDoi} but its link names ${named}`,
    severity: 'warning', title: 'DOI and its own link disagree',
    detail: 'The item\'s DOI and the link it carries name different works, so one of them belongs to another paper. Check the item against its source before relying on either.',
    evidence: { DOI: rawDoi, conflicts }
  });
}

// One finding about one record: its action, then the issue explaining it, both naming the record
// and keyed by the action id the preview and the applier use.
function pushFinding(target, { actionID, category, risk, label, changes, severity, title, detail, evidence }) {
  target.actions.push(makeAction(actionID, category, risk, label, [target.ref], changes));
  target.issues.push(makeIssue(`issue-${actionID}`, category, severity, [target.ref], title, detail, evidence, [actionID]));
}

// A metadata finding the user resolves by hand: its action writes nothing.
function reportMetadataFinding(target, { id, label, reason, ...issue }) {
  pushFinding(target, {
    actionID: `metadata-${id}-${target.refKey}`, category: 'metadata', risk: 'safe', label,
    changes: [{ kind: 'reportOnly', itemRef: target.ref, reason }], ...issue
  });
}

// A metadata finding whose action writes fields, shown in the preview before anything is written.
function fillMetadataFinding(target, { id, risk, label, fields, overwrite, ...issue }) {
  pushFinding(target, {
    actionID: `metadata-${id}-${target.refKey}`, category: 'metadata', risk, label,
    changes: [{ kind: 'setFields', itemRef: target.ref, fields, overwrite }], ...issue
  });
}

/**
 * One finding with nothing to apply, for a planner outside the scan: its issue and its action,
 * keyed alike, naming the item (or nothing, when there is no item to name).
 *
 * @param {string} id the action id; the issue is `issue-<id>`
 * @param {string} category
 * @param {string} severity
 * @param {object|null} item the item it is about, or null
 * @param {string} title the finding's title, also the action's label
 * @param {string} detail
 * @param {string} reason what the report-only change records
 * @returns {{ issue: object, action: object }}
 */
function reportOnlyAction(id, category, severity, item, title, detail, reason) {
  const ref = item ? itemRef(item) : { key: id, libraryID: null };
  return {
    issue: {
      id: `issue-${id}`,
      category,
      severity,
      itemRefs: item ? [ref] : [],
      title,
      detail,
      evidence: { reason },
      actionIDs: [id]
    },
    action: {
      id,
      category,
      risk: 'safe',
      label: title,
      itemRefs: item ? [ref] : [],
      changes: [{ kind: 'reportOnly', itemRef: ref, reason }]
    }
  };
}

/**
 * Add a reportOnlyAction finding to a planner's sink: issue first, then action.
 *
 * @param {{ issues: object[], actions: object[] }} sink
 * @param {{ issue: object, action: object }} report
 * @returns {void}
 */
function pushReport(sink, report) {
  sink.issues.push(report.issue);
  sink.actions.push(report.action);
}

function reportOnlyChange(ref, reason) {
  return { kind: 'reportOnly', itemRef: ref, reason };
}

function isParentless(item) {
  return item.parentItemID === null || item.parentItemID === undefined;
}

function addDoiFormIssues(item, target, rawDoi, normalizedDoi) {
  // A blank DOI is decided here and never reaches the checks below: an empty string does not
  // match the DOI pattern, so falling through reported every DOI-less webpage and program as
  // malformed. On a type that does not normally carry a DOI, a blank one is no finding at all.
  // A recognised URL tail, or an ACS supporting-file path, is never written by the safe Normalize
  // DOI below: that repair overwrites the field pre-ticked, and the value it would write is not a
  // registered DOI. A tail is reported naming the DOI before it; a supporting file is reported by
  // addSupplementaryRecordIssue, naming its article.
  if (isBlank(rawDoi)) {
    if (expectsDoi(item)) addBlankDoiIssue(item, target.ref, target.refKey, target.issues, target.actions);
  } else if (isTestPrefixDoi(normalizedDoi)) {
    addTestPrefixDoiIssue(target, rawDoi);
  } else if (doiTailParent(normalizedDoi)) {
    addDoiTailIssue(target, rawDoi, doiTailParent(normalizedDoi));
  } else if (ACS_SUPPLEMENT_FILE_RX.test(normalizedDoi)) {
    return;
  } else if (normalizedDoi !== cleanString(rawDoi).toLowerCase() && validDoi(normalizedDoi)) {
    fillMetadataFinding(target, {
      id: 'normalize-doi', risk: 'safe', label: 'Normalize DOI', fields: { DOI: normalizedDoi }, overwrite: true,
      severity: 'warning', title: 'Unnormalized DOI', detail: 'The DOI can be normalized safely.', evidence: { current: rawDoi, normalized: normalizedDoi }
    });
  } else if (!validDoi(normalizedDoi)) {
    reportMetadataFinding(target, {
      id: 'invalid-doi', label: 'Report invalid DOI', reason: `invalid DOI: ${rawDoi}`,
      severity: 'warning', title: 'Malformed DOI', detail: 'The DOI does not match the DOI pattern.', evidence: { DOI: rawDoi }
    });
  }
}

// The DOI sits under Crossref's testing prefix (core/preprints.js isTestPrefixDoi), so it names no
// real work whether or not it resolves. Reported only: the record's real DOI, if it has one, is
// not something this scan can know. Checked before Normalize DOI, which would otherwise rewrite a
// test-prefix value as though it were the record's identifier.
function addTestPrefixDoiIssue(target, rawDoi) {
  reportMetadataFinding(target, {
    id: 'test-prefix-doi', label: 'Report DOI under a test prefix', reason: `DOI ${rawDoi} is under Crossref's test prefix 10.5555`,
    severity: 'warning', title: 'DOI uses a test prefix',
    detail: 'The DOI is under 10.5555, the prefix Crossref keeps for testing and ACM\'s Digital Library prints for papers it cross-lists. It names no real work, so this record\'s DOI is missing or wrong.',
    evidence: { DOI: rawDoi }
  });
}

// The DOI field holds a DOI followed by a publisher URL's tail. Reported, naming the DOI before the
// tail, and not repaired: removing the tail is a new write, and this release is a fix that only ever
// writes less (RELEASING.md: a change to what a repair writes raises MINOR). The safe Normalize DOI
// that used to write the tail no longer runs for it (addDoiFormIssues).
function addDoiTailIssue(target, rawDoi, parentDoi) {
  reportMetadataFinding(target, {
    id: 'doi-tail', label: 'Report DOI that carries a URL tail', reason: `DOI ${rawDoi} carries a URL tail after ${parentDoi}`,
    severity: 'warning', title: 'DOI carries a URL tail',
    detail: `The DOI field holds a DOI followed by part of a publisher URL, which is not a registered DOI. The DOI before the tail is ${parentDoi}; correct the field by hand.`,
    evidence: { current: rawDoi, doiBeforeTail: parentDoi }
  });
}

// An ISBN the item holds should be a valid one, whatever the type: if the field has a value,
// its checksum either holds or the value is wrong. Reported rather than repaired -- a failed
// checksum says the ISBN is wrong, not what the right one would be.
function addIsbnIssues(item, target) {
  const rawIsbn = getField(item, 'ISBN') || item.ISBN || '';
  if (!isBlank(rawIsbn) && !normalizeIsbn(rawIsbn)) {
    reportMetadataFinding(target, {
      id: 'invalid-isbn', label: 'Report invalid ISBN', reason: `invalid ISBN: ${rawIsbn}`,
      severity: 'warning', title: 'Malformed ISBN', detail: 'The ISBN does not pass its check digit.', evidence: { ISBN: rawIsbn }
    });
  } else if (isBlank(rawIsbn) && expectsIsbn(item)) {
    addIsbnRecovery(item, target);
  }
}

// The same shape as the DOI recovery: the item may already carry its ISBN in extra or in
// the url, where an importer left it. Only on the types that normally have one.
function addIsbnRecovery(item, target) {
  const recovered = firstIsbn(`${getField(item, 'extra') || item.extra || ''}\n${getField(item, 'url') || item.url || ''}`);
  if (!recovered) return;
  fillMetadataFinding(target, {
    id: 'recover-isbn', risk: 'review', label: 'Fill ISBN from the item', fields: { ISBN: recovered }, overwrite: false,
    severity: 'warning', title: 'ISBN can be recovered', detail: 'The item has no ISBN, but one appears in its own fields.', evidence: { field: 'ISBN', recovered }
  });
}

// A patent is the one type this plugin's hygiene ignored entirely, while the library holds 58
// of them. The number can often be recovered from the item itself; the rest cannot be, because
// patent metadata needs a source this plugin has no key for -- api.uspto.gov answers 401
// unauthenticated -- so the remaining gaps are reported rather than repaired.
function addPatentIssues(item, target) {
  if (cleanString(item.itemType || '') !== 'patent') return;
  const storedNumber = getField(item, 'patentNumber') || item.patentNumber || '';
  const recoveredNumber = isBlank(storedNumber) ? patentNumberFrom(item) : '';
  if (recoveredNumber) {
    fillMetadataFinding(target, {
      id: 'recover-patent-number', risk: 'review', label: 'Fill patent number from the item', fields: { patentNumber: recoveredNumber }, overwrite: false,
      severity: 'warning', title: 'Patent number can be recovered', detail: 'The patent has no number, but one appears in its own fields.', evidence: { field: 'patentNumber', recovered: recoveredNumber }
    });
  }

  // ONE finding per item rather than one per field. 53 of the 58 items measured are missing
  // six fields each, which would be over three hundred rows -- the noise the DOI type gate
  // exists to avoid. A number that is recoverable is reported as the fill above, not as a gap.
  const missing = missingPatentFields(item).filter((field) => !(field === 'patentNumber' && recoveredNumber));
  if (missing.length) {
    reportMetadataFinding(target, {
      id: 'patent-incomplete', label: 'Report incomplete patent record', reason: `patent is missing ${missing.join(', ')}`,
      severity: 'info', title: 'Incomplete patent record', detail: `The patent record is missing ${missing.join(', ')}.`, evidence: { missing }
    });
  }
}

// A title scraped from a publisher page carries the site's name after a separator. Only
// stripped where the item's own url corroborates the trailing segment as a site name, so a
// title that merely contains a dash is left alone; see cleanPageTitle.
function addPageTitleIssue(item, target) {
  const storedTitle = getField(item, 'title') || item.title || '';
  const cleanedTitle = cleanPageTitle(storedTitle, getField(item, 'url') || item.url || '');
  if (!cleanedTitle || cleanedTitle === storedTitle) return;
  fillMetadataFinding(target, {
    id: 'page-title', risk: 'review', label: 'Strip the site name from the title', fields: { title: cleanedTitle }, overwrite: true,
    severity: 'warning', title: 'Title carries a site name', detail: 'The title ends with the name of the site it was saved from.', evidence: { current: storedTitle, cleaned: cleanedTitle }
  });
}

// A list that numbers its entries by year ("2017. <title>") leaves the year in the title of every
// record imported from it. Reported, naming the title without it: removing it is a new write. Only
// a four-digit year from 1800 to 2099, a full stop and a space at the very start count, so
// "2001: A Space Odyssey" and "2019 Novel Coronavirus" are titles, not this. No maintained tool was
// found that checks for it (Linter for Zotero, JabRef, Better BibTeX, Zotero core; 2026-11-29).
const YEAR_PREFIXED_TITLE_RX = /^\s*(?:18|19|20)\d\d\.\s+(\S.*)$/s;

function addYearPrefixedTitleIssue(item, target) {
  const storedTitle = getField(item, 'title') || item.title || '';
  const match = `${storedTitle}`.match(YEAR_PREFIXED_TITLE_RX);
  if (!match) return;
  reportMetadataFinding(target, {
    id: 'year-prefixed-title', label: 'Report title that starts with a year', reason: `title starts with a year: ${storedTitle}`,
    severity: 'info', title: 'Title starts with a year',
    detail: 'The title begins with a year and a full stop, which a list numbering its entries by year leaves behind. The paper\'s title is the text after it.',
    evidence: { current: storedTitle, withoutYear: match[1].trim() }
  });
}

// Every item type has a title and a date. A venue is not like them, so it is asked separately.
function addBlankTitleAndDateIssues(item, target) {
  for (const [field, title] of [['title', 'Missing title'], ['date', 'Missing date']]) {
    if (!isBlank(getField(item, field) || item[field])) continue;
    reportMetadataFinding(target, {
      id: field, label: `Report ${title.toLowerCase()}`, reason: `${field} is blank`,
      severity: 'info', title, detail: `${field} is blank.`, evidence: { field }
    });
  }
}

// The venue, asked only of a type that has one and named as that type names it. This was in
// the loop above, keyed on `publicationTitle` for every item type, which reported a missing
// venue on a conferencePaper holding a proceedingsTitle and on the 27 types that have no
// venue field at all -- a book, a patent, a thesis. Both are noise in a preview a human has
// to read, and noise is what teaches a reader to skip the rows that matter.
function addMissingVenueIssue(item, target) {
  const venueField = venueFieldName(item);
  if (!venueField || !isBlank(getField(item, 'publicationTitle') || item.publicationTitle)) return;
  reportMetadataFinding(target, {
    id: 'venue', label: 'Report missing venue', reason: `${venueField} is blank`,
    severity: 'info', title: 'Missing venue', detail: `${venueField} is blank.`, evidence: { field: venueField }
  });
}

function addArxivDoiUrlIssues(item, target) {
  const arxivFromDoiUrl = arxivIdFromDoiUrl(getField(item, 'url') || item.url || '');
  if (arxivFromDoiUrl?.id) {
    const rewrittenUrl = `https://arxiv.org/abs/${arxivFromDoiUrl.id}`;
    const currentUrl = getField(item, 'url') || item.url || '';
    if (rewrittenUrl === currentUrl) return;
    // Only the URL changes; the DOI field is left untouched.
    fillMetadataFinding(target, {
      id: 'arxiv-doi-url', risk: 'safe', label: 'Point arXiv URL at the arXiv page', fields: { url: rewrittenUrl }, overwrite: true,
      severity: 'info', title: 'arXiv URL goes through doi.org', detail: 'The URL resolves an arXiv DOI through doi.org; the arXiv page is the direct link.', evidence: { current: currentUrl, rewritten: rewrittenUrl }
    });
  } else if (arxivFromDoiUrl?.unparseable) {
    reportMetadataFinding(target, {
      id: 'unparseable-arxiv-url', label: 'Report unparseable arXiv URL', reason: `unparseable arXiv id in doi.org URL: ${arxivFromDoiUrl.unparseable}`,
      severity: 'warning', title: 'Unparseable arXiv URL', detail: 'The URL is a doi.org arXiv link but the identifier did not validate, so it was left alone.', evidence: { extracted: arxivFromDoiUrl.unparseable }
    });
  }
}

function addCorrectionNoticeIssue(item, target) {
  if (!isCorrectionNotice(item)) return;
  reportMetadataFinding(target, {
    id: 'correction-notice', label: 'Report correction notice', reason: 'correction notice; excluded from duplicate merging',
    severity: 'info', title: 'Correction notice', detail: 'The title marks this as a correction, erratum, retraction or addendum. It shares its title with the article it corrects, so it is held out of duplicate merging.', evidence: { title: getField(item, 'title') || item.title || '' }
  });
}

// Detected and held out of merge candidacy is where this used to end, which leaves the record
// dead: it inherits the article's title and carries no authors. Naming the parent is what makes
// it recoverable, so the one finding carries the parent DOI whenever the suffix convention that
// identified the record also says what it was minted on. Reported rather than rewritten --
// changing this record's DOI to its parent's would make two records claim one article, and
// which of the two to keep is not a decision to make for the user.
// Its own finding rather than the correction-notice one, because it is not a correction: the
// row names the convention it matched, so a user who disagrees can see what was read off the
// title instead of being told their commentary article is an erratum.
function addReferringRecordIssue(item, target) {
  const referringKind = referringRecordKind(item);
  if (!referringKind) return;
  reportMetadataFinding(target, {
    id: 'referring-record',
    label: 'Report record about another work',
    reason: `${referringKind}; excluded from duplicate merging`,
    severity: 'info',
    title: 'Record about another work',
    detail: `The title marks this as ${referringKind}. Such a record repeats the title or the abstract of the work it is about, so it is held out of duplicate merging rather than being merged into it.`,
    evidence: { title: getField(item, 'title') || item.title || '', referringKind }
  });
}

function addSupplementaryRecordIssue(item, target, rawDoi, normalizedDoi) {
  if (!isSupplementaryRecord(item)) return;
  const parentDoi = supplementaryParentDoi(normalizedDoi);
  reportMetadataFinding(target, {
    id: 'supplementary-record',
    label: 'Report supplementary record',
    reason: parentDoi
      ? `supplementary record of ${parentDoi}; excluded from duplicate merging`
      : 'supplementary record; excluded from duplicate merging',
    severity: 'info',
    title: 'Supplementary record',
    detail: parentDoi
      ? `This is a supporting-information or media deposit of ${parentDoi}. It inherits that article's title, so it is held out of duplicate merging.`
      : 'This is a supporting-information or media deposit. It inherits the article title, so it is held out of duplicate merging.',
    evidence: parentDoi ? { DOI: rawDoi, parentDOI: parentDoi } : { DOI: rawDoi }
  });
}

function addOpenAlexMismatchIssue(item, target, rawDoi) {
  const extra = getExtra(item);
  const openAlexDoi = item.openAlexDoi || item.openalexDoi || extractExtraLine(extra, 'OpenAlex DOI');
  if (isBlank(rawDoi) || isBlank(openAlexDoi) || normalizeDoi(rawDoi) === normalizeDoi(openAlexDoi)) return;
  reportMetadataFinding(target, {
    id: 'openalex-mismatch', label: 'Report OpenAlex mismatch', reason: `OpenAlex DOI ${openAlexDoi} differs from item DOI ${rawDoi}`,
    severity: 'warning', title: 'OpenAlex mismatch', detail: 'The stored OpenAlex DOI does not match the item DOI.', evidence: { DOI: rawDoi, openAlexDoi }
  });
}

// A preprint server's name, or bioRxiv's publisher, in the venue field says the record is a preprint
// typed as an article, not that it was published.
function isPublishedVenue(venue) {
  return !isBlank(venue) && !isServerNameVenue(venue);
}

// PROVENANCE, not identity -- which is the whole correction here. This was called
// "Preprint-to-published candidate" and gated on a `publicationTitle` the item holds, so it
// could never fire on a `preprint` (that type has no such field, and getField returns '' for
// a field absent from the type -- xpcom/data/item.js:286) and could only read a venue on 3 of
// Zotero's 40 item types. Its name promised the preprint case and its gate delivered a
// different one.
//
// What it can honestly report is the other case, and it is a real one: a record that IS
// published -- it has a DOI and a venue -- while a field still points at a preprint server,
// so the url a reader follows, or the DOI a citation resolves, may be the preprint rather
// than the published version. A real `preprint` item is excluded here and handled where the
// evidence exists: the OpenAlex updater's type conversion.
function addPreprintProvenanceIssue(item, target, rawDoi) {
  const itemTypeName = `${item.itemType || getField(item, 'itemType') || ''}`;
  const venue = getField(item, 'publicationTitle') || item.publicationTitle || '';
  const markerFound = preprintMarkerSource(item);
  if (!markerFound || itemTypeName === 'preprint' || isBlank(rawDoi) || !isPublishedVenue(venue)) return;
  reportMetadataFinding(target, {
    id: 'preprint-provenance',
    label: 'Report preprint provenance on a published record',
    reason: `${markerFound} points at a preprint server on a record with a DOI and a venue`,
    severity: 'info',
    title: 'Published record with preprint provenance',
    detail: `This record has a DOI and a venue, and its ${markerFound} still points at a preprint server. Check that it describes the published version rather than the deposit.`,
    evidence: { markerFound, venue, venueField: venueFieldName(item) ?? '', DOI: rawDoi }
  });
}

function addDuplicateDoiIssues(doiGroups, issues, actions) {
  for (const [doi, refs] of doiGroups) {
    if (refs.length < 2) continue;
    const actionID = `metadata-duplicate-doi-${doi}`;
    actions.push(makeAction(actionID, 'metadata', 'safe', 'Report duplicate DOI', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: `duplicate DOI ${doi}` }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'metadata', 'warning', refs, 'Duplicate DOI', 'Multiple records share the same DOI.', { DOI: doi }, [actionID]));
  }
}

function appendToGroup(groups, key, member) {
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(member);
}

// One url on records whose DOIs name different works: a list that reused one entry's link for the
// next leaves two records pointing at one paper (9WEFAKE2 carried IEEE document 10433641, the link
// of S3NFAKE2). Reported only, naming the records whose DOIs conflict, since nothing here can say
// which record the link belongs to. DOIs are compared rather than titles: two papers can share most
// of a title's words ("physics-informed neural networks"), and a title rule missed 9WEFAKE2.
//
// Not reported: a preprint DOI beside its published version, a supplement or a tail beside its
// article, or one DOI extending the other (a version such as eLife's `.2`) -- 79 of the 92 such
// pairs on a 185,201-record library (2026-11-29). Of the 13 left, 10 were real on registry lookup.
// A url with no path names a site, not a work, and is not compared. No maintained tool was found
// that checks for this (Zotero's duplicates.js never reads url; JabRef; Linter for Zotero).
const SITE_ONLY_URL_RX = /^[a-z]+:\/\/[^/?#]+\/?$/i;

function sharedLinkKey(url = '') {
  const trimmed = `${url || ''}`.trim();
  return trimmed && !SITE_ONLY_URL_RX.test(trimmed) ? trimmed : '';
}

// The DOI a version, supplement or tail belongs to, or the DOI itself.
function workDoi(doi) {
  return supplementaryParentDoi(doi) || doiTailParent(doi) || doi;
}

function doisNameOneWork(left, right) {
  if (left === right || isPreprintDoi(left) || isPreprintDoi(right)) return true;
  const [a, b] = [workDoi(left), workDoi(right)];
  return a === b || a.startsWith(b) || b.startsWith(a);
}

// The members of a url group that some other member's DOI contradicts.
function conflictingLinkMembers(members) {
  const conflicting = new Set();
  members.forEach((left, index) => {
    for (const right of members.slice(index + 1)) {
      if (doisNameOneWork(left.doi, right.doi)) continue;
      conflicting.add(left);
      conflicting.add(right);
    }
  });
  return [...conflicting];
}

function addSharedLinkIssues(urlGroups, issues, actions) {
  for (const [url, members] of urlGroups) {
    const conflicting = members.length < 2 ? [] : conflictingLinkMembers(members);
    if (!conflicting.length) continue;
    const refs = conflicting.map((member) => member.ref);
    const DOIs = [...new Set(conflicting.map((member) => member.doi))];
    const actionID = `metadata-shared-link-${hashText(url)}`;
    actions.push(makeAction(actionID, 'metadata', 'safe', 'Report records sharing one link', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: `one link on records with different DOIs: ${DOIs.join(', ')}` }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'metadata', 'warning', refs, 'Records share one link but carry different DOIs',
      'These records carry the same link, but their DOIs name different works, so the link belongs to at most one of them. Check each record against its source.',
      { url, DOIs }, [actionID]));
  }
}

/**
 * Build the object duplicate detection compares, from a Zotero item or a snapshot of one.
 *
 * The single builder for both commands. The health scan and the standalone Reconcile Duplicates
 * command had one each, and they disagreed: the standalone one read the DOI field raw and took
 * Zotero's `year` field with no fallback to `date`, so for one pair of records -- the same DOI
 * stored once as a URL and once bare, with the year only in `date` -- the scan proposed a merge
 * and the command found nothing. Normalizing the DOI is what makes the DOI weight reachable at
 * all, and the date fallback is what restores the year weight for an imported item.
 *
 * `extractArxivId` is the one field the callers legitimately source differently: the scan reads a
 * prepared snapshot's own value, while the command derives it from the item's url and extra. It is
 * a parameter rather than a reason for a second copy of this function.
 *
 * @param {object} item a Zotero item, or a plain snapshot carrying the same fields
 * @param {{ extractArxivId?: (item: object) => string }} [options]
 * @returns {object} the comparable: key, libraryID, title, DOI, year, arxivId, abstractNote
 */
function comparableFromItem(item, { extractArxivId } = {}) {
  return {
    key: item.key,
    libraryID: item.libraryID ?? null,
    title: storedField(item, 'title'),
    DOI: normalizeDoi(storedField(item, 'DOI')),
    year: yearOf(item),
    arxivId: comparableArxivId(item, extractArxivId),
    abstractNote: storedField(item, 'abstractNote') || item.abstract || '',
    // Read by core/duplicates.js's title route and by nothing else. A shared creator is the
    // evidence that makes an equal title safe to group on, and an ISBN conflict is what keeps two
    // editions of one work two records. Read through itemCreators, so a live item and a scan
    // snapshot both answer: the title route needs only the names, never the creator type.
    ISBN: normalizeIsbn(storedField(item, 'ISBN')),
    creators: itemCreators(item)
  };
}

// A field as the item stores it, from a live item's getField or a snapshot's own property.
function storedField(item, field) {
  return getField(item, field) || item[field] || '';
}

function comparableArxivId(item, extractArxivId) {
  return typeof extractArxivId === 'function' ? extractArxivId(item) || '' : item.arxivId || '';
}

/**
 * An item's creators, from a live item or from a snapshot of one.
 *
 * @param {object} item
 * @returns {object[]} the host's own creator records, never undefined
 */
function itemCreators(item = {}) {
  const creators = typeof item.getCreators === 'function' ? item.getCreators() : item.creators;
  return Array.isArray(creators) ? creators : [];
}

/**
 * The fields a merge may carry, plus what decides which record keeps them.
 *
 * `comparableFromItem` is the similarity projection -- title, DOI, year, arxivId, abstractNote --
 * and it was also what `buildMergePlan` was handed. So a merge could only ever carry the three
 * fields those two sets have in common, and the venue, volume, issue, pages, date, url and extra
 * of the record being trashed were simply dropped. This is the projection that feeds the planner.
 *
 * `isPreprint` is carried here rather than recomputed in core/duplicates.js because the knowledge
 * of what marks a preprint already lives in this file, and it is more than the item type: a
 * journalArticle whose url points at arXiv is one in practice.
 *
 * @param {object} item a Zotero item or a scan snapshot of one
 * @returns {object} itemType, isPreprint, every field in MERGE_UPDATE_FIELDS, and the tags,
 *   collections and date added a merge carries
 */
function mergeableFromItem(item = {}) {
  const projected = {
    key: item.key,
    libraryID: item.libraryID ?? null,
    itemType: cleanString(item.itemType || getField(item, 'itemType') || ''),
    isPreprint: item.itemType === 'preprint' || hasPreprintMarker(item)
  };
  for (const field of MERGE_UPDATE_FIELDS) {
    // Verbatim, NOT through cleanString: that collapses every run of whitespace including
    // newlines, and Extra is a line-per-fact field -- Zotero's own "Citation Key:" and "PMID:"
    // lines live there -- while an abstract has paragraphs. These values are carried into the
    // user's library unchanged, so flattening them here would be silent data loss in the one
    // place that writes. Nothing compares them, so there is nothing to normalize for.
    projected[field] = `${getField(item, field) || item[field] || ''}`;
  }
  return { ...projected, ...recordLevelProjection(item) };
}

// What the record-level half of a merge carries (core/duplicates.js mergeCarry) -- Zotero keeps the
// trashed records' tags and collections and the earliest date added, and so does a merge -- and
// whether the creators were read at all. `dateAdded` is a property on a live item and on a
// snapshot, not a field getField reads. itemCreators answers [] for a snapshot that never read its
// creators, and a list nobody read must not be "filled" from a registrar as if it were empty: on
// the real scan that put a setCreators on all 138 verified offers.
function recordLevelProjection(item) {
  return {
    tags: getTagEntries(item),
    collections: getCollections(item),
    dateAdded: `${item.dateAdded || ''}`,
    // What the kept-record preferences read besides the date added (core/duplicates.js,
    // keptRecordOrder): Latest Modified, and Most Detailed's count of the fields the item uses,
    // as zoplicate counts them (getUsedFields, Zotero item.js:321-326 at 10.0.9).
    dateModified: `${item.dateModified || ''}`,
    usedFieldCount: usedFieldCountOf(item),
    // The date as Zotero stores it, which a merge compares (core/duplicates.js droppedValues).
    dateSQL: storedDateOf(item),
    creatorsRead: typeof item.getCreators === 'function' || Array.isArray(item.creators)
  };
}

// Zotero's multipart date: the SQL date, "00" where a part is unknown, then the date as typed
// (Zotero.Date's _multipartRE, zotero/utilities 1dd38e27, date.js:668).
const MULTIPART_DATE_RX = /^[0-9]{4}-(0[0-9]|10|11|12)-(0[0-9]|[1-2][0-9]|30|31) /;

// A scan snapshot carries the stored date bootstrap read; a live item answers getField('date',
// true) with the multipart date, whose SQL part is its first ten characters
// (Zotero.Date.multipartToSQL, date.js:690-700). '' where Zotero never parsed the date.
function storedDateOf(item) {
  if (typeof item.dateSQL === 'string') return item.dateSQL;
  if (typeof item.getField !== 'function') return '';
  const multipart = `${item.getField('date', true) || ''}`;
  return MULTIPART_DATE_RX.test(multipart) ? multipart.slice(0, 10) : '';
}

// A live item answers getUsedFields; a scan snapshot carries the count bootstrap read from it.
function usedFieldCountOf(item) {
  if (typeof item.getUsedFields === 'function') return item.getUsedFields(false).length;
  return Number.isFinite(item.usedFieldCount) ? item.usedFieldCount : 0;
}

// The group entries buildMergePlan needs: what makes two records comparable, and what a merge may
// carry between them. They were the same projection, which is why a merge carried almost nothing.
/**
 * A group member as the merge planner needs it: what is compared AND what a merge may carry.
 *
 * The comparable alone was once passed here, which is why a merge could only ever carry the
 * three fields the two projections share and the venue, volume, issue, pages, date, url and
 * extra of the trashed record were simply dropped.
 *
 * @param {object} item
 * @param {object} [resolvers] extractArxivId
 * @returns {object}
 */
function mergeGroupEntry(item, { extractArxivId } = {}) {
  const mergeable = mergeableFromItem(item);
  return {
    ...comparableFromItem(item, { extractArxivId }),
    ...mergeable,
    citedFields: citedFieldsOfItem(item, mergeable.itemType),
    carriesImpossibleIdentifier: (item.impossibleIdentifiers || []).length > 0
  };
}

// The cited fields of the record's type beyond the merge's own (core/duplicates.js
// citedFieldsBeyondMerge), verbatim like the merge's fields: a scan snapshot carries them as
// bootstrap read them, a live item answers getField under the type's own name.
function citedFieldsOfItem(item, itemType) {
  const held = item.citedFields && typeof item.citedFields === 'object' ? item.citedFields : null;
  const valueOf = (field) => `${(held ? held[field] : getField(item, field)) || ''}`;
  return Object.fromEntries(citedFieldsBeyondMerge(itemType).map((field) => [field, valueOf(field)]));
}

/**
 * The buckets a record belongs to, so detection compares pairs instead of everything.
 *
 * A DOI, an arXiv id, a title with its year, the title alone, and a discriminating abstract. The
 * title-only key is why the title route can fire at all: keyed with the year as well, a preprint and
 * its publication never landed in one bucket.
 *
 * @param {object} item
 * @returns {string[]} distinct keys
 */
function duplicateBucketKeys(item) {
  const comparable = comparableFromItem(item);
  const keys = [];
  if (comparable.DOI) keys.push(`doi:${comparable.DOI}`);
  if (comparable.arxivId) keys.push(`arxiv:${comparable.arxivId}`);
  // Guard on the NORMALIZED title, which is the value this key is built from. Guarding on the raw
  // one instead meant that every title written in a script the comparison key does not keep --
  // which is every non-Latin script, since it keeps only [a-z0-9] -- produced the same
  // `title-year::<year>`, so unrelated records shared one bucket and were scored against each
  // other pairwise. No merge could come of it, because similarityScore guards the title weight on
  // `a.title && b.title` before the discriminating-word floor is even consulted, so an empty title
  // contributes nothing at any weight. The two keys either side of this one already guard on the
  // normalized value, as does the near-duplicate tag path.
  const normalizedTitle = normalizeComparisonText(comparable.title);
  if (normalizedTitle && comparable.year) keys.push(`title-year:${normalizedTitle}:${comparable.year}`);
  // And the title on its own, because core/duplicates.js's title route does not require the years
  // to match -- it tolerates one year either way and ignores the gap entirely when a preprint
  // explains it. Keyed on the year as well, that route could never fire here for the class it was
  // built for: a preprint and its publication are routinely more than a year apart, so the two
  // records never landed in one bucket and the scan could not see the pair at all.
  //
  // Affordable because it is guarded by the discriminating-title floor, which is what keeps
  // "preface" from collecting a bucket, and because the titles that repeat are few.
  //
  // Measured on the library copy at `38e8687`: of **171,119** distinct `title:` keys, **6,770** are
  // held by more than one item and the largest holds **17**, against a `maxBucketSize` of 500.
  //
  // That measurement also said no bucket of ANY kind reached the cap, and **this clause has now been
  // wrong twice, which is the lesson worth keeping**. The snapshot's arXiv field made it false -- one
  // over-cap bucket, `arxiv:2505.06589` at 528 members -- and ignoring ids written in prose made it true
  // again, because those 528 got that id from a bibliography's prose. The bucket is **75** now and
  // the largest of any kind is an abstract bucket of **124**, so the `> maxBucketSize` guard below
  // skips nothing.
  //
  // Do not re-record this clause from a measurement without re-deriving it: it is a statement about
  // the most pathological record in one library, and two changes in a row moved it.
  //
  // Instrument, so this can be re-derived rather than trusted: `duplicateBucketKeys` over every
  // `isDuplicateMergeCandidate` in the health scan's own snapshot shape, tallied by key prefix.
  // The corpus matters twice over -- it must be the CANDIDATES, not every item (an earlier retracted
  // mistake), and the keys counted must be the discriminating ones this line actually pushes.
  //
  // It once read 6,649 of 177,516, with no instrument recorded. That figure reproduces
  // over neither corpus at the commit that wrote it, so it is replaced rather than corrected: there
  // is no way to show what it measured. What DID reproduce exactly, every time, is the clause the
  // sentence exists for -- the largest bucket holds 17 and the cap is 500.
  if (isDiscriminatingTitle(normalizedTitle)) keys.push(`title:${normalizedTitle}`);
  const normalizedAbstract = normalizeComparisonText(comparable.abstractNote);
  if (isDiscriminatingAbstract(normalizedAbstract)) {
    keys.push(`abstract:${normalizedAbstract.length}:${hashText(normalizedAbstract)}`);
  }
  return [...new Set(keys)];
}

// The three bucket keys that are an IDENTITY CLAIM -- a single shared value asserting that the
// records carrying it are one work. They are the three `sharedKeyOf` weighs, and the reason the
// title keys are not here is arithmetic: a shared title scores 6 against a threshold of 10, so it
// cannot group records by itself, and an over-frequent title is not the same statement.
const IDENTITY_BUCKET_FIELDS = Object.freeze({ doi: 'DOI', arxiv: 'arxivId', abstract: 'abstractNote' });

function identityBucketField(bucketKey = '') {
  const separator = bucketKey.indexOf(':');
  if (separator < 0) return '';
  return IDENTITY_BUCKET_FIELDS[bucketKey.slice(0, separator)] || '';
}

/**
 * The identity values carried by more records than a duplicate set can hold.
 *
 * The bucket half of the duplicate-set bound: an identifier or abstract shared by implausibly many
 * records identifies none of them, so it is not a bucket key. The bound is the same
 * `MAX_DUPLICATE_SET_SIZE` the group classifier uses -- a library holds a handful of copies of one work, not
 * eleven -- so one number carries the belief at both call sites rather than two numbers drifting.
 *
 * Measured on the library copy at `b4d80ec`: **8** keys qualify -- an abstract on 124 records with
 * 121 distinct titles, a DOI on 113, abstracts on 109, 19, 14, 12 and 12, and an arXiv id on 75 --
 * and not forming them removes **7** groups, fewer than the keys because several cover the same
 * records. It costs **0** merge offers (1,253 before and after) and creates no group that was not
 * there before, because the records that are genuinely duplicates reach each other through a key
 * that is not over-frequent.
 *
 * @param {object[]} [items] health snapshots
 * @param {object} [options] bound
 * @returns {Array<{key: string, field: string, value: string, count: number, items: object[]}>}
 */
function overFrequentIdentityBuckets(items = [], { bound = MAX_DUPLICATE_SET_SIZE } = {}) {
  return overFrequentInBuckets(runSteps(bucketDuplicateCandidates(items)), { bound });
}

/**
 * Every duplicate candidate filed under each of its bucket keys, one record per step.
 *
 * Built once per scan and read twice, by `overFrequentInBuckets` and `scoreDuplicateBuckets`; the
 * two used to build it separately, so every record's keys -- its abstract normalized and hashed
 * among them -- were computed twice over.
 *
 * @param {object[]} [items] health snapshots
 * @yields {number} 1 for each record looked at
 * @returns {Map<string, object[]>} bucket key -> members, in library order
 */
function* bucketDuplicateCandidates(items = []) {
  const buckets = new Map();
  for (const item of items) {
    if (isDuplicateMergeCandidate(item)) {
      for (const key of duplicateBucketKeys(item)) {
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(item);
      }
    }
    yield 1;
  }
  return buckets;
}

/**
 * The identity buckets holding more records than `bound`, in the order their keys were first met.
 *
 * @param {Map<string, object[]>} buckets from `bucketDuplicateCandidates`
 * @param {object} [options] bound
 * @returns {Array<{key: string, field: string, value: string, count: number, items: object[]}>}
 */
function overFrequentInBuckets(buckets, { bound = MAX_DUPLICATE_SET_SIZE } = {}) {
  const found = [];
  for (const [key, members] of buckets) {
    if (!identityBucketField(key) || members.length <= bound) continue;
    const field = identityBucketField(key);
    // The DOI and the arXiv id ARE the key's tail and are worth naming; the abstract key carries a
    // length and a hash, which would tell a reader nothing.
    const value = field === 'abstractNote' ? '' : key.slice(key.indexOf(':') + 1);
    found.push({ key, field, value, count: members.length, items: members });
  }
  return found;
}

/**
 * The merge offers that another offer already carries, so the preview never makes two over one
 * record.
 *
 * A record sits in several buckets and `findDuplicateCandidateGroups` dedupes on an exact
 * signature, so `{A,B}` and `{A,B,C}` both survive -- three versions of one preprint, say, where
 * two share a title and all three share an abstract. Accepting both applies the first and fails
 * the second on `duplicate is already deleted`, and in the other apply order the larger merge is
 * the one that fails, leaving a record the user asked to merge behind.
 *
 * Only a mergeable group inside another MERGEABLE group is collapsed, and a reading of the records is why that
 * clause is there: a mergeable pair inside a group that is NOT mergeable is usually right -- a
 * same-type pair beside a distinct artifact, 5 on the measured library -- and an earlier change filed two such
 * cases as a defect before reading the records, which a later reading retracted.
 *
 * Measured on the library copy at `7facd90`: **11** offers collapse, out of 1,253, and the records
 * covered by more than one remaining offer fall from 31 to 10. The 10 are a different shape --
 * two offers that overlap without either containing the other -- which this rule deliberately
 * does not touch, because neither offer is redundant and merging them would propose a set no
 * classifier has judged.
 *
 * The 11 corrects an **8** reported earlier: that instrument looked for the
 * first superset of a group and only then asked whether both were mergeable, so a group whose
 * first-found superset was report-only went uncounted even when another, mergeable superset
 * held it.
 *
 * @param {object[][]} [groups] groups in the order the scan formed them
 * @param {boolean[]} [mergeable] whether each group is mergeable, by the same index
 * @returns {Set<number>} indices whose offer another offer already carries
 */
function mergeOffersInsideAnother(groups = [], mergeable = []) {
  const keySets = groups.map((group) => new Set(group.map((item) => itemRefKey(itemRef(item)))));
  const holders = mergeableOffersByMember(keySets, mergeable);
  const covered = new Set();
  for (let i = 0; i < groups.length; i += 1) {
    if (mergeable[i] && isInsideLargerOffer(i, keySets, holders)) covered.add(i);
  }
  return covered;
}

// Indexed by member, so a group is only ever compared with the few that share a record with it.
function mergeableOffersByMember(keySets, mergeable) {
  const holders = new Map();
  for (let i = 0; i < keySets.length; i += 1) {
    if (!mergeable[i]) continue;
    for (const key of keySets[i]) {
      if (!holders.has(key)) holders.set(key, []);
      holders.get(key).push(i);
    }
  }
  return holders;
}

function isInsideLargerOffer(i, keySets, holders) {
  const [first] = keySets[i];
  for (const j of holders.get(first) || []) {
    if (j === i || keySets[j].size <= keySets[i].size) continue;
    if (containsEvery(keySets[j], keySets[i])) return true;
  }
  return false;
}

function containsEvery(outer, inner) {
  for (const key of inner) if (!outer.has(key)) return false;
  return true;
}

// A group the scan would offer as a merge: a duplicate of one type, or a preprint beside its published
// version (the Merges category).
const isOfferableClass = (classified) => classified.mergeable || classified.kind === 'preprintAndPublished';

/**
 * Join the merge offers that share a record into one group each, and judge that group.
 *
 * The scan scores each bucket on its own, so a record in two buckets -- one shared title, one shared
 * DOI -- lands in two groups, and two offers over one record cannot both apply: on a library copy,
 * accepting both trashed the record in the first and failed the second with "duplicate is already
 * deleted", leaving the third record unmerged though it was ticked. mergeOffersInsideAnother removes
 * an offer wholly inside another; this takes the rest.
 *
 * The join is the offers' connected component: what the scan already forms inside a bucket
 * (groupDuplicates), what Reconcile Duplicates forms over a selection, and what Zotero forms with
 * one DisjointSetForest over its ISBN, DOI and title passes (xpcom/duplicates.js, 10.0.6). The
 * literature measures its cost -- the largest clusters, so the best recall and the worst precision
 * on chains (Hussain, Hassanzadeh et al., TR CSRG-620) -- and the guard is where automatic tiers put
 * it: the classifier judges the whole union, a union is safe only on every record's own registrar
 * evidence (mergeOfferRisk, crossTypeMergeRisk), and a union larger than one work can have copies
 * (MAX_DUPLICATE_SET_SIZE) is never offered. The classifier refuses a large group only when one
 * value holds it together, which a chain through different values never is.
 *
 * Each union is appended after the scan's own groups, so their positions -- and the action ids built
 * from them -- do not move. Its records keep the order they were first seen in, so which record a
 * merge keeps never depends on how the groups happened to be visited.
 *
 * @param {object[][]} [groups] the scan's duplicate groups
 * @param {object[]} [classifications] classifyDuplicateGroup's verdict for each, by index
 * @param {Set<number>} [alreadyOffered] the groups inside another offer (mergeOffersInsideAnother)
 * @param {Function} [classify] the classifier, classifyDuplicateGroup unless a test passes another
 * @returns {{groups: object[][], classifications: object[], superseded: Set<number>, overlapping: Set<number>, members: Map<number, number[]>}}
 *   the groups with each union appended; the groups a union replaces; the unions not offered; each
 *   union's own groups, by the union's index
 */
function joinOverlappingOffers(groups = [], classifications = [], alreadyOffered = new Set(), classify = classifyDuplicateGroup) {
  const candidates = groups.map((_group, index) => index)
    .filter((index) => isOfferableClass(classifications[index]) && !alreadyOffered.has(index));
  const joined = { groups: [...groups], classifications: [...classifications], superseded: new Set(), overlapping: new Set(), members: new Map() };
  for (const component of offerComponents(groups, candidates)) {
    if (component.length > 1) appendUnion(joined, component, classify);
  }
  return joined;
}

// The candidate offers grouped by shared records: each component as group indices, in index order.
function offerComponents(groups, candidates) {
  const holders = new Map();
  candidates.forEach((index, position) => {
    for (const item of groups[index]) {
      const key = itemRefKey(itemRef(item));
      if (!holders.has(key)) holders.set(key, []);
      holders.get(key).push(position);
    }
  });
  const adjacency = candidates.map(() => new Set());
  for (const [first, ...others] of holders.values()) {
    for (const other of others) {
      adjacency[first].add(other);
      adjacency[other].add(first);
    }
  }
  return connectedComponents(adjacency).map((component) => component.map((position) => candidates[position]).sort((a, b) => a - b));
}

function appendUnion(joined, members, classify) {
  const union = recordsOfGroups(members.map((index) => joined.groups[index]));
  const classified = union.length > MAX_DUPLICATE_SET_SIZE ? oversizedUnionClass() : classify(union);
  // A refused group of exactly these records stands for the same work; the union reports it once.
  for (const same of groupsHolding(joined.groups, union)) joined.superseded.add(same);
  const index = joined.groups.push(union) - 1;
  joined.classifications.push(classified);
  for (const member of members) joined.superseded.add(member);
  joined.members.set(index, members);
  if (!isOfferableClass(classified)) joined.overlapping.add(index);
}

// The indices of the groups holding exactly these records, in any order.
function groupsHolding(groups, records) {
  const keys = new Set(recordKeys(records));
  return groups.map((_group, index) => index)
    .filter((index) => groups[index].length === keys.size && recordKeys(groups[index]).every((key) => keys.has(key)));
}

// Each record once, in the order the groups first hold it.
function recordsOfGroups(groups) {
  const seen = new Set();
  const records = [];
  for (const group of groups) {
    for (const item of group) {
      const key = itemRefKey(itemRef(item));
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(item);
    }
  }
  return records;
}

const oversizedUnionClass = () => ({ kind: 'oversizedUnion', tier: EVIDENCE_TIERS.NONE, mergeable: false, members: [], typeChanges: [] });

/**
 * Duplicate groups across a whole library, bucketed first so the comparison stays affordable.
 *
 * Buckets, then scores within each, then de-duplicates the groups a record reached through more
 * than one bucket. A bucket over `maxBucketSize` is skipped entirely rather than compared
 * pairwise.
 *
 * @param {object[]} [items]
 * @param {object} [options] maxBucketSize, threshold, weights
 * @returns {object[][]} groups of the original items
 */
function findDuplicateCandidateGroups(items = [], options = {}) {
  return runSteps(scoreDuplicateBuckets(runSteps(bucketDuplicateCandidates(items)), options));
}

/**
 * Score each bucket pairwise and keep each group once, one bucket per step.
 *
 * A bucket is the unit: splitting one would change which pairs are compared. Its size is what the
 * step reports, and `maxBucketSize` bounds it.
 *
 * @param {Map<string, object[]>} buckets from `bucketDuplicateCandidates`
 * @param {object} [options] maxBucketSize, threshold, weights
 * @yields {number} the number of records in the bucket just scored
 * @returns {object[][]} groups of the original items
 */
function* scoreDuplicateBuckets(buckets, { maxBucketSize = DEFAULT_MAX_DUPLICATE_BUCKET_SIZE, threshold, weights } = {}) {
  const seenGroups = new Set();
  const out = [];
  for (const [bucketKey, bucket] of buckets) {
    // Not a bucket at all: a value this many records carry identifies none of them, and comparing
    // them pairwise can only produce a group that says they are one work. Reported by
    // `addDuplicateIssues` rather than dropped, so the finding survives the guard.
    if (identityBucketField(bucketKey) && bucket.length > MAX_DUPLICATE_SET_SIZE) continue;
    if (bucket.length < 2 || bucket.length > maxBucketSize) continue;
    const groups = groupDuplicates(bucket.map((entry) => comparableFromItem(entry)), { threshold, weights });
    for (const group of groups) {
      const keySet = new Set(group.map((entry) => itemRefKey(itemRef(entry))));
      const signature = [...keySet].sort().join('|');
      if (seenGroups.has(signature)) continue;
      seenGroups.add(signature);
      out.push(bucket.filter((item) => keySet.has(itemRefKey(itemRef(item)))));
    }
    yield bucket.length;
  }
  return out;
}

/**
 * The buckets with every impossible identifier taken off the records that carry it.
 *
 * An identifier carried by more records than a duplicate set can hold identifies none of them, and
 * the scan already says so ("Records sharing an impossible identifier"). It was then still read as
 * evidence everywhere after that: scored, ranked and carried. Measured 2026-11-30 on a collection
 * holding every record Zotero flags as a duplicate, a DOI stamped onto 113 unrelated records made
 * each stamped record the one a merge KEPT, its clean twin going to the Trash, because any DOI
 * outranked none. So each such record is compared, classified and merged as a copy without the
 * value, and marked, so the kept-record order (core/duplicates.js, `trusted`) puts it last.
 *
 * @param {Map<string, object[]>} buckets from `bucketDuplicateCandidates`
 * @param {object[]} overFrequent from `overFrequentInBuckets`
 * @returns {Map<string, object[]>} the same buckets, the carriers replaced by masked copies
 */
function withoutImpossibleIdentifiers(buckets, overFrequent) {
  const fieldsByRecord = new Map();
  for (const { field, items } of overFrequent) {
    for (const item of items) {
      const key = itemRefKey(itemRef(item));
      if (!fieldsByRecord.has(key)) fieldsByRecord.set(key, new Set());
      fieldsByRecord.get(key).add(field);
    }
  }
  if (!fieldsByRecord.size) return buckets;
  const copies = new Map();
  const maskedOf = (item) => {
    const key = itemRefKey(itemRef(item));
    if (!fieldsByRecord.has(key)) return item;
    if (!copies.has(key)) copies.set(key, withFieldsBlanked(item, fieldsByRecord.get(key)));
    return copies.get(key);
  };
  return new Map([...buckets].map(([bucketKey, members]) => [bucketKey, members.map(maskedOf)]));
}

// A shallow copy reading '' for each named field, by property and by getField alike, and naming
// what it dropped. The original is untouched: the copy exists only for this scan's judgement.
function withFieldsBlanked(item, fields) {
  const blanked = { ...item, impossibleIdentifiers: [...fields] };
  for (const name of fields) blanked[name] = '';
  if (typeof item.getField === 'function') {
    blanked.getField = (name, ...rest) => (fields.has(name) ? '' : item.getField(name, ...rest));
  }
  return blanked;
}

async function addDuplicateIssues(items, issues, actions, options = {}) {
  // Built once, yielding, and read by both passes below. Each pass used to build it for itself
  // without yielding, and that was the scan's one multi-second stall.
  const buckets = await runStepsYielding(bucketDuplicateCandidates(items), options, 'duplicate-buckets');

  // The keys that are not keys, reported in their own right. Without this the guard above would
  // make the symptom invisible rather than understood, which is an earlier mistake: a group the scan
  // stops forming and never mentions is a finding the user cannot act on.
  const overFrequent = overFrequentInBuckets(buckets);
  pushImpossibleIdentifierReports(overFrequent, issues, actions);

  const duplicateGroups = await runStepsYielding(scoreDuplicateBuckets(withoutImpossibleIdentifiers(buckets, overFrequent), {
    maxBucketSize: options.maxDuplicateBucketSize,
    threshold: options.duplicateThreshold,
    weights: options.duplicateWeights
  }), options, 'duplicate-scoring');
  // Classified up front rather than inside the loop, because the collapse below has to know every
  // group's verdict before it can tell a redundant offer from the only one covering a record.
  const classifications = [];
  for (let i = 0; i < duplicateGroups.length; i += 1) {
    await maybeYield(i, options, 'duplicate-classes');
    classifications.push(classifyDuplicateGroup(duplicateGroups[i]));
  }
  const offered = offeredGroups(duplicateGroups, classifications);
  const { groups, classes, alreadyOffered, crossType } = offered;
  const offerEntries = await mergeOfferEntries(groups, offered.needsEntries, options);
  const registry = await registryForOffers([...offerEntries.values()], options);
  const offerAt = (index) => ({
    groupItems: groups[index], entries: offerEntries.get(index), refs: groups[index].map(itemRef), actionID: `duplicates-${index + 1}`,
    registry, keptRecord: options.keptRecord, classified: classes[index], stageTitles: options.attachmentStageTitles
  });

  for (let i = 0; i < groups.length; i += 1) {
    await maybeYield(i, options, 'duplicates');
    const groupItems = groups[i];
    const refs = groupItems.map(itemRef);
    const actionID = `duplicates-${i + 1}`;

    // Ask the same question the standalone command asks before it offers a merge. Without
    // this the scan built a merge for every group it formed, and the two commands answered
    // opposite ways about one library: 5,746 of 6,999 offers were over groups this classifier
    // refuses, the largest holding 124 records with 121 distinct titles, joined by one database's
    // boilerplate abstract. That offer read "keep one, trash 123" and a single tick applied it.
    //
    // A refused group is still reported. The finding is real -- those records do share a value
    // that should not be shared -- and a silent drop would take the warning away with the merge.
    const classified = classes[i];
    // A larger offer already carries every record in this one, so this one can only be the
    // offer that fails. No report either: the records are not going unmentioned, they are in the
    // offer that supersedes this one -- or, for a group joined into a union, in the union's offer or
    // report.
    if (alreadyOffered.has(i)) continue;
    const kind = offerKindOf(i, classes, crossType);
    if (offered.members.has(i)) pushJoinedOffer(i, kind, { groups, classes, members: offered.members, offerAt }, issues, actions);
    if (offered.members.has(i) && kind) continue;
    if (!kind) {
      pushRefusedGroupReport({ refs, actionID, classified, isOverlapping: offered.isOverlapping(i) }, issues, actions);
      continue;
    }
    pushMergeOffer(offerAt(i), issues, actions, kind);
  }
}

// The kind of merge offer a group is made as, or null for a group that is only reported.
function offerKindOf(index, classes, crossType) {
  if (crossType.offered.has(index)) return MERGE_OFFER_KINDS.merges;
  return classes[index].mergeable ? MERGE_OFFER_KINDS.duplicates : null;
}

// A union's own group, offered alone, is made as its own class says: crossTypeOfferIndices never saw
// it, because the union replaced it.
function partKindOf(classified) {
  if (classified.mergeable) return MERGE_OFFER_KINDS.duplicates;
  return classified.kind === 'preprintAndPublished' ? MERGE_OFFER_KINDS.merges : null;
}

const recordKeys = (group) => group.map((item) => itemRefKey(itemRef(item)));

// A joined group: the union, or its safe parts first with the union reported (safePartsFirst). A
// refused union (no kind) offers only its safe parts; the caller reports the union by its class.
function pushJoinedOffer(index, kind, { groups, classes, members, offerAt }, issues, actions) {
  const union = kind ? { ...buildMergeOffer(offerAt(index), kind), keys: recordKeys(groups[index]) } : null;
  const parts = members.get(index)
    .filter((member) => partKindOf(classes[member]))
    .map((member) => ({ ...buildMergeOffer(offerAt(member), partKindOf(classes[member])), keys: recordKeys(groups[member]) }));
  const chosen = safePartsFirst(union, parts);
  for (const { action, issue } of chosen.offers) {
    actions.push(action);
    issues.push(issue);
  }
  if (chosen.report) pushSafePartFirstReport(offerAt(index), issues, actions);
}

// A union reported while its safe part is offered: it writes nothing, and says why.
function pushSafePartFirstReport({ refs, actionID, classified }, issues, actions) {
  const report = { kind: 'reportOnly', itemRefs: refs, reason: 'part of this group is offered as a safe merge first' };
  const evidence = { refs: refs.map(itemRefKey), duplicateClass: classified.kind, evidenceTier: classified.tier };
  actions.push(makeAction(actionID, 'duplicates', 'review', 'Duplicate records needing review', refs, [report]));
  issues.push(makeIssue(`issue-${actionID}`, 'duplicates', 'warning', refs, 'Duplicate records', `Duplicate group with ${refs.length} records. ${SAFE_PART_FIRST_REASON}`, evidence, [actionID]));
}

// Which groups the scan offers as merges: a group inside a larger offer is dropped, groups sharing a
// record are joined (joinOverlappingOffers), and what is left is told apart into Duplicates and
// Merges offers. The unions follow the scan's own groups, so `groups` and `classes` are longer than
// what was passed in whenever two offers shared a record.
function offeredGroups(duplicateGroups, classifications) {
  const contained = mergeOffersInsideAnother(duplicateGroups, classifications.map((c) => c.mergeable));
  const joined = joinOverlappingOffers(duplicateGroups, classifications, contained);
  const alreadyOffered = new Set([...contained, ...joined.superseded]);
  const crossType = crossTypeOfferIndices(joined.groups, joined.classifications, alreadyOffered);
  const isOffered = (index) => isOfferedGroup(index, joined.classifications, alreadyOffered, crossType);
  // Every union's own groups need their merge entries too, a refused union's included:
  // safePartsFirst may offer one of them in its place.
  const partOfUnion = new Set([...joined.members.values()].flat());
  return {
    groups: joined.groups,
    classes: joined.classifications,
    alreadyOffered,
    crossType,
    members: joined.members,
    needsEntries: (index) => isOffered(index) || partOfUnion.has(index),
    isOverlapping: (index) => crossType.overlapping.has(index) || joined.overlapping.has(index)
  };
}

// The identifiers carried by more records than one work can have, each reported in its own right.
function pushImpossibleIdentifierReports(overFrequent, issues, actions) {
  for (let i = 0; i < overFrequent.length; i += 1) {
    const { field, value, count, items: members } = overFrequent[i];
    const refs = members.map(itemRef);
    const actionID = `duplicates-key-${i + 1}`;
    const named = value ? `the ${field} ${value}` : `one ${field}`;
    const detail = `${count} records carry ${named}; one of them is right.`;
    actions.push(makeAction(actionID, 'duplicates', 'review', 'Records sharing an impossible identifier', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: detail }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'duplicates', 'warning', refs, 'Impossible shared identifier', detail, { refs: refs.map(itemRefKey), field, value, count }, [actionID]));
  }
}

// A group the classifier refuses, reported in words from the table Reconcile Duplicates reads too.
// The kind is a machine name and stays in the evidence; printed here it read
// "preprintAndPublished; not offered as a merge".
function pushRefusedGroupReport({ refs, actionID, classified, isOverlapping }, issues, actions) {
  const wording = duplicateClassWording(classified.kind);
  const report = { kind: 'reportOnly', itemRefs: refs, reason: `${wording.title.toLowerCase()}; not offered as a merge` };
  const evidence = { refs: refs.map(itemRefKey), duplicateClass: classified.kind, evidenceTier: classified.tier };
  const overlap = isOverlapping ? ` ${OVERLAPPING_OFFER_REASON}` : '';
  const detail = `Duplicate group with ${refs.length} records. ${wording.why}${overlap}`;
  actions.push(makeAction(actionID, 'duplicates', 'review', refusedGroupLabel(classified.kind), refs, [report]));
  issues.push(makeIssue(`issue-${actionID}`, 'duplicates', 'warning', refs, 'Duplicate records', detail, evidence, [actionID]));
}

// One merge offer: the corrections the registrar's record makes, then the merge, then any PDF
// merge (decided 2026-11-30: correction first, then the merge).
function pushMergeOffer(offer, issues, actions, kind) {
  const { action, issue } = buildMergeOffer(offer, kind);
  actions.push(action);
  issues.push(issue);
}

// The action and issue of one merge offer, built without pushing, so a union and its parts can be
// compared before either is offered (safePartsFirst).
function buildMergeOffer({ groupItems, entries, refs, actionID, registry, keptRecord, classified, stageTitles }, kind) {
  const pdfChange = duplicatePdfChange(groupItems);
  const built = buildMergePlan(entries, { registry, keptRecord, versionOfRecordFirst: kind.versionOfRecordFirst });
  const plan = withPdfRetitles(built, kind.versionOfRecordFirst ? preprintPdfRetitles(groupItems, built.survivor.key, pdfChange, stageTitles) : []);
  const changes = [...mergeCorrectionChanges(plan), { kind: 'mergeDuplicateItems', survivor: plan.survivor, mergeFrom: plan.mergeFrom, updates: plan.updates, plan }];
  if (pdfChange) changes.push(pdfChange);
  const { risk, reason } = kind.risk(entries, plan, registry, { pdfChange });
  const detail = [kind.why, `Duplicate group with ${refs.length} records.`, describeMergeOffer(entries, plan), describeVerification(plan.verification, plan.corrections), reason];
  // The class and tier as Reconcile Duplicates records them, so a preview can explain itself.
  const evidence = { refs: refs.map(itemRefKey), duplicateClass: classified.kind, evidenceTier: classified.tier };
  return {
    action: makeAction(actionID, kind.category, risk, kind.label, refs, changes),
    issue: makeIssue(`issue-${actionID}`, kind.category, 'warning', refs, kind.title, detail.filter(Boolean).join(' '), evidence, [actionID])
  };
}

/**
 * Which of a joined group's offers to make: the union, or its safe parts first.
 *
 * Joining can cost a safe merge: two copies a registrar confirms are safe on their own, but beside a
 * version with no DOI their union can only be reviewed -- measured over a 5,891-record collection,
 * 11 safe offers became parts of review offers. So a union left for review gives way to its safe
 * parts, each offered as it is, and is itself only reported until that merge is applied and the
 * library is scanned again; two safe parts that share a record cannot both apply, so the first wins.
 * A safe union, or one with no safe part, is offered whole. A union the classifier refuses (`null`)
 * still gives way to its safe parts: joining exists only so that no record is in two offers, and a
 * safe part alone is in one; the union itself is then reported by its own class, as any refused
 * group is.
 *
 * @param {{action: object, keys: string[]}|null} union the union's built offer and its record keys,
 *   or null when the classifier refuses the union
 * @param {{action: object, keys: string[]}[]} [parts] the offers of the groups it joined, in order
 * @returns {{offers: object[], report: object|null}} what to offer, and the union to report, if any
 */
function safePartsFirst(union, parts = []) {
  if (union?.action.risk === 'safe') return { offers: [union], report: null };
  const safe = disjointSafeParts(parts);
  if (!union) return { offers: safe, report: null };
  return safe.length ? { offers: safe, report: union } : { offers: [union], report: null };
}

// The safe parts, in order, leaving out any that shares a record with one already taken.
function disjointSafeParts(parts) {
  const taken = new Set();
  const safe = [];
  for (const part of parts) {
    if (part.action.risk !== 'safe' || part.keys.some((key) => taken.has(key))) continue;
    for (const key of part.keys) taken.add(key);
    safe.push(part);
  }
  return safe;
}

const withPdfRetitles = (plan, retitle) => (retitle.length ? { ...plan, carry: { ...plan.carry, retitle } } : plan);

// An attachment's title as a snapshot or a live item holds it.
const attachmentTitleOf = (attachment) => `${attachment.fields?.title ?? getField(attachment, 'title') ?? attachment.title ?? ''}`.trim();

/**
 * The preprint's PDFs a Merges merge moves beside the published record's own, retitled to the host's
 * "Submitted Version" where their title is generic, so the two read apart in the item pane.
 *
 * Zotero titles a record's only PDF "PDF" and a further one by its filename (item.js:4427-4462,
 * 10.0.6); its downloaded copies are "Full Text" or by version (attachments.js:1935-1951). The host
 * supplies those strings, localised; without them nothing is retitled. A PDF the merge collapses as
 * a copy of another is not moved, and a kept record with no PDF of its own has nothing to confuse.
 *
 * @param {object[]} groupItems the group's snapshots, with their attachments
 * @param {string} keptKey the kept record's key, as the merge plan chose it
 * @param {object|null} pdfChange duplicatePdfChange's result
 * @param {{generic: string[], submitted: string}} [titles] the host's strings
 * @returns {{key: string, libraryID: number|null, title: string}[]}
 */
function preprintPdfRetitles(groupItems, keptKey, pdfChange, titles) {
  if (!titles?.submitted || !(titles.generic || []).length) return [];
  const kept = groupItems.find((item) => item.key === keptKey);
  if (!(kept?.attachments || []).some(isPdf)) return [];
  const generic = new Set(titles.generic.map((title) => `${title}`.trim()));
  const collapsed = new Set((pdfChange?.trash || []).map((ref) => ref.key));
  const retitled = (attachment) => isPdf(attachment) && !collapsed.has(attachment.key) && generic.has(attachmentTitleOf(attachment));
  return groupItems
    .filter((item) => item !== kept && item.itemType === 'preprint')
    .flatMap((item) => (item.attachments || []).filter(retitled).map((attachment) => ({ key: attachment.key, libraryID: attachment.libraryID ?? item.libraryID ?? null, title: titles.submitted })));
}

const isOfferedGroup = (index, classifications, alreadyOffered, crossType) => crossType.offered.has(index) || (classifications[index].mergeable && !alreadyOffered.has(index));

/**
 * The preprint-beside-published groups offered as Merges: each one that shares no record with any
 * other offer. Groups overlap (mergeOffersInsideAnother), and two offers over one record fail on
 * apply ("duplicate is already deleted"); measured 2026-12-01, 16 preprint groups shared a record
 * with a Duplicates offer and 27 pairs of preprint groups shared one. Those stay reported.
 *
 * @param {object[][]} groups the scan's duplicate groups
 * @param {object[]} classifications classifyDuplicateGroup's verdict for each, by index
 * @param {Set<number>} alreadyOffered the offers another offer carries (mergeOffersInsideAnother)
 * @returns {{offered: Set<number>, overlapping: Set<number>}}
 */
function crossTypeOfferIndices(groups, classifications, alreadyOffered) {
  const keys = groups.map((group) => group.map((item) => itemRefKey(itemRef(item))));
  const candidate = (index) => classifications[index].kind === 'preprintAndPublished' && !alreadyOffered.has(index);
  const holders = new Map();
  keys.forEach((groupKeys, index) => {
    if (!candidate(index) && !(classifications[index].mergeable && !alreadyOffered.has(index))) return;
    for (const key of groupKeys) holders.set(key, (holders.get(key) || 0) + 1);
  });
  const offered = new Set();
  const overlapping = new Set();
  keys.forEach((groupKeys, index) => {
    if (candidate(index)) (groupKeys.some((key) => holders.get(key) > 1) ? overlapping : offered).add(index);
  });
  return { offered, overlapping };
}

// The merge entries of each group the scan will offer as a merge, by group index: built once, for
// the registry lookup and for the plan. It reads every offered record, so it yields by records read,
// as every other per-record pass does (tests/scan-yields.test.js bounds the stretch between yields).
async function mergeOfferEntries(groups, isOffered, options = {}) {
  const entries = new Map();
  let read = 0;
  for (let index = 0; index < groups.length; index += 1) {
    if (!isOffered(index)) continue;
    const groupEntries = [];
    for (const item of groups[index]) {
      await maybeYield(read, options, 'duplicate-classes');
      read += 1;
      groupEntries.push(mergeGroupEntry(item));
    }
    entries.set(index, groupEntries);
  }
  return entries;
}

/**
 * The registrars' records for the merge offers' DOIs, asked once for the whole run.
 *
 * Only the groups offered as merges are asked about: a refused group writes nothing, so there is
 * nothing to correct on it. Core does not fetch; the caller passes the resolver (bootstrap's
 * lookupRegistryRecords), and without one nothing is checked. The scan and Reconcile Duplicates
 * both ask through here.
 *
 * @param {object[][]} groupEntries the merge entries of each offered group
 * @param {object} options resolveRegistryRecords(dois), and onYield for the progress window
 * @returns {Promise<{records: Map, unchecked: Set}|null>} null when there is no resolver
 */
async function registryForOffers(groupEntries, options = {}) {
  if (typeof options.resolveRegistryRecords !== 'function') return null;
  const dois = new Set(groupEntries.flat().map((entry) => registryDoiOf(entry)).filter(Boolean));
  if (!dois.size) return { records: new Map(), unchecked: new Set() };
  // Said to the progress window before the wait, which is the network's, not the scan's.
  if (options.onYield) await options.onYield(0, 'duplicate-registry');
  return options.resolveRegistryRecords([...dois]);
}

// The preview's rule for a refused group. A rule is a category plus a label, and each rule keeps up
// to the per-rule cap of rows, so a class that shares the generic label shares its cap: on a
// 185,189-record library "Duplicate records needing review" held 5,698 groups, 5,000 shown, and a
// group refused because a record's own link names another work would have been one of the 698 the
// cap held back. It is the one refused class whose members may carry another paper's DOI, so it
// keeps a rule of its own.
const REFUSED_GROUP_LABELS = Object.freeze({
  conflictingEvidence: 'Duplicate records whose own links disagree'
});

function refusedGroupLabel(kind) {
  return Object.hasOwn(REFUSED_GROUP_LABELS, kind) ? REFUSED_GROUP_LABELS[kind] : 'Duplicate records needing review';
}

/**
 * An attachment as a plan ref, borrowing its parent's library when it has none.
 *
 * @param {object} [attachment]
 * @param {number|null} [fallbackLibraryID]
 * @returns {{key: string, libraryID: number|null}}
 */
function attachmentRef(attachment = {}, fallbackLibraryID = null) {
  return { key: attachment.key, libraryID: attachment.libraryID ?? fallbackLibraryID };
}

/**
 * Is this attachment a PDF?
 *
 * Three spellings of the content type are accepted because a live item, a snapshot and an
 * attachment row each name it differently.
 *
 * @param {object} [attachment]
 * @returns {boolean}
 */
function isPdf(attachment = {}) {
  return (attachment.contentType || attachment.attachmentContentType || getField(attachment, 'contentType')) === 'application/pdf';
}

function attachmentText(attachment = {}) {
  return attachment.text || attachment.attachmentText || '';
}

/**
 * An attachment's text signals: the ones hydration computed, or derived here from raw text.
 *
 * A snapshot from bootstrap.js carries `textSignals` and no text, because holding the text of
 * every PDF in a library at once cost 25.25 GiB (see core/duplicates.js attachmentTextSignals).
 * A fixture or a caller that supplies raw text still works -- the signals are derived from it --
 * so this module stays a pure function of the shape it is given.
 *
 * @param {object} [attachment]
 * @returns {{normalizedLength: number, textFingerprint: string}}
 */
function attachmentTextSignalsOf(attachment = {}) {
  const signals = attachment.textSignals;
  if (signals && typeof signals === 'object') {
    return {
      normalizedLength: Number(signals.normalizedLength) || 0,
      textFingerprint: typeof signals.textFingerprint === 'string' ? signals.textFingerprint : ''
    };
  }
  return attachmentTextSignals(attachmentText(attachment));
}

/**
 * What identifies this PDF: its extracted text, or its stored hash.
 *
 * Text first, falling back to the content hash below the length floor -- two scans of one paper
 * differ byte for byte while their text does not. Returns "" for anything that is not a PDF, so
 * a caller cannot compare a PDF against a snapshot of a web page.
 *
 * @param {object} [attachment]
 * @returns {string} a fingerprint, or "" when there is none
 */
function attachmentFingerprint(attachment = {}) {
  if (!isPdf(attachment)) return '';
  return attachmentTextSignalsOf(attachment).textFingerprint
    || rawHashFingerprint(attachment.md5 || attachment.contentHash || attachment.attachmentHash || '');
}

// A snapshot's `size` is undefined when the host could not measure the file (bootstrap's
// safeAttachmentFileSize), and that orders as 0 here: a copy whose file was measured is kept over
// one whose file was missing or unreadable.
function attachmentSize(attachment = {}) {
  const parsed = Number(attachment.size ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Which PDF of a duplicate group to keep, and which to trash, when they are the same file.
 *
 * Returns null when the attachments are not provably the same file, because trashing a PDF is
 * not reversible through the plugin and "probably identical" is not a reason to.
 *
 * @param {object[]} items the group
 * @returns {object|null} a mergeAttachmentMetadata change, or null
 */
function duplicatePdfChange(items) {
  const pdfs = [];
  for (const item of items) {
    for (const attachment of item.attachments || []) {
      if (isPdf(attachment)) pdfs.push({ parent: item, attachment });
    }
  }
  const groups = new Map();
  for (const entry of pdfs) {
    const fp = attachmentFingerprint(entry.attachment);
    if (!fp) continue;
    if (!groups.has(fp)) groups.set(fp, []);
    groups.get(fp).push(entry);
  }
  const duplicateGroup = [...groups.values()].find((group) => group.length > 1);
  if (!duplicateGroup) return null;
  const keep = preferredAttachmentKeep(duplicateGroup, (entry) => entry.attachment);
  return {
    kind: 'mergeAttachmentMetadata',
    keep: attachmentRef(keep.attachment, keep.parent.libraryID ?? null),
    trash: duplicateGroup
      .filter((entry) => entry !== keep)
      .map((entry) => attachmentRef(entry.attachment, entry.parent.libraryID ?? null))
  };
}

async function addAttachmentIssues(items, issues, actions, options = {}) {
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options, 'attachments');
    addItemAttachmentIssues(items[itemIndex], issues, actions);
  }
}

function addItemAttachmentIssues(item, issues, actions) {
  addStandalonePdfIssue(item, issues, actions);
  const attachments = item.attachments || [];
  const pdfs = attachments.filter(isPdf);
  addNoPdfIssue(item, attachments, pdfs, issues, actions);
  const groups = new Map();
  for (const attachment of pdfs) addPdfFileIssues(item, attachment, groups, issues, actions);
  for (const group of groups.values()) {
    if (group.length >= 2) addDuplicatePdfIssue(item, group, issues, actions);
  }
  addMultiplePdfsIssue(item, pdfs, groups, issues, actions);
}

function addStandalonePdfIssue(item, issues, actions) {
  if (!(isAttachmentLike(item) && isPdf(item) && isParentless(item))) return;
  const ref = itemRef(item);
  pushFinding({ ref, issues, actions }, {
    actionID: `attachments-standalone-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report standalone PDF',
    changes: [reportOnlyChange(ref, 'standalone PDF attachment')],
    severity: 'info', title: 'Standalone PDF', detail: 'The PDF is not attached to a regular parent item.', evidence: { parentItemID: item.parentItemID, supplementary: isSupplementaryAttachment(item) }
  });
}

function addNoPdfIssue(item, attachments, pdfs, issues, actions) {
  if (!isRegularItemSnapshot(item) || pdfs.length) return;
  const ref = itemRef(item);
    // An item holding only a dataset or a video is not the same as one holding nothing, and the
    // content-type filter above never sees those files. This is where the extension signal earns
    // its place: the report stands either way, but it says what is actually attached.
  const supplementaryFiles = attachments.filter((attachment) => !isPdf(attachment) && isSupplementaryAttachment(attachment)).length;
  pushFinding({ ref, issues, actions }, {
    actionID: `attachments-no-pdf-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report item without PDF',
    changes: [reportOnlyChange(ref, 'item has no PDF attachment')],
    severity: 'info', title: 'No PDF attachment', detail: 'The item has no PDF attachment.', evidence: { supplementaryFiles }
  });
}

// One PDF's own findings, and its place among the item's content fingerprints.
function addPdfFileIssues(item, attachment, groups, issues, actions) {
  const ref = attachmentRef(attachment, item.libraryID ?? null);
  const target = { ref, issues, actions };
  if (attachment.fileExists === false) {
    pushFinding(target, {
      actionID: `attachments-missing-file-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report missing file',
      changes: [reportOnlyChange(ref, 'missing file for attachment')],
      severity: 'warning', title: 'Missing file', detail: 'The attachment file appears to be missing.', evidence: {}
    });
  }
    // One normalization for both rules. Before, each PDF's text was normalized up to four times
    // here -- twice in the short-text test, once in the missing-text test, once more inside
    // attachmentFingerprint -- over PDF texts that reached 5.3 million characters.
  addFullTextIssues(target, attachmentTextSignalsOf(attachment).normalizedLength);
  const fp = attachmentFingerprint(attachment);
  if (!fp) return;
  if (!groups.has(fp)) groups.set(fp, []);
  groups.get(fp).push(attachment);
}

function addFullTextIssues(target, indexedTextLength) {
  const { ref } = target;
  if (indexedTextLength > 0 && indexedTextLength < PDF_TEXT_FINGERPRINT_MIN_LENGTH) {
    pushFinding(target, {
      actionID: `attachments-short-text-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report short full-text index',
      changes: [reportOnlyChange(ref, 'short indexed full-text for PDF')],
      severity: 'info', title: 'Short full-text index', detail: 'The PDF full-text index is missing or too short for safe content comparison.', evidence: {}
    });
  }
  if (indexedTextLength === 0) {
    pushFinding(target, {
      actionID: `attachments-missing-text-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report missing full-text index',
      changes: [reportOnlyChange(ref, 'missing indexed full-text for PDF')],
      severity: 'info', title: 'Missing full-text index', detail: 'The PDF has no indexed full text for content comparison.', evidence: {}
    });
  }
}

function addDuplicatePdfIssue(item, group, issues, actions) {
  const keep = preferredAttachmentKeep(group);
  const refs = group.map((attachment) => attachmentRef(attachment, item.libraryID ?? null));
  const actionID = `attachments-duplicate-pdf-${itemRefKey(itemRef(item))}-${attachmentRef(keep, item.libraryID ?? null).key}`;
  actions.push(makeAction(actionID, 'attachments', 'review', 'Merge duplicate PDF attachments', refs, [
    {
      kind: 'mergeAttachmentMetadata',
      keep: attachmentRef(keep, item.libraryID ?? null),
      trash: group.filter((attachment) => attachment !== keep).map((attachment) => attachmentRef(attachment, item.libraryID ?? null))
    }
  ]));
  issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'warning', refs, 'Duplicate PDF attachments', 'Multiple PDFs have the same normalized content fingerprint.', { kept: keep.key }, [actionID]));
}

  // Counted on the PDFs that are NOT supplements: an article beside its supplement is the
  // expected shape of a filed paper, not a finding, and reporting it is noise on a clean library.
  // The supplementary count travels in the evidence so a suppressed report is still explicable.
function addMultiplePdfsIssue(item, pdfs, groups, issues, actions) {
  const supplementaryPdfs = pdfs.filter(isSupplementaryAttachment).length;
  if (pdfs.length - supplementaryPdfs <= 1 || [...groups.values()].some((group) => group.length > 1)) return;
  const ref = itemRef(item);
  pushFinding({ ref, issues, actions }, {
    actionID: `attachments-multiple-pdfs-${itemRefKey(ref)}`, category: 'attachments', risk: 'safe', label: 'Report multiple PDFs',
    changes: [reportOnlyChange(ref, 'multiple nonduplicate PDFs')],
    severity: 'info', title: 'Multiple PDFs', detail: 'The item has multiple PDFs that do not appear to be duplicates.', evidence: { count: pdfs.length, supplementary: supplementaryPdfs }
  });
}

async function addTagIssues(items, issues, actions, options = {}) {
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options, 'tags');
    addItemTagIssues(items[itemIndex], issues, actions);
  }
}

function addItemTagIssues(item, issues, actions) {
  const ref = itemRef(item);
  const target = { ref, refKey: itemRefKey(ref), issues, actions };
  const tags = getTagEntries(item);
  const normalizedTags = tags.map(normalizeTag).filter(Boolean);
  addEmptyTagIssues(target, tags);
  const { byLower, byNear } = addTagFormIssues(target, normalizedTags);
  addTagCaseVariantIssues(target, byLower);
  addNearDuplicateTagIssues(target, byNear, byLower);
  addAutomaticTagIssues(target, tags);
}

function addToSetGroup(groups, key, value) {
  if (!groups.has(key)) groups.set(key, new Set());
  groups.get(key).add(value);
}

function addEmptyTagIssues(target, tags) {
  const { ref, refKey } = target;
  for (const tag of tags) {
    const rawTag = normalizeTag(tag);
    if (rawTag.trim() !== '') continue;
    pushFinding(target, {
      actionID: `tags-empty-${refKey}`, category: 'tags', risk: 'safe', label: 'Remove empty tag',
      changes: [{ kind: 'removeTags', itemRef: ref, tags: [rawTag] }],
      severity: 'info', title: 'Empty tag', detail: 'The item has an empty tag.', evidence: {}
    });
  }
}

// Each tag's own findings, in tag order, and the groups the variant rules read.
function addTagFormIssues(target, normalizedTags) {
  const byLower = new Map();
  const byNear = new Map();
  for (const tag of normalizedTags) {
    const trimmed = tag.trim();
    if (trimmed !== tag) addTagWhitespaceIssue(target, tag, trimmed);
    addToSetGroup(byLower, trimmed.toLowerCase(), trimmed);
    const near = nearTagKey(trimmed);
    if (near) addToSetGroup(byNear, near, trimmed);
    if (/^https?:\/\//i.test(trimmed) || validDoi(normalizeDoi(trimmed))) addUrlOrDoiTagIssue(target, trimmed);
  }
  return { byLower, byNear };
}

function addTagWhitespaceIssue(target, tag, trimmed) {
  const { ref, refKey } = target;
  pushFinding(target, {
    actionID: `tags-whitespace-${refKey}-${hashText(tag)}`, category: 'tags', risk: 'safe', label: 'Normalize tag whitespace',
    changes: [
      { kind: 'removeTags', itemRef: ref, tags: [tag] },
      { kind: 'addTags', itemRef: ref, tags: [trimmed] }
    ],
    severity: 'info', title: 'Tag whitespace', detail: 'A tag has surrounding whitespace.', evidence: { tag }
  });
}

function addUrlOrDoiTagIssue(target, trimmed) {
  const { ref, refKey } = target;
  pushFinding(target, {
    actionID: `tags-url-doi-${refKey}-${hashText(trimmed)}`, category: 'tags', risk: 'safe', label: 'Report URL or DOI tag',
    changes: [reportOnlyChange(ref, `URL/DOI-like tag: ${trimmed}`)],
    severity: 'info', title: 'URL or DOI tag', detail: 'A tag looks like a URL or DOI.', evidence: { tag: trimmed }
  });
}

function addTagCaseVariantIssues(target, byLower) {
  const { ref, refKey } = target;
  for (const [lower, variants] of byLower) {
    if (variants.size < 2) continue;
    const [keep, ...remove] = [...variants].sort();
    pushFinding(target, {
      actionID: `tags-case-${refKey}-${hashText(lower)}`, category: 'tags', risk: 'safe', label: 'Merge tag case variants',
      changes: [
        { kind: 'removeTags', itemRef: ref, tags: remove },
        { kind: 'addTags', itemRef: ref, tags: [keep] }
      ],
      severity: 'info', title: 'Tag case variants', detail: 'Tags differ only by case or spacing.', evidence: { variants: [...variants] }
    });
  }
}

function addNearDuplicateTagIssues(target, byNear, byLower) {
  const { ref, refKey } = target;
  for (const [near, variants] of byNear) {
    if (variants.size < 2) continue;
    const lowerVariants = new Set([...variants].map((variant) => variant.toLowerCase()));
    if (lowerVariants.size < 2 && byLower.has([...lowerVariants][0])) continue;
    const [keep, ...remove] = [...variants].sort((a, b) => a.length - b.length || a.localeCompare(b));
    pushFinding(target, {
      actionID: `tags-near-${refKey}-${hashText(near)}`, category: 'tags', risk: 'review', label: 'Review near-duplicate tag variants',
      changes: [
        { kind: 'removeTags', itemRef: ref, tags: remove },
        { kind: 'addTags', itemRef: ref, tags: [keep] }
      ],
      severity: 'info', title: 'Near-duplicate tag variants', detail: 'Tags normalize to the same words with different punctuation or spacing.', evidence: { variants: [...variants] }
    });
  }
}

function addAutomaticTagIssues(target, tags) {
  const { ref, refKey } = target;
  for (const tag of tags) {
    if (tagType(tag) !== 1) continue;
    const tagName = normalizeTag(tag);
    pushFinding(target, {
      actionID: `tags-automatic-${refKey}-${hashText(tagName)}`, category: 'tags', risk: 'safe', label: 'Report automatic tag',
      changes: [reportOnlyChange(ref, `automatic tag: ${tagName}`)],
      severity: 'info', title: 'Automatic tag', detail: 'The item has an automatic tag that may be noisy.', evidence: { tag: tagName }
    });
  }
}

async function addCitationKeyIssues(items, issues, actions, options = {}) {
  const keyGroups = new Map();
  const allocator = createCitationKeyAllocator();
  const regularItems = items.filter(isRegularItemSnapshot);
  for (let itemIndex = 0; itemIndex < regularItems.length; itemIndex += 1) {
    await maybeYield(itemIndex, options, 'citation-keys');
    const item = regularItems[itemIndex];
    const ref = itemRef(item);
    const keys = citationKeyOf(item);
    const { key: citationKey, source } = keys;
    reportConflictingCitationKeys(ref, keys, issues, actions);
    if (!citationKey) {
      const newKey = makeCitationKey(item, allocator);
      const actionID = `citation-missing-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'citationKeys', 'review', 'Add citation key', [ref], [
        citationKeyChange(ref, newKey, false)
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'info', [ref], 'Missing citation key', 'The item has no citation key, in its Citation Key field or in Extra.', {}, [actionID]));
      continue;
    }
    allocator.reserve(citationKey);
    const supersededLines = extraLinesWithCitationKey(getExtra(item), citationKey);
    if (!isWellFormedCitationKey(citationKey)) {
      const newKey = makeCitationKey(item, allocator);
      const actionID = `citation-malformed-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'citationKeys', 'review', 'Add replacement citation key', [ref], [
        citationKeyChange(ref, newKey, source === 'field'),
        ...citationKeyLineRemoval(ref, supersededLines)
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'warning', [ref], 'Malformed citation key', 'The citation key contains unsupported characters.', { citationKey, source }, [actionID]));
    } else if (source === 'field') {
      offerRedundantCitationKeyLineRemoval(ref, citationKey, supersededLines, issues, actions);
      offerMalformedCitationKeyLineRemoval(ref, citationKey, getExtra(item), issues, actions);
    }
    if (!keyGroups.has(citationKey)) keyGroups.set(citationKey, []);
    keyGroups.get(citationKey).push(ref);
  }
  for (const [citationKey, refs] of keyGroups) {
    if (refs.length < 2) continue;
    const actionID = `citation-duplicate-${citationKey}`;
    actions.push(makeAction(actionID, 'citationKeys', 'safe', 'Report duplicate citation key', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: `duplicate citation key: ${citationKey}` }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'warning', refs, 'Duplicate citation key', 'Multiple items have the same pinned citation key.', { citationKey }, [actionID]));
  }
}

async function addOrganizationIssues(items, issues, actions, options) {
  const reviewCollectionName = options.reviewCollectionName || DEFAULT_REVIEW_COLLECTION;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options, 'organization');
    addItemOrganizationIssues(items[itemIndex], reviewCollectionName, issues, actions);
  }
}

function addItemOrganizationIssues(item, reviewCollectionName, issues, actions) {
  const ref = itemRef(item);
  const target = { ref, issues, actions };
  if (isRegularItemSnapshot(item) && getCollections(item).length === 0) {
    pushFinding(target, {
      actionID: `organization-unfiled-${itemRefKey(ref)}`, category: 'organization', risk: 'safe', label: 'Add to review collection',
      changes: [{ kind: 'addToReviewCollection', itemRef: ref, collectionName: reviewCollectionName }],
      severity: 'info', title: 'Unfiled item', detail: 'The item is not in any collection.', evidence: { collectionName: reviewCollectionName }
    });
  }
  const lowerTags = getTags(item).map((tag) => tag.toLowerCase().trim());
  if (isRegularItemSnapshot(item) && getCollections(item).length === 0 && lowerTags.some((tag) => /^(import|imported|new import|inbox)$/.test(tag))) {
    pushFinding(target, {
      actionID: `organization-import-inbox-${itemRefKey(ref)}`, category: 'organization', risk: 'safe', label: 'Tag import inbox candidate for review',
      changes: [{ kind: 'addTags', itemRef: ref, tags: [reviewCollectionName] }],
      severity: 'info', title: 'Import inbox candidate', detail: 'The item is unfiled and has import/inbox tagging.', evidence: { reviewTag: reviewCollectionName }
    });
  }
  if (isAttachmentLike(item) && isParentless(item)) {
    pushFinding(target, {
      actionID: `organization-standalone-${itemRefKey(ref)}`, category: 'organization', risk: 'info', label: 'Report standalone attachment',
      changes: [reportOnlyChange(ref, 'standalone attachment')],
      severity: 'info', title: 'Standalone attachment', detail: 'The attachment is not attached to a parent item.', evidence: {}
    });
  }
}

/**
 * Scan a set of items and return the plan of everything worth repairing.
 *
 * The plugin's main entry point. Nothing here writes: the plan is what the preview renders and
 * what the user ticks, which is the product rule.
 *
 * @param {object} [options] items, scope, and options forwarded to the checks
 * @returns {Promise<object>} a repair plan
 */
async function createHealthScan({ items = [], scope = {}, options = {} } = {}) {
  const collector = makeCollector(options);
  const issueSink = { push: (issue) => collector.addIssue(issue) };
  const actionSink = { push: (action) => collector.addAction(action) };

  await addMetadataIssues(items, issueSink, actionSink, options);
  await addDuplicateIssues(items, issueSink, actionSink, options);
  await addAttachmentIssues(items, issueSink, actionSink, options);
  await addTagIssues(items, issueSink, actionSink, options);
  await addCitationKeyIssues(items, issueSink, actionSink, options);
  await addOrganizationIssues(items, issueSink, actionSink, options);
  const { actions, issues, truncated, byRule } = collector.finish();
  return createRepairPlan({
    id: options.id || `health-${Date.now()}`,
    scope: normalizeScope(scope, items),
    issues,
    actions,
    truncated,
    totalIssues: collector.stats.totalIssues,
    totalActions: collector.stats.totalActions,
    byRule,
    records: planRecordsFromItems(items, { issues, actions })
  });
}

const healthApi = {
  ALLOWED_ACTION_KINDS,
  createCitationKeyAllocator,
  isReportOnlyAction,
  isSupplementaryAttachment,
  preprintMarkerSource,
  hasPreprintMarker,
  venueFieldName,
  isRecordMap,
  itemLabel,
  recordName,
  ruleNameOf,
  mergeableFromItem,
  registryForOffers,
  mergeGroupEntry,
  planRecordsFromItems,
  createRepairPlan,
  validateRepairPlan,
  reportOnlyAction,
  pushReport,
  extraLinesWithCitationKey,
  extraWithoutLines,
  createHealthScan,
  findDuplicateCandidateGroups,
  overFrequentIdentityBuckets,
  mergeOffersInsideAnother,
  joinOverlappingOffers,
  safePartsFirst,
  crossTypeOfferIndices,
  maybeYield,
  itemCreators,
  normalizeDoi,
  expectsDoi,
  expectsIsbn,
  patentNumberFrom,
  missingPatentFields,
  firstIsbn,
  normalizeIsbn,
  cleanPageTitle,
  isCorrectionNotice,
  isSupplementaryRecord,
  isReferringRecord,
  referringRecordKind,
  isDuplicateMergeCandidate,
  arxivIdFromDoiUrl,
  parseCitationKey,
  citationKeyOf,
  attachmentFingerprint,
  comparableFromItem,
  duplicateBucketKeys,
  duplicatePdfChange,
  supplementaryParentDoi,
  doiTailParent,
  getField,
  isPdf,
  attachmentRef
};

if (typeof module !== 'undefined' && module.exports) module.exports = healthApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, healthApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
