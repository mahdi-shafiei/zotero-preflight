((root) => {

/**
 * The model behind the progress window: what it shows while a run goes on.
 *
 * Plain data in and out, so the window's script only renders and the rules live here.
 *
 * @param {object} options title; groups, each {id, label, total}; total, the run's own count when it
 *   is not the sum of the groups' (one lookup per item, whatever its outcome bar); describe(view),
 *   the summary line, an apply's count of changes when absent; estimate, false for a run whose
 *   time left would be a guess; phased, true when the groups run one after another; now, the clock
 * @returns {object} started(groupID), finished(groupID, outcome), renameNotMade(outcome),
 *   requestStop(), stopRequested(), setMessage(text), finish(summary), view()
 */
function createRunProgress({ title, groups = [], total: runTotal = null, describe = describeApply, estimate = true, phased = false, now = Date.now }) {
  const counts = { applied: 0, failed: 0, skipped: 0 };
  let done = 0;
  const total = runTotal ?? groups.reduce((sum, group) => sum + (Number(group.total) || 0), 0);
  const byID = new Map(groups.map((group) => [group.id, groupProgress(group)]));
  const order = groups.map((group) => group.id);
  const failures = [];
  const renamesNotMade = [];
  let stopRequested = false;
  let finished = false;
  let message = '';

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
    // A phase reporting how far it has got: it is the one under way, and every phase before it is
    // over -- complete, whatever its last report said.
    progress(groupID, groupDone) {
      markPhaseProgress(order, byID, groupID, groupDone);
    },
    started(groupID) {
      const group = byID.get(groupID);
      if (group) group.startedAt = now();
    },
    finished(groupID, { status, title: recordTitle = '', reason = '' } = {}) {
      done += 1;
      counts[status] = (counts[status] || 0) + 1;
      const group = byID.get(groupID);
      if (group) finishGroupChange(group, status, now);
      if (status === 'failed') failures.push({ title: recordTitle, reason });
    },
    // A file rename the preview listed that the apply did not make. Its change applied, and was
    // counted then; this is listed apart, with its record and why.
    renameNotMade({ title: recordTitle = '', reason = '' } = {}) {
      renamesNotMade.push({ title: recordTitle, reason });
    },
    view() {
      return progressView({ title, done, total, counts, byID, failures, renamesNotMade, finished, estimate, phased, stopRequested, message, describe });
    }
  };
}

// A group without a total -- a phase that has no honest count -- is indeterminate.
function groupProgress(group) {
  return {
    id: group.id,
    label: group.label,
    indeterminate: group.total === null || group.total === undefined,
    total: Number(group.total) || 0,
    done: 0,
    state: 'waiting',
    measured: 0,
    measuredMs: 0,
    startedAt: null
  };
}

// Each rule's remaining changes times its own mean so far; null until every rule with changes
// left has one measured. Only changes that ran are measured: a skipped one cost nothing.
function etaMsOf(byID) {
  let sum = 0;
  for (const group of byID.values()) {
    const remaining = group.total - group.done;
    if (remaining <= 0) continue;
    if (!group.measured) return null;
    sum += remaining * (group.measuredMs / group.measured);
  }
  return sum;
}

// A phase reporting how far it has got: it is the one under way, and every phase before it is over.
function markPhaseProgress(order, byID, groupID, groupDone) {
  const at = order.indexOf(groupID);
  if (at < 0) return;
  for (const [index, id] of order.entries()) {
    const group = byID.get(id);
    if (index < at) {
      group.state = 'done';
      if (!group.indeterminate) group.done = group.total;
    }
  }
  const group = byID.get(groupID);
  group.state = 'active';
  if (!group.indeterminate) group.done = Math.min(Number(groupDone) || 0, group.total);
}

// One change of a group ended; one that ran is measured from its start.
function finishGroupChange(group, status, now) {
  group.done += 1;
  if ((status === 'applied' || status === 'failed') && group.startedAt !== null) {
    group.measured += 1;
    group.measuredMs += now() - group.startedAt;
  }
  group.startedAt = null;
}

function groupViews(byID) {
  return [...byID.values()].map(({ id, label, done: groupDone, total: groupTotal, state, indeterminate }) => ({
    id, label, done: groupDone, total: groupTotal, state, indeterminate
  }));
}

// What the window shows, as plain values, with the summary line built from it.
function progressView({ title, done, total, counts, byID, failures, renamesNotMade, finished, estimate, phased, stopRequested, message, describe }) {
  const view = {
    title,
    done,
    total,
    ...counts,
    groups: groupViews(byID),
    failures: failures.map((failure) => ({ ...failure })),
    renamesNotMade: renamesNotMade.map((rename) => ({ ...rename })),
    etaMs: finished || !estimate ? null : etaMsOf(byID),
    // Phases run one after another, so one still to come shows no count; rules run interleaved.
    phased,
    stopRequested,
    finished,
    message
  };
  return { ...view, summary: describe(view) };
}

const count = (n) => Number(n || 0).toLocaleString('en-US');

// An apply's summary line: its changes, applied and failed, and skipped when there are any.
function describeApply(view) {
  return `${count(view.done)} of ${count(view.total)} changes · ${count(view.applied)} applied · ${count(view.failed)} failed`
    + (view.skipped ? ` · ${count(view.skipped)} skipped` : '');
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
 * @param {object} options title, groups, total, describe, estimate, phased (as createRunProgress
 *   takes them), rootURI, chromeURI, windowServices, now
 * @returns {object} io, opened, progress, started, finished, renameNotMade, setMessage, finish,
 *   isStopRequested, close, view
 */
function openRunProgressWindow({
  title, groups = [], total = null, describe, estimate, phased, rootURI = '', chromeURI = '', windowServices = null, now = Date.now
} = {}) {
  const run = createRunProgress({ title, groups, total, ...(describe ? { describe } : {}), estimate, phased, now });
  let stamp = 0;
  const io = { view: run.view(), updatedAt: stamp, stopRequested: false, closeRequested: false, closed: false };
  io.wrappedJSObject = io;
  const refresh = () => {
    io.view = run.view();
    stamp += 1;
    io.updatedAt = stamp;
  };
  const opened = openProgressDialog({ rootURI, chromeURI, windowServices }, io);
  return {
    io,
    opened,
    progress(groupID, done) { run.progress(groupID, done); refresh(); },
    started(groupID) { run.started(groupID); refresh(); },
    finished(groupID, outcome) { run.finished(groupID, outcome); refresh(); },
    renameNotMade(outcome) { run.renameNotMade(outcome); refresh(); },
    setMessage(text) { run.setMessage(text); refresh(); },
    finish(summary) { run.finish(summary); refresh(); },
    isStopRequested: () => io.stopRequested === true || run.stopRequested(),
    // The window closes itself on its next poll.
    close() { io.closeRequested = true; refresh(); },
    view: () => run.view()
  };
}

function openProgressDialog({ rootURI, chromeURI, windowServices }, io) {
  return dialogUtils().openAddonDialog?.({
    rootURI,
    chromeURI,
    fileName: 'run-progress.xhtml',
    name: 'paper-reconciler-run-progress',
    features: 'chrome,dialog=no,centerscreen,resizable=yes',
    io,
    windowServices: windowServices || {}
  }) || { url: '', window: null, opener: null };
}

/**
 * An apply's outcomes, onto its progress window: a change started, a change finished, and -- once
 * the apply is over -- each file rename a change listed that was not made, with why. A change is
 * named by its first record; a rename by the record whose file it is, which for a merge is the
 * record kept, and need not be the first. That change was counted when it finished; a rename is
 * listed, never counted.
 *
 * @param {object} progress openRunProgressWindow's handle
 * @param {object} describers ruleOf(action), recordTitle(itemRef), describeRename(rename)
 * @returns {function(object): void} the runtime's reportProgress
 */
function applyProgressReporter(progress, { ruleOf, recordTitle, describeRename }) {
  return ({ phase, action, result }) => {
    if (phase === 'started') progress.started(ruleOf(action));
    if (phase === 'finished') {
      progress.finished(ruleOf(action), { status: result.status, title: recordTitle(action?.itemRefs?.[0]), reason: result.error || result.reason || '' });
    }
    if (phase !== 'renamed') return;
    for (const rename of (result.fileRenames || []).filter((made) => !made.renamed)) {
      progress.renameNotMade({ title: recordTitle(rename.recordRef), reason: describeRename(rename) });
    }
  };
}

const runProgressApi = { createRunProgress, openRunProgressWindow, applyProgressReporter };
Object.assign(root, runProgressApi);
if (typeof module !== 'undefined' && module.exports) module.exports = runProgressApi;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given; see
// health-runtime.js's tail.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
