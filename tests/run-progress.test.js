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

  assert.deepEqual(run.view().groups.map(({ id, label, done, total }) => ({ id, label, done, total })), [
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

// A file rename the preview listed and the apply did not make: listed with its record and why,
// apart from the changes -- its change applied, so it is not a failure and is not counted again.
test('a listed rename not made is listed with its record and its reason, and changes no count', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  run.renameNotMade({ title: 'Deep Residual Learning', reason: 'the file "a.pdf" is not renamed to "b.pdf": Zotero left it named "a.pdf"' });

  const view = run.view();
  assert.deepEqual(view.renamesNotMade, [
    { title: 'Deep Residual Learning', reason: 'the file "a.pdf" is not renamed to "b.pdf": Zotero left it named "a.pdf"' }
  ]);
  assert.deepEqual({ done: view.done, applied: view.applied, failed: view.failed }, { done: 1, applied: 1, failed: 0 });
  assert.deepEqual(view.failures, []);
  assert.deepEqual(progress().run.view().renamesNotMade, [], 'CONTROL: a run with none lists none');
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

test('a rename not made, reported to the opened window, reaches its io with a new stamp', () => {
  const { openRunProgressWindow } = require('../plugin/modules/run-progress');
  const windowServices = { Zotero: { getMainWindow: () => ({ openDialog: (url, name, features, io) => ({ io }) }) } };
  const handle = openRunProgressWindow({ title: 'Applying repairs', groups: RULES, rootURI: 'resource://paper-reconciler/', windowServices });
  const stamp = handle.io.updatedAt;
  handle.renameNotMade({ title: 'Paper A', reason: 'why' });
  assert.notEqual(handle.io.updatedAt, stamp, 'a new stamp, so the window redraws');
  assert.deepEqual(handle.io.view.renamesNotMade, [{ title: 'Paper A', reason: 'why' }]);
});

// The summary line is the model's, so each command says what it counts: an apply its changes
// (applied, failed, and skipped when there are any), OpenAlex its lookups by outcome.
test('the summary line is an apply\'s count by default, and a command may describe its own', () => {
  const { run, change } = progress();
  change('review', 'applied', 100);
  change('review', 'failed', 100, { title: 'Paper 2', reason: 'x' });
  assert.equal(run.view().summary, '2 of 5 changes · 1 applied · 1 failed');
  change('doi', 'skipped', 0, { reason: 'report only' });
  assert.equal(run.view().summary, '3 of 5 changes · 1 applied · 1 failed · 1 skipped');

  const lookups = createRunProgress({
    title: 'Checking OpenAlex metadata',
    groups: [{ id: 'updates', label: 'Updates found', total: 9 }, { id: 'failed', label: 'Failed', total: 9 }],
    total: 9,
    describe: (view) => `${view.done} of ${view.total} checked · ${view.groups[0].done} with updates`
  });
  lookups.started('updates');
  lookups.finished('updates', { status: 'updates' });
  assert.equal(lookups.view().total, 9, 'one item per lookup, whatever the bars add up to');
  assert.equal(lookups.view().done, 1);
  assert.equal(lookups.view().summary, '1 of 9 checked · 1 with updates');
});

// A scan moves through phases rather than through changes: each phase reports how far it has got,
// the one under way is active and every phase before it done. A phase without an honest count --
// the duplicate check, which counts buckets and pairs -- is indeterminate. And a scan shows no time
// left: its phases cost very different amounts, so any estimate before they run would be a guess.
const SCAN_PHASES = [
  { id: 'load', label: 'Loading records', total: 100 },
  { id: 'metadata', label: 'Checking metadata', total: 100 },
  { id: 'duplicates', label: 'Checking for duplicates', total: null },
  { id: 'tags', label: 'Checking tags', total: 100 }
];

test('a scan\'s phases advance in order, the duplicate check without a count, and no time left', () => {
  const scan = createRunProgress({ title: 'Scanning the library', groups: SCAN_PHASES, estimate: false });
  const states = () => scan.view().groups.map(({ id, state, done, indeterminate }) => `${id}:${state}:${indeterminate ? '?' : done}`);
  assert.deepEqual(states(), ['load:waiting:0', 'metadata:waiting:0', 'duplicates:waiting:?', 'tags:waiting:0']);

  scan.progress('load', 60);
  assert.deepEqual(states(), ['load:active:60', 'metadata:waiting:0', 'duplicates:waiting:?', 'tags:waiting:0']);
  scan.progress('metadata', 30);
  assert.deepEqual(states(), ['load:done:100', 'metadata:active:30', 'duplicates:waiting:?', 'tags:waiting:0'],
    'a phase that is over is shown complete, whatever its last report said');
  scan.progress('duplicates', 4000);
  assert.deepEqual(states(), ['load:done:100', 'metadata:done:100', 'duplicates:active:?', 'tags:waiting:0']);
  assert.equal(scan.view().etaMs, null);
});
