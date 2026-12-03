const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { validateRepairPlan } = require('../plugin/core/health');
const {
  buildPreviewProbePlan,
  assessPreviewLayout,
  measurePreviewWindow,
  probePreviewDialog,
  PREVIEW_PROBE_ROWS
} = require('../plugin/modules/e2e-driver');

// The e2e leg never opened the repair-plan preview. It built plans and applied them straight
// through applyRepairPlan, so everything that went wrong with the preview itself passed the host
// leg: no stylesheet (serif text, no checkbox glyph), and a list that never scrolled, which put
// every button, Apply Selected included, at y=2408 in a 620px window. Measured on Zotero 10.0.1;
// duplicates.mergeCarriedOk was true throughout. The leg now opens the preview through the route a
// user's scan takes, measures it, and presses Cancel.
//
// These hold the pieces in node: the probe plan, the assessment, the measuring and the cancel. The
// host run is the only thing that measures a real window, and run-zotero-e2e.sh is what refuses a
// result in which this leg did not run.

const item = { key: 'PROBE1', libraryID: 1 };

// What the live window measured when the dialog was broken (see the commit introducing this leg).
const BROKEN = Object.freeze({
  opened: true,
  windowType: 'paper-reconciler:repair-plan',
  innerWidth: 900,
  innerHeight: 620,
  styleSheets: 0,
  buttons: ['Select Safe', 'Deselect All', 'Cancel', 'Dismiss Selected', 'Apply Selected']
    .map((label, index) => ({ label, top: 2408, bottom: 2430, left: 10 + index * 120, right: 100 + index * 120, width: 90, height: 22 })),
  ticks: 60,
  tickGlyph: { top: 70, bottom: 70, left: 8, right: 8, width: 0, height: 0 },
  list: { scrollHeight: 2385, clientHeight: 2385 },
  cancelled: true,
  selectedAfterCancel: 0
});

const GOOD = Object.freeze({
  ...BROKEN,
  styleSheets: 4,
  buttons: BROKEN.buttons.map((button) => ({ ...button, top: 586, bottom: 610 })),
  tickGlyph: { top: 70, bottom: 86, left: 8, right: 24, width: 16, height: 16 },
  list: { scrollHeight: 1612, clientHeight: 540 }
});

test('the probe plan is one safe rule long enough to overflow the list, and a valid plan', () => {
  const plan = buildPreviewProbePlan(item);
  assert.equal(plan.actions.length, PREVIEW_PROBE_ROWS);
  assert.ok(PREVIEW_PROBE_ROWS * 26 > 1000, 'at 26px a row, the list must be taller than any window it opens in');
  assert.equal(new Set(plan.actions.map((action) => `${action.category} / ${action.label}`)).size, 1);
  assert.ok(plan.actions.every((action) => action.risk === 'safe'));
  assert.ok(plan.actions.every((action) => action.itemRefs[0].key === 'PROBE1'));
  assert.equal(validateRepairPlan(plan), true);
});

test('a preview that renders properly passes', () => {
  assert.deepEqual(assessPreviewLayout(GOOD), { ok: true, failures: [] });
});

test('the broken preview measured on Zotero 10.0.1 fails, naming each defect', () => {
  const { ok, failures } = assessPreviewLayout(BROKEN);
  assert.equal(ok, false);
  const text = failures.join('\n');
  assert.match(text, /no stylesheet/);
  assert.match(text, /checkbox glyph/);
  assert.match(text, /Apply Selected.*outside the window/);
  assert.match(text, /Cancel.*outside the window/);
  assert.match(text, /does not scroll/);
});

test('a button drawn even partly below the window fails', () => {
  const partly = { ...GOOD, buttons: GOOD.buttons.map((button) => (button.label === 'Apply Selected' ? { ...button, bottom: 625 } : button)) };
  assert.match(assessPreviewLayout(partly).failures.join('\n'), /Apply Selected.*outside the window/);
});

test('a preview that never opened, or a prompt in its place, fails', () => {
  assert.match(assessPreviewLayout({ opened: false }).failures.join('\n'), /did not open/);
  const prompt = assessPreviewLayout({ ...GOOD, promptOpened: 'commonDialog' });
  assert.match(prompt.failures.join('\n'), /commonDialog opened/);
});

test('Cancel must come back as a cancel that selects nothing', () => {
  assert.match(assessPreviewLayout({ ...GOOD, cancelled: false }).failures.join('\n'), /Cancel/);
  assert.match(assessPreviewLayout({ ...GOOD, selectedAfterCancel: 3 }).failures.join('\n'), /selected 3/);
});

test('a button flush with the window edge is inside it, and one a pixel past it is not', () => {
  // 900.0000152 is what a flush Apply button measured live in a 900px window: one app unit of noise.
  const flush = { ...GOOD, innerWidth: 900, buttons: GOOD.buttons.map((button) => (button.label === 'Apply Selected' ? { ...button, right: 900.0000152587891 } : button)) };
  assert.deepEqual(assessPreviewLayout(flush).failures, []);
  const over = { ...flush, buttons: flush.buttons.map((button) => (button.label === 'Apply Selected' ? { ...button, right: 901 } : button)) };
  assert.match(assessPreviewLayout(over).failures.join('\n'), /Apply Selected lies outside the window/);
});

test('CONTROL: an apply button whose label carries a count is still the apply button', () => {
  const counted = { ...GOOD, buttons: GOOD.buttons.map((button) => (button.label === 'Apply Selected' ? { ...button, label: 'Apply 60 Selected' } : button)) };
  assert.deepEqual(assessPreviewLayout(counted).failures, []);
});

// A fake window just rich enough for the measuring: elements with a box, the footer's buttons, a
// tick with its glyph, the list's heights.
function fakeWindow({ glyph = { width: 16, height: 16 }, sheets = 4, buttonTop = 586 } = {}) {
  const box = (r) => ({ getBoundingClientRect: () => ({ top: r.top, left: r.left, bottom: r.top + r.height, right: r.left + r.width, width: r.width, height: r.height }) });
  const buttons = ['Select Safe', 'Deselect All', 'Cancel', 'Dismiss Selected', 'Apply Selected'].map((label, index) => ({
    ...box({ top: buttonTop, left: 10 + index * 120, width: 90, height: 24 }),
    getAttribute: (name) => (name === 'label' ? label : null),
    commands: 0,
    doCommand() { this.commands += 1; }
  }));
  const list = { ...box({ top: 40, left: 0, width: 600, height: 540 }), scrollHeight: 1612, clientHeight: 540 };
  const listeners = {};
  const document = {
    documentElement: { getAttribute: (name) => (name === 'windowtype' ? 'paper-reconciler:repair-plan' : null) },
    styleSheets: { length: sheets },
    getElementById: (id) => (id === 'actions' ? list : null),
    querySelectorAll: (selector) => {
      if (selector === '.pr-footer button') return buttons;
      if (selector === 'checkbox[data-action-id]') return new Array(60).fill({});
      return [];
    },
    querySelector: (selector) => (selector === 'checkbox[data-action-id] .checkbox-check' ? box({ top: 70, left: 8, ...glyph }) : null)
  };
  return {
    document,
    innerWidth: 1040,
    innerHeight: 680,
    buttons,
    addEventListener: (type, handler) => { listeners[type] = handler; },
    fire: (type) => listeners[type]?.(),
    setTimeout: (fn) => fn()
  };
}

test('measuring reads the window, the footer buttons, a tick\'s glyph and the list', () => {
  const measured = measurePreviewWindow(fakeWindow());
  assert.equal(measured.windowType, 'paper-reconciler:repair-plan');
  assert.equal(measured.styleSheets, 4);
  assert.deepEqual(measured.buttons.map((button) => button.label), ['Select Safe', 'Deselect All', 'Cancel', 'Dismiss Selected', 'Apply Selected']);
  assert.equal(measured.tickGlyph.width, 16);
  assert.deepEqual([measured.list.scrollHeight, measured.list.clientHeight], [1612, 540]);
  assert.equal(measured.ticks, 60);
});

function probeContext(win, { answer = { selected: [], dismissed: [], restored: [] } } = {}) {
  const watcher = {
    observers: [],
    registerNotification(observer) { this.observers.push(observer); },
    unregisterNotification(observer) { this.observers = this.observers.filter((one) => one !== observer); }
  };
  const calls = [];
  const rootContext = {
    selectRepairActions: async (plan) => {
      calls.push(plan.actions.length);
      // The dialog opening, as Zotero delivers it: the watcher hears of the window, which loads.
      for (const observer of watcher.observers) observer.observe(win, 'domwindowopened');
      win.fire('load');
      return answer;
    },
    Zotero: { debug() {} }
  };
  return { rootContext, options: { services: { ww: watcher } }, watcher, calls };
}

test('the probe opens the preview through selectRepairActions, measures it, and presses Cancel', async () => {
  const win = fakeWindow();
  const { rootContext, options, watcher, calls } = probeContext(win);

  const outcome = await probePreviewDialog(rootContext, options, item, { settleMs: 0 });

  assert.equal(outcome.ran, true);
  assert.deepEqual(calls, [PREVIEW_PROBE_ROWS], 'the probe plan went through the real selection route');
  assert.equal(win.buttons.find((button) => button.getAttribute('label') === 'Cancel').commands, 1, 'Cancel was pressed');
  assert.equal(outcome.measurement.opened, true);
  assert.equal(outcome.measurement.selectedAfterCancel, 0);
  assert.deepEqual(outcome.assessment, { ok: true, failures: [] });
  assert.deepEqual(watcher.observers, [], 'the observer is unregistered afterwards');
});

test('the probe reports a broken window as a failed leg', async () => {
  const win = fakeWindow({ glyph: { width: 0, height: 0 }, sheets: 0, buttonTop: 2408 });
  const { rootContext, options } = probeContext(win);
  const outcome = await probePreviewDialog(rootContext, options, item, { settleMs: 0 });
  assert.equal(outcome.assessment.ok, false);
  assert.match(outcome.assessment.failures.join('\n'), /outside the window/);
});

test('CONTROL: without the dialog route the probe records that it did not run', async () => {
  const outcome = await probePreviewDialog({ Zotero: { debug() {} } }, {}, item, { settleMs: 0 });
  assert.equal(outcome.ran, false);
});

// The host-side half. A result whose own `ok` is true must still fail the script unless the
// preview leg ran and passed: in node the leg cannot run, so the driver alone cannot insist on it.
function runE2EWith(result) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-fake-zotero.'));
  const fake = path.join(bin, 'zotero');
  fs.writeFileSync(fake, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify(result)}' > "$PAPER_RECONCILER_E2E_RESULT"\n`);
  fs.chmodSync(fake, 0o755);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-e2e-parent.'));
  const profile = path.join(parent, 'paper-reconciler-e2e.fake');
  // Its own build directory: test files run in parallel, and sharing dist/ let another file's
  // rebuild delete this one's XPI mid-way.
  try {
    return spawnSync('bash', ['scripts/run-zotero-e2e.sh'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ZOTERO_BIN: fake, ZOTERO_PROFILE: profile, ZOTERO_E2E_TIMEOUT: '20', DIST_DIR: path.join(parent, 'dist') },
      encoding: 'utf8'
    });
  } finally {
    // Removed by the function that made them, in the same call. Measured 2026-11-19: 270 of these
    // directories had accumulated under /tmp, 234 of them from one day's test runs, because a
    // `mkdtemp` with no matching removal leaks once per call and this helper is called by eight
    // tests. The other fourteen `mkdtempSync` sites in tests/ had zero leftovers, which is how
    // this one was identified -- counting what is in /tmp, not reading the call sites.
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

test('the e2e script fails a result in which the preview leg did not run, whatever ok says', () => {
  const run = runE2EWith({ ok: true, previewDialog: { ran: false } });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /preview dialog leg did not run/);
});

test('the e2e script fails a result whose preview leg failed, and prints why', () => {
  const run = runE2EWith({ ok: true, previewDialog: { ran: true, assessment: { ok: false, failures: ['Apply Selected lies outside the window'] } } });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Apply Selected lies outside the window/);
});

// The review-collection leg fails open in node too, so the script insists on it the same way --
// including on reading the filed items' stored Date Modified, which only a host can do.
const RAN_REVIEW_COLLECTION = Object.freeze({ outcome: { ran: true, datesReadable: true } });

test('the e2e script fails a result in which the review-collection leg did not run, whatever ok says', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: { outcome: { ran: false } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /review-collection leg did not run/);
});

test('the e2e script fails a review-collection leg that could not read the stored dates', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: { outcome: { ran: true, datesReadable: false } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /did not read the filed items' stored Date Modified/);
});

// The rollback leg fails open in node too, so the script insists on it the same way.
const RAN_ROLLBACK = Object.freeze({ outcome: { ran: true } });

test('the e2e script fails a result in which the rollback leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: { outcome: { ran: false, reason: 'the host offers no discardUnsavedChanges' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /rollback leg did not run: the host offers no discardUnsavedChanges/);
});

// The notice-batching leg fails open in node too, so the script insists on it the same way.
const RAN_NOTICE_BATCHING = Object.freeze({ outcome: { ran: true } });

test('the e2e script fails a result in which the notice-batching leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: { outcome: { ran: false, reason: 'this host holds no notices' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /notice-batching leg did not run: this host holds no notices/);
});

// The apply-progress leg fails open in node too, so the script insists on it the same way.
const RAN_APPLY_PROGRESS = Object.freeze({ outcome: { ran: true } });

test('the e2e script fails a result in which the apply-progress leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: { outcome: { ran: false, reason: 'no applyWithProgress or no window watcher' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /apply-progress leg did not run: no applyWithProgress or no window watcher/);
});

// The scan-progress leg fails open in node too, so the script insists on it the same way.
const RAN_SCAN_PROGRESS = Object.freeze({ outcome: { ran: true } });

test('the e2e script fails a result in which the scan-progress leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: { outcome: { ran: false, reason: 'no scanWithProgress or no window watcher' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /scan-progress leg did not run: no scanWithProgress or no window watcher/);
});

// The PDF-merge leg needs an indexed PDF and the library scan's own route, which the node fakes do
// not have, so the script insists on it in the host: it is the only check that a merge of records
// holding the same PDF keeps exactly the previewed copy and moves its annotations.
const RAN_PDF_MERGE = Object.freeze({ outcome: { ran: true, planned: true } });

test('the e2e script fails a result in which the PDF-merge leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: { outcome: { ran: false, reason: 'no full-text store, attachment storage, hydration or apply runtime' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /PDF-merge leg did not run: no full-text store, attachment storage, hydration or apply runtime/);
});

// The attachment-size leg needs a real host's IOUtils and attachment storage, which the node fakes
// do not have, so the script insists on it in the host.
const RAN_ATTACHMENT_SIZE = Object.freeze({ outcome: { ran: true, expectedBytes: 69, storedSize: 69, linkedSize: null } });

test('the e2e script fails a result in which the attachment-size leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: { outcome: { ran: false, reason: 'no attachment storage or snapshot builder' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /attachment-size leg did not run: no attachment storage or snapshot builder/);
});

// The wait for Zotero's own Extra-field migration has nothing to wait for in node, so the script
// insists on it in the host: without it, a migration that lands after the seeding rewrites the
// seeded citation keys between preview and apply, and the citation-key leg fails on timing alone.
const RAN_EXTRA_MIGRATION = Object.freeze({ ran: true, pendingAtStart: true, waitedMs: 120 });

test('the e2e script fails a result in which the Extra-migration wait did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: { ran: false, reason: 'the host has no Zotero.Schema' }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Extra-field migration wait did not run: the host has no Zotero\.Schema/);
});

// The record-merge leg needs a real host's tags, collections, notes and relations, which the node
// fakes do not have, so the script insists on it in the host: it is the only check that a merge
// carries what Zotero's own merge carries.
const RAN_RECORD_MERGE = Object.freeze({ outcome: { ran: true, planned: true } });

test('the e2e script fails a result in which the record-merge leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: { outcome: { ran: false, reason: 'no notes, relations, hydration or apply runtime' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /record-merge leg did not run: no notes, relations, hydration or apply runtime/);
});

// The cross-type merge leg applies a preprint merged into its published version, which only a real
// Zotero can do, so the script insists on it in the host.
const RAN_CROSS_TYPE_MERGE = Object.freeze({ outcome: { ran: true, planned: true } });

test('the e2e script fails a result in which the cross-type merge leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: { outcome: { ran: false, reason: 'no notes, relations, hydration or apply runtime' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /cross-type merge leg did not run: no notes, relations, hydration or apply runtime/);
});

// The file-rename leg needs Zotero's own rename observer, which only a real Zotero runs, so the
// script insists on it in the host.
const RAN_FILE_RENAME = Object.freeze({ outcome: { ran: true, controlHeard: true } });

test('the e2e script fails a result in which the file-rename leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: RAN_CROSS_TYPE_MERGE,
    fileRename: { outcome: { ran: false, reason: 'no PDF seeding, notifier, file naming or delay' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /file-rename leg did not run: no PDF seeding, notifier, file naming or delay/);
});

// The listed-rename leg needs Zotero's own file naming, rename and Undo, which only a real Zotero
// has, so the script insists on it in the host.
const RAN_LISTED_RENAME = Object.freeze({ outcome: { ran: true } });

test('the e2e script fails a result in which the listed-rename leg did not run, and says why', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: RAN_CROSS_TYPE_MERGE,
    fileRename: RAN_FILE_RENAME,
    listedRename: { outcome: { ran: false, reason: 'no PDF seeding, file naming, listing step or undo' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /listed-rename leg did not run: no PDF seeding, file naming, listing step or undo/);
});

// The title-and-creator leg's scan half reads the pair through the plugin's own snapshot, whose
// creator type only the host's Zotero.CreatorTypes can name. It skips in the node fakes, so the
// script insists on it in the host.
const RAN_TITLE_CREATOR_SCAN = Object.freeze({ outcome: { ran: true, scanRan: true }, titleCreatorOk: true });

test('the e2e script fails a result in which the title leg never read its pair through the scan', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: RAN_CROSS_TYPE_MERGE,
    fileRename: RAN_FILE_RENAME,
    listedRename: RAN_LISTED_RENAME,
    titleCreator: { outcome: { ran: true, scanRan: false }, titleCreatorOk: true }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /title-and-creator leg never read its pair through the scan's snapshot/);
});

// The Settings leg opens the plugin's pane in Zotero's Settings window, which the node fakes cannot,
// so the script insists on it in the host.
const RAN_PREFERENCES_PANE = Object.freeze({ outcome: { ran: true, found: true }, preferencesPaneOk: true });

test('the e2e script fails a result in which the Settings leg did not run', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: RAN_CROSS_TYPE_MERGE,
    fileRename: RAN_FILE_RENAME,
    listedRename: RAN_LISTED_RENAME,
    titleCreator: RAN_TITLE_CREATOR_SCAN,
    preferencesPane: { outcome: { ran: false, reason: 'no Settings window to open, or no registered pane' } }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Settings leg did not run: no Settings window to open, or no registered pane/);
});

test('CONTROL: the e2e script passes a result in which every host-only leg ran and passed', () => {
  const run = runE2EWith({
    ok: true,
    previewDialog: { ran: true, assessment: { ok: true, failures: [] } },
    reviewCollection: RAN_REVIEW_COLLECTION,
    rollback: RAN_ROLLBACK,
    noticeBatching: RAN_NOTICE_BATCHING,
    applyProgress: RAN_APPLY_PROGRESS,
    scanProgress: RAN_SCAN_PROGRESS,
    pdfMerge: RAN_PDF_MERGE,
    attachmentSize: RAN_ATTACHMENT_SIZE,
    extraMigration: RAN_EXTRA_MIGRATION,
    recordMerge: RAN_RECORD_MERGE,
    crossTypeMerge: RAN_CROSS_TYPE_MERGE,
    fileRename: RAN_FILE_RENAME,
    listedRename: RAN_LISTED_RENAME,
    titleCreator: RAN_TITLE_CREATOR_SCAN,
    preferencesPane: RAN_PREFERENCES_PANE
  });
  assert.equal(run.status, 0, run.stderr);
});
