((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/duplicates')
  : root.PaperReconcilerCore;
const health = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const { groupDuplicates, buildMergePlan, itemRefKey } = core;
const { createRepairPlan, comparableFromItem, isDuplicateMergeCandidate, duplicatePdfChange } = health;

// Candidacy is core's question and core answers it -- this had its own copy, and the two
// disagreed: core refuses an attachment and this accepted one. What belongs here is the extra
// requirement this command has about its INPUT rather than about candidacy: it drives live Zotero
// items through getField and cannot read a plain snapshot, which the scan can.
function isComparableZoteroItem(item) {
  if (typeof item?.getField !== 'function') return false;
  return isDuplicateMergeCandidate(item);
}

// core/health.js owns the builder; this adds the back-reference the merge plan needs to return
// the original items. It was a second implementation, and it compared a raw DOI field and a
// possibly-empty year, so this command and the health scan disagreed about the same pair.
function zoteroItemToComparable(item, extractArxivId) {
  return { ...comparableFromItem(item, { extractArxivId }), raw: item };
}

root.findDuplicateGroups = function findDuplicateGroups(items, options = {}) {
  const comparables = items
    .filter(isComparableZoteroItem)
    .map((item) => zoteroItemToComparable(item, root.extractArxivId));
  return groupDuplicates(comparables, {
    threshold: options.duplicateThreshold ?? options.threshold,
    weights: options.duplicateWeights ?? options.weights
  }).map((group) => group.map((entry) => entry.raw));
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



async function createDuplicateRepairPlan(items = [], { scope = {}, duplicateThreshold, duplicateWeights, threshold, weights } = {}) {
  const groups = root.findDuplicateGroups(items, {
    duplicateThreshold: duplicateThreshold ?? threshold,
    duplicateWeights: duplicateWeights ?? weights
  });
  const issues = [];
  const actions = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    const plan = root.buildMergePlans([group])[0];
    const refs = [plan.survivor, ...(plan.mergeFrom || [])];
    const changes = [{ kind: 'mergeDuplicateItems', survivor: plan.survivor, mergeFrom: plan.mergeFrom, updates: plan.updates, plan }];
    const pdfChange = duplicatePdfChange(group);
    if (pdfChange) changes.push(pdfChange);
    const actionID = `duplicates-${index + 1}`;
    actions.push({
      id: actionID,
      category: 'duplicates',
      risk: 'review',
      label: 'Merge duplicate records',
      itemRefs: refs,
      changes
    });
    issues.push({
      id: `issue-${actionID}`,
      category: 'duplicates',
      severity: 'warning',
      itemRefs: refs,
      title: 'Duplicate records',
      detail: `Duplicate group with ${refs.length} records.`,
      evidence: { refs: refs.map(itemRefKey) },
      actionIDs: [actionID]
    });
  }
  return createRepairPlan({
    id: `duplicates-${Date.now()}`,
    scope: {
      kind: scope.kind || 'selection',
      libraryID: scope.libraryID ?? items.find((item) => item?.libraryID !== undefined)?.libraryID ?? null,
      itemCount: scope.itemCount ?? items.length
    },
    issues,
    actions
  });
}

root.createDuplicateRepairPlan = createDuplicateRepairPlan;
if (typeof module !== 'undefined' && module.exports) module.exports = {
  isComparableZoteroItem,
  zoteroItemToComparable,
  createDuplicateRepairPlan
};
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
