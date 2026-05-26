((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./common')
  : root.PaperReconcilerCore;
const { isBlank } = core;

const WEIGHTS = Object.freeze({ doi: 10, arxivId: 9, title: 6, year: 2 });
const DEFAULT_DUPLICATE_THRESHOLD = 10;
const MERGE_UPDATE_FIELDS = Object.freeze(['title', 'DOI', 'url', 'abstractNote', 'date', 'extra']);
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);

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

function itemRef(item) {
  return { key: item?.key, libraryID: item?.libraryID ?? null };
}

function itemRefKey(ref) {
  if (!ref?.key) throw new Error('item reference requires a key');
  return `${ref.libraryID ?? 'local'}:${ref.key}`;
}

function validateMergeGroup(group) {
  const libraryIDs = new Set(group.map((item) => itemRef(item).libraryID));
  if (libraryIDs.size > 1) throw new Error('buildMergePlan requires all items to be in the same library');
  const refs = group.map((item) => itemRefKey(itemRef(item)));
  if (new Set(refs).size !== refs.length) throw new Error('buildMergePlan requires distinct items');
}

function buildMergePlan(group) {
  if (!Array.isArray(group) || group.length === 0) {
    throw new Error('buildMergePlan requires at least one item');
  }
  validateMergeGroup(group);
  const [survivor, ...others] = group;
  const updates = {};
  for (const other of others) {
    for (const [k, v] of Object.entries(other)) {
      if (!MERGE_UPDATE_FIELD_SET.has(k)) continue;
      if (isBlank(survivor[k]) && !isBlank(v) && isBlank(updates[k])) updates[k] = v;
    }
  }
  return { survivor: itemRef(survivor), mergeFrom: others.map(itemRef), updates };
}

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
  MERGE_UPDATE_FIELDS,
  normalizeText,
  fingerprintItem,
  similarityScore,
  groupDuplicates,
  itemRef,
  itemRefKey,
  buildMergePlan,
  applyMergePlan,
  buildAdjacency
};

if (typeof module !== 'undefined' && module.exports) module.exports = duplicatesApi;
root.PaperReconcilerCore = { ...(root.PaperReconcilerCore || {}), ...duplicatesApi };
})(typeof globalThis !== 'undefined' ? globalThis : this);
