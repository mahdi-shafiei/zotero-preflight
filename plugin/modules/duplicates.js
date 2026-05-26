const { groupDuplicates, buildMergePlan } = require('../core/duplicates');

function zoteroItemToComparable(item, extractArxivId) {
  return {
    key: item.key,
    raw: item,
    title: item.getField('title'),
    DOI: item.getField('DOI'),
    year: item.getField('year'),
    arxivId: extractArxivId(item) || ''
  };
}

this.findDuplicateGroups = function findDuplicateGroups(items) {
  const comparables = items.map((item) => zoteroItemToComparable(item, this.extractArxivId));
  return groupDuplicates(comparables).map((group) => group.map((entry) => entry.raw));
};

this.buildMergePlans = function buildMergePlans(groups) {
  return groups.map((group) => {
    const comparables = group.map((item) => zoteroItemToComparable(item, this.extractArxivId));
    return buildMergePlan(comparables);
  });
};

this.previewMergePlans = function previewMergePlans(plans) {
  if (!plans.length) return 'No duplicate groups found.';
  const lines = plans.map((plan, idx) => `${idx + 1}. Keep ${plan.survivorKey}; merge ${plan.mergeFromKeys.join(', ') || '(none)'}; updates: ${Object.keys(plan.updates).join(', ') || '(none)'}`);
  return `Paper Reconciler merge preview\n\n${lines.join('\n')}`;
};
