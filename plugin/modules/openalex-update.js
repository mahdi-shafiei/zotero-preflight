((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('../core/common'), ...require('../core/metadata'), ...require('../core/openalex') }
  : root.PaperReconcilerCore;
const {
  buildMetadataUpdatePlan,
  fetchOpenAlexMetadataForItem,
  METADATA_UPDATE_FIELDS
} = core;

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
  updateItemsFromOpenAlex
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
