const { isBlank } = require('../core/common');
const { extractArxivId, enrichMetadataFromResolvers } = require('../core/arxiv');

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

this.extractArxivId = function extractArxivIdFromItem(item) {
  return extractArxivId({ url: item.getField('url') || '', extra: item.getField('extra') || '' });
};

this.enrichArxivMetadata = async function enrichArxivMetadata(item) {
  const enriched = await enrichMetadataFromResolvers(zoteroItemToMetadata(item));
  applyMetadataToItem(item, enriched);
  return item;
};
