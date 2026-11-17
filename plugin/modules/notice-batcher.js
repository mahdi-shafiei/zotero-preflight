((root) => {

// k: a batch is delivered once the work done since the last delivery reaches k times what that
// delivery cost, so delivering takes about 1/(1+k) of the apply -- 10% at k = 9. Total time scales
// with 1 + 1/k and the gap between UI updates with k: k = 19 would save at most ~5% more and
// double the gap. The rule's shape is the online acknowledgement-delay one (Dooly, Goldman and
// Scott, JACM 48(2), 2001): send when what waiting has accumulated matches the cost of sending.
const DELIVERY_WORK_RATIO = 9;
// The cap: at most this much work between two UI updates, whichever comes first. 10 s is the limit
// for keeping a user's attention without feedback (Nielsen, "Response Times: The 3 Important
// Limits"). Where the cap fires before k -- a large library, whose deliveries cost seconds --
// delivering takes more than 10% of the apply; regular visible progress is worth that.
const MAX_WORK_BETWEEN_DELIVERIES_MS = 10000;

/**
 * When the notices of committed repair changes reach Zotero's UI.
 *
 * Each change commits in its own transaction, and its notices are held in a queue of its own
 * instead of firing at its commit. The batcher decides when the held queues are delivered.
 *
 * @param {object} options now, the clock in ms; deliver, async (queues, trigger) => void, which
 *   hands the queues to the host and is timed by this batcher rather than trusted to report a cost
 * @returns {object} committed(queue, workMs), failed(workMs), finish()
 */
function createNoticeBatcher({ now, deliver }) {
  const held = [];
  let deliveries = 0;
  // The measured cost of the most recent delivery, and the work done since it.
  let lastDeliveryMs = 0;
  let workSinceDeliveryMs = 0;

  async function deliverHeld(trigger) {
    const queues = held.splice(0, held.length);
    deliveries += 1;
    workSinceDeliveryMs = 0;
    const started = now();
    await deliver(queues, trigger);
    // The whole delivery, which is what the rule above is about: the share of the apply spent
    // delivering. This took the MERGED part only, on the premise that a host delivering a batch one
    // item at a time pays the same per item whatever the batch size, so only the merged part is
    // amortized. **Measured false.** The same one-item commit costs 350-367 ms alone
    // and 10-11 ms inside a back-to-back run of them -- three accepted runs at 184,918 rows -- so
    // the per-item part is amortized by a factor of 36, and it is 99.4% of the cost.
    //
    // Worse, the merged part is EMPTY for a batch holding no collection, search or tag notices, so
    // the rule read `work >= 9 * 0`, fired after the next change, and the one-change delivery it
    // then made was empty-merged in its turn: once a delivery held one item the batching stopped
    // for good. 896 of 897 single-change deliveries measured `mergedMs` of exactly 0, 13% of the
    // changes carrying 329.6 s of the apply's 380.1 s of sorting.
    lastDeliveryMs = now() - started;
  }

  return {
    async finish() {
      if (held.length) await deliverHeld('final');
    },
    async committed(queue, workMs) {
      held.push(queue);
      await afterWork(workMs);
    },
    // A failed change's notices went with its transaction; only its time is counted.
    async failed(workMs) {
      await afterWork(workMs);
    }
  };

  async function afterWork(workMs) {
    workSinceDeliveryMs += workMs;
    if (!held.length) return;
    if (deliveries === 0) await deliverHeld('first');
    else if (workSinceDeliveryMs >= DELIVERY_WORK_RATIO * lastDeliveryMs) await deliverHeld('k');
    else if (workSinceDeliveryMs >= MAX_WORK_BETWEEN_DELIVERIES_MS) await deliverHeld('cap');
  }
}

const noticeBatcherApi = { createNoticeBatcher };
Object.assign(root, noticeBatcherApi);
if (typeof module !== 'undefined' && module.exports) module.exports = noticeBatcherApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given -- the
// PaperReconciler object bootstrap reads exports back off; see health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
