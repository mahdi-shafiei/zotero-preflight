((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('../core/common'), ...require('../core/arxiv') }
  : root.PaperReconcilerCore;
const { isBlank, extractArxivId, enrichMetadataFromResolvers } = core;

function zoteroItemToMetadata(item) {
  return {
    title: item.getField('title') || '',
    DOI: item.getField('DOI') || '',
    year: item.getField('year') || '',
    url: item.getField('url') || '',
    extra: item.getField('extra') || ''
  };
}

function applyMetadataToItem(item, metadata) {
  for (const [field, value] of Object.entries(metadata)) {
    if (field === 'creators' || field === 'arxivId') continue;
    if (!isBlank(value)) item.setField(field, value);
  }
}

root.extractArxivId = function extractArxivIdFromItem(item) {
  return extractArxivId({ url: item.getField('url') || '', extra: item.getField('extra') || '' });
};

root.enrichArxivMetadata = async function enrichArxivMetadata(item) {
  const enriched = await enrichMetadataFromResolvers(zoteroItemToMetadata(item));
  applyMetadataToItem(item, enriched);
  return item;
};
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
