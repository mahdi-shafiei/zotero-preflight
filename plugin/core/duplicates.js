((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./preprints') }
  : root.PaperReconcilerCore;
const { isBlank, normalizeComparisonText, hashText, isPreprintDoi, preprintSourceFromDoi,
  normalizePreprintDoi } = core;

const WEIGHTS = Object.freeze({ doi: 10, arxivId: 9, title: 6, year: 2, abstract: 10 });
// Ported from the maintainer's earlier DOI pipeline: "under 3 content words a title is not
// discriminating at all". Two unrelated items can both be titled "Preface" in the same
// year, which at a lowered threshold is enough to propose a merge. The pipeline's fuzzy
// overlap bands are deliberately not ported: scoring here is exact equality between two
// library items, so overlap matching would loosen it and manufacture false merges.
const MIN_DISCRIMINATING_TITLE_WORDS = 3;
// The same reasoning applied to the abstract weight, which carries as much weight as a DOI.
// Found by a guard test once markup stopped masking it: two items sharing a 32-character
// abstract and a title-year bucket scored 12 and merged. The 80 is this repository's existing
// recorded belief about when an abstract is a reliable identity signal -- it gated the
// `abstract:` bucket key in core/health.js and now gates the weight too, so one number carries
// the belief instead of the bucket key enforcing it and the score ignoring it.
const MIN_DISCRIMINATING_ABSTRACT_LENGTH = 80;
// Floors for scripts written without spaces between words, derived from a corpus of 4,800
// OpenAlex records; see isDiscriminatingTitle and isDiscriminatingAbstract for the derivations.
const CONTINUA_MIN_TITLE_LENGTH = 6;
const CONTINUA_MIN_ABSTRACT_LENGTH = 12;
const DEFAULT_DUPLICATE_THRESHOLD = 10;
// Carried onto the survivor whatever the two item types are, because every regular type has them.
// These three are also the only fields a merge has ever actually carried: the group entries are
// comparables, and a comparable holds title, DOI, year, arxivId and abstractNote -- so `url`,
// `date` and `extra` sat in this allowlist from the beginning and could never be populated.
const MERGE_UPDATE_ALWAYS_FIELDS = Object.freeze(['title', 'DOI', 'abstractNote']);
// Carried only between records of the SAME item type. A non-blank value read off the donor proves
// the field exists for the donor's type, and equal types then prove it exists for the survivor's --
// so the plugin needs none of Zotero's field tables, and the preview cannot offer a write that
// setField would refuse inside the merge transaction. `publicationTitle` on a book is the case.
const MERGE_UPDATE_SAME_TYPE_FIELDS = Object.freeze(['url', 'date', 'extra', 'publicationTitle', 'volume', 'issue', 'pages']);
const MERGE_UPDATE_FIELDS = Object.freeze([...MERGE_UPDATE_ALWAYS_FIELDS, ...MERGE_UPDATE_SAME_TYPE_FIELDS]);
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);
const MERGE_UPDATE_SAME_TYPE_FIELD_SET = new Set(MERGE_UPDATE_SAME_TYPE_FIELDS);
// Below this, extracted PDF text is too short to identify a file, and the stored content hash is
// used instead. It lives here rather than beside either caller because the planner in
// core/health.js and the applier in modules/duplicates-runtime.js must agree on it: the planner
// shows a human which attachment will be kept, and the applier is what trashes the others.
const PDF_TEXT_FINGERPRINT_MIN_LENGTH = 100;

// Scripts written without spaces between words. A word count means nothing for these, so the
// floors below measure them in characters instead. The list is the scriptio-continua scripts a
// bibliographic record realistically carries; a script absent from it is judged by word count,
// which is the conservative direction -- it withholds a weight rather than granting one.
const CONTINUA_SCRIPT_RX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}\p{Script=Tibetan}]/u;
const WORD_CHAR_RX = /[\p{L}\p{N}]/u;

/**
 * Is this text written in a script that does not separate words with spaces?
 *
 * Decides which discrimination floor applies: a word count means nothing for such a script, so
 * the character floors are used instead. A script absent from the list is judged by word count,
 * which is the conservative direction -- it withholds a weight rather than granting one.
 *
 * @param {string} [text] normalized text
 * @returns {boolean}
 */
function hasContinuaScript(text = '') {
  return CONTINUA_SCRIPT_RX.test(text);
}

function wordCharacterCount(text = '') {
  let count = 0;
  for (const character of text) if (WORD_CHAR_RX.test(character)) count += 1;
  return count;
}

/**
 * Is this normalized title specific enough to be worth weight?
 *
 * The floor exists to reject GENERIC titles -- two unrelated items can both be called "Preface"
 * in the same year -- and genericness is not information content, which is why the two branches
 * measure different things. For a space-separated script the three-content-word rule separates
 * the classes perfectly: of eighteen generic titles measured, none passes. For a script written
 * without spaces it cannot apply at all, so a character floor is used, derived from a corpus of
 * 1,042 Chinese and 670 Japanese records: generic CJK titles (前言, 目次, 書評, 编者按, はじめに,
 * 編集後記) measure 2 to 4 characters and specific ones 7 and up, so 6 separates them, retaining
 * 99.7% of Chinese and 99.3% of Japanese titles against 92.4% and 87.9% before.
 *
 * A distinct-character count was tried as one script-neutral rule and rejected on measurement:
 * "introduction" carries 8 distinct characters and the specific Chinese title 氢气交换的速率
 * carries 7, so no single threshold separates the classes across scripts.
 *
 * @param {string} normalizedTitle output of normalizeComparisonText
 * @returns {boolean}
 */
function isDiscriminatingTitle(normalizedTitle = '') {
  if (!normalizedTitle) return false;
  if (hasContinuaScript(normalizedTitle)) {
    return wordCharacterCount(normalizedTitle) >= CONTINUA_MIN_TITLE_LENGTH;
  }
  return normalizedTitle.split(' ').filter(Boolean).length >= MIN_DISCRIMINATING_TITLE_WORDS;
}

/**
 * Is this normalized abstract long enough to identify a record?
 *
 * 80 characters is calibrated to Latin information density and was measured to cost real records
 * in denser scripts: it retains 99.4% of English abstracts but only 93.0% of Japanese. The
 * replacement floor for scripts written without spaces is 12 characters, derived two independent
 * ways that agree -- 80 divided by the measured median density ratio of 6.8 is 11.8, and the
 * length retaining the same fraction of Japanese abstracts as 80 retains of English is about 11.
 * It still rejects the boilerplate the floor is for: 摘要なし, 本文无摘要 and 前言 all measure 2 to
 * 5 characters. Retention becomes 100.0% for Chinese and 99.4% for Japanese, with English and
 * Russian decisions unchanged.
 *
 * @param {string} normalizedAbstract output of normalizeComparisonText
 * @returns {boolean}
 */
function isDiscriminatingAbstract(normalizedAbstract = '') {
  if (hasContinuaScript(normalizedAbstract)) {
    return wordCharacterCount(normalizedAbstract) >= CONTINUA_MIN_ABSTRACT_LENGTH;
  }
  return normalizedAbstract.length >= MIN_DISCRIMINATING_ABSTRACT_LENGTH;
}

/**
 * The comparison keys for one record: what similarity is computed from, and nothing else.
 *
 * Each key is already normalized by the comparable builder, so this only case-folds and trims.
 * `isbn` and `creators` are read by the title route alone; the other four feed the score.
 *
 * @param {object} item a comparable from core/health.js's comparableFromItem
 * @returns {object} title, doi, year, arxivId, abstract, isbn, creators
 */
function fingerprintItem(item) {
  return {
    title: normalizeComparisonText(item.title),
    doi: (item.DOI || '').toLowerCase().trim(),
    year: (item.year || '').toString().trim(),
    arxivId: (item.arxivId || '').toLowerCase().trim(),
    abstract: normalizeComparisonText(item.abstractNote || item.abstract),
    // Read by the title route alone. An ISBN is kept only as a veto: two editions of one work
    // share a title and an author and are two records, and their ISBNs are what say so. Case-
    // folded here and deliberately NOT normalized here, exactly as `doi` above is not:
    // core/health.js's comparableFromItem has already run the checksum-validating normalizer
    // over it. A second one in this file collided with that by name -- which the shared-namespace
    // collision contract caught, and which is the duplication that contract exists to prevent.
    isbn: `${item.ISBN || item.isbn || ''}`.toUpperCase().trim(),
    creators: creatorMatchKeys(item.creators)
  };
}

/**
 * One creator reduced to what decides whether two records name the same person.
 *
 * Last name plus the first name's initial, which is the host's own rule. A one-field name -- an
 * institution, `fieldMode` 1 -- has no first name to take an initial from, so it matches on the
 * name alone rather than on a truncation of it.
 *
 * @param {object[]} creators as the host stores them, or a comparable's copy
 * @returns {string[]} `lastname|i` keys, blanks dropped
 */
function creatorMatchKeys(creators = []) {
  const keys = [];
  for (const creator of creators || []) {
    const last = normalizeComparisonText(creator?.lastName ?? creator?.last ?? '');
    if (!last) continue;
    keys.push(`${last}|${creatorInitial(creator)}`);
  }
  return keys;
}

// A one-field name has no first name, so its key carries no initial.
function creatorInitial(creator) {
  if (Number(creator?.fieldMode) === 1) return '';
  return normalizeComparisonText(creator?.firstName ?? creator?.first ?? '').charAt(0);
}

/**
 * Do two records name at least one person in common?
 *
 * One match is the whole test, because author lists are reordered, truncated to `et al` and
 * entered by hand. Two empty lists do NOT agree: the rule is that a shared creator is the
 * EVIDENCE a title match rests on, and absent creators are the absence of it. Zotero is
 * permissive here and groups a pair neither side of which has creators -- 33 pairs on the
 * measured library -- and this is deliberately stricter, because a title on its own is what an audit
 * measured merging records that were not duplicates.
 *
 * @param {string[]} a keys from creatorMatchKeys
 * @param {string[]} b keys from creatorMatchKeys
 * @returns {boolean}
 */
function creatorsAgree(a = [], b = []) {
  if (!a?.length || !b?.length) return false;
  const left = new Set(a);
  return (b || []).some((key) => left.has(key));
}

/**
 * Do these two records carry identifiers that say they are DIFFERENT publications?
 *
 * A differing pair of DOIs is the host's largest rejection class and it is measurably the wrong
 * test on its own. Of 3,771 equal-title pairs rejected for it: 2,916 are a preprint beside its
 * published version, 209 are two preprint DOIs, and only 646 are two published DOIs -- the three
 * rows of the measured table, which sum to the 3,771. The 209 was dropped when the table was compressed
 * into this sentence, leaving a partition that did not close and a complement of 855 for any
 * reader who subtracted. A preprint and its published record are
 * SUPPOSED to carry different DOIs -- that is the class core/duplicate-classes.js exists to
 * repair -- so a conflict counts only when neither DOI came from a preprint registrar.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @returns {boolean} true when the pair must not be grouped on circumstantial evidence
 */
function conflictsOnPublishedIdentifier(a = {}, b = {}) {
  if (a.isbn && b.isbn && a.isbn !== b.isbn) return true;
  if (!a.doi || !b.doi || a.doi === b.doi) return false;
  return !isPreprintDoi(a.doi) && !isPreprintDoi(b.doi);
}

/**
 * Are the two years far enough apart to say this is not one record?
 *
 * More than one year, which is the host's tolerance, EXCEPT where a preprint explains the gap:
 * 227 of the measured preprint-beside-published pairs are more than a year apart, because that is
 * what a preprint-to-publication delay looks like.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @returns {boolean}
 */
function yearsTooFarApart(a = {}, b = {}) {
  const left = Number.parseInt(a.year, 10);
  const right = Number.parseInt(b.year, 10);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (Math.abs(left - right) <= 1) return false;
  return !isPreprintDoi(a.doi || '') && !isPreprintDoi(b.doi || '');
}

/**
 * Are these two DOIs two different deposits at one preprint registrar?
 *
 * `conflictsOnPublishedIdentifier` exempts a preprint DOI, and rightly: a preprint and its
 * published version are SUPPOSED to carry different DOIs, which is the class the repair pipeline
 * exists for. But two DOIs from the SAME registrar cannot be that pair -- they are two
 * submissions. Six unrelated arXiv preprints sharing one borrowed abstract were offered as a
 * single merge because the exemption covered them, and a library of preprints is where it is
 * least affordable.
 *
 * Versions are not two deposits: `normalizePreprintDoi` strips the `vN` that makes `…656243` and
 * `…656243v2` one record, which is the whole reason that normalizer is separate from
 * `doiIdentityKey`.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @returns {boolean}
 */
function twoDepositsAtOneRegistrar(a = {}, b = {}) {
  if (!a.doi || !b.doi) return false;
  if (!isPreprintDoi(a.doi) || !isPreprintDoi(b.doi)) return false;
  if (preprintSourceFromDoi(a.doi) !== preprintSourceFromDoi(b.doi)) return false;
  return normalizePreprintDoi(a.doi) !== normalizePreprintDoi(b.doi);
}

/**
 * Do these two records contradict each other twice over?
 *
 * An identical discriminating abstract is strong evidence, and it is the ONLY evidence behind a
 * group whose score reaches the threshold on the abstract alone. One contradiction is not enough to
 * overturn it, and measuring which one showed why: of the groups the pipeline forms on an abstract
 * alone, 315 have differing titles while their identifiers agree -- and the abstract is right about
 * every one of them, because catching the pair whose titles do NOT match exactly is the route's
 * whole purpose ("Topological Kalman Filtering on Cell Complexes" beside "Kalman Filtering on Cell
 * Complexes", a LaTeX-escaped title beside its twin). Vetoing on a DOI conflict alone is just as
 * wrong: that fires on `X` beside `X.full`, on an article beside its own versioned DOI, and on a
 * journal beside its own preprint at a repository this module does not recognise.
 *
 * Both together is a different matter. 27 groups contradict on title AND identifier, all 27 were
 * read, and 24 are false merges: twelve unrelated conference papers sharing a boilerplate abstract,
 * five different textbooks, an article grouped with its own peer-review reports, two editions of one
 * book, five supplementary parts of one paper.
 *
 * A shared arXiv id overrides it. That is a statement that the two records are one work, and it
 * outranks a difference of title. This read "no pair on the measured library has the shape, so it
 * is a correctness guard rather than a measured population" until the health scan was given its
 * arXiv ids, which made it **5 pairs** -- and ignoring ids written in prose took it back to **1**,
 * measured at `08fb641` in the arxiv buckets the scan actually processes.
 *
 * Counting every such pair instead of only the ones the scan reaches gave **53,306** against that
 * 5, because 528 records carried one bibliography's id and their bucket exceeded `maxBucketSize`,
 * so the scan skipped it entirely. Those 528 had the id from prose; **75** carry it now, no bucket
 * of any kind reaches the cap, and both counts are **1**. The warning outlives the gap it was
 * measuring: a population counted over buckets the scan never processes is not a population of
 * anything it does.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @returns {boolean}
 */
function contradictsOnTitleAndIdentifier(a = {}, b = {}) {
  if (a.arxivId && a.arxivId === b.arxivId) return false;
  if (!isDiscriminatingTitle(a.title) || !isDiscriminatingTitle(b.title)) return false;
  if (a.title === b.title) return false;
  // Two deposits at one registrar contradict as surely as two published identifiers do, and
  // the published test cannot say so because it exempts every preprint DOI.
  if (twoDepositsAtOneRegistrar(a, b)) return true;
  return conflictsOnPublishedIdentifier(a, b);
}

/**
 * Is an identical abstract the only thing holding this pair above the threshold?
 *
 * Asked by subtracting the abstract's own weight from the score, so it follows the configured
 * weights rather than assuming the defaults -- a library that weights the abstract below the
 * threshold has no such route, and this must not pretend otherwise.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @param {number} score similarityScore for the pair
 * @param {number} threshold the grouping threshold in force
 * @param {object} weights the weights in force
 * @returns {boolean}
 */
function restsOnTheAbstractAlone(a = {}, b = {}, score = 0, threshold = DEFAULT_DUPLICATE_THRESHOLD, weights = WEIGHTS) {
  if (!a.abstract || a.abstract !== b.abstract || !isDiscriminatingAbstract(a.abstract)) return false;
  return (score - normalizeWeights(weights).abstract) < threshold;
}

/**
 * The title route: equal discriminating title, one agreeing creator, and no contradiction.
 *
 * This is NOT a weight, and that is the point. The score is additive with no rejection step, so
 * buying reach with weight buys false merges with it -- an earlier measurement found a title-year bucket scoring
 * 12 and merging records that were not duplicates. Zotero's own detector is not a score either:
 * it matches on one signal and vetoes on contradictions, and this is that shape with the DOI and
 * year vetoes corrected for preprints.
 *
 * Measured on the library copy at `d5edfa7`: this groups **6,082** pairs, of which 5,477 are
 * mixed-type and so only ever REPORTED by the classifier, leaving **605** the classifier would
 * call mergeable. Instrument, so the next reader can re-derive it rather than trust it:
 * `fingerprintItem(comparableFromItem(item))` over every `isDuplicateMergeCandidate`, bucketed on
 * the normalized title, this function applied to each within-bucket pair.
 *
 * An earlier figure of 6,028 / 5,451 / 577 had no instrument recorded -- so it cannot be
 * re-derived and is NOT the baseline for the drift below; the same instrument held constant across
 * three trees is. One change moved it: 5,983 on the two earlier trees, **6,082 from `5207f28`** onward, so
 * recognising openRxiv's prefix added **+99 pairs and +43 the classifier calls mergeable**.
 *
 * A group-level measurement of the same change named this mechanism there -- groups 6,782 ->
 * 6,845, same-type mergeable 1,147 -> 1,164. Read it for the fuller account; what it did not do is
 * carry the result back to this sentence. Its +63 is groups gained and is NOT the 63 below, which
 * counts same-type pairs: two different quantities that happen to share a number.
 *
 * The mechanism, because it generalises to the next prefix anybody adds: `isPreprintDoi` is read
 * by `conflictsOnPublishedIdentifier` and by `yearsTooFarApart`, and this function consults both,
 * so a newly recognised prefix removes TWO vetoes at once for every pair carrying such a DOI --
 * 185 of today's pairs have a `10.64898` DOI on one side, 63 of them same-type. **Adding a
 * preprint prefix widens this route.** `tests/openrxiv-prefix.test.js` holds that as a named test
 * with the prefix-removal control, which is what makes the widening visible next time.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @returns {boolean}
 */
function isTitleAndCreatorMatch(a = {}, b = {}) {
  if (!a.title || !b.title || a.title !== b.title) return false;
  if (!isDiscriminatingTitle(a.title)) return false;
  if (!creatorsAgree(a.creators, b.creators)) return false;
  if (conflictsOnPublishedIdentifier(a, b)) return false;
  return !yearsTooFarApart(a, b);
}

/**
 * Fingerprint a PDF by its extracted text, or '' when there is too little of it.
 *
 * The single implementation of this, called by the planner that previews which attachment to keep
 * and by the applier that trashes the rest. They were separate implementations of one pipeline,
 * so improving the planner's normalizer silently parted them: on text carrying an entity or a tag
 * the two produced different fingerprints, and the applier does not read the preview's decision.
 *
 * @param {string} text extracted PDF text
 * @returns {string} `text:<length>:<hash>`, or '' below the length floor
 */
function pdfTextFingerprint(text = '') {
  return pdfTextFingerprintFromNormalized(normalizeComparisonText(text));
}

/**
 * The fingerprint of text that is already normalized, so one normalization can serve both the
 * fingerprint and the length beside it.
 *
 * @param {string} normalized output of normalizeComparisonText
 * @returns {string} `text:<length>:<hash>`, or '' below the length floor
 */
function pdfTextFingerprintFromNormalized(normalized = '') {
  if (normalized.length < PDF_TEXT_FINGERPRINT_MIN_LENGTH) return '';
  return `text:${normalized.length}:${hashText(normalized)}`;
}

/**
 * Everything any rule needs from an attachment's extracted text, so nothing needs the text.
 *
 * A scan hydrates every record before it runs, so whatever a snapshot carries is held for the
 * whole scan. Measured 2026-11-24 against a 390,000-record library: carrying the text itself put
 * 25.25 GiB of strings in a 26.87 GiB heap -- every PDF's full text and every saved page at once.
 * Its three consumers in core/health.js want a fingerprint and a length, and both come from one
 * normalization here, at hydration, where the text can be dropped immediately after.
 *
 * The length is of the NORMALIZED text because that is what the floor is expressed in: a raw
 * length would disagree with the fingerprint about which side of the floor the same PDF sits on.
 *
 * @param {string} [text] extracted PDF text
 * @returns {{normalizedLength: number, textFingerprint: string}} frozen; the text is not kept
 */
function attachmentTextSignals(text = '') {
  const normalized = normalizeComparisonText(text);
  return Object.freeze({
    normalizedLength: normalized.length,
    textFingerprint: pdfTextFingerprintFromNormalized(normalized)
  });
}

/**
 * Fingerprint a PDF by its stored content hash, the fallback when there is too little text.
 *
 * @param {unknown} hash md5 or content hash as the host reports it
 * @returns {string} `raw:<hash>`, or '' when there is none
 */
function rawHashFingerprint(hash) {
  return isBlank(hash) ? '' : `raw:${`${hash}`.trim()}`;
}

/**
 * The five weights with every absent or non-finite entry replaced by its default.
 *
 * A caller's partial weights object is normal -- the preferences supply one key at a time --
 * and a NaN from an empty preference must not silently zero a signal.
 *
 * @param {object} [weights]
 * @returns {{doi: number, arxivId: number, title: number, year: number, abstract: number}}
 */
function normalizeWeights(weights = {}) {
  return {
    doi: Number.isFinite(Number(weights.doi)) ? Number(weights.doi) : WEIGHTS.doi,
    arxivId: Number.isFinite(Number(weights.arxivId)) ? Number(weights.arxivId) : WEIGHTS.arxivId,
    title: Number.isFinite(Number(weights.title)) ? Number(weights.title) : WEIGHTS.title,
    year: Number.isFinite(Number(weights.year)) ? Number(weights.year) : WEIGHTS.year,
    abstract: Number.isFinite(Number(weights.abstract)) ? Number(weights.abstract) : WEIGHTS.abstract
  };
}

/**
 * Accept either a bare threshold or an options object, and return both halves.
 *
 * The bare number is the older call shape, kept because `groupDuplicates(items, 10)` reads
 * clearly in a test and several still do that.
 *
 * @param {object|number} options a threshold, or { threshold, weights }
 * @returns {{threshold: number, weights: object}}
 */
function normalizeDuplicateOptions(options) {
  if (typeof options === 'number') return { threshold: options, weights: WEIGHTS };
  return {
    threshold: Number.isFinite(Number(options?.threshold)) ? Number(options.threshold) : DEFAULT_DUPLICATE_THRESHOLD,
    weights: normalizeWeights(options?.weights)
  };
}

/**
 * How much evidence says two records are the same, as a sum of weights.
 *
 * Exact equality per key, never fuzzy overlap: these are two records from one library, and
 * overlap matching would loosen the comparison and manufacture merges. The title and
 * abstract weights are gated on their discrimination floors, so a generic title earns nothing.
 *
 * This is ADDITIVE with no rejection step, which is why reach was never bought with weight --
 * a separate title route and a veto were added instead of touching these numbers.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @param {object} [weights]
 * @returns {number}
 */
function similarityScore(a, b, weights = WEIGHTS) {
  const normalizedWeights = normalizeWeights(weights);
  let score = 0;
  if (sameKnownValue(a, b, 'doi')) score += normalizedWeights.doi;
  if (sameKnownValue(a, b, 'arxivId')) score += normalizedWeights.arxivId;
  if (sameKnownValue(a, b, 'title') && isDiscriminatingTitle(a.title)) {
    score += normalizedWeights.title;
  }
  if (sameKnownValue(a, b, 'year')) score += normalizedWeights.year;
  if (sameKnownValue(a, b, 'abstract') && isDiscriminatingAbstract(a.abstract)) {
    score += normalizedWeights.abstract;
  }
  return score;
}

// Both fingerprints carry this key, and carry the same value for it.
function sameKnownValue(a, b, key) {
  return a[key] && b[key] && a[key] === b[key];
}

/**
 * Are these two records a duplicate candidate?
 *
 * Three clauses, in the order they were added, and the score's own arithmetic is untouched by all
 * of them -- the threshold stays at its calibrated value:
 *
 *   1. the score reaches the threshold, as it always did; EXCEPT that
 *   2. a group resting on an identical abstract ALONE is withheld when the pair contradicts on
 *      both its titles and its published identifiers; and
 *   3. the title route groups a pair the score cannot see, on an agreeing creator.
 *
 * @param {object} a fingerprint
 * @param {object} b fingerprint
 * @param {number} threshold
 * @param {object} weights
 * @returns {boolean}
 */
function areDuplicateCandidates(a, b, threshold = DEFAULT_DUPLICATE_THRESHOLD, weights = WEIGHTS) {
  const score = similarityScore(a, b, weights);
  if (score >= threshold) {
    if (!restsOnTheAbstractAlone(a, b, score, threshold, weights)) return true;
    return !contradictsOnTitleAndIdentifier(a, b);
  }
  return isTitleAndCreatorMatch(a, b);
}

/**
 * Which pairs are duplicate candidates, as a neighbour set per record.
 *
 * @param {object[]} fingerprints entries of { item, fp }
 * @param {number} threshold
 * @param {object} [weights]
 * @returns {Set<number>[]} neighbours by index
 */
function buildAdjacency(fingerprints, threshold, weights = WEIGHTS) {
  const neighbors = Array.from({ length: fingerprints.length }, () => new Set());
  for (let i = 0; i < fingerprints.length; i++) {
    for (let j = i + 1; j < fingerprints.length; j++) {
      const left = fingerprints[i].fp;
      const right = fingerprints[j].fp;
      if (areDuplicateCandidates(left, right, threshold, weights)) {
        neighbors[i].add(j);
        neighbors[j].add(i);
      }
    }
  }
  return neighbors;
}

/**
 * Group records into duplicate candidates, as connected components over the adjacency.
 *
 * Connected components means a chain can form a group: A beside B and B beside C puts all three
 * together even where A and C share nothing. `dedupe` avoids that with centroid linkage because
 * pairwise scores are not transitive, and Zotero's own detector has the same property. It is
 * left as it is deliberately -- a measurement found that this library's pathological groups are
 * CLIQUES, every pair joined by one shared value, which no linkage criterion would split. The duplicate-set bound
 * acts on them where the evidence actually is.
 *
 * Singletons are dropped, so every returned group holds at least two records.
 *
 * @param {object[]} items comparables
 * @param {object|number} [options] threshold, or { threshold, weights }
 * @returns {object[][]} groups of the original items
 */
function groupDuplicates(items, options = DEFAULT_DUPLICATE_THRESHOLD) {
  const { threshold, weights } = normalizeDuplicateOptions(options);
  const fingerprints = items.map((item) => ({ item, fp: fingerprintItem(item) }));
  const adjacency = buildAdjacency(fingerprints, threshold, weights);
  const seen = new Set();
  const groups = [];

  for (let i = 0; i < fingerprints.length; i++) {
    if (seen.has(i)) continue;
    const stack = [i];
    const component = [];
    while (stack.length) {
      const node = stack.pop();
      if (seen.has(node)) continue;
      seen.add(node);
      component.push(fingerprints[node].item);
      for (const next of adjacency[node]) if (!seen.has(next)) stack.push(next);
    }
    if (component.length > 1) groups.push(component);
  }
  return groups;
}

/**
 * The two fields that identify an item across a plan: its key and its library.
 *
 * @param {object} item
 * @returns {{key: string, libraryID: number|null}}
 */
function itemRef(item) {
  return { key: item?.key, libraryID: item?.libraryID ?? null };
}

/**
 * A ref as one string, for use as a Map key.
 *
 * Throws on a ref with no key rather than returning `undefined:…`, because a plan keyed by a
 * blank is a plan whose actions cannot be matched back to their items.
 *
 * @param {object} ref
 * @returns {string} `<libraryID>:<key>`, with `local` for an absent library
 * @throws {Error} when the ref has no key
 */
function itemRefKey(ref) {
  if (!ref?.key) throw new Error('item reference requires a key');
  return `${ref.libraryID ?? 'local'}:${ref.key}`;
}

function validateMergeGroup(group) {
  const libraryIDs = new Set(group.map((item) => itemRef(item).libraryID));
  if (libraryIDs.size > 1) throw new Error('buildMergePlan requires all items to be in the same library');
  const refs = group.map((item) => itemRefKey(itemRef(item)));
  if (new Set(refs).size !== refs.length) throw new Error('buildMergePlan requires distinct items');
}

// What a wrong survivor costs, in order. The record kept is the one the user is left with and the
// others go to the trash, so this is the most consequential decision the plugin makes -- and it was
// `const [survivor] = group`, which is to say Zotero's selection order.
function survivorRank(entry = {}) {
  return {
    // A published record beats a preprint of it: the published one is the citable record, and the
    // preprint's identifiers are carried onto it rather than lost.
    published: entry.isPreprint ? 0 : 1,
    // An identifier cannot be reconstructed from the record that is missing it.
    identified: isBlank(entry.DOI) ? 0 : 1,
    // `updates` fills blanks only, so the fullest record needs least carried onto it and loses
    // least that cannot be carried at all.
    filled: MERGE_UPDATE_FIELDS.reduce((count, field) => (isBlank(entry[field]) ? count : count + 1), 0)
  };
}

function bySurvivorPreference(a, b) {
  const left = survivorRank(a);
  const right = survivorRank(b);
  return (right.published - left.published)
    || (right.identified - left.identified)
    || (right.filled - left.filled)
    // Not a quality criterion: it is what makes the answer stable. Two equally good records must
    // not swap survivors because the user happened to click them in the other order.
    || itemRefKey(itemRef(a)).localeCompare(itemRefKey(itemRef(b)));
}

function mergeUpdates(survivor, donors) {
  const updates = {};
  for (const donor of donors) {
    const sameType = Boolean(survivor.itemType) && survivor.itemType === donor.itemType;
    for (const field of MERGE_UPDATE_FIELDS) {
      if (!isBlank(survivor[field]) || !isBlank(updates[field]) || isBlank(donor[field])) continue;
      if (MERGE_UPDATE_SAME_TYPE_FIELD_SET.has(field) && !sameType) continue;
      updates[field] = donor[field];
    }
  }
  return updates;
}

/**
 * Which record of a duplicate group to keep, and what to carry onto it.
 *
 * The group is ordered here rather than taken as given: it arrives in Zotero's selection order,
 * by way of `groupDuplicates` seeding each component at its lowest input index, and that decided
 * both which record went to the trash and which donor's value won a field.
 *
 * @param {object[]} group entries carrying the comparable and mergeable projections of each item
 * @returns {{survivor: object, mergeFrom: object[], updates: object}}
 */
function buildMergePlan(group) {
  if (!Array.isArray(group) || group.length === 0) {
    throw new Error('buildMergePlan requires at least one item');
  }
  validateMergeGroup(group);
  const [survivor, ...donors] = [...group].sort(bySurvivorPreference);
  return { survivor: itemRef(survivor), mergeFrom: donors.map(itemRef), updates: mergeUpdates(survivor, donors) };
}

/**
 * Apply a merge plan to plain objects, for the planner's own tests rather than to a library.
 *
 * Nothing here touches Zotero: the real applier is modules/duplicates-runtime.js, which runs
 * inside a transaction. This exists so the plan's arithmetic can be checked without a host.
 *
 * @param {object[]} items
 * @param {object} plan from buildMergePlan
 * @returns {{survivor: object, mergedRefs: object[]}}
 * @throws {Error} when the plan's survivor is not among the items
 */
function applyMergePlan(items, plan) {
  const byRef = new Map(items.map((item) => [itemRefKey(itemRef(item)), { ...item }]));
  const survivor = byRef.get(itemRefKey(plan.survivor));
  if (!survivor) throw new Error(`applyMergePlan survivor not found: ${itemRefKey(plan.survivor)}`);
  Object.assign(survivor, plan.updates || {});
  return { survivor, mergedRefs: [...(plan.mergeFrom || [])] };
}

const duplicatesApi = {
  WEIGHTS,
  DEFAULT_DUPLICATE_THRESHOLD,
  MIN_DISCRIMINATING_TITLE_WORDS,
  MIN_DISCRIMINATING_ABSTRACT_LENGTH,
  CONTINUA_MIN_TITLE_LENGTH,
  CONTINUA_MIN_ABSTRACT_LENGTH,
  hasContinuaScript,
  isDiscriminatingTitle,
  isDiscriminatingAbstract,
  MERGE_UPDATE_FIELDS,
  MERGE_UPDATE_ALWAYS_FIELDS,
  MERGE_UPDATE_SAME_TYPE_FIELDS,
  PDF_TEXT_FINGERPRINT_MIN_LENGTH,
  pdfTextFingerprint,
  pdfTextFingerprintFromNormalized,
  attachmentTextSignals,
  rawHashFingerprint,
  fingerprintItem,
  creatorMatchKeys,
  creatorsAgree,
  conflictsOnPublishedIdentifier,
  contradictsOnTitleAndIdentifier,
  restsOnTheAbstractAlone,
  twoDepositsAtOneRegistrar,
  areDuplicateCandidates,
  yearsTooFarApart,
  isTitleAndCreatorMatch,
  normalizeWeights,
  normalizeDuplicateOptions,
  similarityScore,
  groupDuplicates,
  itemRef,
  itemRefKey,
  buildMergePlan,
  applyMergePlan,
  buildAdjacency
};

if (typeof module !== 'undefined' && module.exports) module.exports = duplicatesApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, duplicatesApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
