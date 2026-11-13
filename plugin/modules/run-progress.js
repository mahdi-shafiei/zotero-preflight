((root) => {

/**
 * The model behind the progress window: what it shows while a run goes on.
 *
 * Plain data in and out, so the window's script only renders and the rules live here.
 *
 * @param {object} options title; groups, each {id, label, total}; now, the clock in ms
 * @returns {object} started(groupID), finished(groupID, outcome), requestStop(), stopRequested(),
 *   setMessage(text), finish(summary), view()
 */
function createRunProgress({ title, groups = [], now = Date.now }) {
  const counts = { applied: 0, failed: 0, skipped: 0 };
  const total = groups.reduce((sum, group) => sum + (Number(group.total) || 0), 0);
  const byID = new Map(groups.map((group) => [group.id, {
    id: group.id, label: group.label, total: Number(group.total) || 0, done: 0, measured: 0, measuredMs: 0, startedAt: null
  }]));
  const failures = [];
  let stopRequested = false;
  let finished = false;
  let message = '';

  // Each rule's remaining changes times its own mean so far; null until every rule with changes
  // left has one measured. Only changes that ran are measured: a skipped one cost nothing.
  function etaMs() {
    let sum = 0;
    for (const group of byID.values()) {
      const remaining = group.total - group.done;
      if (remaining <= 0) continue;
      if (!group.measured) return null;
      sum += remaining * (group.measuredMs / group.measured);
    }
    return sum;
  }

  return {
    // Stop is honoured by the run between changes; the model records the request and says so.
    requestStop() {
      stopRequested = true;
      if (!finished) message = 'Stopping after this change…';
    },
    stopRequested: () => stopRequested,
    setMessage(text) {
      message = `${text || ''}`;
    },
    finish(summary) {
      finished = true;
      message = `${summary || ''}`;
    },
    started(groupID) {
      const group = byID.get(groupID);
      if (group) group.startedAt = now();
    },
    finished(groupID, { status, title: recordTitle = '', reason = '' } = {}) {
      if (status in counts) counts[status] += 1;
      const group = byID.get(groupID);
      if (group) {
        group.done += 1;
        if ((status === 'applied' || status === 'failed') && group.startedAt !== null) {
          group.measured += 1;
          group.measuredMs += now() - group.startedAt;
        }
        group.startedAt = null;
      }
      if (status === 'failed') failures.push({ title: recordTitle, reason });
    },
    view() {
      const done = counts.applied + counts.failed + counts.skipped;
      return {
        title,
        done,
        total,
        ...counts,
        groups: [...byID.values()].map(({ id, label, done: groupDone, total: groupTotal }) => ({ id, label, done: groupDone, total: groupTotal })),
        failures: failures.map((failure) => ({ ...failure })),
        etaMs: finished ? null : etaMs(),
        stopRequested,
        finished,
        message
      };
    }
  };
}

function dialogUtils() {
  return root.PaperReconcilerDialogUtils || (typeof require !== 'undefined' ? require('./dialog-utils') : {});
}

/**
 * Open the progress window for a run, and the model it shows.
 *
 * The window reads `io` across its boundary: every update writes a fresh `view` and a new
 * `updatedAt`, which its poll watches; its Stop button sets `io.stopRequested`. A host that cannot
 * open a window still gets a working handle -- the model runs, and nothing is shown.
 *
 * @param {object} options title, groups, rootURI, chromeURI, windowServices, now
 * @returns {object} io, opened, started, finished, setMessage, finish, isStopRequested, view
 */
function openRunProgressWindow({ title, groups = [], rootURI = '', chromeURI = '', windowServices = null, now = Date.now } = {}) {
  const run = createRunProgress({ title, groups, now });
  let stamp = 0;
  const io = { view: run.view(), updatedAt: stamp, stopRequested: false, closed: false };
  io.wrappedJSObject = io;
  const refresh = () => {
    io.view = run.view();
    stamp += 1;
    io.updatedAt = stamp;
  };
  const opened = dialogUtils().openAddonDialog?.({
    rootURI,
    chromeURI,
    fileName: 'run-progress.xhtml',
    name: 'paper-reconciler-run-progress',
    features: 'chrome,dialog=no,centerscreen,resizable=yes',
    io,
    windowServices: windowServices || {}
  }) || { url: '', window: null, opener: null };
  return {
    io,
    opened,
    started(groupID) { run.started(groupID); refresh(); },
    finished(groupID, outcome) { run.finished(groupID, outcome); refresh(); },
    setMessage(text) { run.setMessage(text); refresh(); },
    finish(summary) { run.finish(summary); refresh(); },
    isStopRequested: () => io.stopRequested === true || run.stopRequested(),
    view: () => run.view()
  };
}

const runProgressApi = { createRunProgress, openRunProgressWindow };
Object.assign(root, runProgressApi);
if (typeof module !== 'undefined' && module.exports) module.exports = runProgressApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
