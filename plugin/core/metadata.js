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
  'language'
];

function sameValue(left, right) {
  return `${left ?? ''}`.trim() === `${right ?? ''}`.trim();
}

function cloneCreator(creator) {
  return { ...creator };
}

function buildMetadataUpdatePlan(current = {}, incoming = {}, { overwrite = true } = {}) {
  const fields = {};
  for (const field of METADATA_UPDATE_FIELDS) {
    const value = incoming[field];
    if (isBlank(value)) continue;
    if (!overwrite && !isBlank(current[field])) continue;
    if (sameValue(current[field], value)) continue;
    fields[field] = `${value}`.trim();
  }

  const currentCreators = current.creators || [];
  const shouldUpdateCreators = overwrite || !currentCreators.length;
  const creators = Array.isArray(incoming.creators) && incoming.creators.length && shouldUpdateCreators
    ? incoming.creators.map(cloneCreator)
    : [];

  return {
    fields,
    creators,
    changed: Object.keys(fields).length > 0 || creators.length > 0
  };
}

const metadataApi = { METADATA_UPDATE_FIELDS, buildMetadataUpdatePlan };

if (typeof module !== 'undefined' && module.exports) module.exports = metadataApi;
root.PaperReconcilerCore = { ...(root.PaperReconcilerCore || {}), ...metadataApi };
})(typeof globalThis !== 'undefined' ? globalThis : this);
