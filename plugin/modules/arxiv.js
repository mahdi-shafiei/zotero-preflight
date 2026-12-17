((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  // core/duplicates for itemRef/itemRefKey, which the collector keys the enrichment with. In
  // Zotero every core module is already on the one namespace, so a short require here fails ONLY
  // under Node -- which is how this was caught rather than shipped.
  ? { ...require('../core/common'), ...require('../core/arxiv'), ...require('../core/duplicates') }
  : root.PaperReconcilerCore;
const { extractArxivId, enrichMetadataFromResolvers, itemRef, itemRefKey } = core;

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

/**
 * Look a selection up once, and keep both answers detection needs.
 *
 * Two things come out of one lookup. The `enrichment` map fills blanks the comparison scores; the
 * `confirmedPublishedDois` set is tier 2's evidence -- the published DOIs a registry tied to
 * a preprint, which is the ONLY thing that turns a preprint-beside-published group from a report
 * into an offered repair. Neither is written to an item: that is the defect enrichArxivMetadata's
 * own note records.
 *
 * This was the duplicate command's inline loop, which is why this lookup had no coverage of any kind --
 * the e2e driver builds its plans directly and never enters a command handler, and a unit test
 * cannot enter one either. Extracted so both can call the one implementation.
 *
 * The runner is passed in rather than read off the namespace: runBoundedTasks lives in
 * modules/health-runtime.js, which loads AFTER this file, so a load-time destructure of it here
 * would be undefined in Zotero while the Node tests stayed green.
 *
 * @param {object[]} items the selection, read but never modified
 * @param {object} options `enrich` resolves one item to its registry metadata; `runTasks` is a
 *   bounded runner called with (tasks, worker, {concurrency}); `concurrency` bounds the lookups in
 *   flight; `onError` is told about a failed lookup, and its absence is not fatal
 * @returns {Promise<{enrichment: Map, confirmedPublishedDois: Set}>}
 */
async function collectDuplicateEnrichment(items = [], { enrich, runTasks, concurrency = 1, onError = null } = {}) {
  const enrichment = new Map();
  const confirmedPublishedDois = new Set();
  await runTasks(
    items.map((item, index) => ({ item, index })),
    async ({ item }) => {
      // A failed lookup must not remove the item from duplicate detection, and it does not: the
      // item is compared on the library's own fields, which is what every item without an arXiv
      // identifier is compared on anyway. Before this was bounded, Promise.all failed the whole
      // command; while it was bounded and returned items, a throw left an undefined slot and the
      // item was filtered out silently.
      try {
        const metadata = await enrich(item);
        if (!metadata) return;
        enrichment.set(itemRefKey(itemRef(item)), metadata);
        // Absence is not a denial: no answer leaves the set alone, and the group is reported
        // rather than recorded as having no published version (`core/arxiv.js:62`).
        if (metadata.publishedDoi) confirmedPublishedDois.add(metadata.publishedDoi);
      } catch (error) {
        if (onError) onError(item, error);
      }
    },
    { concurrency }
  );
  return { enrichment, confirmedPublishedDois };
}

root.collectDuplicateEnrichment = collectDuplicateEnrichment;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
