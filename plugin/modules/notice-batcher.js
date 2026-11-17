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
 * @param {object} options now, the clock in ms; deliver, async (queues, trigger) => void or
 *   {mergedMs}, which hands queues to the host and may report its delivery's merged-part cost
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
    const reported = await deliver(queues, trigger);
    // The MERGED part, where the host reports one: only that part is shared by a batch, so only it
    // can time the next one.
    //
    // 🚨 **Both halves of this are measured, and the second is why it stays.** The merged part is
    // EMPTY for a batch holding no collection, search or tag notices, so the rule reads
    // `work >= 9 * 0`, fires after the next change, and the one-change delivery it then makes is
    // empty-merged in its turn: once a delivery holds one item the batching stops for good. 896 of
    // 897 single-change deliveries measured exactly 0 on the real library.
    //
    // Timing the whole delivery instead was then measured, and it is **worse on every axis**: the
    // apply went 1,027.2 s -> 1,459.1 s, sorting 366.9 s -> 698.6 s over 5,898 -> 6,634 sorts, the
    // thread stalled 363.5 s -> 738.6 s with stalls over 100 ms going 909 -> 1,666, and one
    // delivery held 1,632 commits for **813 seconds** with no UI update in it. The batching did
    // stop collapsing (897 single-change deliveries became 1) and it bought nothing: a commit
    // inside those larger batches cost 125.9 ms against 18.1 ms inside the smaller ones, so the
    // 10-11 ms a back-to-back sort was not a rate that carried.
    //
    // So the collapse is kept deliberately, as the better of two measured schedules, and the lever
    // that is left is the NUMBER of notices rather than their timing.
    lastDeliveryMs = Number.isFinite(reported?.mergedMs) ? reported.mergedMs : now() - started;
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
