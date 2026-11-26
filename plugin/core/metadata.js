((root) => {
const common = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./common')
  : root.PaperReconcilerCore;
const { isBlank } = common;

const METADATA_UPDATE_FIELDS = [
  'title',
  'DOI',
  'url',
  'abstractNote',
  'date',
  'publicationTitle',
  'journalAbbreviation',
  'volume',
  'issue',
  'pages',
  'publisher',
  'language',
  // Patent fields. A metadata update could not carry any of these, so a USPTO lookup returned
  // them and buildPreviewFieldChanges dropped every one -- the same shape as MERGE_UPDATE_FIELDS
  // not carrying a venue (section Y). An allowlist is not a capability: tests/uspto.test.js
  // asserts each of these actually reaches a plan.
  'assignee',
  'filingDate',
  'applicationNumber',
  'issueDate'
];

/**
 * Do two field values mean the same thing once trimmed?
 *
 * Compared as trimmed strings so a numeric year and its string form, or a value with trailing
 * whitespace, do not read as a change worth previewing.
 *
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function sameValue(left, right) {
  return `${left ?? ''}`.trim() === `${right ?? ''}`.trim();
}

function cloneCreator(creator) {
  return { ...creator };
}

/**
 * What a metadata update would change, as fields and creators rather than as writes.
 *
 * Nothing here touches an item: the plan is what the preview renders and what the applier is
 * later handed, which is the product rule. A field already equal to the incoming value is
 * omitted, so a plan with no entries is an honest "nothing to do" rather than a no-op write.
 *
 * Creators are replaced wholesale or not at all -- a partial creator list is not a thing a
 * record can hold -- and with `overwrite` false they are only supplied when the item has none.
 *
 * @param {object} current the item's own metadata
 * @param {object} incoming the registry's
 * @param {object} [options] overwrite: false fills blanks only
 * @returns {{fields: object, creators: object[], changed: boolean}}
 */
function buildMetadataUpdatePlan(current = {}, incoming = {}, { overwrite = true } = {}) {
  const fields = changedFields(current, incoming, overwrite);
  const creators = creatorsToSupply(current, incoming, overwrite);

  return {
    fields,
    creators,
    changed: Object.keys(fields).length > 0 || creators.length > 0
  };
}

// The incoming fields that would change the item, trimmed; blanks never overwrite.
function changedFields(current, incoming, overwrite) {
  const fields = {};
  for (const field of METADATA_UPDATE_FIELDS) {
    const value = incoming[field];
    if (isBlank(value)) continue;
    if (!overwrite && !isBlank(current[field])) continue;
    if (sameValue(current[field], value)) continue;
    fields[field] = `${value}`.trim();
  }
  return fields;
}

// The incoming creators, copied, when they may replace the item's: always under overwrite, and
// otherwise only when the item has none.
function creatorsToSupply(current, incoming, overwrite) {
  const currentCreators = current.creators || [];
  const shouldUpdateCreators = overwrite || !currentCreators.length;
  return Array.isArray(incoming.creators) && incoming.creators.length && shouldUpdateCreators
    ? incoming.creators.map(cloneCreator)
    : [];
}

const metadataApi = {
  sameValue, METADATA_UPDATE_FIELDS, buildMetadataUpdatePlan };

if (typeof module !== 'undefined' && module.exports) module.exports = metadataApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, metadataApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
