((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? {
    ...require('../core/common'),
    ...require('../core/metadata'),
    ...require('../core/openalex'),
    ...require('../core/duplicates'),
    ...require('../core/item-types')
  }
  : root.PaperReconcilerCore;
const health = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const {
  buildMetadataUpdatePlan,
  fetchOpenAlexMetadataForItem,
  normalizeComparableTitle,
  METADATA_UPDATE_FIELDS
} = core;
const { createRepairPlan, planRecordsFromItems, validateRepairPlan, getField } = health;
const { sameValue, extractYear, itemRef, itemRefKey, saveInsideTransaction } = core;
const { isTypeChangeSchema, typeChangeFieldPlan, discardedFieldValues } = core;


function creatorName(creator = {}) {
  if (creator.creatorType && creator.creatorType !== 'author') return '';
  if (creator.name) return creator.name;
  return [creator.firstName, creator.lastName].filter(Boolean).join(' ').trim();
}

/**
 * A live item as the metadata an OpenAlex lookup is made from.
 *
 * Creators are flattened to names here because that is all the match needs; the records that
 * would be WRITTEN come back from OpenAlex, never from this.
 *
 * @param {object} item a live Zotero item
 * @returns {object} title, DOI, date, year, creators
 */
function zoteroItemToMetadata(item) {
  const date = getField(item, 'date');
  const creators = typeof item?.getCreators === 'function'
    ? item.getCreators().map(creatorName).filter(Boolean)
    : [];
  return {
    title: getField(item, 'title'),
    DOI: getField(item, 'DOI'),
    date,
    year: extractYear(date),
    url: getField(item, 'url'),
    abstractNote: getField(item, 'abstractNote'),
    publicationTitle: getField(item, 'publicationTitle'),
    volume: getField(item, 'volume'),
    issue: getField(item, 'issue'),
    pages: getField(item, 'pages'),
    publisher: getField(item, 'publisher'),
    language: getField(item, 'language'),
    creators
  };
}

/**
 * Is this item one the updater can look up at all?
 *
 * A regular top-level item that is not in the trash and carries either a DOI or a title -- with
 * neither there is nothing to query OpenAlex with, and a finding saying "no match" would imply a
 * request that was never made.
 *
 * @param {object} item
 * @returns {boolean}
 */
function isMetadataUpdateCandidate(item) {
  if (!item || item.deleted) return false;
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) return false;
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) return false;
  const metadata = zoteroItemToMetadata(item);
  return Boolean(`${metadata.DOI || metadata.title || ''}`.trim());
}

function resultKey(item, index) {
  return item?.key || item?.id || `item-${index + 1}`;
}


function resolveWritableField(item, field, runtime = {}) {
  if (typeof runtime.resolveField !== 'function') return field;
  return runtime.resolveField(item, field);
}

/**
 * Write an accepted update onto one item, inside the caller's transaction.
 *
 * Each field is resolved through the host before writing, because a base field name is not always
 * the name the item's own type uses, and a setField Zotero refuses throws mid-transaction. A
 * field the type cannot hold is skipped rather than attempted.
 *
 * @param {object} item a live Zotero item
 * @param {object} plan from the preview
 * @param {object} [runtime] resolveField and friends
 * @returns {Promise<string[]>} the fields actually written
 */
async function applyOpenAlexUpdatePlan(item, plan, runtime = {}) {
  const appliedFields = [];
  for (const field of METADATA_UPDATE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(plan.fields || {}, field)) continue;
    const zoteroField = resolveWritableField(item, field, runtime);
    if (!zoteroField) continue;
    item.setField(zoteroField, plan.fields[field]);
    appliedFields.push(field);
  }

  let appliedCreators = 0;
  if (plan.creators?.length && typeof item.setCreators === 'function') {
    item.setCreators(plan.creators);
    appliedCreators = plan.creators.length;
  }

  await saveInsideTransaction(item);
  return { fields: appliedFields, creators: appliedCreators };
}

function skippedResult(item, index, reason) {
  return { key: resultKey(item, index), status: 'skipped', reason };
}



// "arXiv" in a venue field is not a venue, it is the absence of one, written there by whatever
// imported the preprint. Matched on the leading token so "arXiv e-prints" and "arxiv.org" are
// caught while a journal whose name merely mentions arXiv later is not.
const PLACEHOLDER_VENUE_RX = /^arxiv\b/i;

/**
 * Whether OpenAlex's value for a field may replace what the library already holds.
 *
 * One rule for every field -- fill when blank, or replace everything under showReplacements --
 * could not reach the two cases that matter: a title an importer truncated, and a venue still
 * reading "arXiv" after the article was published. Neither field is blank, so neither was ever
 * offered. Turning showReplacements on reached both and also accepted a SHORTER title and FEWER
 * authors, which is how a curated record gets worse.
 *
 * So the rules are per field, each named for the failure it prevents (after the cited
 * pipeline's emit.py). A field with no rule of its own keeps fill-when-missing, which is the
 * conservative default it already had.
 *
 * @param {string} field
 * @param {unknown} currentValue what the library holds
 * @param {unknown} incomingValue what OpenAlex says
 * @returns {boolean} whether to offer the replacement; filling a blank is decided by the caller
 */
function replacesExistingValue(field, currentValue, incomingValue) {
  const held = `${currentValue ?? ''}`.trim();
  const incoming = `${incomingValue ?? ''}`.trim();
  if (field === 'title') {
    // Corroborated and not shorter. Containment is the corroboration: OpenAlex restoring a
    // subtitle the importer dropped reads as the stored title plus more. A longer title that does
    // not contain the stored one is a different work, and a shorter one is the truncation
    // arriving from the other side.
    const heldKey = normalizeComparableTitle(held);
    const incomingKey = normalizeComparableTitle(incoming);
    return Boolean(heldKey) && incomingKey.includes(heldKey) && incoming.length >= held.length;
  }
  if (field === 'publicationTitle') return PLACEHOLDER_VENUE_RX.test(held);
  // year (carried by date), volume, issue, pages, abstract and everything else: missing only.
  return false;
}

/**
 * Whether OpenAlex's author list may replace the item's.
 *
 * "Longer" rather than "the item has none", which it subsumes: the case this is for is a record
 * imported as "He et al." against a list of four. Equal length is not an improvement, and shorter
 * is the truncation arriving from the other side.
 *
 * @param {unknown[]} currentCreators
 * @param {unknown[]} incomingCreators
 * @returns {boolean}
 */
function acceptsIncomingCreators(currentCreators = [], incomingCreators = []) {
  const incoming = Array.isArray(incomingCreators) ? incomingCreators : [];
  const held = Array.isArray(currentCreators) ? currentCreators : [];
  return incoming.length > held.length;
}

// The one conversion this plugin offers. The PAIR is a product decision; everything the
// conversion costs is computed from the live schema and never written down here.
const PREPRINT_TYPE = 'preprint';
const PUBLISHED_TYPE = 'journalArticle';

/**
 * The type change to offer when OpenAlex has published metadata a preprint cannot hold.
 *
 * This is the defect it exists for, measured against Zotero 10.0.1: a Zotero `preprint` has no
 * publicationTitle, volume, issue, pages or journalAbbreviation field at all, and `setField`
 * THROWS `'publicationTitle' is not a valid field for type 'preprint'` (xpcom/data/item.js:811).
 * So for a preprint that has since appeared in a journal, this planner already proposed writes
 * that fail the action inside its own transaction. Converting the type is what makes them
 * writable, and it has to ride in the SAME action, FIRST -- which is why validateRepairPlan
 * enforces that order rather than leaving it to a comment.
 *
 * Returns null unless converting would actually unlock a field being written: a type change is a
 * destructive edit, so it is offered for a reason that is computed, never assumed.
 *
 * @param {object} item the Zotero item
 * @param {object} ref its itemRef
 * @param {object} fields the field writes already planned, keyed by Zotero field name
 * @param {object} schema the item-type schema, or undefined
 * @returns {object|null} a setItemType change
 */
function typeConversionChange(item, ref, fields = {}, schema) {
  if (`${item?.itemType || ''}` !== PREPRINT_TYPE) return null;
  if (!isTypeChangeSchema(schema)) return null;
  const fieldPlan = typeChangeFieldPlan(PREPRINT_TYPE, PUBLISHED_TYPE, schema);
  if (!fieldPlan) return null;
  const held = new Set(schema.itemTypeFields(PREPRINT_TYPE) || []);
  const target = new Set(schema.itemTypeFields(PUBLISHED_TYPE) || []);
  const unlocking = Object.keys(fields).filter((field) => !held.has(field) && target.has(field));
  if (!unlocking.length) return null;
  return {
    kind: 'setItemType',
    itemRef: ref,
    fromType: PREPRINT_TYPE,
    toType: PUBLISHED_TYPE,
    dropped: fieldPlan.dropped,
    remapped: fieldPlan.remapped,
    // Zotero's setType performs the clear and the base-field move itself, so these describe what
    // it will do rather than planning it -- two implementations of one rule is the alternative.
    discarding: discardedFieldValues(fieldPlan.dropped, (field) => getField(item, field)),
    unlocking
  };
}

/**
 * What the preview will say this update changes, field by field.
 *
 * One rule for every field was the defect. A field the item already holds
 * is only offered when replacing it is defensible for THAT field, or when the user has asked to
 * see replacements -- so the preview does not quietly propose overwriting a curated value.
 *
 * @param {object} [current] the item's own fields
 * @param {object} [incoming] the registry's
 * @param {object} [options] showReplacements
 * @returns {{fields: object, risk: string}} risk rises when a held value would be replaced
 */
function buildPreviewFieldChanges(current = {}, incoming = {}, { showReplacements = false } = {}) {
  const fields = {};
  let risk = 'safe';
  for (const field of METADATA_UPDATE_FIELDS) {
    const value = incoming[field];
    if (value === undefined || value === null || `${value}`.trim() === '') continue;
    if (sameValue(current[field], value)) continue;
    const held = `${current[field] ?? ''}`.trim();
    if (held && !showReplacements && !replacesExistingValue(field, held, value)) continue;
    if (held) risk = 'review';
    fields[field] = `${value}`.trim();
  }
  return { fields, risk };
}

// The item's creator ENTRIES, not the author names creatorName can extract from them. setCreators
// overwrites the whole list, so what matters for both the "longer" comparison and the risk flag is
// how many entries would be lost. An item whose creators are all editors yields no author names at
// all, and counting names would have read it as having none -- making an overwrite of those
// editors look like filling a blank, at risk safe.
function currentCreators(item) {
  return typeof item?.getCreators === 'function' ? item.getCreators() : [];
}

function hasCurrentCreators(item) {
  return currentCreators(item).length > 0;
}

function reportOnlyAction(id, category, severity, item, title, detail, reason) {
  const ref = item ? itemRef(item) : { key: id, libraryID: null };
  return {
    issue: {
      id: `issue-${id}`,
      category,
      severity,
      itemRefs: item ? [ref] : [],
      title,
      detail,
      evidence: { reason },
      actionIDs: [id]
    },
    action: {
      id,
      category,
      risk: 'safe',
      label: title,
      itemRefs: item ? [ref] : [],
      changes: [{ kind: 'reportOnly', itemRef: ref, reason }]
    }
  };
}

/**
 * The repair plan for updating a selection's metadata from OpenAlex.
 *
 * The lookup loop is SEQUENTIAL and must stay so: USPTO documents a burst limit of one request
 * per key, and a patent is asked about there rather than at OpenAlex when a key is set. Without
 * a key a patent takes the OpenAlex path, finds nothing and reports "No match" -- no request to
 * USPTO, and no finding implying one failed.
 *
 * @param {object[]} [items] the selected live items
 * @param {object} [runtime] fetchers, showReplacements, overwrite
 * @returns {Promise<object>} a repair plan
 */
async function createOpenAlexUpdateRepairPlan(items = [], runtime = {}) {
  const fetcher = runtime.fetchOpenAlexMetadataForItem || fetchOpenAlexMetadataForItem;
  // A patent is not an OpenAlex record. Where the runtime supplies a patent lookup -- it only does
  // when a USPTO key is set -- a patent item is asked about there instead. Without one this is
  // undefined and a patent takes the OpenAlex path exactly as before, which finds nothing and
  // reports "No match": no request to USPTO, and no finding implying one failed.
  const patentFetcher = runtime.fetchPatentMetadataForItem;
  // The loop below must stay SEQUENTIAL -- one lookup in flight, never a batch. USPTO documents a
  // burst limit of 1 per API key ("you should not run any requests in parallel at all for the same
  // API key") and names submitting more than one request at a time as the cause of a 429. This
  // plugin has runBoundedTasks with a `concurrency` preference, and routing patents through it with
  // concurrency > 1 would make a 429 the documented outcome rather than bad luck. Measured
  // 2026-11-09: 45 sequential requests at three pacings produced zero 429s, so the sequential
  // pattern needs no throttle on top -- it needs to stay sequential. Two tests in tests/uspto.test.js
  // fail if a second lookup ever starts before the first resolves.
  const showReplacements = runtime.showReplacements === true;
  const reportProgress = typeof runtime.reportProgress === 'function' ? runtime.reportProgress : () => {};
  const isCancelled = typeof runtime.isCancelled === 'function' ? runtime.isCancelled : () => false;
  const issues = [];
  const actions = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (isCancelled()) {
      reportProgress({ item, index, status: 'cancelled', message: 'Cancelled' });
      break;
    }
    const ref = itemRef(item || {});
    const refKey = item?.key ? itemRefKey(ref) : `item-${index + 1}`;
    if (!isMetadataUpdateCandidate(item)) {
      reportProgress({ item, index, status: 'unsupported', message: 'Unsupported item' });
      const report = reportOnlyAction(`openalex-unsupported-${refKey}`, 'metadata', 'info', item, 'Unsupported item', 'The selected item cannot be updated from OpenAlex.', 'unsupported item');
      issues.push(report.issue);
      actions.push(report.action);
      continue;
    }

    try {
      const current = zoteroItemToMetadata(item);
      const isPatent = `${item.itemType || ''}` === 'patent' && typeof patentFetcher === 'function';
      reportProgress({ item, index, status: 'checking', message: isPatent ? 'Looking up USPTO metadata' : 'Looking up OpenAlex metadata' });
      const incoming = isPatent ? await patentFetcher(item) : await fetcher(current);
      if (!incoming) {
        reportProgress({ item, index, status: 'unchanged', message: 'No OpenAlex match' });
        continue;
      }

      const { fields, risk: fieldRisk } = buildPreviewFieldChanges(current, incoming, { showReplacements });
      const changes = [];
      // First in the action, by contract: the field writes below are resolved against the item's
      // type at apply time, and a preprint refuses the venue fields outright.
      const conversion = typeConversionChange(item, ref, fields, runtime.itemTypeSchema);
      if (conversion) changes.push(conversion);
      if (Object.keys(fields).length) {
        changes.push({ kind: 'setFields', itemRef: ref, fields, overwrite: fieldRisk === 'review' });
      }

      const incomingCreators = Array.isArray(incoming.creators) ? incoming.creators : [];
      // "Longer" rather than "the item has none"; showReplacements still widens it to anything.
      if (incomingCreators.length && (acceptsIncomingCreators(currentCreators(item), incomingCreators) || showReplacements)) {
        changes.push({ kind: 'setCreators', itemRef: ref, creators: incomingCreators, overwrite: true });
      }

      if (!changes.length) {
        reportProgress({ item, index, status: 'unchanged', message: 'No metadata changes' });
        continue;
      }
      const actionID = `openalex-update-${refKey}`;
      // A type change clears fields, so an action carrying one is never applied as safe.
      const risk = conversion || fieldRisk === 'review' || (hasCurrentCreators(item) && incomingCreators.length) ? 'review' : 'safe';
      reportProgress({
        item,
        index,
        status: 'updates',
        message: `${changes.length} metadata ${changes.length === 1 ? 'change' : 'changes'} available`
      });
      actions.push({
        id: actionID,
        category: 'metadata',
        risk,
        label: `Update metadata from OpenAlex for ${item.key}`,
        itemRefs: [ref],
        changes
      });
      issues.push({
        id: `issue-${actionID}`,
        category: 'metadata',
        severity: 'warning',
        itemRefs: [ref],
        title: conversion ? 'Preprint has been published' : 'OpenAlex metadata update available',
        detail: conversion
          ? `OpenAlex has journal metadata this preprint has no fields for. Becoming a ${conversion.toType} makes them writable and clears the fields that type does not define.`
          : `OpenAlex ${incoming.matchSource || 'metadata'} match can improve this item.`,
        evidence: conversion
          ? {
            matchSource: incoming.matchSource || 'openalex',
            fields: Object.keys(fields),
            unlocking: conversion.unlocking,
            dropped: conversion.dropped,
            discarding: conversion.discarding.map((entry) => entry.field)
          }
          : { matchSource: incoming.matchSource || 'openalex', fields: Object.keys(fields) },
        actionIDs: [actionID]
      });
    } catch (error) {
      reportProgress({ item, index, status: 'failed', message: error?.message || String(error) });
      const report = reportOnlyAction(`openalex-failed-${refKey}`, 'metadata', 'warning', item, 'OpenAlex lookup failed', 'OpenAlex metadata lookup failed for this item.', error?.message || String(error));
      issues.push(report.issue);
      actions.push(report.action);
    }
  }

  const plan = createRepairPlan({
    id: `openalex-${Date.now()}`,
    scope: {
      kind: runtime.scope?.kind || 'selection',
      libraryID: runtime.scope?.libraryID ?? items.find((item) => item?.libraryID !== undefined)?.libraryID ?? null,
      itemCount: items.length
    },
    issues,
    actions,
    records: planRecordsFromItems(items, { issues, actions })
  });
  validateRepairPlan(plan);
  return plan;
}

/**
 * The older, direct update path: look up and write, item by item.
 *
 * Kept because it is what the standalone command used before the repair-plan consolidation, and
 * it still runs each write in the caller's transaction. New work goes through
 * `createOpenAlexUpdateRepairPlan` so the user sees a preview first.
 *
 * @param {object[]} [items]
 * @param {object} [runtime] fetcher, runTx, overwrite
 * @returns {Promise<object[]>} one result per item
 */
async function updateItemsFromOpenAlex(items = [], runtime = {}) {
  const runTx = typeof runtime.runTx === 'function' ? runtime.runTx : async (fn) => fn();
  const fetcher = runtime.fetchOpenAlexMetadataForItem || fetchOpenAlexMetadataForItem;
  const overwrite = runtime.overwrite !== false;
  const results = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isMetadataUpdateCandidate(item)) {
      results.push(skippedResult(item, index, 'unsupported item'));
      continue;
    }

    try {
      const current = zoteroItemToMetadata(item);
      const incoming = await fetcher(current);
      if (!incoming) {
        results.push(skippedResult(item, index, 'no OpenAlex match'));
        continue;
      }

      const plan = buildMetadataUpdatePlan(current, incoming, { overwrite });
      if (!plan.changed) {
        results.push(skippedResult(item, index, 'no metadata changes'));
        continue;
      }

      let applied = { fields: [], creators: 0 };
      await runTx(async () => {
        applied = await applyOpenAlexUpdatePlan(item, plan, runtime);
      });
      results.push({
        key: resultKey(item, index),
        status: 'updated',
        matchSource: incoming.matchSource || 'openalex',
        fields: applied.fields,
        creators: applied.creators
      });
    } catch (error) {
      results.push({
        key: resultKey(item, index),
        status: 'failed',
        error: error?.message || String(error)
      });
    }
  }

  return {
    updated: results.filter((result) => result.status === 'updated').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    failed: results.filter((result) => result.status === 'failed').length,
    results
  };
}

const api = {
  buildPreviewFieldChanges,
  acceptsIncomingCreators,
  zoteroItemToMetadata,
  isMetadataUpdateCandidate,
  typeConversionChange,
  applyOpenAlexUpdatePlan,
  createOpenAlexUpdateRepairPlan,
  updateItemsFromOpenAlex
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
