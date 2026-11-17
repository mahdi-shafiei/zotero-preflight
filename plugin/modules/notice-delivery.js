((root) => {

/**
 * Deliver the apply's held notifier queues to Zotero's UI as one commit.
 *
 * `Zotero.Notifier.commit` takes an **array** of queues and merges every type and event across all
 * of them, in its own order (`notifier.js:330-359`, 10.0.6) -- so a whole apply's notices become
 * one notice per type and event, naming every item at once. That is the same mechanism
 * `ZoteroPane.addItemsToCollection` relies on to file a whole selection with one notification
 * (`zoteroPane.js:4924-4949`).
 *
 * 🚨 **This module used to split a batch back into one queue per item** for `item` `add` and
 * `modify`, committing each separately with an idle-period wait between them, because the items
 * view was believed to answer a one-item notice with a one-row re-sort. It does not: `_sort([id])`
 * sorts every row and only makes the comparator cheap (`itemTree.js:757-831`). Measured on a
 * 184,918-row library, a 7,147-change apply:
 *
 * | schedule | sorts | sorting |
 * | --- | --- | --- |
 * | one item at a time, idle-paced | 5,898 | 366.9 s |
 * | the same, un-paced | 5,898 | 380.1 s |
 * | the same, in larger batches | 6,634 | 698.6 s |
 * | one commit for the whole apply | 1 | ~2.0 s |
 *
 * The schedule was never the lever -- the number of notices was. So the split is gone, and with it
 * the idle wait, the type and event ordering this module re-implemented to perform the split, and
 * every read of `Queue._queue`: the plugin no longer depends on that private structure at all.
 *
 * @param {object} host Notifier (Zotero.Notifier) and now, a clock in ms
 * @returns {object} createQueue(), and deliver(queues) -> {mergedMs, commits} -- what the commit
 *   cost, and how many were made (one, or none for an empty batch)
 */
function createNoticeDelivery({ Notifier, now }) {
  return {
    createQueue: () => new Notifier.Queue(),

    async deliver(queues) {
      // Not a commit of nothing: Notifier.commit on an empty array still runs its merge and the
      // apply's `finally` calls this whether anything was held or not.
      if (!queues.length) return { mergedMs: 0, commits: 0 };
      const started = now();
      await Notifier.commit(queues);
      return { mergedMs: now() - started, commits: 1 };
    }
  };
}

const noticeDeliveryApi = { createNoticeDelivery };
Object.assign(root, noticeDeliveryApi);
if (typeof module !== 'undefined' && module.exports) module.exports = noticeDeliveryApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
