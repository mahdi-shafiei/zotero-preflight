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
const BLOCK_MARKUP_RX = /<\/?(?:h[1-6]|p|div|br|hr|li|ul|ol|dl|dt|dd|table|thead|tbody|tr|td|th|section|article|blockquote|pre|figure|figcaption)\b[^>]*>/gi;
const INLINE_MARKUP_RX = /<[^>]*>/g;
const XML_ENTITY_RX = /&(?:amp|lt|gt|quot|apos|nbsp);/g;
const XML_ENTITIES = Object.freeze({
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' '
});

// Strip tags, then decode entities, then collapse whitespace. The order is the one
// zotero_rdf.py's sanitize() implements and its 18 tests pin: decoding first would turn
// "&lt;i&gt;" into a tag that the stripping pass has already gone past. Double-escaped markup
// therefore survives as literal text, which is recorded in the tests rather than guessed at --
// no corpus measurement showed it occurring.
function sanitizeFieldText(value) {
  if (value === undefined || value === null) return '';
  return `${value}`
    .replace(BLOCK_MARKUP_RX, ' ')
    .replace(INLINE_MARKUP_RX, '')
    .replace(XML_ENTITY_RX, (entity) => XML_ENTITIES[entity])
    .replace(/\s+/g, ' ')
    .trim();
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

const commonApi = { isBlank, sanitizeFieldText, mergeNonBlank, safeResolve, sleep, withTimeout, fetchBodyWithRetry, fetchJsonWithRetry, fetchTextWithRetry };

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
