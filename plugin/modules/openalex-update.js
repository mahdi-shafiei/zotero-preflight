((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('../core/common'), ...require('../core/metadata'), ...require('../core/openalex') }
  : root.PaperReconcilerCore;
const health = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const {
  buildMetadataUpdatePlan,
  fetchOpenAlexMetadataForItem,
  METADATA_UPDATE_FIELDS
} = core;
const { createRepairPlan, validateRepairPlan } = health;

function getField(item, field) {
  if (typeof item?.getField !== 'function') return '';
  return item.getField(field) || '';
}

function extractYear(value = '') {
  const match = `${value}`.match(/\d{4}/);
  return match ? match[0] : '';
}

function creatorName(creator = {}) {
  if (creator.creatorType && creator.creatorType !== 'author') return '';
  if (creator.name) return creator.name;
  return [creator.firstName, creator.lastName].filter(Boolean).join(' ').trim();
}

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

async function saveInsideTransaction(item) {
  if (typeof item.save !== 'function') throw new Error(`item ${item?.key || ''} does not expose save()`);
  await item.save();
}

function resolveWritableField(item, field, runtime = {}) {
  if (typeof runtime.resolveField !== 'function') return field;
  return runtime.resolveField(item, field);
}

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

function itemRef(item) {
  return { key: item.key, libraryID: item.libraryID ?? null };
}

function itemRefKey(ref) {
  return `${ref.libraryID ?? 'local'}:${ref.key}`;
}

function sameValue(left, right) {
  return `${left ?? ''}`.trim() === `${right ?? ''}`.trim();
}

function buildPreviewFieldChanges(current = {}, incoming = {}, { showReplacements = false } = {}) {
  const fields = {};
  let risk = 'safe';
  for (const field of METADATA_UPDATE_FIELDS) {
    const value = incoming[field];
    if (value === undefined || value === null || `${value}`.trim() === '') continue;
    if (sameValue(current[field], value)) continue;
    if (`${current[field] ?? ''}`.trim() && !showReplacements) continue;
    if (`${current[field] ?? ''}`.trim()) risk = 'review';
    fields[field] = `${value}`.trim();
  }
  return { fields, risk };
}

function hasCurrentCreators(item) {
  return typeof item.getCreators === 'function' && item.getCreators().length > 0;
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

async function createOpenAlexUpdateRepairPlan(items = [], runtime = {}) {
  const fetcher = runtime.fetchOpenAlexMetadataForItem || fetchOpenAlexMetadataForItem;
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
      reportProgress({ item, index, status: 'checking', message: 'Looking up OpenAlex metadata' });
      const incoming = await fetcher(current);
      if (!incoming) {
        reportProgress({ item, index, status: 'unchanged', message: 'No OpenAlex match' });
        continue;
      }

      const { fields, risk: fieldRisk } = buildPreviewFieldChanges(current, incoming, { showReplacements });
      const changes = [];
      if (Object.keys(fields).length) {
        changes.push({ kind: 'setFields', itemRef: ref, fields, overwrite: fieldRisk === 'review' });
      }

      const incomingCreators = Array.isArray(incoming.creators) ? incoming.creators : [];
      if (incomingCreators.length && (!hasCurrentCreators(item) || showReplacements)) {
        changes.push({ kind: 'setCreators', itemRef: ref, creators: incomingCreators, overwrite: true });
      }

      if (!changes.length) {
        reportProgress({ item, index, status: 'unchanged', message: 'No metadata changes' });
        continue;
      }
      const actionID = `openalex-update-${refKey}`;
      const risk = fieldRisk === 'review' || (hasCurrentCreators(item) && incomingCreators.length) ? 'review' : 'safe';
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
        severity: risk === 'review' ? 'warning' : 'warning',
        itemRefs: [ref],
        title: 'OpenAlex metadata update available',
        detail: `OpenAlex ${incoming.matchSource || 'metadata'} match can improve this item.`,
        evidence: { matchSource: incoming.matchSource || 'openalex', fields: Object.keys(fields) },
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
    actions
  });
  validateRepairPlan(plan);
  return plan;
}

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
  zoteroItemToMetadata,
  isMetadataUpdateCandidate,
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
