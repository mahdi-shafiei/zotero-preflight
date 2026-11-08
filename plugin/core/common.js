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

const commonApi = { isBlank, mergeNonBlank, safeResolve, sleep, withTimeout, fetchBodyWithRetry, fetchJsonWithRetry, fetchTextWithRetry };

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
