const test = require('node:test');
const assert = require('node:assert/strict');

const { createRunProgress } = require('../plugin/modules/run-progress');

// The progress window an apply opens, modelled on Zotero's own progress window for long
// per-item jobs (progressQueueDialog.xhtml: a label, a bar, Cancel, Minimize, Close, a list). This
// runs the real window script, after dialog-tree.js as the window loads it, against a fake document
// and the view the plugin side writes.
const { openRunProgressWindow, read } = require('./helpers/run-progress-window');

const flatten = (node) => [node, ...node.children.flatMap(flatten)];
const value = (node) => node.getAttribute('value') ?? node.textContent;

function runWindow(view) {
  const io = { view, updatedAt: 1, stopRequested: false };
  return { io, ...openRunProgressWindow(io) };
}

function runningView() {
  let time = 0;
  const run = createRunProgress({
    title: 'Applying repairs',
    groups: [
      { id: 'review', label: 'Add to review collection', total: 5000 },
      { id: 'tags', label: 'Merge tag case variants', total: 1196 }
    ],
    now: () => time
  });
  for (let index = 0; index < 2981; index += 1) {
    run.started('review');
    time += 100;
    run.finished('review', index === 7 ? { status: 'failed', title: 'Deep Residual Learning', reason: 'item not found' } : { status: 'applied' });
  }
  return run.view();
}

test('the overall bar and count say how far the apply has got, in words', () => {
  const { byID } = runWindow(runningView());
  assert.equal(value(byID('title')), 'Applying repairs');
  assert.equal(byID('bar').getAttribute('max'), '6196');
  assert.equal(byID('bar').getAttribute('value'), '2981');
  assert.equal(value(byID('summary')), '2,981 of 6,196 changes · 2,980 applied · 1 failed');
});

test('each rule has its own bar, its label and how many of its changes are done', () => {
  const { byID } = runWindow(runningView());
  const rows = byID('groups').children;
  assert.equal(rows.length, 2);
  const parts = (row) => flatten(row).filter((node) => node !== row);
  const review = parts(rows[0]);
  assert.equal(value(review.find((node) => node.getAttribute('class') === 'rp-rule')), 'Add to review collection');
  const bar = review.find((node) => node.tag === 'progress');
  assert.deepEqual([bar.getAttribute('max'), bar.getAttribute('value')], ['5000', '2981']);
  assert.equal(value(review.find((node) => node.getAttribute('class') === 'rp-rule-count')), '2,981 / 5,000');
});

test('time left appears only once the model has one, as minutes in words', () => {
  const known = runWindow(runningView());
  assert.equal(value(known.byID('eta')), '', 'Merge tag case variants has no measured change yet');
  const view = { ...runningView(), etaMs: 6.4 * 60 * 1000 };
  assert.equal(value(runWindow(view).byID('eta')), 'About 6 min left');
  assert.equal(value(runWindow({ ...view, etaMs: 40 * 1000 }).byID('eta')), 'Less than a minute left');
});

test('only failures are listed, each record with its reason, and the list hides when there are none', () => {
  const { byID } = runWindow(runningView());
  assert.equal(byID('failures-section').hidden, false);
  assert.equal(value(byID('failures-heading')), '1 failed');
  const texts = flatten(byID('failures')).map(value).filter(Boolean);
  assert.ok(texts.includes('Deep Residual Learning') && texts.includes('item not found'), texts.join(' | '));

  const clean = runWindow({ ...runningView(), failed: 0, failures: [] });
  assert.equal(clean.byID('failures-section').hidden, true);
});

test('listed renames not made are listed apart from failures, each record with why, and hide when there are none', () => {
  const reason = 'the file "a.pdf" is not renamed to "b.pdf": Zotero left it named "a.pdf"';
  const one = runWindow({ ...runningView(), renamesNotMade: [{ title: 'Deep Residual Learning', reason }] });
  assert.equal(one.byID('renames-section').hidden, false);
  assert.equal(value(one.byID('renames-heading')), '1 file not renamed');
  const texts = flatten(one.byID('renames')).map(value).filter(Boolean);
  assert.deepEqual(texts, ['Deep Residual Learning', reason]);
  const two = runWindow({ ...runningView(), renamesNotMade: [{ title: 'A', reason }, { title: 'B', reason }] });
  assert.equal(value(two.byID('renames-heading')), '2 files not renamed');

  assert.equal(runWindow(runningView()).byID('renames-section').hidden, true, 'CONTROL: none, so the list hides');
});

test('Stop asks the apply to stop after the change in progress, and says so', () => {
  const { byID, io, dialog } = runWindow(runningView());
  // The label is markup, which the fake document does not parse: read it there.
  assert.match(read('run-progress.xhtml'), /<button id="stop" label="Stop after this change"/);
  dialog.stop();
  assert.equal(io.stopRequested, true);
  assert.equal(value(byID('message')), 'Stopping after this change…');
});

test('a finished run hides Stop, shows its summary, and can be closed', () => {
  const view = { ...runningView(), finished: true, etaMs: null, message: 'Library health repairs complete. Updated: 2,980; failed: 1.' };
  const { byID, windowCalls, dialog } = runWindow(view);
  assert.equal(byID('stop').hidden, true);
  assert.equal(byID('close').hidden, false);
  assert.equal(value(byID('message')), 'Library health repairs complete. Updated: 2,980; failed: 1.');
  dialog.closeWindow();
  dialog.minimize();
  assert.deepEqual(windowCalls, ['close', 'minimize']);
});

// A scan's window: phases rather than rules. A phase without a count draws an indeterminate bar --
// an HTML progress element with no value -- and says what it is doing instead of "N / M"; the phase
// under way is marked, so a person can tell which bar is moving.
function scanView() {
  const scan = createRunProgress({
    title: 'Scanning the library',
    groups: [
      { id: 'metadata', label: 'Checking metadata', total: 100 },
      { id: 'duplicates', label: 'Checking for duplicates', total: null },
      { id: 'tags', label: 'Checking tags', total: 100 }
    ],
    estimate: false,
    phased: true,
    describe: () => '100 records'
  });
  scan.progress('duplicates', 0);
  return scan.view();
}

test('a phase without a count draws an indeterminate bar and says it is checking', () => {
  const { byID } = runWindow(scanView());
  const [metadata, duplicates, tags] = byID('groups').children;
  const parts = (row) => flatten(row).filter((node) => node !== row);
  const bar = (row) => parts(row).find((node) => node.tag === 'progress');
  const label = (row) => value(parts(row).find((node) => node.getAttribute('class') === 'rp-rule-count'));

  assert.equal(bar(duplicates).getAttribute('value'), undefined, 'no value: the bar is indeterminate');
  assert.equal(label(duplicates), 'Checking…');
  assert.match(duplicates.getAttribute('class'), /\brp-active\b/);
  assert.deepEqual([bar(metadata).getAttribute('value'), label(metadata)], ['100', 'Done']);
  assert.equal(label(tags), '', 'a phase still to come shows no count');
  assert.equal(value(byID('summary')), '100 records');
});

// The bar moves only while its phase is under way. One moving before its phase began read as a
// check already running beside the loading; one left empty after it ended read as a check that
// never ran.
test('a phase without a count is an empty bar before it starts and a full one once it is over', () => {
  const scan = createRunProgress({
    title: 'Scanning the library',
    groups: [
      { id: 'metadata', label: 'Checking metadata', total: 100 },
      { id: 'duplicates', label: 'Checking for duplicates', total: null },
      { id: 'tags', label: 'Checking tags', total: 100 }
    ],
    estimate: false,
    phased: true,
    describe: () => '100 records'
  });
  const duplicatesBar = () => {
    const [, duplicates] = runWindow(scan.view()).byID('groups').children;
    const bar = flatten(duplicates).find((node) => node.tag === 'progress');
    return [bar.getAttribute('max'), bar.getAttribute('value')];
  };

  scan.progress('metadata', 40);
  assert.deepEqual(duplicatesBar(), ['1', '0'], 'still to come: an empty bar, not a moving one');
  scan.progress('duplicates', 0);
  assert.deepEqual(duplicatesBar(), [undefined, undefined], 'under way: indeterminate');
  scan.progress('tags', 0);
  assert.deepEqual(duplicatesBar(), ['1', '1'], 'over: a full bar beside its Done');
});

test('the plugin side can close the window, as when a scan hands over to its preview', () => {
  const opened = runWindow(scanView());
  opened.io.closeRequested = true;
  opened.io.updatedAt += 1;
  opened.poll();
  assert.deepEqual(opened.windowCalls, ['close']);
});

// Moved here with the old progress window's tests: every dialog builds from the shared tree.
test('both dialogs are built from the same tree: one script and one stylesheet, loaded by each', () => {
  for (const file of ['repair-plan-dialog.xhtml', 'run-progress.xhtml']) {
    const text = read(file);
    assert.match(text, /<script type="application\/javascript" src="dialog-tree\.js"\/>/, `${file} loads the shared helpers`);
    assert.match(text, /<\?xml-stylesheet href="dialog-tree\.css" type="text\/css"\?>/, `${file} loads the shared sheet`);
  }
});
