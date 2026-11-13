const test = require('node:test');
const assert = require('node:assert/strict');

const { createRunProgress } = require('../plugin/modules/run-progress');

// The model behind the progress window: what the window shows while an apply runs.
// Groups are the repair rules of the ticked changes, each with how many it holds. Figures below
// are worked examples on a fake clock, not measurements.
const RULES = [
  { id: 'review', label: 'Add to review collection', total: 3 },
  { id: 'doi', label: 'Normalize DOI', total: 2 }
];

function progress() {
  let time = 0;
  const run = createRunProgress({ title: 'Applying repairs', groups: RULES, now: () => time });
  const change = (group, outcome, ms, extra = {}) => {
    run.started(group);
    time += ms;
    run.finished(group, { status: outcome, ...extra });
  };
  return { run, change, advance: (ms) => { time += ms; } };
}

test('the overall count says how many changes are done, applied, failed and skipped', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  change('review', 'failed', 100, { title: 'Paper 2', reason: 'item not found' });
  change('doi', 'skipped', 0, { reason: 'report only' });

  const view = run.view();
  assert.equal(view.title, 'Applying repairs');
  assert.deepEqual(
    { done: view.done, total: view.total, applied: view.applied, failed: view.failed, skipped: view.skipped },
    { done: 3, total: 5, applied: 1, failed: 1, skipped: 1 }
  );
});

test('each rule has a bar of its own: its label, how many of its changes are done, of how many', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  change('review', 'applied', 100);
  change('doi', 'failed', 50, { title: 'Paper 9', reason: 'unknown field' });

  assert.deepEqual(run.view().groups, [
    { id: 'review', label: 'Add to review collection', done: 2, total: 3 },
    { id: 'doi', label: 'Normalize DOI', done: 1, total: 2 }
  ]);
});

// Only what failed is listed, each with its reason: the rest is counted, not itemised.
test('only failed changes are listed, each with its record and its reason, in order', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  change('review', 'failed', 100, { title: 'Deep Residual Learning', reason: 'item not found' });
  change('doi', 'skipped', 0, { title: 'Attention Is All You Need', reason: 'report only' });
  change('doi', 'failed', 100, { title: 'Attention Is All You Need', reason: '2 collections named "Review"' });

  assert.deepEqual(run.view().failures, [
    { title: 'Deep Residual Learning', reason: 'item not found' },
    { title: 'Attention Is All You Need', reason: '2 collections named "Review"' }
  ]);
});

// Time left: each rule's remaining changes times that rule's mean so far -- rules differ
// several-fold (838 ms against 2.5 s per change on a real library copy). Hidden until every rule
// still to run has a measured change, so the window never shows a number with nothing behind it.
test('time left is each rule\'s remaining changes times its own mean, once every remaining rule is measured', () => {
  const { run, change } = progress();
  change('review', 'applied', 200);
  assert.equal(run.view().etaMs, null, 'Normalize DOI has changes left and none measured');
  change('doi', 'applied', 50);
  assert.equal(run.view().etaMs, 2 * 200 + 1 * 50);
  change('review', 'failed', 400, { title: 'Paper', reason: 'x' });
  assert.equal(run.view().etaMs, 1 * 300 + 1 * 50, 'a failed change is measured too: review averages 300 ms');
});

test('a rule with nothing left needs no measurement, and a finished run has no time left', () => {
  const { run, change } = progress();
  change('doi', 'applied', 50);
  change('doi', 'applied', 70);
  assert.equal(run.view().etaMs, null, 'review still has three changes and none measured');
  for (let index = 0; index < 3; index += 1) change('review', 'applied', 100);
  assert.equal(run.view().etaMs, 0);
});

// Stop is a request the run honours after the change in progress, so the model only
// records it and says so; the run reads it between changes.
test('a stop request is recorded and shown, and a finished run shows its summary instead', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  assert.equal(run.stopRequested(), false);
  run.requestStop();
  assert.equal(run.stopRequested(), true);
  assert.equal(run.view().message, 'Stopping after this change…');
  run.setMessage('Updating the item list');
  assert.equal(run.view().message, 'Updating the item list');
  run.finish('Stopped. Applied 1; 4 not applied.');
  assert.deepEqual({ finished: run.view().finished, message: run.view().message, etaMs: run.view().etaMs },
    { finished: true, message: 'Stopped. Applied 1; 4 not applied.', etaMs: null });
});

// The plugin side of the window: the model, and the `io` the window reads across its boundary.
// Each update writes a fresh view and a new stamp, so the window's poll sees every change; Stop
// pressed in the window sets io.stopRequested, which the apply reads between changes.
test('the opened window\'s io carries a fresh view after every update, and its Stop reaches the run', () => {
  const { openRunProgressWindow } = require('../plugin/modules/run-progress');
  const opened = [];
  const windowServices = { Zotero: { getMainWindow: () => ({ openDialog: (url, name, features, io) => { opened.push({ url, name, features }); return { io }; } }) } };
  const handle = openRunProgressWindow({ title: 'Applying repairs', groups: RULES, rootURI: 'resource://paper-reconciler/', windowServices });

  assert.equal(opened.length, 1);
  assert.match(opened[0].url, /run-progress\.xhtml$/);
  const stamp = handle.io.updatedAt;
  handle.started('review');
  handle.finished('review', { status: 'applied' });
  assert.notEqual(handle.io.updatedAt, stamp, 'a new stamp, so the window redraws');
  assert.equal(handle.io.view.done, 1);
  assert.equal(handle.isStopRequested(), false);
  handle.io.stopRequested = true;
  assert.equal(handle.isStopRequested(), true);
  handle.finish('Done.');
  assert.equal(handle.io.view.finished, true);
});
