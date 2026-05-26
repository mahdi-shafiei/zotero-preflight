((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/duplicates')
  : root.PaperReconcilerCore;
const { groupDuplicates, buildMergePlan, itemRefKey } = core;

function isComparableZoteroItem(item) {
  if (!item?.key || !item.getField) return false;
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) return false;
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) return false;
  if (item.deleted) return false;
  return true;
}

function zoteroItemToComparable(item, extractArxivId) {
  return {
    key: item.key,
    libraryID: item.libraryID ?? null,
    raw: item,
    title: item.getField('title'),
    DOI: item.getField('DOI'),
    year: item.getField('year'),
    arxivId: extractArxivId(item) || ''
  };
}

root.findDuplicateGroups = function findDuplicateGroups(items) {
  const comparables = items
    .filter(isComparableZoteroItem)
    .map((item) => zoteroItemToComparable(item, root.extractArxivId));
  return groupDuplicates(comparables).map((group) => group.map((entry) => entry.raw));
};

root.buildMergePlans = function buildMergePlans(groups) {
  return groups.map((group) => {
    const comparables = group.map((item) => zoteroItemToComparable(item, root.extractArxivId));
    return buildMergePlan(comparables);
  });
};

root.previewMergePlans = function previewMergePlans(plans) {
  if (!plans.length) return 'No duplicate groups found.';
  const lines = plans.map((plan, idx) => {
    const survivor = itemRefKey(plan.survivor);
    const mergeFrom = (plan.mergeFrom || []).map(itemRefKey).join(', ') || '(none)';
    return `${idx + 1}. Keep ${survivor}; move ${mergeFrom} to trash; updates: ${Object.keys(plan.updates).join(', ') || '(none)'}`;
  });
  return `Paper Reconciler merge preview\n\n${lines.join('\n')}`;
};
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
