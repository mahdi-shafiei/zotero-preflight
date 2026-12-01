((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./openalex') }
  : root.PaperReconcilerCore;
const { normalizeComparisonText, normalizeComparableTitle } = core;

// What a registry -- OpenAlex, or a DOI's registrar -- may say about a record the library holds:
// whether the work it returned is the record's own paper, and which of its values may replace the
// record's. Moved here from modules/openalex-update.js so the metadata updater and the duplicate
// merge share one definition of each.

// "arXiv" in a venue field is not a venue, it is the absence of one, written there by whatever
// imported the preprint. Matched on the leading token so "arXiv e-prints" and "arxiv.org" are
// caught while a journal whose name merely mentions arXiv later is not.
const PLACEHOLDER_VENUE_RX = /^arxiv\b/i;

/**
 * Whether OpenAlex's value for a field may replace what the library already holds.
 *
 * One rule for every field -- fill when blank, or replace everything under showReplacements --
 * could not reach the two cases that matter: a title an importer truncated, and a venue still
 * reading "arXiv" after the article was published. Neither field is blank, so neither was ever
 * offered. Turning showReplacements on reached both and also accepted a SHORTER title and FEWER
 * authors, which is how a curated record gets worse.
 *
 * So the rules are per field, each named for the failure it prevents (after the cited
 * pipeline's emit.py). A field with no rule of its own keeps fill-when-missing, which is the
 * conservative default it already had.
 *
 * @param {string} field
 * @param {unknown} currentValue what the library holds
 * @param {unknown} incomingValue what OpenAlex says
 * @returns {boolean} whether to offer the replacement; filling a blank is decided by the caller
 */
function replacesExistingValue(field, currentValue, incomingValue) {
  const held = `${currentValue ?? ''}`.trim();
  const incoming = `${incomingValue ?? ''}`.trim();
  if (field === 'title') {
    // Corroborated and not shorter. Containment is the corroboration: OpenAlex restoring a
    // subtitle the importer dropped reads as the stored title plus more. A longer title that does
    // not contain the stored one is a different work, and a shorter one is the truncation
    // arriving from the other side.
    const heldKey = normalizeComparableTitle(held);
    const incomingKey = normalizeComparableTitle(incoming);
    return Boolean(heldKey) && incomingKey.includes(heldKey) && incoming.length >= held.length;
  }
  if (field === 'publicationTitle') return PLACEHOLDER_VENUE_RX.test(held);
  // year (carried by date), volume, issue, pages, abstract and everything else: missing only.
  return false;
}

/**
 * Whether OpenAlex's author list may replace the item's.
 *
 * "Longer" rather than "the item has none", which it subsumes: the case this is for is a record
 * imported as "He et al." against a list of four. Equal length is not an improvement, and shorter
 * is the truncation arriving from the other side.
 *
 * @param {unknown[]} currentCreators
 * @param {unknown[]} incomingCreators
 * @returns {boolean}
 */
function acceptsIncomingCreators(currentCreators = [], incomingCreators = []) {
  const incoming = Array.isArray(incomingCreators) ? incomingCreators : [];
  const held = Array.isArray(currentCreators) ? currentCreators : [];
  return incoming.length > held.length;
}

/**
 * Is the work this lookup returned the record's own paper, as far as the titles can tell?
 *
 * Every field an update offers is another work's value, so the update is a repair only if that
 * work IS the record's paper. The title route asked: an equal title, a compatible year and a shared
 * author. The DOI route never did -- it trusted the record's DOI -- and the 2026-11-29 audit of
 * 1,870 records a pipeline had resolved by title found 75 holding another paper's DOI. A record
 * that kept its own title shows the error plainly, so the titles are compared here:
 *
 *   'consistent'   -- the same content words, or one title the other cut short (truncation keeps
 *                     the start), or nothing to compare;
 *   'contradicted' -- the record's title identifies a work and the registry's either is too short
 *                     to be that title or shares fewer than half of the shorter title's content
 *                     words: the DOI and the title name different works;
 *   'undecided'    -- everything between: a retitled or reworded version, a typo, a title too
 *                     generic to tell, or an author-year label such as "Camerer 2017".
 *
 * Measured by replaying the DOI route over the audit's 1,870 records, each answered with the
 * registry record of its DOI: of 1,115 whose DOI their own link confirmed, 9 are reported -- and 7
 * of those 9 hold a DOI that is not the paper their title names, because the list they came from
 * linked another paper's DOI. Of the 75 holding another paper's DOI, 20 are reported, and 3 are
 * still offered pre-ticked where 8 were before; those had had their title rewritten to the wrong
 * paper's too, which no title comparison can see (core/link-identity.js reads their links instead).
 * The figures are in-sample: the rule's shape was chosen on these records, though its thresholds
 * (half the words, the repository's three-word floor, truncation keeping the start) were not fitted
 * to them. A containment test was tried first and rejected on the same records: it reported 45 of
 * the link-confirmed ones,
 * every typo and rewording among them, and it could not tell a title cut short from a different
 * paper's title that happens to end with it ("Generative adversarial neural operators" inside
 * "Development of Synthetic Ground-Motion Records through Generative Adversarial Neural Operators").
 *
 * A title-route match is 'undecided' by construction: its identity rests on the title itself, so
 * the title cannot also be the corroboration.
 *
 * @param {object} [current] the record's own metadata (zoteroItemToMetadata)
 * @param {object} [incoming] what the lookup returned
 * @returns {'consistent'|'undecided'|'contradicted'}
 */
function identityEvidence(current = {}, incoming = {}) {
  if (incoming.matchSource === 'title') return 'undecided';
  if (incoming.matchSource !== 'doi') return 'consistent';
  return doiTitleEvidence(`${current.title || ''}`, incoming.title);
}

/**
 * The DOI route's verdict from the two titles alone, as identityEvidence documents it.
 *
 * Exported for the duplicate merge, which checks a registrar's record by its DOI and so has two
 * titles and no match source to pass.
 *
 * @param {string} heldTitle the record's own title
 * @param {string} registryTitle the title the registry holds for the record's DOI
 * @returns {'consistent'|'undecided'|'contradicted'}
 */
function doiTitleEvidence(heldTitle, registryTitle) {
  const registryWords = contentWords(registryTitle);
  const heldVariants = titleVariants(heldTitle).map(contentWords).filter((words) => words.length);
  if (!registryWords.length || !heldVariants.length) return 'consistent';
  if (heldVariants.some((words) => titlesCorroborate(words, registryWords))) return 'consistent';
  if (AUTHOR_YEAR_LABEL_RX.test(heldTitle) || heldVariants[0].length < MIN_IDENTIFYING_WORDS) return 'undecided';
  return titlesContradict(heldVariants, registryWords) ? 'contradicted' : 'undecided';
}

// Words that carry no identity, and a trailing plural "s": "networks" and "network" are one word
// here, and so are "for" and nothing.
const TITLE_STOP_WORDS = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'in', 'on', 'to', 'with', 'by', 'from',
  'via', 'using', 'at', 'as', 'is', 'are', 'we', 'our', 'its', 'into']);
// The repository's title floor (core/common.js MIN_DISCRIMINATING_TITLE_WORDS), counted here on
// content words, since the stop words above carry no identity.
const MIN_IDENTIFYING_WORDS = 3;
// A list's label for a paper, not its title: "Camerer 2017", "Li et al 2018", "Strupler & Wilkinson
// 2017". It names the paper without being able to confirm or refute a DOI.
const AUTHOR_YEAR_LABEL_RX = /^\s*\p{Lu}[\p{L}'-]+(?:\s+(?:et al\.?|and|&)\s*[\p{L}'-]*)?,?\s+(?:19|20)\d\d[a-z]?\s*$/u;

function contentWords(title) {
  return normalizeComparisonText(title || '').split(' ')
    .filter((word) => word && !TITLE_STOP_WORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
}

// The stored title and, for a list's "Tool: paper title" entry, the part after the prefix -- the
// prefix is the list's label, not the paper's.
function titleVariants(title = '') {
  const raw = `${title || ''}`.replace(/^\s*-\s*/, '');
  const colon = raw.indexOf(': ');
  return colon > 0 ? [raw, raw.slice(colon + 2)] : [raw];
}

// The same content words, or one title the other cut short: truncation keeps a title's start, so
// the shorter must be the start of the longer and long enough to identify a work on its own.
function titlesCorroborate(left, right) {
  const leftSet = new Set(left);
  if (leftSet.size === new Set(right).size && right.every((word) => leftSet.has(word))) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return shorter.length >= MIN_IDENTIFYING_WORDS && shorter.every((word, index) => longer[index] === word);
}

// The registry's title is too short to be a title that identifies a work, or no variant of the
// record's shares half of the shorter title's content words with it.
function titlesContradict(heldVariants, registryWords) {
  if (new Set(registryWords).size < MIN_IDENTIFYING_WORDS) return true;
  return heldVariants.every((words) => sharedShare(words, registryWords) < 0.5);
}

function sharedShare(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (Math.min(leftSet.size, rightSet.size) < MIN_IDENTIFYING_WORDS) return 0;
  let shared = 0;
  for (const word of leftSet) if (rightSet.has(word)) shared += 1;
  return shared / Math.min(leftSet.size, rightSet.size);
}

const registryApi = {
  replacesExistingValue,
  acceptsIncomingCreators,
  identityEvidence,
  doiTitleEvidence
};

if (typeof module !== 'undefined' && module.exports) module.exports = registryApi;
// Extend the shared namespace in place rather than rebuilding it: files capture this object once
// at load time (see core/metadata.js).
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, registryApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// core/metadata.js for why this is not `globalThis`.
})(this);
