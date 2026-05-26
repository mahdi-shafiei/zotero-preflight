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

async function fetchJsonWithRetry(url, { fetchImpl = fetch, retries = 2, baseDelayMs = 100 } = {}) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const res = await fetchImpl(url);
    if (res.ok) return res.json();
    if (attempt < retries - 1) await sleep(baseDelayMs * (attempt + 1));
  }
  return null;
}

module.exports = { isBlank, mergeNonBlank, safeResolve, fetchJsonWithRetry };
