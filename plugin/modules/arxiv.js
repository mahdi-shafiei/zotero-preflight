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
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
