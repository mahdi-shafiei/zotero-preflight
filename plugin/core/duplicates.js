const { isBlank } = require('./common');

const WEIGHTS = Object.freeze({ doi: 10, arxivId: 9, title: 6, year: 2 });
const DEFAULT_DUPLICATE_THRESHOLD = 10;

function normalizeText(text) {
  return (text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function fingerprintItem(item) {
  return {
    title: normalizeText(item.title),
    doi: (item.DOI || '').toLowerCase().trim(),
    year: (item.year || '').toString().trim(),
    arxivId: (item.arxivId || '').toLowerCase().trim()
  };
}

function similarityScore(a, b) {
  let score = 0;
  if (a.doi && b.doi && a.doi === b.doi) score += WEIGHTS.doi;
  if (a.arxivId && b.arxivId && a.arxivId === b.arxivId) score += WEIGHTS.arxivId;
  if (a.title && b.title && a.title === b.title) score += WEIGHTS.title;
  if (a.year && b.year && a.year === b.year) score += WEIGHTS.year;
  return score;
}

function buildAdjacency(fingerprints, threshold) {
  const neighbors = Array.from({ length: fingerprints.length }, () => new Set());
  for (let i = 0; i < fingerprints.length; i++) {
    for (let j = i + 1; j < fingerprints.length; j++) {
      if (similarityScore(fingerprints[i].fp, fingerprints[j].fp) >= threshold) {
        neighbors[i].add(j);
        neighbors[j].add(i);
      }
    }
  }
  return neighbors;
}

function groupDuplicates(items, threshold = DEFAULT_DUPLICATE_THRESHOLD) {
  const fingerprints = items.map((item) => ({ item, fp: fingerprintItem(item) }));
  const adjacency = buildAdjacency(fingerprints, threshold);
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

function buildMergePlan(group) {
  if (!Array.isArray(group) || group.length === 0) {
    throw new Error('buildMergePlan requires at least one item');
  }
  const [survivor, ...others] = group;
  const updates = {};
  for (const other of others) {
    for (const [k, v] of Object.entries(other)) {
      if (k === 'key' || k === 'raw') continue;
      if (isBlank(survivor[k]) && !isBlank(v) && isBlank(updates[k])) updates[k] = v;
    }
  }
  return { survivorKey: survivor.key, mergeFromKeys: others.map((x) => x.key), updates };
}

function applyMergePlan(items, plan) {
  const byKey = new Map(items.map((item) => [item.key, { ...item }]));
  const survivor = byKey.get(plan.survivorKey);
  if (!survivor) throw new Error(`applyMergePlan survivor not found: ${plan.survivorKey}`);
  Object.assign(survivor, plan.updates || {});
  return { survivor, mergedKeys: [...(plan.mergeFromKeys || [])] };
}

module.exports = { WEIGHTS, DEFAULT_DUPLICATE_THRESHOLD, normalizeText, fingerprintItem, similarityScore, groupDuplicates, buildMergePlan, applyMergePlan, buildAdjacency };
