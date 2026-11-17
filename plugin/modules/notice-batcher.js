((root) => {

/**
 * When the notices of committed repair changes reach Zotero's UI: once, when the apply ends.
 *
 * Each change commits in its own transaction, and its notices are held in a queue of its own
 * instead of firing at its commit. Every committed change's queue is held until `finish()`, which
 * hands them over as one commit (`notice-delivery.js`) — so the items view sorts once for the whole
 * apply instead of once per item.
 *
 * 🚨 **There was a schedule here, and three versions of it were measured away.** A batch used to be
 * delivered once the work since the last delivery reached `k` times what that delivery cost
 * (k = 9), capped at 10 s of work, with the first change delivered immediately. On a 184,918-row
 * library, a 7,147-change apply:
 *
 * | schedule | deliveries | sorts | sorting | apply | longest delivery |
 * | --- | --- | --- | --- | --- | --- |
 * | nine times the merged part, 10 s cap | 957 | 5,898 | 366.9 s | 1,027.2 s | 6.0 s |
 * | the same, with un-paced commits | 957 | 5,898 | 380.1 s | 1,020.7 s | 6.0 s |
 * | nine times the whole delivery | 48 | 6,634 | 698.6 s | 1,459.1 s | 813 s |
 * | one delivery, at the end | 1 | 1 | ~2.0 s | — | ~2.6 s |
 *
 * Each of them paid one full re-sort of all 184,918 rows per item it announced, so the lever was
 * never *when* the notices went out but *how many* there were. The cost of delivering once is that
 * the list does not update until the apply ends; the progress window is the feedback during it
 * as it runs.
 *
 * @param {object} options deliver, async (queues, trigger) => void, which hands the held queues to
 *   the host
 * @returns {object} committed(queue), finish()
 */
function createNoticeBatcher({ deliver }) {
  const held = [];

  return {
    // `final` is the only trigger left, and it is still reported: the benchmark groups deliveries
    // by it and the e2e leg reads it.
    async finish() {
      if (held.length) await deliver(held.splice(0, held.length), 'final');
    },

    // Called when a change's transaction has committed. A change that failed is never announced,
    // and needs no call: its queue was discarded with its transaction.
    async committed(queue) {
      held.push(queue);
    }
  };
}

const noticeBatcherApi = { createNoticeBatcher };
Object.assign(root, noticeBatcherApi);
if (typeof module !== 'undefined' && module.exports) module.exports = noticeBatcherApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given -- the
// PaperReconciler object bootstrap reads exports back off; see health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
