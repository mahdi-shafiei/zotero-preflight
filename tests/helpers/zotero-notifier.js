// A model of Zotero 10.0.6's notifier (xpcom/notifier.js), for the notice-batching tests.
//
// A Queue keeps `_queue[type][event] = {ids, data}` and a size; queue() merges as _mergeEvent does
// (214-252), lifting event-level options to the top of `data`; commit() merges the queues it is
// given, orders types and events as Zotero does (382-383), drops repeated ids and triggers each
// (type, event) once, awaiting each observer in turn as trigger() does. What a real Zotero does with
// all of it is the e2e leg's question, not this file's.

function zoteroNotifier() {
  const triggers = [];
  const observers = new Map();
  const TYPE_ORDER = ['collection', 'search', 'item', 'collection-item', 'item-tag', 'tag'];
  const EVENT_ORDER = ['add', 'modify', 'remove', 'move', 'delete', 'trash'];
  const rank = (order) => (value) => (order.includes(value) ? order.indexOf(value) : 100);
  let nextID = 0;
  class Queue {
    constructor(options = {}) {
      this.id = `queue-${nextID += 1}`;
      this._queue = {};
      this.size = 0;
      this.options = options;
    }
  }
  function mergeEvent(queue, event, type, ids, extraData) {
    queue[type] = queue[type] || {};
    queue[type][event] = queue[type][event] || { ids: [], data: {} };
    const entry = queue[type][event];
    entry.ids = entry.ids.concat(ids);
    if (!extraData) return;
    for (const option of Notifier.EVENT_LEVEL_OPTIONS) {
      if (extraData[option] !== undefined) {
        entry.data[option] = extraData[option];
        delete extraData[option];
      }
    }
    if (ids.length === 1) entry.data[ids[0]] = extraData[ids[0]] !== undefined ? extraData[ids[0]] : extraData;
    else for (const id of ids) if (extraData[id] !== undefined) entry.data[id] = extraData[id];
  }
  const Notifier = {
    EVENT_LEVEL_OPTIONS: ['autoSyncDelay', 'skipAutoSync'],
    Queue,
    triggers,
    queue(event, type, ids, extraData, queue) {
      queue.size += 1;
      mergeEvent(queue._queue, event, type, [].concat(ids), extraData ? { ...extraData } : extraData);
    },
    registerObserver(observer, types) {
      const id = `observer-${observers.size + 1}`;
      observers.set(id, { observer, types });
      return id;
    },
    unregisterObserver(id) {
      observers.delete(id);
    },
    async commit(queues) {
      const merged = {};
      for (const { _queue: q, options } of [].concat(queues)) {
        for (const type of Object.keys(q)) {
          for (const event of Object.keys(q[type])) {
            const extraData = { ...q[type][event].data, ...(options || {}) };
            mergeEvent(merged, event, type, q[type][event].ids, extraData);
          }
        }
      }
      for (const type of Object.keys(merged).sort((a, b) => rank(TYPE_ORDER)(a) - rank(TYPE_ORDER)(b))) {
        for (const event of Object.keys(merged[type]).sort((a, b) => rank(EVENT_ORDER)(a) - rank(EVENT_ORDER)(b))) {
          const ids = [...new Set(merged[type][event].ids)];
          if (!ids.length) continue;
          triggers.push({ event, type, ids, data: merged[type][event].data });
          for (const { observer, types } of observers.values()) {
            if (!types || types.includes(type)) await observer.notify(event, type, ids, merged[type][event].data);
          }
        }
      }
    }
  };
  return Notifier;
}

// Idle periods handed out on request, each with the time it has left; requests beyond the script
// get a generous one. Records which idle period each trigger happened in.
function idleScheduler(Notifier, script = []) {
  const periods = [];
  const remaining = [...script];
  return {
    periods,
    requestIdleCallback(callback, options) {
      // Once the script runs out, the window has stopped idling and the timeout fires. The default
      // used to be a roomy period that never timed out, which made a delivery demanding more room
      // than a period can ever offer loop forever: removing the 50 ms budget cap from
      // notice-delivery.js hung the suite until the harness killed it at 300 s instead of failing
      // an assertion. A test that hangs is a worse detector than one that fails.
      const spec = remaining.length ? remaining.shift() : { timeRemaining: 50, didTimeout: true };
      setImmediate(() => {
        periods.push({ ...spec, timeout: options?.timeout, triggersBefore: Notifier.triggers.length });
        callback({ timeRemaining: () => spec.timeRemaining, didTimeout: spec.didTimeout });
      });
      return periods.length;
    }
  };
}

module.exports = { zoteroNotifier, idleScheduler };
