((root) => {

// Zotero's own delivery order for one commit (xpcom/notifier.js:382-383, 10.0.6). A batch is
// delivered in this order so the UI hears it as it would have heard one big commit -- the tag
// selector, for one, relies on an `item` notice clearing the view's cache before it searches.
const TYPE_ORDER = ['collection', 'search', 'item', 'collection-item', 'item-tag', 'tag'];
const EVENT_ORDER = ['add', 'modify', 'remove', 'move', 'delete', 'trash'];
const rank = (order, value) => (order.includes(value) ? order.indexOf(value) : 100);
// The two notices the items view answers with a full re-sort when they name several items
// (collectionViewItemTree.js:923, :990), but with a one-row re-sort when they name one.
const ONE_AT_A_TIME_EVENTS = new Set(['add', 'modify']);
// One-item notices wait for an idle period with room for one (W3C requestIdleCallback; Zotero hands
// plugins Timer.sys.mjs's, which is thread-level, not tied to a window). Room means the last
// one-item delivery's cost, clamped to the cap below.
//
// The cap was 50 ms, and that is the W3C spec's recommended MAXIMUM for an idle period -- section 2:
// "the length of these idle periods should be capped to a maximum value of 50ms", with frame-bound
// periods far shorter. Demanding the best case the API is ever meant to offer made the check
// effectively unsatisfiable: a full apply asked for 46,073,204 idle periods, 48,244 per delivery,
// and spent 474.6 s of its 1,441.3 s waiting -- a third of the run -- rejecting every one.
//
// 5 ms is a budget a frame-bound period can actually offer, and it is the ecosystem's reference
// figure for a useful slice (React's scheduler yields on `frameYieldMs = 5`). Gecko's own
// equivalent is named `minimumUsefulBudget` -- "the least duration worth calling the callback for
// during idle time" (xpcom/threads/IdleTaskRunner.h) -- least, not most, which is the mistake the
// 50 encoded. It cannot protect the commit either way: a one-item commit measured ~70 ms mean at
// 389,224 items and no idle period the spec describes can hold that, so the room check decides
// when a delivery starts, never whether it overruns.
const MAX_IDLE_BUDGET_MS = 5;
const IDLE_TIMEOUT_MS = 100;

/**
 * Deliver held notifier queues to Zotero's UI, as one commit would have.
 *
 * Reads and writes `Zotero.Notifier.Queue`'s `_queue[type][event] = {ids, data}` -- the structure
 * Notifier.commit itself reads (notifier.js:343-358). No public API splits a queue; the e2e leg pins
 * the structure, so a Zotero release that changes it fails the gate.
 *
 * `pace` is the one-item schedule itself, and it is a dependency rather than a constant because
 * what it costs was a measured quantity and is now a measured answer. On the real library the
 * apply's lone one-item deliveries sort at 350-367 ms each while its back-to-back commits sort at
 * 10-11 ms, 30x apart, and this dependency exists because that was attributed to the pacing. **It
 * is not the pacing.** An unpaced leg -- 0 idle periods asked for against 202,140, 0.0 s waiting
 * against 48.4 s -- read 380.1 s of sorting against the paced 366.9 s, with the 30x intact: the
 * wait costs nothing and buys nothing, and what makes the expensive population is notice-batcher.js
 * clocking the next delivery on `mergedMs`, which is 0 for 896 of those 897 deliveries.
 *
 * So the product paces, as the design promises, and this stays as the instrument that settled it:
 * the benchmark builds the runtime through the plugin's own `noticeDeliveryRuntime({ pace: false })`
 * so a leg measures this delivery rather than a copy of it. It is not a mode to ship behind a flag.
 *
 * @param {object} host Notifier (Zotero.Notifier), requestIdleCallback, now, and pace
 * @returns {object} createQueue(), deliver(queues) -> {mergedMs, items, longestItemMs, itemsMs,
 *   waitMs, idleRequests, longestIdleGapMs, paced} -- the merged commits' time, how many one-item
 *   deliveries, the longest and the total of those, the time spent waiting for idle periods before
 *   them, how many periods were asked for, the longest single gap between asking and arriving, and
 *   which of the two regimes produced all of it
 */
function createNoticeDelivery({ Notifier, requestIdleCallback, now, pace = true }) {
  // The measured cost of the most recent one-item delivery: the room an idle period must have.
  let itemMs = 0;

  function entriesOf(queue) {
    const entries = [];
    for (const type of Object.keys(queue._queue || {})) {
      for (const event of Object.keys(queue._queue[type])) entries.push({ type, event, ...queue._queue[type][event] });
    }
    return entries;
  }

  function newQueue(options, parts) {
    const queue = new Notifier.Queue(options || {});
    for (const { type, event, ids, data } of parts) {
      queue._queue[type] = queue._queue[type] || {};
      queue._queue[type][event] = { ids: [...ids], data: { ...data } };
      queue.size += 1;
    }
    return queue;
  }

  // Every queue's entries that `keep` selects, as new queues with the same options, in queue order.
  function select(queues, keep) {
    return queues
      .map((queue) => newQueue(queue.options, entriesOf(queue).filter(keep)))
      .filter((queue) => queue.size > 0);
  }

  // Each id the batch names for one item event, once, as a queue of its own: in first-seen order,
  // with the per-item data of the last change that had any for it -- what Notifier.commit's merge
  // would keep (notifier.js:214-252, 379-405). Event-level options belong to a queue entry, so an
  // item carries those of every change that named it, later over earlier, and of no other change:
  // they only ever ask Zotero to do less (skipAutoSync, autoSyncDelay).
  function oneItemQueues(queues, event) {
    const byID = new Map();
    for (const queue of queues) {
      const entry = queue._queue?.item?.[event];
      if (!entry) continue;
      for (const id of entry.ids) {
        const seen = byID.get(id) || { queueOptions: {}, options: {}, itemData: undefined };
        Object.assign(seen.queueOptions, queue.options || {});
        for (const option of Notifier.EVENT_LEVEL_OPTIONS || []) {
          if (entry.data?.[option] !== undefined) seen.options[option] = entry.data[option];
        }
        if (entry.data?.[id] !== undefined) seen.itemData = entry.data[id];
        byID.set(id, seen);
      }
    }
    return [...byID].map(([id, { queueOptions, options, itemData }]) => newQueue(queueOptions, [{
      type: 'item',
      event,
      ids: [id],
      data: { ...options, ...(itemData !== undefined ? { [id]: itemData } : {}) }
    }]));
  }

  // The deadline is the LOOP's, not each request's. `timeout` bounds one idle request: it reports
  // didTimeout only when no idle period arrives at all within it. A thread that idles often and
  // briefly satisfies neither branch -- a fresh timeout starts on every iteration and a short
  // period always arrives before it expires -- so the loop had nothing to stop it. Measured on a
  // 389,224-item library with the machine unloaded: ~52 s per delivery, 99% of the apply, while
  // `room` stood at the 50 ms cap because the previous one-item delivery cost 375-922 ms.
  //
  // So the budget is spent once, across however many periods it takes, and then the notice goes
  // out regardless. That is what the design already promised -- "even then a delivery comes at that
  // pace" -- and what the per-request timeout could not deliver.
  async function idlePeriodWithRoom(count) {
    const room = Math.min(itemMs, MAX_IDLE_BUDGET_MS);
    const until = now() + IDLE_TIMEOUT_MS;
    for (;;) {
      const askedAt = now();
      const deadline = await new Promise((resolve) => requestIdleCallback(resolve, { timeout: IDLE_TIMEOUT_MS }));
      // Read once and reused: the condition and the measurement are the same number.
      const offered = deadline.timeRemaining();
      const enough = deadline.didTimeout || offered >= room;
      count(now() - askedAt, offered, enough);
      if (enough) return;
      if (now() >= until) return;
    }
  }

  async function commitMerged(queues) {
    if (!queues.length) return 0;
    const started = now();
    await Notifier.commit(queues);
    return now() - started;
  }

  return {
    createQueue: () => new Notifier.Queue(),

    async deliver(queues) {
      let mergedMs = 0;
      let items = 0;
      let longestItemMs = 0;
      // The waiting is timed because it is the term that dominates: a refused real-library leg
      // put 97% of a delivery's time in neither the merged commits nor the one-item ones, which
      // left it to be inferred by subtraction. A dominant term that is only inferred is not
      // measured. `itemsMs` is their total, where longestItemMs is the worst single one.
      let itemsMs = 0;
      let waitMs = 0;
      // How the waiting was spent, because `waitMs` alone cannot tell a loop spinning through
      // short idle periods from a single callback that never arrived -- and the loop's deadline
      // only bounds the first of those.
      let idleRequests = 0;
      let longestIdleGapMs = 0;
      // What the periods actually offered, so the cap above is set from measurement rather than
      // from a guess at what the host grants.
      let maxRoomOfferedMs = 0;
      let maxRejectedRoomMs = 0;
      const itemRank = rank(TYPE_ORDER, 'item');
      mergedMs += await commitMerged(select(queues, ({ type }) => rank(TYPE_ORDER, type) < itemRank));

      const itemEvents = [...new Set(queues.flatMap((queue) => Object.keys(queue._queue?.item || {})))]
        .sort((a, b) => rank(EVENT_ORDER, a) - rank(EVENT_ORDER, b));
      for (const event of itemEvents) {
        if (!ONE_AT_A_TIME_EVENTS.has(event)) {
          mergedMs += await commitMerged(select(queues, (entry) => entry.type === 'item' && entry.event === event));
          continue;
        }
        for (const queue of oneItemQueues(queues, event)) {
          if (pace) {
            const askedAt = now();
            await idlePeriodWithRoom((gapMs, offeredMs, enough) => {
              idleRequests += 1;
              longestIdleGapMs = Math.max(longestIdleGapMs, gapMs);
              maxRoomOfferedMs = Math.max(maxRoomOfferedMs, offeredMs);
              if (!enough) maxRejectedRoomMs = Math.max(maxRejectedRoomMs, offeredMs);
            });
            waitMs += now() - askedAt;
          }
          const started = now();
          await Notifier.commit(queue);
          itemMs = now() - started;
          itemsMs += itemMs;
          longestItemMs = Math.max(longestItemMs, itemMs);
          items += 1;
        }
      }

      mergedMs += await commitMerged(select(queues, ({ type }) => type !== 'item' && rank(TYPE_ORDER, type) > itemRank));
      return {
        mergedMs, items, longestItemMs, itemsMs, waitMs, idleRequests, longestIdleGapMs,
        maxRoomOfferedMs, maxRejectedRoomMs,
        // Carried in the same object as the figures it qualifies, so a copy of them cannot shed it.
        paced: pace
      };
    }
  };
}

// The two constants are exported so tests can assert the boundary behaviour relative to the cap
// rather than restating its value. Lowering it from 50 to 5 broke five tests whose fixtures had
// the old number written into them, while every invariant they protect still held.
const noticeDeliveryApi = { createNoticeDelivery, MAX_IDLE_BUDGET_MS, IDLE_TIMEOUT_MS };
Object.assign(root, noticeDeliveryApi);
if (typeof module !== 'undefined' && module.exports) module.exports = noticeDeliveryApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
