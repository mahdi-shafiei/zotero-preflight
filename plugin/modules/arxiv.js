((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? { ...require('../core/common'), ...require('../core/arxiv') }
  : root.PaperReconcilerCore;
const { extractArxivId, enrichMetadataFromResolvers } = core;

function zoteroItemToMetadata(item) {
  return {
    title: item.getField('title') || '',
    DOI: item.getField('DOI') || '',
    year: item.getField('year') || '',
    url: item.getField('url') || '',
    extra: item.getField('extra') || ''
  };
}

/**
 * The arXiv id of a LIVE item, read through its own getField.
 *
 * The host-facing half of core's `extractArxivId`, which takes url and extra as strings. The
 * scan reads them off a prepared snapshot instead, which is why core takes the strings and this
 * takes the item.
 *
 * @param {object} item a live Zotero item
 * @returns {string|null}
 */
root.extractArxivId = function extractArxivIdFromItem(item) {
  return extractArxivId({ url: item.getField('url') || '', extra: item.getField('extra') || '' });
};

/**
 * What the registries say about an item, for comparison only.
 *
 * This used to write every resolved field onto the live item with setField, before any preview
 * existed. Reconcile Duplicates previews `plan.updates`; applyMergePlans then saves the survivor,
 * and a Zotero save commits every dirty field on the item rather than only the planned ones -- so
 * registry-derived title, DOI, year and abstract reached the user's library behind a preview that
 * never mentioned them, past the `assertSafeUpdateFields` gate that covers `plan.updates`.
 * Declining the merge did not undo it either: the item stayed dirty in Zotero's object cache.
 *
 * The enrichment exists to improve duplicate DETECTION, so it now returns the metadata and writes
 * nothing. findDuplicateGroups takes it as a separate input and folds it into the comparable; the
 * merge plan still derives its updates from the library's own fields. The one way a registry value
 * reaches an item is the health scan's previewed DOI recovery.
 *
 * @param {object} item a live Zotero item, read but never modified
 * @param {object} [resolvers] fetchArxiv / fetchCrossref / fetchOpenAlex overrides
 * @returns {Promise<object>} the item's own metadata with registry values filling its blanks
 */
root.enrichArxivMetadata = async function enrichArxivMetadata(item, resolvers) {
  return enrichMetadataFromResolvers(zoteroItemToMetadata(item), resolvers);
};
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
