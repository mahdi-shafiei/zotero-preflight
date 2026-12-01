((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/common'), ...require('../core/registry'), ...require('../core/duplicates'), ...require('../core/duplicate-classes'), ...require('../core/item-types') }
  : root.PaperReconcilerCore;
const health = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const { isBlank, groupDuplicates, buildMergePlan, itemRef, itemRefKey,
  classifyDuplicateGroup, duplicateClassWording, EVIDENCE_TIERS, isTypeChangeSchema,
  typeChangeFieldPlan, discardedFieldValues, describeMergeOffer, describeMergeCarry,
  mergeCorrectionChanges, describeVerification, MERGE_OFFER_KINDS, OVERLAPPING_OFFER_REASON } = core;
const { createRepairPlan, planRecordsFromItems, itemLabel, recordName, isRecordMap, comparableFromItem, mergeGroupEntry, isDuplicateMergeCandidate, duplicatePdfChange, normalizeDoi, registryForOffers, crossTypeOfferIndices } = health;

// Candidacy is core's question and core answers it -- this had its own copy, and the two
// disagreed: core refuses an attachment and this accepted one. What belongs here is the extra
// requirement this command has about its INPUT rather than about candidacy: it drives live Zotero
// items through getField and cannot read a plain snapshot, which the scan can.
/**
 * Can this item be compared, and is it a live item rather than a snapshot?
 *
 * Candidacy is core's question and core answers it; what belongs here is the extra requirement
 * this command has about its INPUT -- it drives live items through `getField` and cannot read a
 * plain snapshot, which the scan can. This file once had its own candidacy copy and the two
 * disagreed about attachments.
 *
 * @param {object} item
 * @returns {boolean}
 */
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
/**
 * A live item as a comparable, with the original kept on `raw` for the merge planner.
 *
 * core/health.js owns the builder; this adds the back-reference and folds in the registry
 * enrichment. There were once two builders and they gave the scan and this command opposite
 * answers about the same pair.
 *
 * @param {object} item a live Zotero item
 * @param {Function} extractArxivId the host's reader
 * @param {object|null} [enriched] the registries' answer for this item
 * @returns {object} the comparable, plus `raw`
 */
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

// A group as the merge planner reads it. The arXiv reader (modules/arxiv.js) asks a live item's
// getField, so a record without one -- a scan snapshot, which carries its id as `arxivId` -- is read
// from that instead, as it is when no reader is loaded at all. The plan and its description both
// read through here, so they agree.
function mergeEntriesOf(group) {
  const reader = root.extractArxivId;
  const arxivIdOf = (item) => (typeof reader === 'function' && typeof item.getField === 'function' ? reader(item) : item.arxivId || '');
  return group.map((item) => mergeGroupEntry(item, { extractArxivId: arxivIdOf }));
}

// mergeGroupEntry, not zoteroItemToComparable: the planner needs the fields a merge may carry, and
// a comparable holds only the ones that decide similarity. Passing the comparable is what left the
// venue, volume, issue, pages, date, url and extra of the trashed record on the floor.
//
// Still no enrichment here, deliberately: what a merge writes comes from the library's own fields.
/**
 * A merge plan per duplicate group.
 *
 * Each group member is projected through `mergeGroupEntry`, not through the comparable: the
 * comparable holds only what decides similarity, and passing it here is why a merge once carried
 * almost nothing.
 *
 * @param {object[][]} groups live items, grouped
 * @param {object} [options] registry, as buildMergePlan takes it; keptRecord, the user's preference;
 *   versionOfRecordFirst, for a Merges offer
 * @returns {object[]} one plan per group
 */
root.buildMergePlans = function buildMergePlans(groups, { registry = null, keptRecord, versionOfRecordFirst = false } = {}) {
  return groups.map((group) => buildMergePlan(mergeEntriesOf(group), { registry, keptRecord, versionOfRecordFirst }));
};

// `labels` maps itemRefKey to itemLabel, so a row names the record a person would recognise
// rather than `1:AAAAAAAA`. The record being moved to the trash is the one that most needs saying,
// and the field values being written were summarised as a list of field NAMES.
/**
 * The merge plans as text, for the path where the dialog cannot open.
 *
 * Kept rather than dropped when Reconcile Duplicates moved to the repair-plan preview, because a
 * host that cannot open a window must still show the user what would happen before anything is
 * written. Falls back to the database key when the plan carries no label for a record, which is
 * better than an empty row.
 *
 * @param {object[]} plans
 * @param {Map<string, object>|null} [labels] from mergePreviewLabels
 * @returns {string} one block per group, or a sentence saying there are none
 */
root.previewMergePlans = function previewMergePlans(plans, labels = null) {
  if (!plans.length) return 'No duplicate groups found.';
  const name = (ref) => recordName(labels?.get?.(itemRefKey(ref)), itemRefKey(ref));
  const lines = plans.map((plan, idx) => {
    const mergeFrom = (plan.mergeFrom || []).map(name).join(', ') || '(none)';
    const updates = Object.entries(plan.updates || {})
      .map(([field, value]) => `${field} = "${value}"`)
      .join(', ') || '(none)';
    const also = describeMergeCarry(plan.carry).join('; ');
    return `${idx + 1}. Keep ${name(plan.survivor)}\n   Move to trash: ${mergeFrom}\n   Writes: ${updates}\n   Also: ${also}`;
  });
  return `Paper Reconciler merge preview\n\n${lines.join('\n\n')}`;
};

// The labels previewMergePlans wants, for a set of live items.
/**
 * Titles and years for the records a merge preview names, keyed by ref.
 *
 * Built from the live items while they are still in hand, because the preview runs after the
 * plan and a plan carries refs rather than fields.
 *
 * @param {object[]} [items] the live items
 * @returns {Map<string, object>} itemRefKey to { title, year }
 */
root.mergePreviewLabels = function mergePreviewLabels(items = []) {
  const labels = new Map();
  for (const item of items) {
    if (item?.key) labels.set(itemRefKey(itemRef(item)), itemLabel(item));
  }
  return labels;
};



// What this command does about each refused class, after the shared words for what the class IS
// (core/duplicate-classes.js's DUPLICATE_CLASS_WORDING, which the health scan reads too). Only the
// consequence is this command's own: it is the one that consults a registry and offers a type
// correction, so a sentence about either belongs here and not in the shared table.
const CLASS_CONSEQUENCE = Object.freeze({
  distinctArtifact: 'Dismiss this to stop it being offered again.',
  // Every other preprint-beside-published group is offered as a merge, so a reported one is in
  // another offer.
  preprintAndPublished: OVERLAPPING_OFFER_REASON,
  wrongType: 'Correcting the type is offered separately; the merge follows on the next scan, once '
    + 'the group is of one type.',
  dataDefect: 'Nothing is proposed: no merge, and no type correction, because the identifier that '
    + 'would justify one identifies nothing here.',
  conflictingEvidence: 'Nothing is proposed. Check the record whose link disagrees against its '
    + 'source; the scan also reports that record on its own.',
  unclassified: 'Reported so the group is visible rather than silently skipped.'
});

/**
 * The report for a refused class: the shared title, and the shared explanation followed by what
 * this command does about it.
 *
 * @param {string} kind a `classifyDuplicateGroup` kind
 * @returns {{title: string, detail: string}}
 */
function classReport(kind) {
  const { title, why } = duplicateClassWording(kind);
  const consequence = Object.hasOwn(CLASS_CONSEQUENCE, kind) ? CLASS_CONSEQUENCE[kind] : CLASS_CONSEQUENCE.unclassified;
  return { title, detail: `${why} ${consequence}` };
}

/**
 * The report's detail, with whatever the class can say specifically appended to it.
 *
 * A generic sentence teaches the reader to skip the row, so a data defect names the value
 * and how many records carry it, and a type correction names each record and its conversion.
 *
 * @param {object} report the static wording for the class
 * @param {object} classified the classifier's verdict
 * @param {object[]} corrections the type corrections that were built
 * @returns {string}
 */
function detailFor(report, classified, corrections = []) {
  if (classified.sharedKey) {
    const { field, value, count } = classified.sharedKey;
    return `${report.detail} ${field} "${value}" is carried by ${count} records; one of them is right.`;
  }
  if (corrections.length) {
    return `${report.detail} ${corrections.map(({ change, item }) => `${recordName(itemLabel(item), itemRefKey(change.ref))}: ${change.fromType} -> ${change.toType}`).join('; ')}.`;
  }
  return report.detail;
}

// The setItemType change, built for a correction the classifier justified.
//
// Returns null without a schema. That is a rule rather than caution: the preview is the user's
// only consent step, and without the host's schema there is no honest way to say which fields the
// change would clear -- so the repair is reported instead of proposed.
function typeCorrectionChange(item, change, schema) {
  if (!isTypeChangeSchema(schema)) return null;
  const fieldPlan = typeChangeFieldPlan(change.fromType, change.toType, schema);
  if (!fieldPlan) return null;
  return {
    kind: 'setItemType',
    itemRef: change.ref,
    fromType: change.fromType,
    toType: change.toType,
    dropped: fieldPlan.dropped,
    remapped: fieldPlan.remapped,
    discarding: discardedFieldValues(fieldPlan.dropped, (field) => {
      try { return typeof item?.getField === 'function' ? item.getField(field) : item?.[field]; } catch (_e) { return ''; }
    })
  };
}

// The selection's duplicate groups, with the thresholds and weights under either of their names.
function findGroupsFor(items, { duplicateThreshold, duplicateWeights, threshold, weights, enrichment = null }) {
  return root.findDuplicateGroups(items, {
    duplicateThreshold: duplicateThreshold ?? threshold,
    duplicateWeights: duplicateWeights ?? weights,
    // Forwarded, not optional. The registry answer fills a blank DOI or arXiv id that detection
    // scores, so a caller that resolved one and could not pass it on would find fewer duplicates
    // than the older command did with the same selection.
    enrichment
  });
}

/**
 * The repair plan for a selection's duplicates: what each group IS, and what may be done to it.
 *
 * Groups, classifies, then emits per class -- a merge only for a same-type group, a type
 * correction where the evidence justifies one, and a report otherwise. A merge is never in the
 * same action as a type change, because `applyAction` saves a change's items only after every
 * change has run and the merge would see an unsaved type.
 *
 * A merge offer is checked against its DOI's registrar first, where a resolver is given, and what
 * that record shows to be wrong is corrected in front of the merge, as the library scan does.
 *
 * @param {object[]} [items] the selected live items
 * @param {object} [options] scope, thresholds, weights, itemTypeSchema, confirmedPublishedDois,
 *   enrichment, resolveRegistryRecords
 * @returns {Promise<object>} a repair plan
 */
async function createDuplicateRepairPlan(items = [], options = {}) {
  const { scope = {}, itemTypeSchema = null, confirmedPublishedDois = null, keptRecord } = options;
  const groups = findGroupsFor(items, options);
  const classifications = groups.map((group) => classifyDuplicateGroup(group, { confirmedPublishedDois }));
  // A preprint beside its published version is a Merges offer where it shares no record with
  // another offer (core/health.js crossTypeOfferIndices), as in the library scan.
  const crossType = crossTypeOfferIndices(groups, classifications, new Set());
  const offered = groups.filter((_group, index) => classifications[index].mergeable || crossType.offered.has(index)).map(mergeEntriesOf);
  const registry = await registryForOffers(offered, options);
  const sink = { issues: [], actions: [] };
  for (let index = 0; index < groups.length; index += 1) {
    const kind = offerKindOf(classifications[index], crossType.offered.has(index));
    planDuplicateGroup(groups[index], index, { classified: classifications[index], itemTypeSchema, registry, keptRecord, kind }, sink);
  }
  const { issues, actions } = sink;
  return createRepairPlan({
    id: `duplicates-${Date.now()}`,
    scope: duplicatePlanScope(scope, items),
    issues,
    actions,
    // Without these the preview names the record it is about to trash by its database key.
    records: planRecordsFromItems(items, { issues, actions })
  });
}

function duplicatePlanScope(scope, items) {
  return {
    kind: scope.kind || 'selection',
    libraryID: scope.libraryID ?? items.find((item) => item?.libraryID !== undefined)?.libraryID ?? null,
    itemCount: scope.itemCount ?? items.length
  };
}

// Which merge offer a group is, if any: a duplicate of one type, a Merges offer, or none.
function offerKindOf(classified, isCrossTypeOffer) {
  if (classified.mergeable) return MERGE_OFFER_KINDS.duplicates;
  return isCrossTypeOffer ? MERGE_OFFER_KINDS.merges : null;
}

// One group's actions and finding: a merge offer when it is one, otherwise any justified type
// corrections and a report. A Merges offer keeps the published record and changes no type, so it
// replaces the conversion of a linked preprint this command used to offer.
function planDuplicateGroup(group, index, { classified, itemTypeSchema, registry, keptRecord, kind }, sink) {
  const plan = root.buildMergePlans([group], { registry: kind ? registry : null, keptRecord, versionOfRecordFirst: Boolean(kind?.versionOfRecordFirst) })[0];
  const refs = [plan.survivor, ...(plan.mergeFrom || [])];
  const actionID = `duplicates-${index + 1}`;
  const evidence = {
    refs: refs.map(itemRefKey),
    duplicateClass: classified.kind,
    evidenceTier: classified.tier
  };

  if (kind) {
    pushMergeOffer(group, plan, { refs, actionID, evidence, registry, kind }, sink);
    return;
  }

  // Otherwise: a type correction where the evidence justifies one, and never a merge in the same
  // action as it -- applyAction saves a change's items only after every change has run
  // (modules/health-runtime.js:212), so a merge beside a setItemType would see an unsaved type.
  const corrections = typeCorrectionsFor(group, classified, itemTypeSchema);
  const actionIDs = pushTypeCorrections(group, corrections, actionID, sink);
  pushClassReport(classified, plan, corrections, { refs, actionID, actionIDs, evidence }, sink);
}

// Correction first, then the merge (decided 2026-11-30), as the library scan offers it, and safe or
// left for review by the same conditions (core/duplicate-classes.js MERGE_OFFER_KINDS).
function pushMergeOffer(group, plan, { refs, actionID, evidence, registry, kind }, sink) {
  const changes = [...mergeCorrectionChanges(plan), { kind: 'mergeDuplicateItems', survivor: plan.survivor, mergeFrom: plan.mergeFrom, updates: plan.updates, plan }];
  const pdfChange = duplicatePdfChange(group);
  if (pdfChange) changes.push(pdfChange);
  const entries = mergeEntriesOf(group);
  const { risk, reason } = kind.risk(entries, plan, registry, { pdfChange });
  sink.actions.push({
    id: actionID,
    category: kind.category,
    risk,
    label: kind.label,
    itemRefs: refs,
    changes
  });
  sink.issues.push({
    id: `issue-${actionID}`,
    category: kind.category,
    severity: 'warning',
    itemRefs: refs,
    title: kind.title,
    detail: [kind.why, `Duplicate group with ${refs.length} records.`, describeMergeOffer(entries, plan), describeVerification(plan.verification, plan.corrections), reason].filter(Boolean).join(' '),
    evidence,
    actionIDs: [actionID]
  });
}

function typeCorrectionsFor(group, classified, itemTypeSchema) {
  const corrections = [];
  for (const change of classified.typeChanges || []) {
    const item = group[change.index];
    const built = typeCorrectionChange(item, change, itemTypeSchema);
    if (built) corrections.push({ change, built, item });
  }
  return corrections;
}

// One action per correction, each its own; returns their ids, which the report's finding lists.
function pushTypeCorrections(group, corrections, actionID, sink) {
  const actionIDs = [];
  for (let n = 0; n < corrections.length; n += 1) {
    const { change, built } = corrections[n];
    const correctionID = `${actionID}-type-${n + 1}`;
    actionIDs.push(correctionID);
    sink.actions.push({
      id: correctionID,
      category: 'duplicates',
      risk: 'review',
      label: 'Correct the item type',
      itemRefs: [change.ref],
      changes: [built]
    });
  }
  return actionIDs;
}

function pushClassReport(classified, plan, corrections, { refs, actionID, actionIDs, evidence }, sink) {
  const report = classReport(classified.kind);
  const reportID = `${actionID}-report`;
  actionIDs.push(reportID);
  sink.actions.push({
    id: reportID,
    category: 'duplicates',
    risk: 'safe',
    label: report.title,
    itemRefs: refs,
    changes: [{ kind: 'reportOnly', itemRef: plan.survivor, reason: report.title.toLowerCase() }]
  });
  sink.issues.push({
    id: `issue-${actionID}`,
    category: 'duplicates',
    severity: 'info',
    itemRefs: refs,
    title: report.title,
    detail: detailFor(report, classified, corrections),
    evidence: {
      ...evidence,
      // Named, not just counted: the row has to say which value to go and fix.
      ...sharedKeyEvidence(classified.sharedKey),
      members: (classified.members || []).map((m) => ({ key: m.ref?.key, declaredType: m.declaredType, fieldsSay: m.says, why: m.why }))
    },
    actionIDs
  });
}

function sharedKeyEvidence(sharedKey) {
  if (!sharedKey) return {};
  return {
    sharedKeyField: sharedKey.field,
    sharedKeyValue: sharedKey.value,
    sharedKeyCount: sharedKey.count
  };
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
