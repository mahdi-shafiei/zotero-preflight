((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/duplicates') }
  : root.PaperReconcilerCore;
const health = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const { isBlank, groupDuplicates, buildMergePlan, itemRef, itemRefKey } = core;
const { createRepairPlan, planRecordsFromItems, itemLabel, isRecordMap, comparableFromItem, mergeGroupEntry, isDuplicateMergeCandidate, duplicatePdfChange, normalizeDoi } = health;

// Candidacy is core's question and core answers it -- this had its own copy, and the two
// disagreed: core refuses an attachment and this accepted one. What belongs here is the extra
// requirement this command has about its INPUT rather than about candidacy: it drives live Zotero
// items through getField and cannot read a plain snapshot, which the scan can.
function isComparableZoteroItem(item) {
  if (typeof item?.getField !== 'function') return false;
  return isDuplicateMergeCandidate(item);
}

// The comparable's own fields, which is the whole surface a registry answer may touch. Anything
// else the resolvers return -- url, extra, creators -- is not compared, so folding it in would be
// carrying data with no reader.
const ENRICHABLE_COMPARABLE_FIELDS = Object.freeze(['title', 'DOI', 'year', 'arxivId', 'abstractNote']);

// The registry fills blanks and never overrules the library: a value the user curated is the one
// they meant, and this is a detection aid rather than a correction. normalizeDoi is applied here
// because comparableFromItem applies it to the library's DOI, and two differently-normalized DOIs
// do not compare equal.
function withEnrichment(comparable, enriched) {
  if (!enriched) return comparable;
  const filled = {};
  for (const field of ENRICHABLE_COMPARABLE_FIELDS) {
    if (!isBlank(comparable[field]) || isBlank(enriched[field])) continue;
    filled[field] = field === 'DOI' ? normalizeDoi(enriched[field]) : `${enriched[field]}`.trim();
  }
  return { ...comparable, ...filled };
}

// core/health.js owns the builder; this adds the back-reference the merge plan needs to return
// the original items. It was a second implementation, and it compared a raw DOI field and a
// possibly-empty year, so this command and the health scan disagreed about the same pair.
function zoteroItemToComparable(item, extractArxivId, enriched = null) {
  return { ...withEnrichment(comparableFromItem(item, { extractArxivId }), enriched), raw: item };
}

/**
 * Group the selected items into duplicate candidates.
 *
 * `options.enrichment` is a Map from itemRefKey to the metadata the registries returned for that
 * item. It reaches the comparison and nothing else: the arXiv enrichment used to
 * setField its answers onto the live items instead, which put registry values into the library
 * behind a preview that listed only the merge plan's own updates. buildMergePlans deliberately
 * does not take it, so what a merge writes still comes from the library.
 *
 * @param {object[]} items live Zotero items
 * @param {object} [options] duplicateThreshold / duplicateWeights / enrichment
 * @returns {object[][]} groups of the original items
 */
root.findDuplicateGroups = function findDuplicateGroups(items, options = {}) {
  // Duck-typed, not `instanceof Map`: a Map built in another realm fails instanceof, and the
  // enrichment would go silently missing rather than loudly. See createRepairPlan.
  const enrichment = isRecordMap(options.enrichment) ? options.enrichment : null;
  const comparables = items
    .filter(isComparableZoteroItem)
    .map((item) => zoteroItemToComparable(item, root.extractArxivId, enrichment?.get(itemRefKey(itemRef(item))) || null));
  return groupDuplicates(comparables, {
    threshold: options.duplicateThreshold ?? options.threshold,
    weights: options.duplicateWeights ?? options.weights
  }).map((group) => group.map((entry) => entry.raw));
};

// mergeGroupEntry, not zoteroItemToComparable: the planner needs the fields a merge may carry, and
// a comparable holds only the ones that decide similarity. Passing the comparable is what left the
// venue, volume, issue, pages, date, url and extra of the trashed record on the floor.
//
// Still no enrichment here, deliberately: what a merge writes comes from the library's own fields.
root.buildMergePlans = function buildMergePlans(groups) {
  return groups.map((group) => buildMergePlan(group.map((item) => mergeGroupEntry(item, { extractArxivId: root.extractArxivId }))));
};

// `labels` maps itemRefKey to itemLabel, so a row names the record a person would recognise
// rather than `1:AAAAAAAA`. The record being moved to the trash is the one that most needs saying,
// and the field values being written were summarised as a list of field NAMES.
root.previewMergePlans = function previewMergePlans(plans, labels = null) {
  if (!plans.length) return 'No duplicate groups found.';
  const name = (ref) => {
    const key = itemRefKey(ref);
    const label = labels?.get?.(key);
    if (!label?.title) return key;
    return label.year ? `"${label.title}" (${label.year})` : `"${label.title}"`;
  };
  const lines = plans.map((plan, idx) => {
    const mergeFrom = (plan.mergeFrom || []).map(name).join(', ') || '(none)';
    const updates = Object.entries(plan.updates || {})
      .map(([field, value]) => `${field} = "${value}"`)
      .join(', ') || '(none)';
    return `${idx + 1}. Keep ${name(plan.survivor)}\n   Move to trash: ${mergeFrom}\n   Writes: ${updates}`;
  });
  return `Paper Reconciler merge preview\n\n${lines.join('\n\n')}`;
};

// The labels previewMergePlans wants, for a set of live items.
root.mergePreviewLabels = function mergePreviewLabels(items = []) {
  const labels = new Map();
  for (const item of items) {
    if (item?.key) labels.set(itemRefKey(itemRef(item)), itemLabel(item));
  }
  return labels;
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
    actions,
    // Without these the preview names the record it is about to trash by its database key.
    records: planRecordsFromItems(items, { issues, actions })
  });
}

root.createDuplicateRepairPlan = createDuplicateRepairPlan;
if (typeof module !== 'undefined' && module.exports) module.exports = {
  isComparableZoteroItem,
  zoteroItemToComparable,
  findDuplicateGroups: root.findDuplicateGroups,
  buildMergePlans: root.buildMergePlans,
  previewMergePlans: root.previewMergePlans,
  mergePreviewLabels: root.mergePreviewLabels,
  createDuplicateRepairPlan
};
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
