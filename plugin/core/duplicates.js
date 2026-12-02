((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./preprints'), ...require('./openalex'), ...require('./arxiv'), ...require('./registry'), ...require('./cited-fields') }
  : root.PaperReconcilerCore;
// The title floor and its script helpers live in core/common.js, the module every other loads
// first, because core/openalex.js needs the floor too and Zotero loads it before this file.
const { isBlank, normalizeComparisonText, hashText, isPreprintDoi, preprintSourceFromDoi,
  normalizePreprintDoi, MIN_DISCRIMINATING_TITLE_WORDS, CONTINUA_MIN_TITLE_LENGTH,
  hasContinuaScript, wordCharacterCount, isDiscriminatingTitle } = core;
// core/registry.js loads before this file (bootstrap.js's script list).
const { verifyAgainstRegistry, registryCorrections, registryVerdict, keepsEverySurname, surnamesAgree, yearsAgree, registryDoiOf } = core;
const { arxivExtraLine, arxivIdOfDoi } = core;
// core/cited-fields.js loads before this file: the fields a reference cites, per item type.
const { citedFieldsOf } = core;
// core/openalex.js loads before this file too; its title key is the repository's comparison of text.
const { normalizeComparableTitle } = core;

const WEIGHTS = Object.freeze({ doi: 10, arxivId: 9, title: 6, year: 2, abstract: 10 });
// The title floor's reasoning (core/common.js, MIN_DISCRIMINATING_TITLE_WORDS) applied to the abstract weight, which carries as much weight as a DOI.
// Found by a guard test once markup stopped masking it: two items sharing a 32-character
// abstract and a title-year bucket scored 12 and merged. The 80 is this repository's existing
// recorded belief about when an abstract is a reliable identity signal -- it gated the
// `abstract:` bucket key in core/health.js and now gates the weight too, so one number carries
// the belief instead of the bucket key enforcing it and the score ignoring it.
const MIN_DISCRIMINATING_ABSTRACT_LENGTH = 80;
// The floor for abstracts in scripts written without spaces, derived from a corpus of 4,800
// OpenAlex records; see isDiscriminatingAbstract for the derivation.
const CONTINUA_MIN_ABSTRACT_LENGTH = 12;
const DEFAULT_DUPLICATE_THRESHOLD = 10;
// Carried onto the survivor whatever the two item types are, because every regular type has them.
// The DOI is not among them: a DOI names one version, and filled across types it wrote an arXiv
// preprint's DOI onto its conference paper (decided 2026-12-01: a DOI fills only between records of
// one type; across types it is kept in the merge's note).
const MERGE_UPDATE_ALWAYS_FIELDS = Object.freeze(['title', 'abstractNote']);
// Carried only between records of the SAME item type. A non-blank value read off the donor proves
// the field exists for the donor's type, and equal types then prove it exists for the survivor's --
// so the plugin needs none of Zotero's field tables, and the preview cannot offer a write that
// setField would refuse inside the merge transaction. `publicationTitle` on a book is the case.
// `citationKey` is Zotero 10's native field. It sits here, not with the three above, because the
// same-type rule is what proves the survivor's type has it: a merge used to drop the trashed
// record's key whenever the kept one had none (2 of 269 offers, measured 2026-11-30).
const MERGE_UPDATE_SAME_TYPE_FIELDS = Object.freeze(['DOI', 'url', 'date', 'extra', 'publicationTitle', 'volume', 'issue', 'pages', 'citationKey']);
const MERGE_UPDATE_FIELDS = Object.freeze([...MERGE_UPDATE_ALWAYS_FIELDS, ...MERGE_UPDATE_SAME_TYPE_FIELDS]);
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);
const MERGE_UPDATE_SAME_TYPE_FIELD_SET = new Set(MERGE_UPDATE_SAME_TYPE_FIELDS);
// Below this, extracted PDF text is too short to identify a file, and the stored content hash is
// used instead. It lives here rather than beside its caller because the scan and the apply must
// agree on it: the scan groups the copies a human is shown, and the apply re-checks them with the
// same fingerprint before trashing one (modules/health-runtime.js assertPdfMergeStillHolds).
const PDF_TEXT_FINGERPRINT_MIN_LENGTH = 100;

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
  const titlesDiscriminate = isDiscriminatingTitle(a.title) && isDiscriminatingTitle(b.title);
  if (titlesDiscriminate && a.title === b.title) return false;
  // Two deposits at one registrar contradict as surely as two published identifiers do, and
  // the published test cannot say so because it exempts every preprint DOI. Asked before the title
  // floor, because a placeholder title -- "bioRxiv", "Preprint" -- says nothing either way, and
  // asked after it this veto never ran for one: measured 2026-11-30, two different bioRxiv
  // deposits titled "bioRxiv" and sharing a landing-page abstract were offered as one record.
  if (twoDepositsAtOneRegistrar(a, b)) return true;
  if (!titlesDiscriminate) return false;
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
 * The single implementation of this. The scan groups duplicate PDFs by it, and the apply re-checks
 * the copies the preview grouped by it before trashing one, through the same snapshot route
 * (bootstrap attachmentFingerprintNow). The apply once fingerprinted with a second implementation
 * and chose its own copy to keep; improving one normalizer silently parted the two.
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
  return connectedComponents(adjacency)
    .filter((component) => component.length > 1)
    .map((component) => component.map((node) => fingerprints[node].item));
}

/**
 * The connected components of a graph, as lists of node indices.
 *
 * Every node is in exactly one component, a node with no edge in one of its own. Two callers: the
 * duplicate groups of one bucket (groupDuplicates) and the merge offers the library scan joins
 * because they share a record (core/health.js joinOverlappingOffers). Zotero groups its duplicates
 * the same way, with one DisjointSetForest over its ISBN, DOI and title passes
 * (xpcom/duplicates.js, 10.0.6).
 *
 * @param {Set<number>[]} adjacency each node's neighbours, by node index
 * @returns {number[][]} the components, each in the order its nodes were reached
 */
function connectedComponents(adjacency) {
  const seen = new Set();
  const components = [];
  for (let start = 0; start < adjacency.length; start += 1) {
    if (seen.has(start)) continue;
    const stack = [start];
    const component = [];
    while (stack.length) {
      const node = stack.pop();
      if (seen.has(node)) continue;
      seen.add(node);
      component.push(node);
      for (const next of adjacency[node]) if (!seen.has(next)) stack.push(next);
    }
    components.push(component);
  }
  return components;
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
  if (!Array.isArray(group) || group.length === 0) throw new Error('buildMergePlan requires at least one item');
  const libraryIDs = new Set(group.map((item) => itemRef(item).libraryID));
  if (libraryIDs.size > 1) throw new Error('buildMergePlan requires all items to be in the same library');
  const refs = group.map((item) => itemRefKey(itemRef(item)));
  if (new Set(refs).size !== refs.length) throw new Error('buildMergePlan requires distinct items');
}

// ---------------------------------------------------------------------------------------------
// Which record of a group is kept. The others go to the Trash, so this is the most consequential
// decision a merge makes. It is a preference (decided 2026-11-30), offered as zoplicate offers it:
// zoplicate 19f8b85, `bulk.master.item` (addon/prefs.js:3), its four values compared in
// `compareItemsByPref` (src/shared/duplicates/typeLossOptimizer.ts:160-175). Zotero's own merge
// pane defaults to the oldest (elements/duplicatesMergePane.js:81-87 at 10.0.9). The default here
// is the latest correct version, the record a registrar confirms (decided 2026-12-01).

/** The kept-record preferences, the default first. */
const KEPT_RECORD_PREFERENCES = Object.freeze(['latestCorrect', 'earliestAdded', 'latestAdded', 'latestModified', 'mostDetailed']);
const DEFAULT_KEPT_RECORD = KEPT_RECORD_PREFERENCES[0];

/**
 * A kept-record preference as the planner takes it: anything it does not name reads as the default.
 *
 * @param {unknown} value the stored preference
 * @returns {string} one of KEPT_RECORD_PREFERENCES
 */
function keptRecordPreference(value) {
  return KEPT_RECORD_PREFERENCES.includes(value) ? value : DEFAULT_KEPT_RECORD;
}

// Which record is the version of record, for a Merges offer. The declared type first: a journal
// record often carries a preprint marker (an arXiv id in Extra), which `published` counts, and the
// version of record must still win. Then the record's own DOI, for two records typed alike that the
// classifier still reads as a preprint beside its published version by their DOIs
// (classifyDepositBesidePublished): typed preprint, a Nature Communications DOI beside an arXiv one
// tie on the type alone.
function versionOfRecordFacts(entry) {
  return {
    publishedType: entry.itemType === 'preprint' ? 0 : 1,
    publishedDoi: entry.DOI && !isPreprintDoi(entry.DOI) ? 1 : 0
  };
}

// What each criterion reads off a record, once per group.
function keptRecordFacts(entry, others, registry) {
  const verdict = registry ? registryVerdict(entry, others, registry) : { confirmed: false, holdsRegistrarTitle: false };
  return {
    entry,
    trusted: entry.carriesImpossibleIdentifier ? 0 : 1,
    confirmed: verdict.confirmed ? 1 : 0,
    registrarTitle: verdict.holdsRegistrarTitle ? 1 : 0,
    published: entry.isPreprint ? 0 : 1,
    ...versionOfRecordFacts(entry),
    dateAdded: `${entry.dateAdded || ''}`,
    dateModified: `${entry.dateModified || ''}`,
    usedFields: Number(entry.usedFieldCount) || 0
  };
}

const higherFirst = (name) => (a, b) => (b[name] > a[name]) - (b[name] < a[name]);
const lowerFirst = (name) => (a, b) => (a[name] > b[name]) - (a[name] < b[name]);

// Each criterion orders two records' facts, the preferred one first.
const KEPT_RECORD_CRITERIA = Object.freeze({
  // A record carrying an identifier found on more records than one work can have is never kept,
  // under any preference: measured 2026-11-30, a DOI stamped onto 113 unrelated records made each
  // stamped record the one kept, because any DOI outranked none.
  trusted: higherFirst('trusted'),
  confirmed: higherFirst('confirmed'),
  registrarTitle: higherFirst('registrarTitle'),
  published: higherFirst('published'),
  publishedType: higherFirst('publishedType'),
  publishedDoi: higherFirst('publishedDoi'),
  latestAdded: higherFirst('dateAdded'),
  earliestAdded: lowerFirst('dateAdded'),
  latestModified: higherFirst('dateModified'),
  mostDetailed: higherFirst('usedFields')
});

// The default: confirmed field by field, then holding the registrar's title (the latest version),
// then published over preprint, then the most recently added. Every preference ends in it, then in
// the item key, so each is deterministic; zoplicate's Most Detailed breaks its own ties by the
// oldest first.
const LATEST_CORRECT_ORDER = Object.freeze(['confirmed', 'registrarTitle', 'published', 'latestAdded']);
const PREFERENCE_ORDER = Object.freeze({
  latestCorrect: [],
  earliestAdded: ['earliestAdded'],
  latestAdded: ['latestAdded'],
  latestModified: ['latestModified'],
  mostDetailed: ['mostDetailed', 'earliestAdded']
});

// Equal on all of these, the item key decides (byKeptRecordOrder). A field count is not consulted
// on a tie: more fields filled is not evidence that a record's values are correct, and over a
// collection of 5,891 records no merge offer reached a tie here (measured 2026-12-01). The count is
// its own preference, Most Detailed.
// A Merges offer (a preprint beside its published version) keeps the version of record whatever
// the preference, which then orders the published records among themselves.
function keptRecordOrder(preference, versionOfRecordFirst = false) {
  return ['trusted', ...(versionOfRecordFirst ? ['publishedType', 'publishedDoi'] : []), ...PREFERENCE_ORDER[keptRecordPreference(preference)], ...LATEST_CORRECT_ORDER];
}

// The first criterion on which two records differ, or null when they are equal on all of them.
function decidingCriterion(a, b, order) {
  return order.find((name) => KEPT_RECORD_CRITERIA[name](a, b) !== 0) || null;
}

// Equal on every criterion, the item key decides. Not a quality criterion: it is what makes the
// answer stable, so two equal records never swap because they were selected in the other order.
function byKeptRecordOrder(order) {
  return (a, b) => {
    const criterion = decidingCriterion(a, b, order);
    return criterion ? KEPT_RECORD_CRITERIA[criterion](a, b) : itemRefKey(itemRef(a.entry)).localeCompare(itemRefKey(itemRef(b.entry)));
  };
}

// A type's own fields (MERGE_UPDATE_SAME_TYPE_FIELDS) move only between records of one type.
const isSameType = (a, b) => Boolean(a.itemType) && a.itemType === b.itemType;

function mergeUpdates(survivor, donors) {
  const updates = {};
  for (const donor of donors) {
    const sameType = isSameType(survivor, donor);
    for (const field of MERGE_UPDATE_FIELDS) {
      if (!isBlank(survivor[field]) || !isBlank(updates[field]) || isBlank(donor[field])) continue;
      if (MERGE_UPDATE_SAME_TYPE_FIELD_SET.has(field) && !sameType) continue;
      updates[field] = donor[field];
    }
  }
  return updates;
}

/**
 * The fields a reference cites for an item type (core/cited-fields.js) that a merge does not
 * already carry: beyond MERGE_UPDATE_FIELDS, and beyond the venue, which the merge reads and
 * writes under its base name, publicationTitle. Named as the type names them.
 *
 * @param {string} itemType a Zotero item type name
 * @returns {string[]} the fields, in the table's order
 */
function citedFieldsBeyondMerge(itemType) {
  const { fields, baseFields } = citedFieldsOf(itemType);
  return fields.filter((field) => !MERGE_UPDATE_FIELD_SET.has(field) && baseFields[field] !== 'publicationTitle');
}

const citedValue = (entry, field) => (entry.citedFields || {})[field];

// A cited field blank on the kept record, filled from the first record of its type that holds it,
// as mergeUpdates fills the merge's own fields.
function citedFills(survivor, donors) {
  const fills = {};
  for (const donor of donors.filter((entry) => isSameType(survivor, entry))) {
    for (const field of citedFieldsBeyondMerge(survivor.itemType)) {
      const value = citedValue(donor, field);
      if (isBlank(citedValue(survivor, field)) && isBlank(fills[field]) && !isBlank(value)) fills[field] = value;
    }
  }
  return fills;
}

// ---------------------------------------------------------------------------------------------
// What a merge would discard. Where two records hold a field differently, the kept record's value
// survives and the other went to the Trash with its record. The decision (2026-12-01): the
// merge keeps every such value, in a note on the kept record, as zoplicate keeps a cross-type
// merge's lost fields (19f8b85, src/shared/duplicates/mergeItems.ts:54-72). Only a real difference
// is kept: the same value written another way is not.

// A structured abstract's first heading, which one record keeps and another drops.
const ABSTRACT_LABEL_RX = /^\s*(abstract|summary|motivation|background|objectives?|purpose)\b\s*[:.]?\s*/i;
// An apostrophe, which the title key turns into a space in one spelling and drops in another.
const APOSTROPHE_RX = /[\u2018\u2019\u02bc']/g;

// Text compared by meaning: the repository's title key, without a leading heading or apostrophes.
function textKey(value) {
  return normalizeComparableTitle(`${value}`.replace(ABSTRACT_LABEL_RX, '').replace(APOSTROPHE_RX, ''));
}

// A date as Zotero stores it: the SQL part of its multipart date, "00" where a part is unknown
// (Zotero.Date.multipartToSQL, zotero/utilities 1dd38e27, date.js:690-700). [year, month, day].
function dateParts(entry) {
  const sql = `${entry.dateSQL || ''}`;
  if (!/^\d{4}-\d\d-\d\d$/.test(sql) || sql.startsWith('0000')) return null;
  return sql.split('-').map(Number);
}

// Whether date `a` says everything date `b` says: every part `b` knows, `a` knows the same.
function dateHolds(a, b) {
  return b.every((part, index) => part === 0 || part === a[index]);
}

const knownParts = (parts) => parts.filter((part) => part !== 0).length;

// Whether the kept record's value already holds the trashed record's, field by field.
function holdsValue(field, kept, donor) {
  if (field === 'title' || field === 'publicationTitle' || field === 'abstractNote') {
    return textKey(kept[field]).includes(textKey(donor[field]));
  }
  if (field === 'date') {
    const [a, b] = [dateParts(kept), dateParts(donor)];
    return a && b ? dateHolds(a, b) : `${kept.date}`.trim() === `${donor.date}`.trim();
  }
  if (field === 'pages') return `${kept.pages}`.replace(/[\u2010-\u2015\u2212]/g, '-') === `${donor.pages}`.replace(/[\u2010-\u2015\u2212]/g, '-');
  // A DOI is case-insensitive (DOI Handbook 2.4).
  if (field === 'DOI') return `${kept.DOI}`.trim().toLowerCase() === `${donor.DOI}`.trim().toLowerCase();
  return `${kept[field]}`.trim() === `${donor[field]}`.trim();
}

// Extra is a line per fact: the trashed record's lines the kept record lacks.
function extraLinesLacking(kept, donor) {
  const held = new Set(`${kept.extra || ''}`.split('\n').map((line) => line.trim()));
  return `${donor.extra || ''}`.split('\n').map((line) => line.trim()).filter((line) => line && !held.has(line));
}

// The fields a donor's value is compared on: every field a merge may carry, its citation key aside
// (a second key is named in droppedCitationKeys), whatever the two types. Across types a type's own
// fields are never filled, so a value only the trashed record holds is kept in the note.
const COMPARED_FIELDS = Object.freeze(MERGE_UPDATE_FIELDS.filter((field) => field !== 'citationKey'));

// The kept record is compared as the merge leaves it, so a field still blank there was filled by
// no record: a trashed record's value for it is kept whole. Between records of one type that means
// no record held it; across types it is the preprint's link, date or DOI.
function droppedMergeFields(kept, donor) {
  const values = [];
  for (const field of COMPARED_FIELDS) {
    if (isBlank(donor[field])) continue;
    if (isBlank(kept[field])) {
      values.push({ field, value: `${donor[field]}`.trim(), from: itemRef(donor) });
    } else if (field === 'extra') {
      const lines = extraLinesLacking(kept, donor);
      if (lines.length) values.push({ field, value: lines.join('\n'), from: itemRef(donor) });
    } else if (!holdsValue(field, kept, donor)) {
      values.push({ field, value: `${donor[field]}`.trim(), from: itemRef(donor) });
    }
  }
  return values;
}

// A trashed record's cited field the kept record, as the merge leaves it, does not hold: blank
// there (a record of another type fills nothing), or held differently. Compared by the text key,
// whole, so "PhD Thesis" holds "phd thesis" and report number "12" does not hold "123".
function droppedCitedFields(kept, donor) {
  return citedFieldsBeyondMerge(donor.itemType)
    .filter((field) => !isBlank(citedValue(donor, field)))
    .filter((field) => isBlank(citedValue(kept, field)) || textKey(citedValue(kept, field)) !== textKey(citedValue(donor, field)))
    .map((field) => ({ field, value: `${citedValue(donor, field)}`.trim(), from: itemRef(donor) }));
}

// A creator as Zotero shows one: "Last, First", or the single field of an organisation.
function creatorName(creator) {
  const last = `${creator.lastName || creator.name || ''}`.trim();
  const first = `${creator.firstName || ''}`.trim();
  return first ? `${last}, ${first}` : last;
}

// The trashed record's creators, in each cited role, whose surname the kept record's creators in
// that role do not hold (core/registry.js keepsEverySurname: "A. Lee" is held by "Ann Lee"). Kept
// in the note and never written: a creator list is where a garbled import lives.
function droppedCreators(kept, donor) {
  const values = [];
  for (const role of citedFieldsOf(donor.itemType).roles) {
    const held = (kept.creators || []).filter((creator) => creator.creatorType === role);
    const lacking = (donor.creators || []).filter((creator) => creator.creatorType === role && !keepsEverySurname([creator], held));
    if (lacking.length) values.push({ field: role, kind: 'creator', value: lacking.map(creatorName).join('; '), from: itemRef(donor) });
  }
  return values;
}

function droppedFrom(kept, donor) {
  return [...droppedMergeFields(kept, donor), ...droppedCitedFields(kept, donor), ...droppedCreators(kept, donor)];
}

/**
 * Each value a merge would discard: a field a trashed record holds that the kept record, as the
 * merge leaves it, holds differently.
 *
 * @param {object} kept the kept record's merge entry, with the merge's own writes applied
 * @param {object[]} donors the trashed records' merge entries
 * @returns {{field: string, value: string, from: object}[]} in donor order, then field order
 */
function droppedValues(kept, donors = []) {
  return donors.flatMap((donor) => droppedFrom(kept, donor));
}

// A trashed record's date that agrees with the kept one and says more ("2026" and "2026-05-14")
// is the kept record's own date, completed, as a truncated title is: it fills, rather than being
// kept in the note. Null when no trashed record's date does.
function moreExactDate(survivor, donors) {
  const kept = dateParts(survivor);
  if (!kept || isBlank(survivor.date)) return null;
  const donor = donors.find((entry) => {
    const parts = dateParts(entry);
    return parts && isSameType(survivor, entry) && dateHolds(parts, kept) && knownParts(parts) > knownParts(kept);
  });
  return donor ? { date: donor.date, dateSQL: donor.dateSQL } : null;
}

// The kept record as the merge leaves it: the registrar's corrections, its authors among them
// (mergeCorrectionChanges writes them before the merge), then what the merge fills.
function keptAsMerged(kept, updates, corrections, filledDate) {
  const corrected = corrections ? { ...corrections.fills, ...corrections.replacements } : {};
  const after = { ...kept, ...corrected, ...updates };
  if (corrections?.creators) after.creators = corrections.creators;
  if (filledDate && updates.date === filledDate.date) after.dateSQL = filledDate.dateSQL;
  const filledCited = citedFieldsBeyondMerge(kept.itemType).filter((field) => !isBlank(updates[field]));
  after.citedFields = { ...kept.citedFields, ...Object.fromEntries(filledCited.map((field) => [field, updates[field]])) };
  return after;
}

// Where a kept value came from: a trashed record, by its title and key, or the kept record itself,
// before the registrar's correction replaced it.
function noteSource({ from, fromName, replaced }) {
  if (replaced) return `${from.key}, before the registrar's correction`;
  return `from ${`${fromName || ''}`.trim() ? `${fromName}, ${from.key}` : from.key}`;
}

// The heading of the note that keeps what a merge would discard; it also names the note in Zotero.
const MERGE_NOTE_HEADING = 'Values from merged records';

// The section of that note holding what a Merges merge keeps from the preprint it trashes.
const PREPRINT_STAGE_HEADING = 'Preprint version';

/**
 * The note that keeps a merge's dropped values: one line per value, under its field's or creator
 * role's name, with the record it came from. The host supplies the name and the escaping (Zotero's
 * own Zotero.ItemFields and Zotero.CreatorTypes getLocalizedString, and
 * Zotero.Utilities.htmlSpecialChars), so nothing here guesses at either.
 *
 * @param {object[]} values droppedValues' entries, each with `fromName`, the source record's title
 * @param {{label: Function, escape: Function}} host the name of a value's field or role, given the
 *   value, and HTML escaping
 * @returns {string} the note's HTML, or '' when nothing was dropped
 */
function mergeNoteHtml(values = [], { label, escape }) {
  if (!values.length) return '';
  const line = (entry) => {
    const { field, value } = entry;
    return `<li><strong>${escape(label(entry) || field)}</strong>: ${escape(value).replace(/\n/g, '<br/>')} <em>(${escape(noteSource(entry))})</em></li>`;
  };
  const list = (entries) => (entries.length ? `<ul>${entries.map(line).join('')}</ul>` : '');
  const preprint = values.filter((value) => value.stage === 'preprint');
  const section = preprint.length ? `<h3>${escape(PREPRINT_STAGE_HEADING)}</h3>${list(preprint)}` : '';
  return `<h2>${MERGE_NOTE_HEADING}</h2>${list(values.filter((value) => value.stage !== 'preprint'))}${section}`;
}

// Zotero writes a manual tag with type 0 and may omit the type altogether, so an absent type is a
// manual one.
const tagTypeOf = (entry) => (typeof entry === 'string' ? 0 : Number(entry?.type) || 0);
const tagNameOf = (entry) => (typeof entry === 'string' ? entry : `${entry?.tag || ''}`);

/**
 * The tags a merge adds to the kept record, by Zotero's own rule (mergeItems.mjs:48-64, 10.0.9).
 *
 * A tag the kept record lacks is added with the trashed record's type. One it holds as a manual
 * tag is left alone. One it holds as an automatic tag is added again with the trashed record's
 * type, which upgrades it when that type is manual; an equal type would change nothing, so it is
 * not listed. Later donors see what earlier ones added, as Zotero's loop does.
 *
 * @param {object[]} keptTags the kept record's tag entries
 * @param {object[][]} donorTags each trashed record's tag entries
 * @returns {{tag: string, type: number}[]} in the order they are added
 */
function tagsToCarry(keptTags = [], donorTags = []) {
  const held = new Map(keptTags.map((entry) => [tagNameOf(entry), tagTypeOf(entry)]));
  const carried = new Map();
  for (const entry of donorTags.flat()) {
    const tag = tagNameOf(entry);
    const type = tagTypeOf(entry);
    if (!tag || held.get(tag) === 0 || held.get(tag) === type) continue;
    held.set(tag, type);
    carried.set(tag, { tag, type });
  }
  return [...carried.values()];
}

// The trashed records' collections the kept one is not in yet, as Zotero adds them (:46).
function collectionsToCarry(kept, donors) {
  const held = new Set(kept.collections || []);
  const carried = [];
  for (const id of donors.flatMap((donor) => donor.collections || [])) {
    if (held.has(id)) continue;
    held.add(id);
    carried.push(id);
  }
  return carried;
}

// Zotero keeps the earliest date added of all the records (:24-27, :73). Both are SQL datetimes
// in UTC, which order as strings, as Zotero compares them. '' when the kept record's is earliest.
function earliestDateAdded(kept, donors) {
  const earlier = donors.map((donor) => donor.dateAdded || '')
    .filter((value) => value && (!kept.dateAdded || value < kept.dateAdded))
    .sort();
  return earlier[0] || '';
}

// Zotero holds one citation key per item, so a merge keeps one. The others are named, so the
// preview says which are dropped rather than losing them silently.
function droppedCitationKeys(kept, donors, updates) {
  const keptKey = kept.citationKey || updates.citationKey || '';
  const keys = donors.map((donor) => donor.citationKey || '').filter((key) => key && key !== keptKey);
  return [...new Set(keys)];
}

/**
 * What a merge carries onto the kept record besides its fields: tags, collections, the earliest
 * date added, the citation keys it cannot keep, and the values it keeps in a note.
 *
 * The record-level half of Zotero's merge (mergeItems.mjs). A merge used to do none of it, so the
 * trashed record's tags and collections went to the Trash with it: 120 and 4 of 269 offers,
 * measured 2026-11-30. Computed from the group entries, so the preview shows exactly this.
 *
 * @param {object} kept the survivor's entry
 * @param {object[]} donors the trashed records' entries
 * @param {object} updates the fields the merge writes
 * @param {object} merged the survivor's entry as the merge leaves it, corrections and fills applied
 * @param {object|null} corrections the registrar's corrections of the survivor, whose replaced
 *   values are kept in the note before the trashed records' values
 * @returns {{tags: object[], collections: number[], dateAdded: string, droppedCitationKeys: string[],
 *   droppedValues: object[]}}
 */
function mergeCarry(kept, donors, updates = {}, merged = kept, corrections = null) {
  return {
    tags: tagsToCarry(kept.tags, donors.map((donor) => donor.tags || [])),
    collections: collectionsToCarry(kept, donors),
    dateAdded: earliestDateAdded(kept, donors),
    droppedCitationKeys: droppedCitationKeys(kept, donors, updates),
    droppedValues: [...replacedByCorrection(kept, corrections), ...droppedValues(merged, donors)]
  };
}

// A value of the kept record that the registrar's correction replaces: kept in the note, unless the
// replacement holds it (a truncated title completed). Measured 2026-12-01: two records' own titles,
// "crisprSFM (paper)" and "Vermeer (paper)", were replaced and kept nowhere.
function replacedByCorrection(kept, corrections) {
  if (!corrections) return [];
  const fields = Object.entries(corrections.replacements || {})
    .filter(([field, value]) => !isBlank(kept[field]) && !holdsValue(field, { [field]: value }, kept))
    .map(([field]) => ({ field, value: `${kept[field]}`.trim(), from: itemRef(kept), replaced: true }));
  const creators = corrections.creators && corrections.replacesCreators ? replacedCreators(kept, corrections.creators) : [];
  return [...fields, ...creators];
}

// The kept record's creators whose surname the registrar's list does not hold, by role.
function replacedCreators(kept, incoming) {
  const lacking = (kept.creators || []).filter((creator) => !keepsEverySurname([creator], incoming));
  const roleOf = (creator) => creator.creatorType || 'author';
  return [...new Set(lacking.map(roleOf))].map((role) => ({
    field: role, kind: 'creator', value: lacking.filter((creator) => roleOf(creator) === role).map(creatorName).join('; '),
    from: itemRef(kept), replaced: true
  }));
}

const quoted = (values) => values.map((value) => `"${value}"`).join(', ');
// A kept value in the preview, cut short where it is long: the note itself holds it whole.
const spokenValue = ({ field, value }) => `${field} "${value.length > 80 ? `${value.slice(0, 79)}…` : value}"`;

// The preview's part for the values a merge keeps in a note, if it keeps any.
function keptInNotePart(values) {
  const replaced = values.filter((value) => value.replaced);
  return [...trashedInNotePart(values.filter((value) => !value.replaced)), ...(replaced.length ? [`keep what the registrar's correction replaces in a note: ${replaced.map(spokenValue).join('; ')}`] : [])];
}

function trashedInNotePart(values) {
  const preprint = values.filter((value) => value.stage === 'preprint');
  const others = values.filter((value) => value.stage !== 'preprint');
  const parts = [];
  if (others.length) {
    const sources = new Set(others.map(({ from }) => from.key)).size;
    const from = sources > 1 ? `the ${sources} trashed records` : 'the trashed record';
    parts.push(`keep ${countOf(others.length, 'value')} from ${from} in a note: ${others.map(spokenValue).join('; ')}`);
  }
  if (preprint.length) {
    parts.push(`keep ${countOf(preprint.length, 'value')} of the preprint in the note, under "${PREPRINT_STAGE_HEADING}": ${preprint.map(spokenValue).join('; ')}`);
  }
  return parts;
}
const countOf = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// The preprint's PDFs a Merges merge titles by their stage (core/health.js preprintPdfRetitles).
function retitlePart(carry) {
  const retitle = carry.retitle || [];
  if (!retitle.length) return [];
  const which = retitle.length === 1 ? 'PDF' : `${retitle.length} PDFs`;
  return [`title the preprint's ${which} ${quoted([...new Set(retitle.map((entry) => entry.title))])}`];
}

/**
 * What a merge carries onto the kept record besides its fields, in the preview's words.
 *
 * One definition for both previews -- the repair-plan dialog and Reconcile Duplicates' text
 * preview, which a host that cannot open the dialog shows before it writes. Each part is said only
 * when there is something to say, except the last: every merge adds Zotero's merge-tracking
 * relation and points the library's links at the kept record, so that is said of every merge.
 *
 * @param {object} [carry] a plan's carry, as mergeCarry returns it
 * @returns {string[]} the parts, in order
 */
function describeMergeCarry(carry = {}) {
  const parts = [];
  if ((carry.tags || []).length) parts.push(`add tags: ${quoted(carry.tags.map((entry) => entry.tag))}`);
  if ((carry.collections || []).length) parts.push(`file it in ${countOf(carry.collections.length, 'more collection')}`);
  // To the day, as the item pane shows it.
  if (carry.dateAdded) parts.push(`keep the earliest date added, ${carry.dateAdded.slice(0, 10)}`);
  for (const key of carry.droppedCitationKeys || []) parts.push(`drop citation key "${key}"`);
  parts.push(...keptInNotePart(carry.droppedValues || []));
  parts.push(...retitlePart(carry));
  parts.push('links and citations to the trashed record lead to the kept one');
  return parts;
}

// ---------------------------------------------------------------------------------------------
// Which merge offers are safe: ticked when the preview opens and by Select Safe, still written only
// on Apply. The decision (2026-12-01): a merge the DOI's registrar shows to be of one paper,
// which keeps every value it would drop in a note, is safe. Measured over the 269 merge offers of a
// 5,891-record collection: 126 pass every condition below.

/**
 * The label of every merge offer, safe or for review: the safe tier needs no UI change (decided
 * 2026-11-30), so the two differ in risk only and share one rule in the preview.
 */
const MERGE_OFFER_LABEL = 'Merge duplicate records';

/**
 * Whether an action is a merge offer, under either label.
 *
 * @param {object} action a repair action
 * @returns {boolean}
 */
function isMergeOffer(action) {
  return (action?.changes || []).some((change) => change.kind === 'mergeDuplicateItems');
}

const heldCreators = (entry) => entry.creators || [];
const agreesWithRegistrar = (entry, record) => heldCreators(entry).length > 0 && surnamesAgree(heldCreators(entry), record.creators || []);

// In order; the first that fails is the reason the offer is left for review. A record must be the
// paper by its own title or authors: verifyAgainstRegistry also accepts a placeholder through
// ANOTHER record's DOI (core/registry.js confirmedForPlaceholder), which leaves that record's
// identity resting on its DOI alone.
// Shared by both kinds of merge offer.
const NO_IMPOSSIBLE_IDENTIFIER = Object.freeze([(c) => !c.entries.some((entry) => entry.carriesImpossibleIdentifier), 'a record carries an identifier shared by more records than one work can have']);
const NO_PDF_MERGE = Object.freeze([(c) => !c.pdfChange, 'the offer also merges two copies of a PDF, which are compared by their text only']);
const NO_DROPPED_CITATION_KEY = Object.freeze([(c) => !(c.plan.carry?.droppedCitationKeys || []).length, 'the merge would drop a citation key']);

const SAFE_MERGE_CONDITIONS = Object.freeze([
  NO_IMPOSSIBLE_IDENTIFIER,
  NO_PDF_MERGE,
  [(c) => c.dois.every(Boolean), 'not every record holds the DOI'],
  [(c) => new Set(c.dois).size === 1, 'the records hold different DOIs'],
  [(c) => !c.registry.unchecked?.has(c.dois[0]), 'the registrar could not be reached'],
  [(c) => Boolean(c.record), 'the registrar holds no record of the DOI'],
  [(c) => c.entries.every((entry) => verifyAgainstRegistry(entry, {}, c.registry, []).status === 'verified'), 'a record is not shown to be this paper by its own title or authors'],
  [(c) => c.entries.every((entry) => entry.creatorsRead !== false), 'a record\'s authors could not be read'],
  [(c) => !c.entries.some((entry) => heldCreators(entry).length && !agreesWithRegistrar(entry, c.record)), 'a record\'s authors disagree with the registrar\'s'],
  [(c) => c.entries.some((entry) => agreesWithRegistrar(entry, c.record)), 'no record\'s authors agree with the registrar\'s'],
  [(c) => c.entries.every((entry) => yearsAgree(entry.date, c.record.date)), 'a record\'s year differs from the registrar\'s by more than one'],
  [(c) => c.entries.some((entry) => registryVerdict(entry, c.entries.filter((other) => other !== entry), c.registry).confirmed), 'no record matches the registrar\'s record field by field'],
  NO_DROPPED_CITATION_KEY
]);

/**
 * Whether a merge offer is safe or left for review, and the sentence that says why.
 *
 * @param {object[]} entries the group's merge entries
 * @param {object} plan buildMergePlan's plan for them
 * @param {{records: Map, unchecked: Set}|null} registry the registrars' records for the offers' DOIs
 * @param {{pdfChange?: object|null}} [extra] a PDF merge the same offer carries
 * @returns {{risk: 'safe'|'review', reason: string}} the reason is '' where no registrar was asked
 */
function mergeOfferRisk(entries, plan, registry, { pdfChange = null } = {}) {
  // No registrar was asked (no resolver): the offer is what it was before, and says nothing new.
  if (!registry) return { risk: 'review', reason: '' };
  const dois = entries.map((entry) => registryDoiOf(entry));
  const record = registry?.records?.get?.(dois[0]) || null;
  const context = { entries, plan, registry, pdfChange, dois, record };
  return riskByConditions(SAFE_MERGE_CONDITIONS, context, () => `Safe: ${record.source || 'the registrar'} confirms every record is this paper, by its DOI, title, authors and year.`);
}

// The first condition that fails leaves the offer for review, and is the sentence that says why.
function riskByConditions(conditions, context, safeReason) {
  const failed = conditions.find(([holds]) => !holds(context));
  return failed ? { risk: 'review', reason: `Review: ${failed[1]}.` } : { risk: 'safe', reason: safeReason(context) };
}

// ---------------------------------------------------------------------------------------------
// The "Merges" category: a preprint merged into its published version (decided 2026-11-30: a new
// category, split into safe and review). The published record is kept and no record changes type.
// Measured 2026-12-01 over 1,488 preprint-beside-published groups of a 5,891-record collection:
// 360 hold two DOIs a registrar links (DataCite IsVersionOf 355, Crossref has-preprint 34 and
// is-preprint-of 7, overlapping).

/** The label of every Merges offer, safe or for review. */
const MERGES_LABEL = 'Merge the preprint into its published version';

const recordFor = (context, entry) => context.registry.records?.get?.(context.doiOf(entry)) || null;
const isLinked = (from, to) => (from.versionLinks || []).includes(to.DOI);

// Each record against its OWN DOI's record: a preprint and its journal version differ in year,
// often in title, so nothing is compared across the two versions but the authors.
const CROSS_TYPE_CONDITIONS = Object.freeze([
  NO_IMPOSSIBLE_IDENTIFIER,
  NO_PDF_MERGE,
  [(c) => c.entries.every((entry) => c.doiOf(entry)), 'not every record holds a DOI'],
  [(c) => c.dois.length === 2, 'the records do not hold exactly two DOIs'],
  [(c) => !c.dois.some((doi) => c.registry.unchecked?.has(doi)), 'the registrar could not be reached'],
  [(c) => c.records.length === 2, 'the registrar holds no record of one of the DOIs'],
  [(c) => Boolean(c.preprint && c.published), 'the registrar does not name one DOI a preprint and the other published'],
  [(c) => isLinked(c.preprint, c.published) || isLinked(c.published, c.preprint), 'no registrar states that the preprint is a version of the published record'],
  [(c) => c.entries.every((entry) => (entry.itemType === 'preprint') === (recordFor(c, entry).kind === 'preprint')), 'a record\'s type disagrees with its DOI'],
  // Which of two published copies of different types to keep is the user's to choose: the order
  // would decide by date added, and kept a conference paper over the journal article of one DOI.
  [(c) => new Set(c.entries.filter((entry) => entry.itemType !== 'preprint').map((entry) => entry.itemType)).size === 1, 'the published records are of different item types'],
  [(c) => c.entries.every((entry) => verifyAgainstRegistry(entry, {}, c.registry, []).status === 'verified'), 'a record is not shown to be its DOI\'s paper by its own title or authors'],
  [(c) => c.entries.every((entry) => entry.creatorsRead !== false), 'a record\'s authors could not be read'],
  [(c) => !c.entries.some((entry) => heldCreators(entry).length && !agreesWithRegistrar(entry, recordFor(c, entry))), 'a record\'s authors disagree with its registrar\'s'],
  [(c) => surnamesAgree(c.preprint.creators || [], c.published.creators || []), 'the registrars\' author lists disagree'],
  [(c) => c.entries.every((entry) => yearsAgree(entry.date, recordFor(c, entry).date)), 'a record\'s year differs from its registrar\'s by more than one'],
  [(c) => c.entries.filter((entry) => recordFor(c, entry).kind === 'published').some((entry) => registryVerdict(entry, c.entries.filter((other) => other !== entry), c.registry).confirmed), 'the published record does not match its registrar\'s record field by field'],
  NO_DROPPED_CITATION_KEY
]);

function crossTypeContext(entries, plan, registry, pdfChange) {
  const doiOf = (entry) => `${registryDoiOf(entry) || ''}`.toLowerCase();
  const dois = [...new Set(entries.map(doiOf).filter(Boolean))];
  const records = dois.map((doi) => registry.records?.get?.(doi)).filter(Boolean);
  return {
    entries, plan, registry, pdfChange, doiOf, dois, records,
    preprint: records.find((record) => record.kind === 'preprint') || null,
    published: records.find((record) => record.kind === 'published') || null
  };
}

/**
 * Whether a Merges offer -- a preprint beside its published version -- is safe or left for review,
 * and the sentence that says why. Safe only where a registrar states the link between the two DOIs
 * and each record is its own DOI's paper.
 *
 * @param {object[]} entries the group's merge entries
 * @param {object} plan buildMergePlan's plan for them, built with versionOfRecordFirst
 * @param {{records: Map, unchecked: Set}|null} registry the registrars' records for the DOIs
 * @param {{pdfChange?: object|null}} [extra] a PDF merge the same offer carries
 * @returns {{risk: 'safe'|'review', reason: string}} the reason is '' where no registrar was asked
 */
function crossTypeMergeRisk(entries, plan, registry, { pdfChange = null } = {}) {
  if (!registry) return { risk: 'review', reason: '' };
  const context = crossTypeContext(entries, plan, registry, pdfChange);
  return riskByConditions(CROSS_TYPE_CONDITIONS, context, (c) => {
    const source = isLinked(c.preprint, c.published) ? c.preprint.source : c.published.source;
    return `Safe: ${source} states that the preprint is a version of the published record, and each record is its own DOI's paper.`;
  });
}

/**
 * Which record of a duplicate group to keep, and what to carry onto it.
 *
 * The group is ordered here rather than taken as given: it arrives in Zotero's selection order,
 * by way of `groupDuplicates` seeding each component at its lowest input index, and that decided
 * both which record went to the trash and which donor's value won a field.
 *
 * The kept record follows the user's preference (keptRecordOrder). With a registry -- the
 * registrars' records for the group's DOIs -- each record is checked against its own, which is what
 * the default reads, and what the kept record's shows to be wrong is corrected before the merge
 * (decided 2026-11-30: correction first, then the merge). A field a correction writes is not also
 * filled from a trashed record.
 *
 * @param {object[]} group entries carrying the comparable and mergeable projections of each item
 * @param {object} [options] registry: lookupRegistryRecords' result, when the registrars were asked;
 *   keptRecord: one of KEPT_RECORD_PREFERENCES, the default when absent
 * @returns {{survivor: object, mergeFrom: object[], updates: object, carry: object,
 *   verification: object|null, corrections: object|null, keptBecause: string}} `carry` as
 *   `mergeCarry` returns it, `verification` as verifyAgainstRegistry does, `corrections` as
 *   registryCorrections does, and `keptBecause` the sentence the preview gives for the choice
 */
function buildMergePlan(group, { registry = null, keptRecord = DEFAULT_KEPT_RECORD, versionOfRecordFirst = false } = {}) {
  validateMergeGroup(group);
  const { ranked, keptBecause } = rankForKeeping(group, registry, keptRecord, versionOfRecordFirst);
  const [survivor, ...donors] = ranked;
  const filledDate = moreExactDate(survivor, donors);
  const carried = mergeFills(survivor, donors, filledDate, versionOfRecordFirst);
  const verification = ownVersionVerification(survivor, registry ? verifyAgainstRegistry(survivor, carried, registry, donors) : null);
  const corrections = verification?.status === 'verified' ? registryCorrections(survivor, verification.record) : null;
  const updates = withoutCorrectedFields(carried, corrections);
  const merged = keptAsMerged(survivor, updates, corrections, filledDate);
  const carry = mergeCarry(survivor, donors, updates, merged, corrections);
  return {
    survivor: itemRef(survivor), mergeFrom: donors.map(itemRef), updates,
    carry: versionOfRecordFirst ? withPreprintStage(carry, donors) : carry, verification, corrections, keptBecause
  };
}

// What the merge writes onto the kept record from the others: blank fields, blank cited fields, a
// more exact date, and for a Merges merge the preprint's arXiv line.
function mergeFills(survivor, donors, filledDate, versionOfRecordFirst) {
  const filled = { ...mergeUpdates(survivor, donors), ...citedFills(survivor, donors), ...(filledDate ? { date: filledDate.date } : {}) };
  return versionOfRecordFirst ? withArxivLine(survivor, donors, filled) : filled;
}

// A Merges merge gives the kept record Zotero's own arXiv line in Extra, as Zotero's arXiv translator
// writes it on a journal article (decided 2026-12-01). The preprint's line is copied as it stands, so
// the note, which compares against the kept record as merged, does not keep it twice; failing that,
// it is built from the preprint's arXiv id or arXiv DOI. Never a second line.
function withArxivLine(survivor, donors, updates) {
  const extra = updates.extra ?? survivor.extra ?? '';
  if (arxivExtraLine(extra)) return updates;
  const line = donors.filter((donor) => donor.itemType === 'preprint').map(preprintArxivLine).find(Boolean);
  return line ? { ...updates, extra: isBlank(extra) ? line : `${extra}\n${line}` } : updates;
}

function preprintArxivLine(preprint) {
  const id = preprint.arxivId || arxivIdOfDoi(preprint.DOI);
  return arxivExtraLine(preprint.extra) || (id ? `arXiv:${id}` : '');
}

// A Merges merge keeps what the trashed preprint holds as the paper's earlier stage: the note groups
// those values under PREPRINT_STAGE_HEADING. A value the registrar's correction replaced is the kept
// record's own, and stays where it is.
function withPreprintStage(carry, donors) {
  const preprints = new Set(donors.filter((donor) => donor.itemType === 'preprint').map((donor) => donor.key));
  const staged = (value) => (!value.replaced && preprints.has(value.from?.key) ? { ...value, stage: 'preprint' } : value);
  return { ...carry, droppedValues: carry.droppedValues.map(staged) };
}

// Whether a registrar's record is of the kept record's own version, so that it may correct it: a
// preprint registration for a record typed preprint, a published one for any other type. A
// published record holding only an arXiv id resolves to its preprint's DataCite record, whose date is
// the posting year and which has no venue; one typed preprint holding a journal's DOI resolves to the
// journal's. A record whose kind the registrar did not state is taken as before.
function isOwnVersionsRecord(entry, record) {
  if (!record?.kind) return true;
  return (entry.itemType === 'preprint') === (record.kind === 'preprint');
}

// A verified registration of the other version corrects nothing, and the preview says so rather
// than that the record matched it.
function ownVersionVerification(entry, verification) {
  if (verification?.status !== 'verified' || isOwnVersionsRecord(entry, verification.record)) return verification;
  return { ...verification, status: 'otherVersion' };
}

// A field the registrar corrects is the registrar's value, not a trashed record's.
function withoutCorrectedFields(updates, corrections) {
  if (!corrections) return updates;
  const corrected = new Set([...Object.keys(corrections.fills), ...Object.keys(corrections.replacements)]);
  return Object.fromEntries(Object.entries(updates).filter(([field]) => !corrected.has(field)));
}

/**
 * The corrections a merge plan makes, as the changes that write them, in front of the merge.
 *
 * Existing change kinds, so the preview and the applier already know them: a `setFields` that
 * replaces held values, one that fills blanks, and a `setCreators`. Each names the registrar it
 * comes from, which the preview says.
 *
 * @param {object} plan buildMergePlan's result
 * @returns {object[]} changes on the kept record, in order; none without corrections
 */
function mergeCorrectionChanges(plan = {}) {
  const corrections = plan.corrections;
  if (!corrections) return [];
  const { source } = corrections;
  const changes = [];
  if (Object.keys(corrections.replacements).length) changes.push({ kind: 'setFields', itemRef: plan.survivor, fields: corrections.replacements, overwrite: true, source });
  if (Object.keys(corrections.fills).length) changes.push({ kind: 'setFields', itemRef: plan.survivor, fields: corrections.fills, overwrite: false, source });
  if (corrections.creators) changes.push({ kind: 'setCreators', itemRef: plan.survivor, creators: corrections.creators, overwrite: Boolean(corrections.replacesCreators), source });
  return changes;
}

// What a group's members share, in the order the score weighs it, each said with its value where
// the value is what a person would check.
const SHARED_SIGNALS = Object.freeze([
  ['doi', (fp) => `the DOI ${fp.doi}`],
  ['arxivId', (fp) => `the arXiv id ${fp.arxivId}`],
  ['title', () => 'the title'],
  ['year', () => 'the year'],
  ['abstract', () => 'the abstract']
]);

// A title or abstract too short to tell papers apart is not evidence, as similarityScore has it.
function signalCounts(key, fp) {
  if (key === 'title') return isDiscriminatingTitle(fp.title);
  if (key === 'abstract') return isDiscriminatingAbstract(fp.abstract);
  return true;
}

function sharedSignals(kept, others) {
  const keptPrint = fingerprintItem(kept);
  const otherPrints = others.map(fingerprintItem);
  const shared = SHARED_SIGNALS
    .filter(([key]) => signalCounts(key, keptPrint) && otherPrints.some((fp) => sameKnownValue(keptPrint, fp, key)))
    .map(([, say]) => say(keptPrint));
  if (otherPrints.some((fp) => creatorsAgree(keptPrint.creators, fp.creators))) shared.push('an author');
  return shared;
}

function spokenList(parts) {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

// The group in keeping order, and the sentence saying why its first record is kept.
function rankForKeeping(group, registry, preference, versionOfRecordFirst = false) {
  const order = keptRecordOrder(preference, versionOfRecordFirst);
  const facts = group.map((entry) => keptRecordFacts(entry, group.filter((other) => other !== entry), registry));
  facts.sort(byKeptRecordOrder(order));
  const keptBecause = facts.length > 1 ? keptReason(facts[0], facts[1], decidingCriterion(facts[0], facts[1], order), preference) : '';
  return { ranked: facts.map((fact) => fact.entry), keptBecause };
}

/**
 * Each preference's name as Settings shows it: zoplicate's labels for its four values
 * (addon/locale/en-US/addon.ftl:43-46), and this plugin's own for the default.
 */
const KEPT_RECORD_LABELS = Object.freeze({
  latestCorrect: 'Latest Correct Version',
  earliestAdded: 'Earliest Added', latestAdded: 'Latest Added', latestModified: 'Latest Modified', mostDetailed: 'Most Detailed'
});

const PREFERENCE_REASONS = Object.freeze({
  earliestAdded: 'the kept record was added first',
  latestAdded: 'the kept record was added last',
  latestModified: 'the kept record was modified last',
  mostDetailed: 'the kept record has the most fields filled'
});

// The latest-correct order, said for the criterion that decided. `bothConfirmed` changes the last
// one: two records the registrar confirms alike differ only in when they were added.
function defaultReason(criterion, bothConfirmed) {
  if (criterion === 'confirmed') return 'The kept record is confirmed by its registrar field by field; the other is not.';
  if (criterion === 'registrarTitle') return "Both are confirmed by the registrar; the kept record holds the registrar's title, the latest version's.";
  if (criterion === 'published') return 'The kept record is the published one; the other is a preprint.';
  if (criterion === 'publishedType') return 'The kept record is the published version; the other is its preprint.';
  if (criterion === 'publishedDoi') return "The kept record holds the published DOI; the other holds its preprint's.";
  if (criterion === 'latestAdded') {
    return bothConfirmed ? 'Both are confirmed by the registrar alike, so the more recently added is kept.' : 'Neither is confirmed by a registrar over the other, so the more recently added is kept.';
  }
  return 'The records are equal on every rule, so the first by key is kept.';
}

// Why the kept record outranks the next one, read off the same order that chose it.
function keptReason(kept, next, criterion, preference) {
  if (criterion === 'trusted') return 'The other record carries an identifier found on more records than one work can have.';
  if (PREFERENCE_REASONS[criterion] && keptRecordPreference(preference) !== DEFAULT_KEPT_RECORD) {
    const label = KEPT_RECORD_LABELS[keptRecordPreference(preference)];
    if (PREFERENCE_ORDER[keptRecordPreference(preference)].includes(criterion)) return `Kept by your setting, ${label}: ${PREFERENCE_REASONS[criterion]}.`;
  }
  return defaultReason(criterion, kept.confirmed === 1 && next.confirmed === 1);
}

/**
 * A merge offer in words: what its records share, and why the one kept is kept.
 *
 * Every merge offer read "Duplicate group with 2 records." over rows that showed only a title and a
 * year, so nothing let a person judge it. What the records share is read from the same fingerprint
 * the score uses, and why the kept one is kept from the plan that chose it, so it cannot say
 * something the planner did not do.
 *
 * @param {object[]} group entries as `buildMergePlan` takes them
 * @param {object} plan buildMergePlan's result for that group
 * @returns {string} two sentences, or '' for a group of fewer than two
 */
function describeMergeOffer(group = [], plan = {}) {
  if (!Array.isArray(group) || group.length < 2) return '';
  const keptKey = plan.survivor ? itemRefKey(plan.survivor) : null;
  const kept = group.find((entry) => itemRefKey(itemRef(entry)) === keptKey) || group[0];
  const shared = sharedSignals(kept, group.filter((entry) => entry !== kept));
  const what = shared.length ? `They share ${spokenList(shared)}.` : 'They are grouped by the duplicate score.';
  return [what, plan.keptBecause].filter(Boolean).join(' ');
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
  MIN_DISCRIMINATING_ABSTRACT_LENGTH,
  CONTINUA_MIN_ABSTRACT_LENGTH,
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
  connectedComponents,
  itemRef,
  itemRefKey,
  buildMergePlan,
  KEPT_RECORD_PREFERENCES,
  KEPT_RECORD_LABELS,
  DEFAULT_KEPT_RECORD,
  keptRecordPreference,
  describeMergeOffer,
  describeMergeCarry,
  mergeNoteHtml,
  MERGE_NOTE_HEADING,
  PREPRINT_STAGE_HEADING,
  droppedValues,
  citedFieldsBeyondMerge,
  mergeOfferRisk,
  crossTypeMergeRisk,
  MERGES_LABEL,
  isMergeOffer,
  MERGE_OFFER_LABEL,
  mergeCorrectionChanges,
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
