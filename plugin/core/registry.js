((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./preprints'), ...require('./openalex') }
  : root.PaperReconcilerCore;
const { normalizeComparisonText, normalizeComparableTitle, sanitizeFieldText, isDiscriminatingTitle, extractYear } = core;
// core/preprints.js loads before this file (bootstrap.js's script list): which DOIs a preprint server holds.
const { isPreprintDoi } = core;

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
 * author. The DOI route never did -- it trusted the record's DOI -- and a 2026-11-29 review of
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
 * Measured by replaying the DOI route over the 1,870 reviewed records, each answered with the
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

// ---------------------------------------------------------------------------------------------
// A DOI's registrar, read into one shape. A merge corrects a record from its registrar's record, so
// Crossref's and DataCite's JSON are both reduced to the fields a correction can write. Both keep a
// person's given and family names apart, which is what lets a record whose authors a PDF import
// garbled be corrected rather than guessed at.

// arXiv registers every deposit at DataCite under this prefix (info.arxiv.org/help/doi).
const ARXIV_DOI_PREFIX = '10.48550/arxiv.';

// A DOI written as a link or with its scheme, as a record sometimes holds it.
const DOI_PREFIX_RX = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i;

/**
 * The DOI a record's registrar holds it under: its own DOI, or arXiv's for a bare arXiv id.
 *
 * @param {object} [entry] a record with DOI and arxivId
 * @returns {string} the DOI in lower case, or '' when the record has neither
 */
function registryDoiOf({ DOI = '', arxivId = '' } = {}) {
  const doi = `${DOI || ''}`.trim().replace(DOI_PREFIX_RX, '').toLowerCase();
  if (doi) return doi;
  return arxivId ? `${ARXIV_DOI_PREFIX}${`${arxivId}`.toLowerCase()}` : '';
}

const firstOf = (value) => (Array.isArray(value) ? value[0] : value) || '';
// A registry value as text: absent, null and numbers read the same as the library's fields.
const textOf = (value) => (value === undefined || value === null ? '' : `${value}`);

function personOrName(given, family, name) {
  if (family) return { creatorType: 'author', firstName: `${given || ''}`.trim(), lastName: `${family}`.trim() };
  return { creatorType: 'author', name: `${name || ''}`.trim() };
}

// Crossref's date-parts is [[year, month, day]] with any tail missing, as YYYY, YYYY-MM or
// YYYY-MM-DD.
function crossrefDate(issued) {
  const [year, month, day] = issued?.['date-parts']?.[0] || [];
  if (!year) return '';
  return [year, month, day].filter(Boolean).map((part, index) => (index ? `${part}`.padStart(2, '0') : `${part}`)).join('-');
}

// A DOI's version links, as a registrar states them: the other versions of the same work. Measured
// 2026-12-01 over 1,488 preprint-beside-published groups: DataCite IsVersionOf (an arXiv record
// naming the journal or proceedings DOI) linked 355, Crossref has-preprint 34 and is-preprint-of 7.
const CROSSREF_VERSION_RELATIONS = Object.freeze(['is-preprint-of', 'has-preprint', 'is-version-of', 'has-version']);
const DATACITE_VERSION_RELATIONS = new Set(['IsVersionOf', 'HasVersion', 'IsPreviousVersionOf', 'IsNewVersionOf']);

const linkedDoi = (value) => textOf(value).toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '');

function crossrefVersionLinks(relation = {}) {
  return CROSSREF_VERSION_RELATIONS.flatMap((kind) => relation[kind] || [])
    .filter((entry) => textOf(entry['id-type']).toLowerCase() === 'doi')
    .map((entry) => linkedDoi(entry.id));
}

// A preprint by the registrar's own type -- Crossref's posted-content of subtype preprint, DataCite's
// Preprint -- or by its DOI. arXiv's DataCite record is typed Text / Article (asked 2026-12-01,
// 10.48550/arxiv.2306.17396), so its DOI is what says preprint (core/preprints.js isPreprintDoi).
const recordKind = (isPreprintType, DOI) => (isPreprintType || isPreprintDoi(DOI) ? 'preprint' : 'published');

/**
 * One Crossref work (api.crossref.org/works, `message.items[]`) as a registry record.
 *
 * @param {object} work
 * @returns {object} source, type, kind (preprint or published), versionLinks, DOI, title, creators,
 *   date, publicationTitle, volume, issue, pages
 */
function crossrefWorkToRecord(work = {}) {
  const DOI = `${work.DOI || ''}`.toLowerCase();
  return {
    source: 'Crossref',
    type: `${work.type || ''}`,
    kind: recordKind(work.type === 'posted-content' && work.subtype === 'preprint', DOI),
    versionLinks: crossrefVersionLinks(work.relation || {}),
    DOI,
    title: sanitizeFieldText(firstOf(work.title)),
    creators: (work.author || []).map((author) => personOrName(author.given, author.family, author.name)),
    date: crossrefDate(work.issued),
    publicationTitle: sanitizeFieldText(firstOf(work['container-title'])),
    volume: `${work.volume || ''}`,
    issue: `${work.issue || ''}`,
    pages: `${work.page || ''}`
  };
}

function dataciteCreator(creator = {}) {
  const personal = creator.nameType !== 'Organizational';
  return personal ? personOrName(creator.givenName, creator.familyName, creator.name) : personOrName('', '', creator.name);
}

function datacitePages(container = {}) {
  return [container.firstPage, container.lastPage].filter(Boolean).join('-');
}

/**
 * One DataCite deposit (api.datacite.org/dois, `data[]`) as a registry record.
 *
 * @param {object} item
 * @returns {object} the same shape as crossrefWorkToRecord's
 */
function dataciteToRecord(item = {}) {
  const attributes = item.attributes || {};
  const container = attributes.container || {};
  const DOI = textOf(attributes.doi || item.id).toLowerCase();
  const versionLinks = (attributes.relatedIdentifiers || [])
    .filter((entry) => DATACITE_VERSION_RELATIONS.has(entry.relationType) && textOf(entry.relatedIdentifierType).toUpperCase() === 'DOI')
    .map((entry) => linkedDoi(entry.relatedIdentifier));
  return {
    source: 'DataCite',
    type: textOf(attributes.types?.resourceTypeGeneral),
    kind: recordKind(attributes.types?.resourceTypeGeneral === 'Preprint', DOI),
    versionLinks,
    DOI,
    title: sanitizeFieldText(firstOf(attributes.titles).title),
    creators: (attributes.creators || []).map(dataciteCreator),
    date: textOf(attributes.publicationYear),
    publicationTitle: sanitizeFieldText(container.title),
    volume: textOf(container.volume),
    issue: textOf(container.issue),
    pages: datacitePages(container)
  };
}

// ---------------------------------------------------------------------------------------------
// What a registrar's record may correct on the record a merge keeps. A correction is written, so
// each rule says why the registrar's value is the better one, and anything the rules do not cover
// is left as the library holds it.

// What an initial is, by Zotero's own rule rather than one of ours: cleanAuthor in zotero/utilities
// at 1dd38e27, the commit Zotero 10.0.9 ships (utilities.js:231-232 and :263-266). A part is an
// initial when it is one capital (`initialRe`); a given name written in capitals is initials when
// it is under four characters and the surname is not in capitals too ("Smith, JZ", not "WANG, LI").
// Zotero lists A-Z and Cyrillic; \p{Lu} also takes Greek and accented capitals.
//
// The pattern this replaces matched any word in capitals, so "WANG" read as an initial and was
// dropped from a surname comparison, and "TEAM" read as initials in a given name.
const ONE_CAPITAL_RX = /^-?\p{Lu}$/u;
const CAPITALS_RX = /^\p{Lu}+$/u;

// "R.", "S.-A.", "P.-Y.", "A. P.": every part one capital. Split as Zotero splits a first name: on
// spaces and points, and before a hyphen.
function isRunOfInitials(text) {
  const parts = text.split(/(?:[\s.]+|(?=-))/).filter(Boolean);
  return parts.length > 0 && parts.every((part) => ONE_CAPITAL_RX.test(part));
}

// A PDF import often leaves the next token after a ";" in the given name ("T.;", "J.; De"): the
// given name is what precedes it.
const givenText = (text) => `${text || ''}`.split(';')[0].trim();

function isGivenNameInitials(given, surname) {
  const text = givenText(given);
  if (!text) return false;
  if (isRunOfInitials(text)) return true;
  return CAPITALS_RX.test(text) && text.length < 4 && surname.toUpperCase() !== surname;
}

// A single-field creator's text. A snapshot carries it as `name`; a live Zotero item's
// getCreators() returns its own records, which mark it fieldMode 1 and keep it in lastName.
function singleFieldName(creator = {}) {
  if (creator.name !== undefined) return `${creator.name || ''}`.trim();
  return creator.fieldMode === 1 ? `${creator.lastName || ''}`.trim() : null;
}

// A creator whose given name -- or, for a one-field name, the whole name -- is only initials.
function isInitialsOnly(creator) {
  const single = singleFieldName(creator);
  if (single !== null) return isRunOfInitials(givenText(single));
  return isGivenNameInitials(creator.firstName, `${creator.lastName || ''}`.trim());
}

// The garbled shape is "every later given name is the next person's initial", so at least half of
// the later creators carry initials for a given name. Chosen from that definition, not fitted: a
// list whose later names are mostly full is a different list. Measured 2026-12-01 over a
// collection of 5,891 records, the test then accepts 124 lists, the 124 read as garbled, where
// "any one initial" accepted 129, four of them software or organisation author lists.
const GARBLED_INITIALS_SHARE = 0.5;

/**
 * Whether an author list has the shape a PDF import garbles it into.
 *
 * Measured 2026-11-30 on a collection holding every record Zotero flags as a duplicate: the first
 * author arrives as a bare single-field surname, and every later given name is the NEXT person's
 * initial ("Merzbacher, T." for Charlotte Merzbacher), often with a trailing initial on its own.
 * The surnames survive; the given names do not. 106 of the records checked held this shape.
 *
 * @param {object[]} creators a snapshot's or a live item's creators
 * @returns {boolean}
 */
function isGarbledCreatorList(creators = []) {
  if (creators.length < 2) return false;
  const first = singleFieldName(creators[0]);
  if (!first || /\s/.test(first)) return false;
  const later = creators.slice(1);
  return later.filter(isInitialsOnly).length >= later.length * GARBLED_INITIALS_SHARE;
}

// German transliteration, so "Fuegger" and "Függer" meet once diacritics are folded.
const TRANSLITERATION_RX = /([aou])e/g;

// A creator's surname: a single-field name whole, otherwise the last name. Blank where the creator
// is only an initial ("J.", "R", or "A., P." with the initial in the last name), which names
// nobody; "WANG" is a surname. The given name plays no part: "Smith, J." is Smith whether J. is the
// right initial or, in a garbled list, the next person's.
function surnameOf(creator) {
  const surname = singleFieldName(creator) ?? `${creator.lastName || ''}`.trim();
  return isRunOfInitials(surname) ? '' : surname;
}

function surnameTokens(creators = []) {
  const tokens = new Set();
  for (const creator of creators) {
    for (const token of normalizeComparisonText(surnameOf(creator)).replace(TRANSLITERATION_RX, '$1').split(' ')) {
      if (token.length > 1) tokens.add(token);
    }
  }
  return tokens;
}

// At least this share of the shorter list's surnames must appear in the other. Chosen, not fitted:
// it tolerates one late difference in a list of five, a compound surname split two ways, and a
// particle one side keeps apart -- the cases measured against the registrars on 2026-11-30 -- and
// nothing looser.
const SURNAME_AGREEMENT = 0.8;

/**
 * Whether two author lists name the same people, by surname.
 *
 * Tolerant on purpose: compared on exact ordered names, 33 correct records read as wrong, for
 * particles ("Impe" / "van Impe"), compound surnames ("Hernández" / "Venegas"), transliteration
 * ("Froehlich" / "Fröhlich"), trailing initials and long lists.
 *
 * @param {object[]} held the record's creators
 * @param {object[]} incoming the registrar's creators
 * @returns {boolean}
 */
function surnamesAgree(held = [], incoming = []) {
  const heldTokens = surnameTokens(held);
  const incomingTokens = surnameTokens(incoming);
  const [shorter, longer] = heldTokens.size <= incomingTokens.size ? [heldTokens, incomingTokens] : [incomingTokens, heldTokens];
  if (!shorter.size) return false;
  let shared = 0;
  for (const token of shorter) if (longer.has(token)) shared += 1;
  return shared / shorter.size >= SURNAME_AGREEMENT;
}

/**
 * Whether the registrar's author list may replace the record's.
 *
 * Where the record has none; where it holds a garbled list whose surnames the registrar's agree
 * with; or where the registrar's is longer (acceptsIncomingCreators), agrees, and keeps every
 * surname the record holds. A clean list of the same people is never rewritten, and a clean list
 * is only ever extended.
 *
 * @param {object[]} held the record's creators
 * @param {object[]} incoming the registrar's creators
 * @returns {boolean}
 */
function acceptsRegistryCreators(held = [], incoming = []) {
  if (!incoming.length) return false;
  if (!held.length) return true;
  if (isGarbledCreatorList(held)) return surnamesAgree(held, incoming);
  return acceptsIncomingCreators(held, incoming) && surnamesAgree(held, incoming) && keepsEverySurname(held, incoming);
}

// A clean list is extended, never re-spelt: every surname it holds must survive in the list that
// replaces it. surnamesAgree's tolerance says two lists name the same people; it does not license
// writing a different spelling over a correct one. Measured: a registrar record swapping one
// author's given and family names ("Kristy, Chang Yi Wen") while adding a missing author agrees on
// five of six surnames, and taking it would write the swap over "Chang".
/**
 * Whether every surname in one creator list survives in another, token by token after the
 * repository's comparison fold; an initials-only surname holds nothing to lose.
 *
 * @param {object[]} held the creators whose surnames must survive
 * @param {object[]} incoming the creators they must survive in
 * @returns {boolean}
 */
function keepsEverySurname(held, incoming) {
  const kept = surnameTokens(incoming);
  return [...surnameTokens(held)].every((token) => kept.has(token));
}

const BASE_CORRECTABLE_FIELDS = Object.freeze(['title', 'date']);
const JOURNAL_FIELDS = Object.freeze(['publicationTitle', 'volume', 'issue', 'pages']);
// A registrar's journal fields belong on a journal article, and on nothing else: a preprint has no
// publicationTitle, and a conference paper's venue is a different field.
const JOURNAL_RECORD_TYPES = new Set(['journal-article', 'JournalArticle']);

function correctableFields(entry, record) {
  const journal = entry.itemType === 'journalArticle' && JOURNAL_RECORD_TYPES.has(record.type);
  return journal ? [...BASE_CORRECTABLE_FIELDS, ...JOURNAL_FIELDS] : BASE_CORRECTABLE_FIELDS;
}

// A title the registrar holds equally, case and punctuation aside, is not replaced: that would
// trade the library's casing for the registrar's, which is sometimes upper case throughout.
function sameTitle(held, incoming) {
  return normalizeComparableTitle(held) === normalizeComparableTitle(incoming);
}

// A title too short to name a paper -- "ESMC (paper)", "Vermeer (paper)" -- is a label, not a
// title, by the repository's own floor (isDiscriminatingTitle).
function isPlaceholderTitle(title) {
  return !isDiscriminatingTitle(normalizeComparisonText(title || ''));
}

function fieldCorrection(field, held, incoming) {
  if (!incoming) return null;
  if (!held) return 'fill';
  if (held === incoming || (field === 'title' && sameTitle(held, incoming))) return null;
  // A placeholder is replaced by the paper's title: verifyAgainstRegistry only accepts a record
  // for a placeholder once the authors have confirmed it.
  if (field === 'title' && isPlaceholderTitle(held)) return 'replace';
  return replacesExistingValue(field, held, incoming) ? 'replace' : null;
}

/**
 * What a registrar's record corrects on the record a merge keeps.
 *
 * A blank field is filled. A held value is replaced only where replacesExistingValue allows it --
 * a title only by one that contains it and is not shorter, so a later version's title never
 * replaces an earlier one's; a venue only when it is a placeholder. Authors by
 * acceptsRegistryCreators.
 *
 * @param {object} entry the kept record's merge entry
 * @param {object} record the registrar's record, already shown to be this paper
 * @returns {{fills: object, replacements: object, creators: object[]|null, source: string}}
 */
function registryCorrections(entry = {}, record = {}) {
  const creators = entry.creatorsRead === false ? { creators: null } : creatorCorrection(entry.creators || [], record.creators || []);
  return { ...fieldCorrections(entry, record), ...creators, source: textOf(record.source) };
}

function fieldCorrections(entry, record) {
  const fills = {};
  const replacements = {};
  for (const field of correctableFields(entry, record)) {
    const verdict = fieldCorrection(field, textOf(entry[field]).trim(), textOf(record[field]).trim());
    if (verdict === 'fill') fills[field] = record[field];
    if (verdict === 'replace') replacements[field] = record[field];
  }
  return { fills, replacements };
}

function creatorCorrection(held, incoming) {
  if (!acceptsRegistryCreators(held, incoming)) return { creators: null };
  return { creators: incoming, replacesCreators: held.length > 0 };
}

/**
 * Whether the registrar's record for the kept record's DOI is the paper of that DOI.
 *
 * The DOI is the kept record's own, or the one the merge carries onto it, or arXiv's for a bare
 * arXiv id. 'verified' where the kept record confirms it -- its title corroborates the registrar's,
 * or its title is a placeholder and its authors agree -- or, for a kept PLACEHOLDER only, where
 * another record holding the same DOI confirms it: measured 2026-11-30, every kept placeholder
 * record had no authors, while the other record held the same DOI, the title and the authors. A
 * kept record with a real title that does not corroborate is another version's (the registrar
 * holds the latest), and taking that version's authors under this one's title made three records
 * of no version at all. So that is 'differentTitle', and nothing is corrected. An unreachable
 * registrar is 'unchecked', never 'unregistered'.
 *
 * @param {object} entry the kept record's merge entry
 * @param {object} updates the fields the merge carries onto it
 * @param {{records: Map, unchecked: Set}} registry what lookupRegistryRecords returned
 * @param {object[]} [others] the other records' merge entries
 * @returns {{status: string, DOI?: string, source?: string, record?: object}}
 */
function verifyAgainstRegistry(entry = {}, updates = {}, registry = {}, others = []) {
  const DOI = registryDoiOf({ DOI: entry.DOI || updates.DOI, arxivId: entry.arxivId });
  if (!DOI) return { status: 'noIdentifier' };
  const found = registryAnswer(DOI, registry);
  if (!found.record) return found;
  const verified = isSamePaper(entry, found.record) || confirmedForPlaceholder(entry, others, DOI, found.record);
  return { status: verified ? 'verified' : 'differentTitle', DOI, source: found.record.source, record: found.record };
}

// A placeholder belongs to no version, so another record holding the same DOI may confirm it.
function confirmedForPlaceholder(entry, others, DOI, record) {
  if (!isPlaceholderTitle(entry.title)) return false;
  return others.some((other) => registryDoiOf(other) === DOI && isSamePaper(other, record));
}

// The titles corroborate; or the record's title is only a placeholder, which can neither confirm
// nor refute a DOI, and the authors the scan read agree with the registrar's.
function isSamePaper(entry, record) {
  if (doiTitleEvidence(textOf(entry.title), textOf(record.title)) === 'consistent') return true;
  if (!isPlaceholderTitle(entry.title) || entry.creatorsRead === false) return false;
  return surnamesAgree(entry.creators || [], record.creators || []);
}

/**
 * Whether the registrar confirms a record field by field, and whether it holds the registrar's title.
 *
 * Confirmed means every field the record holds and the registrar holds too agrees: the title (it is
 * this DOI's paper, and not a placeholder), the authors (read, not garbled, the same people), the
 * year (within one: an online date and an issue date straddle a year end), and the journal, volume,
 * issue and pages the registrar keeps for a journal record. A field the record leaves blank is not
 * wrong, so it does not count against it (decided 2026-12-01: the kept record is the latest one
 * whose every field is verified). The registrar holds the LATEST version's title, so holding it is what
 * marks the latest version among confirmed records.
 *
 * @param {object} entry a record's merge entry
 * @param {object[]} others the other records' merge entries
 * @param {{records: Map, unchecked: Set}} registry what lookupRegistryRecords returned
 * @returns {{confirmed: boolean, holdsRegistrarTitle: boolean}}
 */
function registryVerdict(entry = {}, others = [], registry = {}) {
  const verification = verifyAgainstRegistry(entry, {}, registry, others);
  const confirmed = verification.status === 'verified' && isConfirmedFieldByField(entry, verification.record);
  return { confirmed, holdsRegistrarTitle: confirmed && sameTitle(textOf(entry.title), textOf(verification.record.title)) };
}

function isConfirmedFieldByField(entry, record) {
  if (isPlaceholderTitle(entry.title) || entry.creatorsRead === false) return false;
  return authorsConfirmed(entry.creators || [], record.creators || [])
    && yearsAgree(entry.date, record.date)
    && correctableFields(entry, record).every((field) => fieldAgrees(field, textOf(entry[field]).trim(), textOf(record[field]).trim()));
}

function authorsConfirmed(held, incoming) {
  if (!held.length || isGarbledCreatorList(held)) return false;
  return !incoming.length || surnamesAgree(held, incoming);
}

/**
 * Whether two dates' years are within one of each other: an online date and an issue date straddle
 * a year end. A date with no year disagrees with nothing.
 *
 * @param {string} heldDate the record's date
 * @param {string} incomingDate the registrar's date
 * @returns {boolean}
 */
function yearsAgree(heldDate, incomingDate) {
  const held = Number(extractYear(textOf(heldDate)));
  const incoming = Number(extractYear(textOf(incomingDate)));
  return !held || !incoming || Math.abs(held - incoming) <= 1;
}

// The year is compared by yearsAgree, and the title by verifyAgainstRegistry; the journal by
// containment, as a title is (replacesExistingValue), so PubMed's "Journal of visualized
// experiments : JoVE" is the registrar's "Journal of Visualized Experiments"; pages whatever dash
// they use.
const FIELD_KEYS = Object.freeze({
  publicationTitle: (value) => normalizeComparableTitle(value),
  pages: (value) => value.replace(/[‐-―−]/g, '-').replace(/\s+/g, '')
});

function fieldAgrees(field, held, incoming) {
  if (field === 'title' || field === 'date' || !held || !incoming) return true;
  const key = FIELD_KEYS[field] || ((value) => value);
  const [a, b] = [key(held), key(incoming)];
  return field === 'publicationTitle' ? a.includes(b) || b.includes(a) : a === b;
}

// What the registrars said about one DOI: a record, nothing, or nothing because none answered.
function registryAnswer(DOI, { records = new Map(), unchecked = new Set() } = {}) {
  if (unchecked.has(DOI)) return { status: 'unchecked', DOI };
  const record = records.get(DOI);
  return record ? { record } : { status: 'unregistered', DOI };
}

// The corrected fields in a person's words, in the order the preview lists them.
const SPOKEN_FIELDS = Object.freeze({ title: 'title', date: 'date', publicationTitle: 'journal', volume: 'volume', issue: 'issue', pages: 'pages' });

function correctedParts(corrections) {
  const fields = Object.keys({ ...corrections.replacements, ...corrections.fills });
  const parts = Object.keys(SPOKEN_FIELDS).filter((field) => fields.includes(field)).map((field) => SPOKEN_FIELDS[field]);
  return corrections.creators ? [...parts, 'authors'] : parts;
}

function spoken(parts) {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const VERIFICATION_SENTENCES = Object.freeze({
  differentTitle: (v) => `The registered record at ${v.source} for its DOI has a different title, so nothing is corrected from it.`,
  otherVersion: (v) => `The registered record at ${v.source} for its identifier is another version's, so nothing is corrected from it.`,
  unchecked: () => 'Its DOI could not be checked against its registrar, so nothing was corrected.',
  unregistered: () => 'Its DOI was not found at Crossref or DataCite: no registrar holds it, so nothing was corrected.'
});

/**
 * What the check against the registrar found, in one sentence for the offer's detail.
 *
 * @param {object|null} verification verifyAgainstRegistry's result, or null when nothing was asked
 * @param {object|null} corrections registryCorrections' result
 * @returns {string} '' when there was nothing to check
 */
function describeVerification(verification, corrections) {
  if (!verification || verification.status === 'noIdentifier') return '';
  const say = VERIFICATION_SENTENCES[verification.status];
  if (say) return say(verification);
  const parts = corrections ? correctedParts(corrections) : [];
  const found = parts.length ? `corrects the ${spoken(parts)}` : 'nothing to correct';
  return `Checked against the registered record at ${verification.source}: ${found}.`;
}

const registryApi = {
  replacesExistingValue,
  acceptsIncomingCreators,
  identityEvidence,
  doiTitleEvidence,
  registryDoiOf,
  crossrefWorkToRecord,
  dataciteToRecord,
  isGarbledCreatorList,
  surnamesAgree,
  keepsEverySurname,
  yearsAgree,
  acceptsRegistryCreators,
  registryCorrections,
  verifyAgainstRegistry,
  registryVerdict,
  describeVerification
};

if (typeof module !== 'undefined' && module.exports) module.exports = registryApi;
// Extend the shared namespace in place rather than rebuilding it: files capture this object once
// at load time (see core/metadata.js).
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, registryApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// core/metadata.js for why this is not `globalThis`.
})(this);
