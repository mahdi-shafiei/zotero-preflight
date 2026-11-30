((root) => {
const common = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./common')
  : root.PaperReconcilerCore;
// isDiscriminatingTitle is read from common rather than core/duplicates.js: Zotero loads this file
// before duplicates (bootstrap.js's script list), so a destructure from there would be undefined
// in Zotero while the Node tests stayed green. tests/title-gate-short-titles.test.js loads this
// file the way Zotero does to keep that true.
const { fetchJsonWithRetry, sanitizeFieldText, normalizeComparisonText, withRequestHeaders,
  isDiscriminatingTitle } = common;

/**
 * One DOI reduced to the key two DOIs are compared ON.
 *
 * Both sides of a comparison have to pass through this, or the comparison is a coin toss: Zotero
 * stores a DOI bare, `doi:`-prefixed or as a doi.org URL, in any case, and a registry answers in
 * whichever form it likes. It was named for OpenAlex because that was its first caller; it is used
 * by the preprint-linkage match in core/duplicate-classes.js too, where the item's own DOI is
 * keyed with it as well.
 *
 * Deliberately the MINIMAL identity transform: it does not strip a trailing version or the `.pdf`
 * and `/full` artifacts core/health.js's normalizeDoi does, because a version suffix is part of
 * the identifier and the stronger function is not reachable here anyway -- core/health.js is
 * loaded after both callers (bootstrap.js's script list), so destructuring it in either would be
 * undefined at load time in Zotero while the Node tests stayed green.
 *
 * @param {string} doiUrl a DOI in any stored form
 * @returns {string} the comparison key, or '' for no DOI
 */
function doiIdentityKey(doiUrl = '') {
  return (doiUrl || '')
    .replace(/^https?:\/\/(dx\.)?doi.org\//i, '')
    .replace(/^doi:/i, '')
    .trim()
    .toLowerCase();
}

/**
 * OpenAlex's inverted index turned back into the abstract it came from.
 *
 * OpenAlex ships abstracts as word -> positions, so the text has to be rebuilt by sorting every
 * occurrence by position. There is no other way to get the abstract from their API.
 *
 * @param {object} [abstractInvertedIndex] word to positions
 * @returns {string} the abstract, or "" for an empty index
 */
function reconstructAbstract(abstractInvertedIndex = {}) {
  const tuples = [];
  for (const [word, positions] of Object.entries(abstractInvertedIndex || {})) {
    for (const p of positions || []) tuples.push([p, word]);
  }
  tuples.sort((a, b) => a[0] - b[0]);
  return tuples.map((x) => x[1]).join(' ').trim();
}

/**
 * Author display names from an OpenAlex work, as flat strings.
 *
 * The comparison form. `hydrateZoteroCreatorsFromAuthorships` is the one that builds Zotero
 * creator records, and the two are kept apart because a flat name cannot be written to an item.
 *
 * @param {object[]} [authorships]
 * @returns {string[]}
 */
function hydrateCreatorsFromAuthorships(authorships = []) {
  return (authorships || [])
    .map((a) => a?.author?.display_name)
    .filter(Boolean);
}

// Nobiliary and patronymic particles, matched LOWERCASE on purpose. Case is what separates "van"
// in "Ludwig van Beethoven", where the particle belongs to the surname, from "Van" in the
// Vietnamese "Nguyen Van Vinh", where the family name leads and the order cannot be detected from
// the string at all. A case-insensitive rule would corrupt the second to fix the first.
const NAME_PARTICLES = new Set([
  'van', 'von', 'de', 'del', 'della', 'di', 'da', 'do', 'dos', 'das', 'du',
  'le', 'la', 'lo', 'ter', 'te', 'bin', 'ibn', 'af', 'av', 'zu', 'den', 'der'
]);
// An organisation keyword is not enough on its own: "Peter Hospital" and "John Institute" are
// people. Requiring three or more tokens, or a leading "the", is what separates them from "World
// Health Organization" and "the SELCoH study team" -- the same lesson as the generic-title floor,
// where a word alone caught real articles.
const ORGANISATION_WORD_RX = /\b(?:universit\w*|institut\w*|hospital|centre|center|college|academy|laborator\w*|consortium|collaboration|committee|ministry|department|society|association|foundation|council|agency|organi[sz]ations?|programme|network|group|team|gmbh|ltd|inc)\b/i;

function isOrganisationName(name) {
  if (!ORGANISATION_WORD_RX.test(name)) return false;
  return name.split(' ').filter(Boolean).length >= 3 || /^the\b/i.test(name);
}

function singleFieldCreator(name) {
  return { lastName: name, creatorType: 'author', fieldMode: 1 };
}

/**
 * Split one OpenAlex display name into the creator Zotero stores.
 *
 * OpenAlex gives a single string, so any first/last division is inferred. The inference is
 * deliberately narrow, and every widening below was measured against 6,118 distinct real display
 * names: 77.7% are a plain "Given Family" pair, 19.9% a single token, 1.2% carry a lowercase
 * particle, 1.1% a comma and 0.03% are organisations.
 *
 * Previously every multi-token name was split at the last space, which produced firstName "DASH,"
 * for the inverted "DASH, SN", and split "South Carolina Department of Health and Environmental
 * Control" into a given and a family name.
 *
 * Suffixes are deliberately not handled. "Masahiro II" occurs in the corpus and Ii is a real
 * Japanese surname, so a rule moving a trailing "II" out of lastName would corrupt a correct name
 * to fix a rarer one; telling the two apart needs a name database rather than a pattern.
 *
 * @param {unknown} displayName one author's display name
 * @returns {object|null} a Zotero creator, or null when there is no name
 */
function splitCreatorName(displayName = '') {
  const name = `${displayName}`.replace(/\s+/g, ' ').trim();
  if (!name) return null;
  if (isOrganisationName(name)) return singleFieldCreator(name);

  const commaParts = name.split(',');
  if (commaParts.length > 1) return splitCommaName(name, commaParts);
  return splitSpacedName(name);
}

// Exactly one comma is the inverted "Family, Given" convention. More than one means the string is
// not one name -- the corpus holds two authors and two degrees in a single field -- and guessing a
// split there would invent structure the source never carried.
function splitCommaName(name, commaParts) {
  if (commaParts.length > 2) return singleFieldCreator(name);
  const family = commaParts[0].trim();
  const given = commaParts[1].trim();
  if (family && given) return { firstName: given, lastName: family, creatorType: 'author' };
  return singleFieldCreator(name);
}

// A name with no comma: the family name is the last word, with any lowercase particles before it.
function splitSpacedName(name) {
  const parts = name.split(' ').filter(Boolean);
  if (parts.length === 1) return singleFieldCreator(name);

  // Walk back over any run of lowercase particles so the surname keeps them.
  let familyStart = parts.length - 1;
  while (familyStart > 0 && NAME_PARTICLES.has(parts[familyStart - 1])) familyStart -= 1;
  if (familyStart === 0) return singleFieldCreator(name);

  return {
    firstName: parts.slice(0, familyStart).join(' '),
    lastName: parts.slice(familyStart).join(' '),
    creatorType: 'author'
  };
}

/**
 * OpenAlex authorships as Zotero creator records.
 *
 * An organisation comes back as a single-field name -- `fieldMode` 1 -- because Zotero stores a
 * corporate author that way and splitting it into first and last corrupts it.
 *
 * @param {object[]} [authorships]
 * @returns {object[]} Zotero creator records
 */
function hydrateZoteroCreatorsFromAuthorships(authorships = []) {
  return hydrateCreatorsFromAuthorships(authorships)
    .map(splitCreatorName)
    .filter(Boolean);
}

function formatPages(biblio = {}) {
  const first = biblio?.first_page;
  const last = biblio?.last_page;
  if (first && last) return `${first}-${last}`;
  return first || '';
}

function pickOpenAlexUrl(work = {}) {
  return work?.primary_location?.landing_page_url || work?.doi || work?.id || '';
}

function assignNonBlank(target, key, value) {
  if (value !== undefined && value !== null && `${value}`.trim() !== '') target[key] = `${value}`.trim();
}

// A work's DOI as its identity key, from `ids.doi` where OpenAlex gives one.
function openAlexDoiOf(work) {
  return doiIdentityKey(work?.ids?.doi || work?.doi || '');
}

function openAlexAbstractOf(work) {
  return reconstructAbstract(work?.abstract_inverted_index || {});
}

function openAlexLandingPageOf(work) {
  return work?.primary_location?.landing_page_url || '';
}

function openAlexPublicationDateOf(work) {
  return work.publication_date || (work.publication_year ? String(work.publication_year) : '');
}

// The venue fields, each '' where OpenAlex has nothing, so assignNonBlank skips it.
function openAlexVenueOf(work) {
  const source = work?.primary_location?.source;
  const biblio = work?.biblio;
  return {
    publicationTitle: source?.display_name || '',
    volume: biblio?.volume || '',
    issue: biblio?.issue || ''
  };
}

/**
 * An OpenAlex work as Zotero fields, for the metadata updater.
 *
 * Only non-blank values are assigned, so the update plan never proposes clearing a field the
 * registry happens not to know.
 *
 * @param {object} [work]
 * @returns {object} Zotero field names to values
 */
function hydrateZoteroMetadataFromOpenAlexWork(work = {}) {
  const out = {};
  const doi = openAlexDoiOf(work);
  const publicationDate = openAlexPublicationDateOf(work);
  const pages = formatPages(work?.biblio || {});
  const abstractNote = openAlexAbstractOf(work);
  const creators = hydrateZoteroCreatorsFromAuthorships(work?.authorships || []);
  const venue = openAlexVenueOf(work);

  assignNonBlank(out, 'title', work.display_name || work.title || '');
  assignNonBlank(out, 'date', publicationDate);
  assignNonBlank(out, 'DOI', doi);
  assignNonBlank(out, 'url', pickOpenAlexUrl(work));
  assignNonBlank(out, 'publicationTitle', venue.publicationTitle);
  assignNonBlank(out, 'volume', venue.volume);
  assignNonBlank(out, 'issue', venue.issue);
  assignNonBlank(out, 'pages', pages);
  assignNonBlank(out, 'language', work.language || '');
  assignNonBlank(out, 'abstractNote', abstractNote);
  if (creators.length) out.creators = creators;
  return out;
}

/**
 * An OpenAlex work as the comparison metadata this plugin uses.
 *
 * The DOI is reduced to its identity key, since OpenAlex returns it as a doi.org URL.
 *
 * @param {object} [work]
 * @returns {object} title, year, DOI, url, and abstract or creators when present
 */
function hydrateFromOpenAlexWork(work = {}) {
  const doi = openAlexDoiOf(work);
  const out = {
    title: work.display_name || '',
    year: work.publication_year ? String(work.publication_year) : '',
    DOI: doi || '',
    url: openAlexLandingPageOf(work)
  };
  const abstractNote = openAlexAbstractOf(work);
  const creators = hydrateCreatorsFromAuthorships(work?.authorships || []);
  if (abstractNote) out.abstractNote = abstractNote;
  if (creators.length) out.creators = creators;
  return out;
}

// Zotero stores whatever the translator imported, publisher markup included -- 10 of 100
// sampled Europe PMC titles carry raw HTML. The gate below demands exact equality, and the
// non-alphanumeric collapse here does not remove a tag so much as leave its letters behind
// ("<i>X</i>" -> "i x i"), so the correct work was rejected and the item reported as having
// no OpenAlex match. Only items with no DOI were affected: the DOI filter returns first.
/**
 * The title key the high-confidence match gate compares.
 *
 * The shared comparison normalizer does the work, which fixes two defects at once. This reduced to
 * [a-z0-9], so a title in any non-Latin script became the empty string and the gate rejected even
 * two IDENTICAL Chinese titles: an item with no DOI could never be matched and was reported as
 * having no OpenAlex record. And it did not fold, so "Méthodes" compared as "m thodes" -- the
 * accent split the word and left a fragment, exactly as it did for author surnames -- while
 * duplicate detection, which uses the shared normalizer, considered the same two titles equal. The
 * two halves of the plugin disagreed about whether two titles are the same.
 *
 * The ampersand step stays, and stays BEFORE the shared normalizer, because that normalizer
 * reduces `&` to a space: sanitizeFieldText has already decoded `&amp;` by this point, so turning
 * the character into the word is what makes "Algae & Fungi" match "Algae and Fungi". Sanitizing
 * twice is harmless -- it is idempotent on text that carries no markup or entities, which is what
 * the first pass leaves.
 *
 * @param {unknown} title a stored title
 * @returns {string} the comparable key
 */
function normalizeComparableTitle(title = '') {
  return normalizeComparisonText(sanitizeFieldText(title).replace(/&/g, ' and '));
}

/**
 * The first four-digit year in a value, from a year field or a full date.
 *
 * @param {string} [value]
 * @returns {string} the year, or "" when there is none
 */
function extractYear(value = '') {
  const match = `${value}`.match(/\d{4}/);
  return match ? match[0] : '';
}

/**
 * Reduce a creator name to the surname the overlap check compares.
 *
 * Letters of every script, because this reduced to [a-z0-9\s] and so returned the empty string for
 * any name not written in Latin -- whereupon hasAuthorOverlap found no query names and returned
 * true, skipping the check entirely. That failed OPEN on a path whose result is written to the
 * item: measured over 2,356 records built from real OpenAlex authorships, a work carrying
 * DIFFERENT authors was accepted 22.7% of the time for Russian records, 28.5% for Chinese and
 * 38.2% for Japanese, against 2.2% for English.
 *
 * The same reduction also mangled accented Latin surnames, since it split the diacritic out and
 * kept the remainder: "Müller" compared as "ller", which matched neither "Müller" nor "Muller".
 * The shared comparison normalizer folds instead, so both now compare as "muller".
 *
 * Zotero's creators arrive as "firstName lastName" through creatorName, so the surname is the last
 * space-separated part. A script written without spaces between words yields a single part, which
 * is the whole name and the right comparable unit for it.
 *
 * A cross-script pair -- 张素贞 against "Suzhen Zhang" -- has no overlap and is therefore rejected.
 * That is deliberate: a rejection reports no match, while an acceptance proposes metadata that may
 * belong to another paper. Romanising one side would need a transliteration table this repository
 * has no basis to invent.
 *
 * @param {unknown} value a creator display name
 * @returns {string} the normalized surname, or '' when there is nothing to read
 */
function normalizeAuthorName(value = '') {
  const parts = normalizeComparisonText(value).split(' ').filter(Boolean);
  return parts.at(-1) || '';
}

// At least one shared surname. With `requireNames` false a side with no names is no veto; with it
// true, a side with no names is no evidence, and no evidence is no match.
function hasAuthorOverlap(queryCreators = [], authorships = [], { requireNames = false } = {}) {
  const queryNames = (queryCreators || []).map(normalizeAuthorName).filter(Boolean);
  const workNames = hydrateCreatorsFromAuthorships(authorships).map(normalizeAuthorName).filter(Boolean);
  if (!queryNames.length || !workNames.length) return !requireNames;
  return queryNames.some((name) => workNames.includes(name));
}

/**
 * Is this OpenAlex work the same paper, on a title search rather than a DOI?
 *
 * Three gates, because a title search returns plausible neighbours: the normalized titles must
 * be equal, any two known years must agree, and at least one author must overlap.
 *
 * The author check fails OPEN when either side has no creators, but only for a title specific
 * enough to identify a work (isDiscriminatingTitle). 8ffc3ab chose "no information, so do not
 * block" for every title; the 2026-11-29 audit of 1,870 records a DOI pipeline resolved by title
 * showed what that does below the floor. A list record titled "SPADE" (the cytometry tool) took
 * the DOI, authors and abstract of SPAdes (the 2012 assembler), and "Seurat", "rakaia",
 * "abstract" and "Pro-1" were resolved the same way. Each of those titles is under the floor, and
 * each reached the item with no author to contradict it. So below the floor the authors are the
 * evidence, completing the rule "rejected unless the authors genuinely overlap" for exactly the
 * titles that cannot carry identity on their own.
 *
 * The floor is measured on normalizeComparisonText, the normalization it was derived on, not on
 * normalizeComparableTitle, which turns "&" into "and" and would lift two-word titles over it.
 *
 * @param {object} [itemMetadata] the item's own title, year and creators
 * @param {object} [work] the OpenAlex work
 * @returns {boolean}
 */
function isHighConfidenceTitleMatch(itemMetadata = {}, work = {}) {
  if (!titlesMatch(itemMetadata, work)) return false;
  if (!knownYearsAgree(itemMetadata, work)) return false;
  const requireNames = !isDiscriminatingTitle(normalizeComparisonText(itemMetadata.title || ''));
  return hasAuthorOverlap(itemMetadata.creators || [], work.authorships || [], { requireNames });
}

// Equal normalized titles, and never two blank ones.
function titlesMatch(itemMetadata, work) {
  const currentTitle = normalizeComparableTitle(itemMetadata.title || '');
  const workTitle = normalizeComparableTitle(work.display_name || work.title || '');
  return Boolean(currentTitle) && currentTitle === workTitle;
}

// A year missing on either side is no disagreement.
function knownYearsAgree(itemMetadata, work) {
  const currentYear = extractYear(itemMetadata.year || itemMetadata.date || '');
  const workYear = extractYear(work.publication_year || work.publication_date || '');
  if (!currentYear || !workYear) return true;
  return currentYear === workYear;
}

// The key travels as a bearer token, not in the query string. OpenAlex documents both forms and
// says they "work identically", and a url reaches debug logs and preview rows -- which is why
// core/common.js already reduces a failed request to its host before reporting it. A blank key
// adds no header at all and the request still goes, on the shared free budget.
function withOpenAlexKey(fetchImpl, apiKey) {
  // The emptiness test is on the KEY, not on the header value: `Bearer ` with nothing after it is
  // a non-blank string, so building the value first and letting withRequestHeaders drop it would
  // send `Authorization: Bearer` on every keyless request. This path was already correct; it
  // shares the helper so the request-init contract has one definition rather than one per caller.
  const key = `${apiKey ?? ''}`.trim();
  return withRequestHeaders(fetchImpl, key ? { Authorization: `Bearer ${key}` } : {});
}

// `mailto` used to go here, for OpenAlex's "polite pool". That mechanism is no longer documented:
// it appears in neither the API overview nor the rate-limits-and-authentication page, and the live
// API's own meta.notice says only "No API key, so this request shares one free daily budget
// ($0.10) with everyone on your network's IP address". Sending a user's email address on every
// request for an undocumented benefit is a cost with nothing on the other side of it, so the
// parameter went with the preference. A free api_key raises the daily budget tenfold and the rate
// limit from 10 to 30 requests a second, which is a documented benefit, so that is plumbed instead.
/**
 * Ask OpenAlex about one DOI, for comparison.
 *
 * A free API key raises the daily budget tenfold and the rate limit from 10 to 30 requests a
 * second; blank is still a working, slower request.
 *
 * @param {string} doi
 * @param {object} [options] fetchImpl, apiKey
 * @returns {Promise<object|null>} comparison metadata, or null when OpenAlex knows no such work
 * @throws {ServiceUnavailableError} when OpenAlex never answered
 */
async function fetchOpenAlexMetadata(doi, { fetchImpl = fetch, apiKey, timeoutMs } = {}) {
  const work = await fetchOpenAlexWorkByDoi(doi, { fetchImpl, apiKey, timeoutMs });
  if (!work) return null;
  const md = hydrateFromOpenAlexWork(work);
  if (!md.DOI) md.DOI = (doi || '').toLowerCase();
  return md;
}

/**
 * Find an item's OpenAlex work, by DOI where there is one and by title where there is not.
 *
 * The DOI path is exact. The title path sanitises the query as well as the comparison, because
 * OpenAlex's own matcher is what receives it and cleaning only the comparison key would send it
 * "<i>" and never see the right candidate. `matchSource` records which path answered, so a
 * preview can say so.
 *
 * @param {object} [itemMetadata]
 * @param {object} [options] fetchImpl, apiKey, timeoutMs
 * @returns {Promise<object|null>} Zotero fields plus matchSource, or null for no confident match
 * @throws {ServiceUnavailableError} when OpenAlex never answered
 */
async function fetchOpenAlexMetadataForItem(itemMetadata = {}, { fetchImpl = fetch, apiKey, timeoutMs } = {}) {
  const request = { fetchImpl, apiKey, timeoutMs };
  const doi = doiIdentityKey(itemMetadata.DOI || itemMetadata.doi || '');
  if (doi) return fetchZoteroMetadataByDoi(doi, request);
  return fetchZoteroMetadataByTitle(itemMetadata, request);
}

// The retry policy every OpenAlex request shares, with the key applied as a header.
function openAlexRequestOptions({ fetchImpl, apiKey, timeoutMs }) {
  return { fetchImpl: withOpenAlexKey(fetchImpl, apiKey), retries: 3, baseDelayMs: 50, timeoutMs };
}

// The one work OpenAlex files under this DOI, or undefined.
async function fetchOpenAlexWorkByDoi(doi, request) {
  const encodedDoi = encodeURIComponent(`https://doi.org/${doi}`);
  const data = await fetchJsonWithRetry(`https://api.openalex.org/works?filter=doi:${encodedDoi}&per-page=1`, openAlexRequestOptions(request));
  return data?.results?.[0];
}

async function fetchZoteroMetadataByDoi(doi, request) {
  const work = await fetchOpenAlexWorkByDoi(doi, request);
  if (!work) return null;
  const metadata = hydrateZoteroMetadataFromOpenAlexWork(work);
  if (!metadata.DOI) metadata.DOI = doi;
  metadata.matchSource = 'doi';
  return metadata;
}

async function fetchZoteroMetadataByTitle(itemMetadata, request) {
  // Sanitized for the query as well as for the comparison: the raw title is what OpenAlex's
  // own matcher is asked about, so cleaning only the comparison key would still send it "<i>"
  // and the gate might never see the right candidate to match.
  const title = sanitizeFieldText(itemMetadata.title);
  if (!title) return null;
  const year = extractYear(itemMetadata.year || itemMetadata.date || '');
  const filters = year ? `&filter=publication_year:${encodeURIComponent(year)}` : '';
  const data = await fetchJsonWithRetry(`https://api.openalex.org/works?search=${encodeURIComponent(title)}&per-page=5${filters}`, openAlexRequestOptions(request));
  const work = (data?.results || []).find((candidate) => isHighConfidenceTitleMatch(itemMetadata, candidate));
  if (!work) return null;
  const metadata = hydrateZoteroMetadataFromOpenAlexWork(work);
  metadata.matchSource = 'title';
  return metadata;
}

const openAlexApi = {
  extractYear,
  doiIdentityKey,
  reconstructAbstract,
  hydrateCreatorsFromAuthorships,
  hydrateZoteroCreatorsFromAuthorships,
  hydrateFromOpenAlexWork,
  hydrateZoteroMetadataFromOpenAlexWork,
  normalizeComparableTitle,
  normalizeAuthorName,
  isHighConfidenceTitleMatch,
  fetchOpenAlexMetadata,
  fetchOpenAlexMetadataForItem
};

if (typeof module !== 'undefined' && module.exports) module.exports = openAlexApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, openAlexApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
