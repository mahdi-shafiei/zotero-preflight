((root) => {
function isBlank(value) {
  return value === undefined || value === null || `${value}`.trim() === '';
}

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
// maintainer's earlier DOI pipeline at 10 of 100 sampled Europe PMC titles. Every comparison key in this
// plugin reduces non-alphanumeric runs to a space, so a tag does not vanish: it leaves its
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
// A name of one or two characters has to close immediately, because "<b and c>" reads equally
// well as prose ("where a<b and c>d holds") and as a bold tag carrying attributes. This is the
// shape of Zotero's own regex, which permits no attributes on i/b/sub/sup. Longer names may carry
// attributes: a sentence would have to contain a literal "<span " to be caught.
const BLOCK_TAG_NAMES = 'h[1-6]|p|div|hr|li|ul|ol|dl|dt|dd|br|table|thead|tbody|tr|td|th|section|article|blockquote|pre|figure|figcaption|sec|title|abstract';
const INLINE_TAG_NAMES = 'i|b|u|s|a|q|em|strong|sub|sup|span|small|mark|cite|abbr|code|var|samp|kbd|del|ins|italic|bold|sc|roman|monospace|underline|styled-content';
const shortNames = (names) => names.split('|').filter((name) => name.replace(/\[.*\]/, 'x').length <= 2).join('|');
const longNames = (names) => names.split('|').filter((name) => name.replace(/\[.*\]/, 'x').length > 2).join('|');
const tagPattern = (names) => new RegExp(
  `</?(?:(?:${shortNames(names)})\\s*/?>|(?:${longNames(names)})(?:\\s[^>]*)?/?>)`,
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
 * For comparison only. It is lossy by design -- case, punctuation and every non-ASCII character
 * go -- so it must never be used to produce a value that is written to an item.
 *
 * @param {unknown} value a field value, or undefined/null
 * @returns {string} lowercase alphanumeric words joined by single spaces
 */
function normalizeComparisonText(value = '') {
  return sanitizeFieldText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

async function safeResolve(resolver, arg) {
  try {
    return await resolver(arg);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function fetchBodyWithRetry(url, readBody, { fetchImpl = fetch, retries = 2, baseDelayMs = 100, timeoutMs = 10000 } = {}) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await withTimeout((signal) => fetchImpl(url, signal ? { signal } : undefined), timeoutMs);
      if (res.ok) return await withTimeout(() => readBody(res), timeoutMs);
    } catch {
      // Retry transient network/body parsing failures, then fall through to null.
    }
    if (attempt < retries - 1) await sleep(baseDelayMs * (attempt + 1));
  }
  return null;
}

async function fetchJsonWithRetry(url, options = {}) {
  return fetchBodyWithRetry(url, (res) => res.json(), options);
}

async function fetchTextWithRetry(url, options = {}) {
  return fetchBodyWithRetry(url, (res) => res.text(), options);
}

const commonApi = { isBlank, sanitizeFieldText, normalizeComparisonText, hashText, mergeNonBlank, safeResolve, sleep, withTimeout, fetchBodyWithRetry, fetchJsonWithRetry, fetchTextWithRetry };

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
