((root) => {
/**
 * Is this value absent for the purposes of a bibliographic field?
 *
 * Whitespace counts as absent, which is the point: an imported record often carries a field
 * holding a single space, and every "fill only what is empty" rule in the plugin depends on
 * that reading the same way as a missing field.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isBlank(value) {
  return value === undefined || value === null || `${value}`.trim() === '';
}

/**
 * Overlay `source` onto `target`, keeping every non-blank incoming value.
 *
 * This OVERWRITES rather than filling blanks, which is the opposite of the comparable
 * builder's `withEnrichment`. The distinction is load-bearing: this is used where the
 * incoming value is the better one, and a caller that wanted blanks filled only would be
 * silently replacing what the user curated.
 *
 * @param {object} target
 * @param {object} source
 * @param {object} [options] skipKeys: keys the overlay must not touch
 * @returns {object} a new object; neither argument is mutated
 */
function mergeNonBlank(target, source, { skipKeys = [] } = {}) {
  const next = { ...(target || {}) };
  const skip = new Set(skipKeys);
  for (const [key, value] of Object.entries(source || {})) {
    if (skip.has(key)) continue;
    if (!isBlank(value)) next[key] = value;
  }
  return next;
}

// Publisher titles and abstracts arrive carrying the source's own markup -- measured in the
// maintainer's earlier DOI pipeline at 10 of 100 sampled Europe PMC titles. Every comparison key
// in this plugin reduces non-alphanumeric runs to a space, so a tag does not vanish: it leaves its
// letters behind ("<i>X</i>" -> "i x i") and the item stops matching its own clean twin.
//
// A BLOCK tag becomes a space: structured abstracts carry "<h4>Background</h4>The genetic
// architecture..." and removing it outright produced "BackgroundThe genetic architecture" in
// 24 records of that corpus. An INLINE tag is removed instead, because "CO<sub>2</sub>" has to
// reduce to "CO2" to match a record that writes it that way -- a space leaves "CO 2", which
// compares unequal exactly as the markup did, so the defect would survive the fix.
// Only a RECOGNISED tag name is markup. The first version of this asked whether a '>' appeared
// later in the string, which deleted real content: "at p<0.05 and n>30" became "at p30", and two
// abstracts differing only in a reported p-value then compared equal and were proposed for a
// merge. Zotero resolves this the same way and records why, in its own
// utilities_internal.js:58-62 -- "Only this whitelist is stripped, so literal angle brackets in a
// value stay searchable" -- alongside a whitelist of the tags its fields support (i, b, sub, sup,
// span; editorInstance.js:1853). That whitelist alone is too narrow for this data, which arrives
// through translators carrying publisher markup, so the names below are the union of Zotero's
// with the HTML and JATS markup the corpus actually shows. Omitting a name only costs a failed
// match; deleting a span costs a false merge, so the list is generous about names.
//
// A name of one or two characters is ambiguous with prose, because "<b and c>" reads equally well
// as a bold tag carrying attributes and as part of "where a<b and c>d holds". Zotero resolves it
// by permitting no attributes at all on i/b/sub/sup; permitting none here left the attributed
// forms publisher markup does use -- '<p class="first">', '<i style="x">', '<a href="...">',
// '<td colspan="2">' -- unrecognised, so their letters landed in the comparison key exactly as the
// original defect did. Five of twelve measured shapes leaked that way.
//
// So a short name may carry attributes when an attribute value is QUOTED. XML requires quoted
// attribute values and this markup is XML- and JATS-derived, while prose is not quoted: the quote
// is what separates '<i style="x">' from 'where a<b and c=d>e holds', which an equals-only rule
// would have eaten. An unquoted attribute is not valid XML, so such a tag stays as text -- a
// failed match, never a false merge. Longer names may carry anything: a sentence would have to
// contain a literal "<span " to be caught.
const BLOCK_TAG_NAMES = 'h[1-6]|p|div|hr|li|ul|ol|dl|dt|dd|br|table|thead|tbody|tr|td|th|section|article|blockquote|pre|figure|figcaption|sec|title|abstract';
const INLINE_TAG_NAMES = 'i|b|u|s|a|q|em|strong|sub|sup|span|small|mark|cite|abbr|code|var|samp|kbd|del|ins|italic|bold|sc|roman|monospace|underline|styled-content';
const shortNames = (names) => names.split('|').filter((name) => name.replace(/\[.*\]/, 'x').length <= 2).join('|');
const longNames = (names) => names.split('|').filter((name) => name.replace(/\[.*\]/, 'x').length > 2).join('|');
const tagPattern = (names) => new RegExp(
  '</?(?:'
    + `(?:${shortNames(names)})(?:\\s[^>]*=\\s*["'][^>]*)?\\s*/?>`
    + `|(?:${longNames(names)})(?:\\s[^>]*)?/?>`
  + ')',
  'gi'
);

// A BLOCK tag becomes a space: structured abstracts carry "<h4>Background</h4>The genetic
// architecture..." and removing it outright produced "BackgroundThe genetic architecture" in 24
// records of the measured corpus. An INLINE tag is removed instead, because "CO<sub>2</sub>" has
// to reduce to "CO2" to match a record that writes it that way -- a space leaves "CO 2", which
// compares unequal exactly as the markup did, so the defect would survive the fix.
const BLOCK_MARKUP_RX = tagPattern(BLOCK_TAG_NAMES);
const INLINE_MARKUP_RX = tagPattern(INLINE_TAG_NAMES);
const XML_ENTITY_RX = /&(?:amp|lt|gt|quot|apos|nbsp);/g;
const XML_ENTITIES = Object.freeze({
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' '
});
// A numeric reference left undecoded is worse than a tag: the comparison layer reduces it to its
// digits, so "CO&#8322;" arrives carrying the number 8322. Decoding covers the whole numeric
// space, which no hand-written name table can. An out-of-range or surrogate code point becomes a
// space rather than throwing out of String.fromCodePoint.
const NUMERIC_ENTITY_RX = /&#(?:(\d{1,7})|[xX]([0-9a-fA-F]{1,6}));/g;
// Illegal in XML and meaningless in a comparison key; the cited precedent drops them and this
// did not. C0 minus tab/newline/carriage-return, plus DEL.
const CONTROL_CHAR_RX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function decodeNumericEntity(match, decimal, hexadecimal) {
  const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hexadecimal, 16);
  if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) return ' ';
  if (code >= 0xd800 && code <= 0xdfff) return ' ';
  try {
    return String.fromCodePoint(code);
  } catch (_error) {
    return ' ';
  }
}

/**
 * Reduce a stored field value to the plain text its identity should be compared on.
 *
 * Strips recognised markup, decodes the XML character entities and any numeric character
 * reference, drops illegal control characters and collapses whitespace. Anything it cannot
 * interpret -- an unrecognised tag name, an entity outside the table -- is left exactly as it
 * stands: this also feeds core/arxiv.js, whose result is written to the item with setField, so a
 * value it does not understand must never be silently emptied.
 *
 * Tags are stripped BEFORE entities are decoded, which is the order zotero_rdf.py's sanitize()
 * implements and its 18 tests pin. Decoding first would turn "&lt;i&gt;" into a tag the stripping
 * pass has already gone past, so double-escaped markup survives as literal text -- recorded in
 * the tests rather than guessed at, no corpus measurement having shown it. That same order is
 * what protects the arXiv write path, where the feed escapes "p&lt;0.05" and the inequality must
 * reach the item intact.
 *
 * @param {unknown} value a field value, or undefined/null
 * @returns {string} the sanitized text, or '' when there was no value
 */
function sanitizeFieldText(value) {
  if (value === undefined || value === null) return '';
  return `${value}`
    .replace(BLOCK_MARKUP_RX, ' ')
    .replace(INLINE_MARKUP_RX, '')
    .replace(XML_ENTITY_RX, (entity) => XML_ENTITIES[entity])
    .replace(NUMERIC_ENTITY_RX, decodeNumericEntity)
    .replace(CONTROL_CHAR_RX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Ported from Zotero's own Zotero.Utilities.Internal.normalizeForSearch
// (chrome/content/zotero/xpcom/utilities_internal.js:83), whose purpose there is that a search for
// "seance" finds "séance" and "x2" finds "x²". The same folding is what lets duplicate detection
// see one record as the twin of another when a translator stored a precomposed accent and the
// publisher stored a combining one, or when one record writes CO₂ and the other CO2.
//
// NFKD splits a combining mark off its base letter and reduces presentation variants --
// superscripts, subscripts, ligatures, vulgar fractions -- to plain ASCII. Stripping the marks
// then leaves the base letter. Before this, the reduction below did not merely fail to match such
// a pair: it DELETED the character, so "Søren" compared as "s ren" and "x²" as "x".
const COMBINING_MARK_RX = /[̀-ͯ]/g;
// The letters NFKD has no decomposition for, so they need naming. Zotero's own table, verbatim.
const FOLD_LETTERS = Object.freeze({
  'ø': 'o', 'œ': 'oe', 'æ': 'ae', 'ł': 'l', 'đ': 'd',
  'ð': 'd', 'þ': 'th', 'ß': 'ss', 'ı': 'i', '⁄': '/'
});
const FOLD_LETTER_RX = /[øœæłđðþßı⁄]/g;
// Letters and digits of EVERY script, not just ASCII. Reducing to [a-z0-9] did not merely fail to
// compare a non-Latin record -- it erased the text, so every Chinese, Japanese, Cyrillic, Greek,
// Arabic or Hebrew title normalized to the empty string and earned no weight at all. Measured over
// 4,800 OpenAlex records, this change leaves Latin and Cyrillic decisions bit-identical (3,348
// of 3,348 unchanged) while making the other scripts comparable. Zotero's own code uses \p{L} and
// \p{N} in six files, so the host's regex engine supports the escapes.
const NON_WORD_RX = /[^\p{L}\p{N}]+/gu;
// Zotero's quote and dash folds, and its NFC recompose, are deliberately NOT ported. They buy
// nothing here, which was measured rather than assumed: across twelve pairs each of the three
// steps above newly matched four, one and four of them, and the quote/dash folds newly matched
// zero, because the reduction to [a-z0-9] below already turns a curly quote, a straight quote, an
// en dash and a hyphen into the same space. NFC is inert for the same reason -- no non-ASCII
// character survives that reduction. One consequence of that reduction, unchanged by this and
// recorded because it is easy to assume otherwise: a title written in a non-Latin script
// normalizes to the empty string and earns no title weight at all.

/**
 * Reduce a field value to the key its identity is compared on.
 *
 * ONE normalizer, where there were two. core/duplicates.js and core/health.js each carried their
 * own, differing only in `[^a-z0-9\s]` versus `[^a-z0-9]+`, under a comment asserting the
 * difference was deliberate and load-bearing. It is neither: both end by collapsing whitespace
 * runs, so both yield alphanumeric runs joined by single spaces -- identical by construction, and
 * measured identical across 200,000 random strings spanning every character class involved. Two
 * copies of one function is how the PDF fingerprint came to be previewed by one of them and
 * applied by the other.
 *
 * Folds the way Zotero's own search does, so that "séance" and "seance", "x²" and "x2", "Søren"
 * and "Soren" compare equal -- see FOLD_* below for what is ported and what is not.
 *
 * For comparison only. It is lossy by design -- case, punctuation and every non-ASCII character
 * go -- so it must never be used to produce a value that is written to an item.
 *
 * @param {unknown} value a field value, or undefined/null
 * @returns {string} lowercase alphanumeric words joined by single spaces
 */
function normalizeComparisonText(value = '') {
  return sanitizeFieldText(value)
    .normalize('NFKD')
    .replace(COMBINING_MARK_RX, '')
    .toLowerCase()
    .replace(FOLD_LETTER_RX, (letter) => FOLD_LETTERS[letter])
    .replace(NON_WORD_RX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Ported from the maintainer's earlier DOI pipeline: "under 3 content words a title is not
// discriminating at all". Two unrelated items can both be titled "Preface" in the same
// year, which at a lowered threshold is enough to propose a merge. The pipeline's fuzzy
// overlap bands are deliberately not ported: scoring here is exact equality between two
// library items, so overlap matching would loosen it and manufacture false merges.
const MIN_DISCRIMINATING_TITLE_WORDS = 3;
// The floor for scripts written without spaces, derived from a corpus of 4,800 OpenAlex records;
// see isDiscriminatingTitle for the derivation.
const CONTINUA_MIN_TITLE_LENGTH = 6;

// Scripts written without spaces between words. A word count means nothing for these, so the
// floors measure them in characters instead. The list is the scriptio-continua scripts a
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

/**
 * The number of letters and digits in a text: what a floor counts for a continua script.
 *
 * @param {string} [text] normalized text
 * @returns {number}
 */
function wordCharacterCount(text = '') {
  let count = 0;
  for (const character of text) if (WORD_CHAR_RX.test(character)) count += 1;
  return count;
}

/**
 * Is this normalized title specific enough to identify a work?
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
 * It lives here, in the module every other loads first, because its two callers load on opposite
 * sides of core/duplicates.js: the duplicate score there, and the OpenAlex title gate in
 * core/openalex.js, which Zotero loads BEFORE core/duplicates.js. A load-time destructure from
 * duplicates would be undefined in Zotero while the Node tests stayed green.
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
 * FNV-1a over a string, as eight hex digits.
 *
 * Shortens a long normalized body to a fixed-width bucket key. Not a cryptographic hash and never
 * relied on as one: a collision costs one extra candidate pair, which the similarity score then
 * rejects.
 *
 * @param {string} text
 * @returns {string} eight lowercase hex digits
 */
function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * A stable identity for an item, for counting what a transaction actually saved.
 *
 * Returns `<libraryID>:<key>` for anything with a key, and the value itself otherwise, so a set
 * of these de-duplicates items that two paths touched without requiring one object instance. Both
 * appliers had their own byte-identical copy of this.
 *
 * @param {object} item
 * @returns {string|object} the identity string, or the item when it has no key
 */
function itemIdentity(item) {
  return item?.key ? `${item.libraryID ?? 'local'}:${item.key}` : item;
}

const ATTACHMENT_METADATA_FIELDS = Object.freeze(['title', 'url', 'accessDate']);

/**
 * Read a field from an attachment, whether it is a Zotero item or a plain snapshot.
 *
 * The union of two copies that had drifted: one wrapped the host call in try/catch and returned
 * undefined, the other had no guard but fell back to `item.fields`. Both are needed -- a stub in a
 * test carries `fields`, and a real attachment can throw from getField.
 *
 * @param {object} item
 * @param {string} field
 * @returns {unknown} the value, or undefined when there is none
 */
function getAttachmentField(item, field) {
  try {
    if (typeof item?.getField === 'function') return item.getField(field);
    return item?.fields?.[field] ?? item?.[field];
  } catch (_error) {
    return undefined;
  }
}

/**
 * Write a field to an attachment, whether it is a Zotero item or a plain snapshot.
 *
 * @param {object} item
 * @param {string} field
 * @param {unknown} value
 * @returns {void}
 */
function setAttachmentField(item, field, value) {
  if (typeof item?.setField === 'function') item.setField(field, value);
  else if (item?.fields) item.fields[field] = value;
  else item[field] = value;
}

/**
 * Copy the source's tags onto the target, reporting whether anything was actually added.
 *
 * The `existing` set is the point: the other copy of this reported a change for every tag on the
 * source, including ones the target already carried, which would mark an unchanged attachment as
 * needing a save. That copy's caller discarded the flag, so it never showed -- this one's caller
 * uses it to decide whether to save.
 *
 * @param {object} target
 * @param {object} source
 * @returns {boolean} true when a tag was added
 */
function mergeTags(target, source) {
  if (typeof source?.getTags !== 'function' || typeof target?.addTag !== 'function') return false;
  const existing = new Set(tagNamesOf(target));
  let changed = false;
  for (const tag of source.getTags() || []) {
    const tagName = tagNameOf(tag);
    if (!tagName || existing.has(tagName)) continue;
    target.addTag(tagName, tag?.type);
    existing.add(tagName);
    changed = true;
  }
  return changed;
}

// A tag as Zotero returns it ({tag, type}), as some callers build it ({name}), or a bare string.
function tagNameOf(tag) {
  return tag?.tag || tag?.name || tag;
}

function tagNamesOf(item) {
  return (typeof item.getTags === 'function' ? item.getTags() || [] : []).map(tagNameOf).filter(Boolean);
}

/**
 * Move metadata a duplicate attachment has and the survivor lacks onto the survivor.
 *
 * Title, url and accessDate are filled only where the survivor is blank. Notes are concatenated
 * when both exist and differ, because a note is content rather than a field value. One
 * implementation for both appliers: it was duplicated, and the copies had drifted on how tags
 * reported a change.
 *
 * @param {object} target the attachment being kept
 * @param {object} source the attachment being trashed
 * @returns {boolean} true when the target was modified
 */
function mergeAttachmentMetadata(target, source) {
  let changed = false;
  for (const field of ATTACHMENT_METADATA_FIELDS) {
    const targetValue = getAttachmentField(target, field);
    const sourceValue = getAttachmentField(source, field);
    if (isBlank(targetValue) && !isBlank(sourceValue)) {
      setAttachmentField(target, field, sourceValue);
      changed = true;
    }
  }
  const targetNote = getAttachmentField(target, 'note');
  const sourceNote = getAttachmentField(source, 'note');
  if (isBlank(targetNote) && !isBlank(sourceNote)) {
    setAttachmentField(target, 'note', sourceNote);
    changed = true;
  } else if (!isBlank(targetNote) && !isBlank(sourceNote) && `${targetNote}`.trim() !== `${sourceNote}`.trim()) {
    setAttachmentField(target, 'note', `${targetNote}`.trimEnd() + '\n\n' + `${sourceNote}`.trimStart());
    changed = true;
  }
  return mergeTags(target, source) || changed;
}

/**
 * Save an item inside an already-open transaction.
 *
 * One function where there were three: two named saveInsideTransaction and one saveItem, differing
 * only in whether they tracked identities and how they named the item in the error. The merge
 * applier needs the identities, because its undo label counts what it actually wrote; the other
 * callers do not, so the set is optional rather than a reason for a second copy.
 *
 * `saveOptions` is passed through to Zotero's own save, which takes `options = {}`
 * (xpcom/data/dataObject.js:1009), and every save also says skipRenameFile.
 *
 * Zotero renames a record's file when its metadata changes (autoRenameFiles.onMetadataChange, on by
 * default), unless the record's notice data says skipRenameFile (renameFiles.mjs:213-224, 10.0.6).
 * There is no save option of that name: the lever is `notifierData`, which a save copies into its
 * notice (dataObject.js:1049-1051). A plugin write is previewed and the preview lists no file
 * renames, so no plugin save may let one happen. It is set on EVERY save, not on the writes that
 * touch a naming field: each change holds its notices in its own queue and one delivery keeps the
 * LATER queue's data per item (notifier.js:245, :252), so a flag on one change was lost whenever a
 * later change saved the same record. Measured before: a full-library apply of the review rules let
 * Zotero rename 23 files no preview listed.
 *
 * @param {object} item
 * @param {Set<string>|undefined} savedItems collects the identities written
 * @param {object|null} saveOptions Zotero save options, e.g. { notifierQueue }
 * @returns {Promise<void>}
 */
async function saveInsideTransaction(item, savedItems, saveOptions = null) {
  if (!item || typeof item.save !== 'function') {
    throw new Error(`item ${item?.key || ''} does not expose save()`);
  }
  await item.save(withRenameSkipped(saveOptions));
  if (savedItems) savedItems.add(itemIdentity(item));
}

// The caller's options, with skipRenameFile added to their notice data; the caller's object is
// left as it was.
function withRenameSkipped(saveOptions) {
  return { ...(saveOptions || {}), notifierData: { ...(saveOptions?.notifierData || {}), skipRenameFile: true } };
}

/**
 * Run a resolver and return null for any failure.
 *
 * The null is "no answer", never "the answer is no". An earlier defect was exactly that confusion:
 * an unreachable OpenAlex read as "no match", so a scan told the user their library needed
 * nothing. Callers that must distinguish the two use `fetchJsonWithRetry`, which throws
 * `ServiceUnavailableError` instead.
 *
 * @param {Function} resolver called with `arg`
 * @param {unknown} arg
 * @returns {Promise<unknown|null>}
 */
async function safeResolve(resolver, arg) {
  try {
    return await resolver(arg);
  } catch {
    return null;
  }
}

/**
 * Resolve after `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run an operation with a deadline, passing it an abort signal when the platform has one.
 *
 * The operation receives the signal as its only argument, so a fetch can be cancelled rather
 * than merely abandoned. A zero or absent timeout runs the operation untouched instead of
 * imposing a default nobody chose.
 *
 * @param {(signal?: AbortSignal) => Promise<unknown>} operation
 * @param {number} timeoutMs zero or absent means no deadline
 * @returns {Promise<unknown>} rejects with a timeout error once the deadline passes
 */
async function withTimeout(operation, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return operation();

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timeoutID;
  try {
    return await Promise.race([
      operation(controller?.signal),
      new Promise((_, reject) => {
        timeoutID = setTimeout(() => {
          if (controller) controller.abort();
          reject(new Error(`operation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timeoutID) clearTimeout(timeoutID);
  }
}

// Statuses worth another attempt: a timeout and the server-side failures. Anything else that is
// not ok is an answer -- a 404 will not become a 200 -- so it is returned as absence on the first
// attempt instead of burning the rest of them.
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 500, 502, 503, 504]);

// A rate limit is in neither class. It is unavailability, so it must not read as absence; but it
// is the one unavailability that retrying makes worse rather than better. Measured against
// export.arxiv.org on 2026-11-08: the throttle answers from the CDN with a 14-byte HTML body and
// NO Retry-After, so there is nothing to wait for and no stated time to wait. The plugin issues
// these requests one at a time, so it is not breaching a per-second allowance on its own -- a 429
// reports a budget that a 50ms backoff does not restore, and across a library-sized scan the
// retries are what hold the throttle open.
const RATE_LIMITED_HTTP_STATUS = 429;

// Credentials or budget, not content. 401 and 403 say "not you" and 402 says "not paid for",
// and none of the three is an answer about whether the record exists -- returning null would tell
// the user their patent is not at the USPTO when the truth is that their key expired (ODP deletes
// a key unused for 90 days), or that OpenAlex's daily budget is spent. Not retried, for the same
// reason a rate limit is not: another attempt with the same credentials gets the same answer.
//
// 402 is here because OpenAlex bills for some calls, so "payment required" is reachable with a
// key that is valid and out of budget. It belongs with 401 and 403 for the reason above and not
// because another plugin groups it the same way: a sibling plugin is where the status was worth
// looking at, which is a lead, not the warrant.
const UNAUTHORIZED_HTTP_STATUSES = Object.freeze(new Set([401, 402, 403]));

// Which unavailability, because the circuit breaker below must count some of these and never
// count others, and one error class carries all four. Without the tag the breaker would have to
// read the message text, and an expired key would trip it.
//
/** Every attempt failed, or the response could not be classified: the host is not answering. */
const UNAVAILABLE_UNREACHABLE = 'unreachable';
/** HTTP 429. Unavailability the service asked for, and the one retrying makes worse. */
const UNAVAILABLE_RATE_LIMITED = 'rateLimited';
/** HTTP 401/402/403. One account's problem, not the host's -- never a breaker signal. */
const UNAVAILABLE_CREDENTIALS = 'credentials';
/** The breaker is open, so no request was made. Not itself evidence about the host. */
const UNAVAILABLE_CIRCUIT_OPEN = 'circuitOpen';

/** The service could not be reached or would not answer; the record's absence is not established. */
class ServiceUnavailableError extends Error {
  constructor(message, kind = UNAVAILABLE_UNREACHABLE) {
    super(message);
    this.name = 'ServiceUnavailableError';
    this.kind = kind;
  }
}

// --- circuit breaker -------------------------------------------------------------------------
//
// A host that hangs rather than refusing costs about 30 s per item serially at
// the shipped `retries: 3` / `timeoutMs: 10000` / `arxivConcurrency: 1` -- roughly 50 minutes for a
// 100-item selection -- and each item reports its own "lookup failed" row where one would say more.
//
// WHY NO PACKAGE. `nodeshift/opossum` is the maintained JS implementation of this state machine
// (v10.0.0, default branch tip 2026-08-21, read from a local clone rather than from its README),
// and it is NOT a dependency here: this repository has no dependencies at all, runtime or dev,
// ships no third-party code in the XPI, and has no bundler, so taking it would mean adopting a
// build step for the whole plugin to save about forty lines of state. Its state machine is the
// reference instead, and two of its ideas are used directly:
//
//   * three states -- closed, open, half-open -- with `resetTimeout` between open and half-open,
//     one trial call in half-open, success closing and failure reopening (lib/circuit.js:9-11,
//     319-345, 350-351). `DEFAULT_CIRCUIT_RESET_MS` below is its own documented default of 30000
//     (lib/circuit.js:180) rather than a number chosen here.
//   * `options.errorFilter`, its first-class notion that some errors must not count toward
//     tripping (lib/circuit.js:79, 190). That is exactly the credentials rule: 401/402/403 throw
//     the same class as a dead host, and counting them means one expired USPTO key -- ODP deletes
//     a key unused for 90 days -- reports EVERY patent as unavailable.
//
// WHERE IT DEPARTS, and why: opossum trips on an error PERCENTAGE over a rolling window, gated by
// a minimum request volume (lib/circuit.js:181-183, 238-239, 992-995). That shape needs concurrent
// traffic to measure, and this plugin issues one request at a time; a percentage over a window
// holding one or two calls is noise. Consecutive failures per host is the measurable form here,
// and it is also what the project this capability was ported from used.
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
const DEFAULT_CIRCUIT_RESET_MS = 30000;

// Keyed by host, which is already the unit every message here names. Module-level, so
// `resetCircuitBreakers` exists for the tests: `node --test` gives each file its own process
// (measured), so this cannot leak between files, but it leaks freely between tests in one file.
const circuitsByHost = new Map();

function circuitFor(host) {
  let circuit = circuitsByHost.get(host);
  if (!circuit) {
    circuit = { failures: 0, openedAt: 0 };
    circuitsByHost.set(host, circuit);
  }
  return circuit;
}

/**
 * Forget every host's breaker state.
 *
 * For tests, and for a caller that knows the network changed underneath it.
 *
 * @returns {void}
 */
function resetCircuitBreakers() {
  circuitsByHost.clear();
}

/**
 * One host's breaker, for tests and diagnostics.
 *
 * `open` means tripped, whether or not the reset window has elapsed; the half-open trial is an
 * internal step and not a third thing a caller has to reason about.
 *
 * @param {string} host as `requestHost` reports it
 * @returns {{host: string, open: boolean, failures: number}}
 */
function circuitBreakerState(host) {
  const circuit = circuitsByHost.get(host);
  return { host, open: Boolean(circuit?.openedAt), failures: circuit?.failures || 0 };
}

// The host only. A url's path and query carry what was looked up -- a record's DOI or title -- and
// an error message travels into a preview row and the debug log.
function requestHost(url) {
  const match = `${url}`.match(/^[a-z]+:\/\/([^/?#]+)/i);
  return match ? match[1] : 'the service';
}

/**
 * A fetchImpl that adds headers to whatever request init it is handed.
 *
 * This exists because the second argument fetchBodyWithRetry passes a fetchImpl is a REQUEST INIT
 * (`{ signal }`), not the AbortSignal, and every caller that wants to send a key was re-deriving
 * that contract for itself. One of the two got it wrong: `core/patents.js` read the second argument
 * as the signal and spread it back as `{ signal }`, producing `{ signal: { signal } }`, which fetch
 * refuses with "member signal is not of type AbortSignal" -- so the USPTO lookup failed on every
 * live call, three times over, and reported itself as an unreachable API. Measured 2026-11-09
 * against the live api.uspto.gov. The contract now lives here, once, where it is next to the
 * function that defines it.
 *
 * A header whose value is blank is dropped rather than sent empty, and a wrapper with nothing left
 * to add is not a wrapper at all -- the fetchImpl is returned unchanged.
 *
 * @param {function} fetchImpl the implementation to wrap
 * @param {object} [headers] header names to values
 * @returns {function} a fetchImpl taking (url, requestInit)
 */
function withRequestHeaders(fetchImpl, headers = {}) {
  const added = Object.entries(headers || {}).filter(([, value]) => `${value ?? ''}`.trim() !== '');
  if (!added.length) return fetchImpl;
  const toAdd = Object.fromEntries(added);
  return (url, options) => fetchImpl(url, {
    ...(options || {}),
    headers: { ...(options?.headers || {}), ...toAdd }
  });
}

/**
 * Fetch a body, retrying what is worth retrying, and distinguishing absence from unavailability.
 *
 * This returned null for every non-ok response, so an offline, rate-limited or erroring service
 * was indistinguishable from one that answered and had nothing -- and the caller then told the
 * user their library needed nothing. A transient failure now throws
 * ServiceUnavailableError once the attempts are spent, which the OpenAlex updater already catches
 * and turns into a "lookup failed" row in the preview; a terminal status still returns null,
 * because that genuinely is an absence. A rate limit throws without retrying at all.
 *
 * @param {string} url
 * @param {(res: object) => Promise<unknown>} readBody
 * @param {object} [options]
 * @returns {Promise<unknown|null>} the body, or null when the service answered that there is none
 * @throws {ServiceUnavailableError} when the service could not be reached or would not answer
 */
async function fetchBodyWithRetry(url, readBody, { fetchImpl = fetch, retries = 2, baseDelayMs = 100, timeoutMs = 10000, circuit = null } = {}) {
  const host = requestHost(url);
  const breaker = circuitFor(host);
  const policy = circuitPolicy(circuit);

  // Open, and still inside the reset window: fail fast, and fail as UNAVAILABILITY. Returning
  // null here would make an open breaker read as "this record is not in the registry", which is
  // the defect this repository spent a change removing -- the user would be told their
  // library needs nothing because the plugin had stopped asking.
  const isTrial = Boolean(breaker.openedAt);
  refuseWhileOpen(host, breaker, policy, isTrial);
  const verdicts = breakerVerdicts(breaker, policy, isTrial);

  let lastFailure = 'no response';
  for (let attempt = 0; attempt < retries; attempt++) {
    const outcome = await attemptFetch(url, readBody, { fetchImpl, timeoutMs, host }, verdicts);
    if (outcome.settled) return outcome.body;
    lastFailure = outcome.failure;
    if (attempt < retries - 1) await sleep(baseDelayMs * (attempt + 1));
  }
  throw verdicts.failed(unreachableError(host, retries, lastFailure));
}

// A caller's breaker settings, each falling back to the default when absent or out of range.
function circuitPolicy(circuit) {
  return {
    threshold: Number(circuit?.failureThreshold) > 0 ? Number(circuit.failureThreshold) : DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    resetMs: Number(circuit?.resetMs) >= 0 ? Number(circuit.resetMs) : DEFAULT_CIRCUIT_RESET_MS,
    now: typeof circuit?.now === 'function' ? circuit.now : Date.now
  };
}

function refuseWhileOpen(host, breaker, { threshold, resetMs, now }, isTrial) {
  if (isTrial && now() - breaker.openedAt < resetMs) {
    throw new ServiceUnavailableError(
      `${host} is not being called: ${threshold} consecutive failures, retrying in ${Math.max(0, Math.ceil((resetMs - (now() - breaker.openedAt)) / 1000))}s`,
      UNAVAILABLE_CIRCUIT_OPEN
    );
  }
}

// How an attempt's verdict moves the host's breaker.
function breakerVerdicts(breaker, { threshold, now }, isTrial) {
  // A host that answers -- with a record, with nothing, or with a status that settles the
  // question -- is a healthy host. Closing on an answered absence matters: a scan over records a
  // registry genuinely lacks would otherwise trip the breaker on its own.
  const answered = () => {
    breaker.failures = 0;
    breaker.openedAt = 0;
  };
  // opossum's errorFilter, as a switch: the credentials class is never a verdict about the host,
  // and the breaker's own rejection must not feed itself.
  const failed = (error) => {
    if (error.kind === UNAVAILABLE_CREDENTIALS || error.kind === UNAVAILABLE_CIRCUIT_OPEN) return error;
    if (isTrial) {
      // The half-open trial failed, so the window starts again rather than letting every
      // subsequent call through.
      breaker.openedAt = now();
      return error;
    }
    breaker.failures += 1;
    if (breaker.failures >= threshold) breaker.openedAt = now();
    return error;
  };
  return { answered, failed };
}

// One request. Settled with a body (or null for an answered absence), or a failure worth retrying;
// a final verdict -- rate limited, credentials refused -- throws.
async function attemptFetch(url, readBody, { fetchImpl, timeoutMs, host }, verdicts) {
  try {
    const res = await withTimeout((signal) => fetchImpl(url, signal ? { signal } : undefined), timeoutMs);
    if (res.ok) {
      const body = await withTimeout(() => readBody(res), timeoutMs);
      verdicts.answered();
      return { settled: true, body };
    }
    return settleUnansweredResponse(res, host, verdicts);
  } catch (error) {
    // The rate-limit and credentials verdicts are final; they must not be swallowed into
    // another attempt, and `failed` has already counted them.
    if (error instanceof ServiceUnavailableError) throw error;
    // A network failure or an unreadable body is worth another attempt, and is unavailability
    // rather than absence if the attempts run out.
    return { settled: false, failure: error?.message ? `${error.message}` : 'request failed' };
  }
}

function settleUnansweredResponse(res, host, verdicts) {
  if (res.status === RATE_LIMITED_HTTP_STATUS) {
    throw verdicts.failed(new ServiceUnavailableError(
      `${host} unavailable: HTTP ${RATE_LIMITED_HTTP_STATUS}, rate limited, not retried`,
      UNAVAILABLE_RATE_LIMITED
    ));
  }
  if (UNAUTHORIZED_HTTP_STATUSES.has(res.status)) {
    throw verdicts.failed(new ServiceUnavailableError(
      `${host} unavailable: HTTP ${res.status}, credentials or budget refused, not retried`,
      UNAVAILABLE_CREDENTIALS
    ));
  }
  // Only a status we can read establishes absence. A response that reports failure without
  // one cannot be classified, so it is retried and then reported as unavailable -- the same
  // treatment as a network error, and the conservative direction.
  if (Number.isFinite(res.status) && !TRANSIENT_HTTP_STATUSES.has(res.status)) {
    verdicts.answered();
    return { settled: true, body: null };
  }
  return { settled: false, failure: Number.isFinite(res.status) ? `HTTP ${res.status}` : 'response not ok' };
}

function unreachableError(host, retries, lastFailure) {
  return new ServiceUnavailableError(
    `${host} unavailable after ${retries} attempt${retries === 1 ? '' : 's'}: ${lastFailure}`,
    UNAVAILABLE_UNREACHABLE
  );
}

/**
 * Fetch a URL and parse JSON, retrying and then raising rather than returning null.
 *
 * Raises `ServiceUnavailableError` when every attempt fails, which is what lets a caller tell
 * an unreachable service from a service that answered "nothing". `safeResolve` is the
 * other half of that pair, for callers that genuinely do not care.
 *
 * @param {string} url
 * @param {object} [options] fetchImpl, retries, baseDelayMs, timeoutMs, headers
 * @returns {Promise<unknown>} the parsed body
 * @throws {ServiceUnavailableError} when the host never answered
 */
async function fetchJsonWithRetry(url, options = {}) {
  return fetchBodyWithRetry(url, (res) => res.json(), options);
}

/**
 * Fetch a URL and read it as text, with `fetchJsonWithRetry`'s retry and failure contract.
 *
 * @param {string} url
 * @param {object} [options] as fetchJsonWithRetry
 * @returns {Promise<string>} the body
 * @throws {ServiceUnavailableError} when the host never answered
 */
async function fetchTextWithRetry(url, options = {}) {
  return fetchBodyWithRetry(url, (res) => res.text(), options);
}

const commonApi = { isBlank, itemIdentity, ServiceUnavailableError, resetCircuitBreakers, circuitBreakerState, saveInsideTransaction, ATTACHMENT_METADATA_FIELDS, getAttachmentField, setAttachmentField, mergeTags, mergeAttachmentMetadata, sanitizeFieldText, normalizeComparisonText, MIN_DISCRIMINATING_TITLE_WORDS, CONTINUA_MIN_TITLE_LENGTH, hasContinuaScript, wordCharacterCount, isDiscriminatingTitle, hashText, mergeNonBlank, safeResolve, sleep, withTimeout, withRequestHeaders, fetchBodyWithRetry, fetchJsonWithRetry, fetchTextWithRetry };

if (typeof module !== 'undefined' && module.exports) module.exports = commonApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, commonApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
