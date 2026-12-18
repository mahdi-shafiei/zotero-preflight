const test = require('node:test');
const assert = require('node:assert/strict');

const {
  LIBRARY_SHAPE,
  assertDisposableBenchPaths,
  buildSyntheticLibrary,
  allocate,
  createLagSampler,
  createProgressLog,
  summarizeLateness,
  measureViewSortCost,
  instrumentNoticeTriggers,
  instrumentNoticeObservers,
  instrumentNoticeDeliveries,
  SORT_PROBE_SIZES,
  SORT_PROBE_SHAPES,
  parseProbeSizes,
  samplerControlPasses,
  waitForQuietThread,
  settleUntilControlPasses,
  runSamplerControl,
  warmScanSpread,
  assessRun,
  MAX_WARM_SCAN_SPREAD,
  createFrameSampler,
  summarizeFrameGaps,
  runFrameControl,
  measureLibraryScan,
  applyDefaultSelection,
  summarizeApplyTiming,
  sampled,
  runDisposableBench,
  startDisposableBench
} = require('../plugin/modules/bench-driver');
const { runningIn } = require('./helpers/disposable-host');

// --- the disposable gate --------------------------------------------------------------------

test('the benchmark runs only in a preflight-bench profile with its data inside', () => {
  const disposable = { profileDir: '/tmp/preflight-bench.abc', dataDir: '/tmp/preflight-bench.abc/zotero-data' };
  assert.equal(assertDisposableBenchPaths(disposable, { ...disposable }), true);
  assert.throws(() => assertDisposableBenchPaths({
    profileDir: '/home/me/.zotero/zotero/abcd.default',
    dataDir: '/home/me/.zotero/zotero/abcd.default/zotero-data'
  }), /disposable/);
  // An e2e profile is disposable too, but it is not this run's: the names keep the two apart.
  assert.throws(() => assertDisposableBenchPaths({
    profileDir: '/tmp/preflight-e2e.abc',
    dataDir: '/tmp/preflight-e2e.abc/zotero-data'
  }), /disposable/);
  assert.throws(() => assertDisposableBenchPaths({
    profileDir: '/tmp/preflight-bench.abc',
    dataDir: '/home/me/Zotero'
  }), /inside the disposable profile/);
});

// The environment names where the run SHOULD be; only Zotero knows where it is. A person's own
// Zotero started from a shell carrying the benchmark variables must be refused.
test('the benchmark refuses a Zotero running outside the profile and data directory it was given', () => {
  const disposable = { profileDir: '/tmp/preflight-bench.abc', dataDir: '/tmp/preflight-bench.abc/zotero-data' };
  assert.throws(
    () => assertDisposableBenchPaths(disposable, { profileDir: '/home/me/.zotero/zotero/abcd.default', dataDir: '/home/me/Zotero' }),
    /Benchmark refuses: Zotero is running in profile \/home\/me\/\.zotero\/zotero\/abcd\.default/
  );
  assert.throws(
    () => assertDisposableBenchPaths(disposable, { profileDir: disposable.profileDir, dataDir: '/home/me/Zotero' }),
    /Benchmark refuses: Zotero is running in data directory \/home\/me\/Zotero/
  );
  assert.throws(() => assertDisposableBenchPaths(disposable, {}), /Benchmark refuses: Zotero is running in profile/);
  assert.equal(assertDisposableBenchPaths(disposable, { ...disposable }), true);
});

test('a benchmark in a Zotero running in the person\'s own profile writes nothing and seeds nothing', async () => {
  const host = fakeBenchHost();
  host.context.Zotero.Profile = { dir: '/home/me/.zotero/zotero/abcd.default' };
  host.context.Zotero.DataDirectory = { dir: '/home/me/Zotero' };
  await assert.rejects(host.run({ PREFLIGHT_BENCH_MODE: 'seed', PREFLIGHT_BENCH_SIZE: '10' }), /Benchmark refuses: Zotero is running in /);
  assert.deepEqual(host.written, {});
  assert.deepEqual(host.calls, [], 'no plugin call was made');
});

// --- the synthetic library ------------------------------------------------------------------

test('allocate splits a total exactly by shares, with largest remainders', () => {
  assert.deepEqual(allocate(10, { a: 0.5, b: 0.3, c: 0.2 }), { a: 5, b: 3, c: 2 });
  const split = allocate(7, { a: 1, b: 1, c: 1 });
  assert.equal(split.a + split.b + split.c, 7);
  assert.deepEqual(Object.values(split).sort(), [2, 2, 3]);
});

test('the same size and seed always build the same library', () => {
  const first = buildSyntheticLibrary(2000, 7);
  const second = buildSyntheticLibrary(2000, 7);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.notEqual(JSON.stringify(buildSyntheticLibrary(2000, 8).records), JSON.stringify(first.records));
});

test('the library has exactly the requested number of records, in the measured type mix', () => {
  const size = 10000;
  const { records, planted } = buildSyntheticLibrary(size, 1);
  assert.equal(records.length, size);
  const types = {};
  for (const record of records) types[record.itemType] = (types[record.itemType] || 0) + 1;
  assert.deepEqual(types, planted.itemTypes);
  assert.deepEqual(planted.itemTypes, allocate(size, LIBRARY_SHAPE.itemTypes));
});

test('every planted defect is in the records exactly as often as the plan says', () => {
  const { records, planted } = buildSyntheticLibrary(10000, 3);
  const count = (predicate) => records.filter(predicate).length;
  assert.equal(count((r) => !r.fields.date), planted.dateMissing);
  assert.equal(count((r) => /^https?:\/\//i.test(r.fields.DOI || '')), planted.doiUrlForm);
  assert.equal(count((r) => r.fields.DOI && !/^(https?:\/\/|10\.)/i.test(r.fields.DOI)), planted.doiInvalid);
  assert.equal(count((r) => r.fields.citationKey), planted.citationKeyField);
  assert.equal(count((r) => r.filed), planted.filed);
  assert.equal(count((r) => r.tags.length === 0), planted.untagged);
  assert.ok(planted.dateMissing > 0 && planted.filed > 0 && planted.untagged > 0);
});

test('duplicate copies share a DOI or a title and year with exactly one other record', () => {
  const { records, planted } = buildSyntheticLibrary(10000, 5);
  const byDoi = new Map();
  for (const record of records) {
    const doi = (record.fields.DOI || '').toLowerCase();
    if (doi) byDoi.set(doi, (byDoi.get(doi) || 0) + 1);
  }
  const sharedDoiPairs = [...byDoi.values()].filter((n) => n === 2).length;
  assert.equal(sharedDoiPairs, planted.sharedDoiPairs);
  assert.equal([...byDoi.values()].filter((n) => n > 2).length, 0, 'no DOI is shared by three records');
  const byTitleYear = new Map();
  for (const record of records) {
    const key = `${record.fields.title}|${record.fields.date || ''}`;
    byTitleYear.set(key, (byTitleYear.get(key) || 0) + 1);
  }
  assert.equal([...byTitleYear.values()].filter((n) => n === 2).length, planted.sharedDoiPairs + planted.titleYearPairs);
});

test('CONTROL: the planted rates follow the measured shape at a size where rounding is negligible', () => {
  const size = 100000;
  const { planted } = buildSyntheticLibrary(size, 1);
  assert.equal(planted.dateMissing, Math.round(size * LIBRARY_SHAPE.dateMissing));
  assert.equal(planted.untagged, Math.round(size * LIBRARY_SHAPE.untagged));
});

// --- the stall sampler -----------------------------------------------------------------------

function fakeClock() {
  let time = 0;
  let pending = null;
  return {
    now: () => time,
    setTimeout: (fn, ms) => { pending = { fn, at: time + ms }; return pending; },
    clearTimeout: () => { pending = null; },
    // Run the main thread for `ms`, firing the timer whenever it is due and the thread is free.
    advance(ms, { busyFor = 0 } = {}) {
      time += busyFor;
      const end = time + ms;
      while (pending && pending.at <= end) {
        time = Math.max(time, pending.at);
        const { fn } = pending;
        pending = null;
        fn();
      }
      time = end;
    }
  };
}

test('an idle main thread shows no lateness', () => {
  const clock = fakeClock();
  const sampler = createLagSampler({ ...clock, intervalMs: 20 });
  sampler.start();
  clock.advance(1000);
  const late = sampler.stop();
  assert.equal(late.length, 50);
  assert.equal(Math.max(...late), 0);
});

test('a busy main thread shows up as one late tick as long as the busy stretch', () => {
  const clock = fakeClock();
  const sampler = createLagSampler({ ...clock, intervalMs: 20 });
  sampler.start();
  clock.advance(100);
  // Ticks fired every 20 ms up to t=100, so the next is due at 120. The thread is then busy until
  // t=600, and that tick runs 480 ms late: the busy stretch less at most one interval.
  clock.advance(100, { busyFor: 500 });
  const summary = summarizeLateness(sampler.stop());
  assert.equal(summary.maxMs, 480);
  assert.equal(samplerControlPasses({ busyMs: 500, intervalMs: 20, maxLatenessMs: summary.maxMs }), true);
});

test('CONTROL: a sampler that saw nothing fails the positive control', () => {
  assert.equal(samplerControlPasses({ busyMs: 500, intervalMs: 20, maxLatenessMs: 0 }), false);
});

// Found by the 100K run of 2026-11-12: the sampler control's idle second, taken one second after
// Zotero finished loading the library, held a 2.5 s stall -- Zotero's own work on the main thread,
// which a fixed settle delay does not outlast at that size. A person scans a library Zotero has
// finished with, so nothing is timed until the main thread has gone a whole window without a stall.
// Real timers: the sampler and the wait each hold a timer, which the one-slot fake clock cannot.
function realClock() {
  return { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };
}

function blockFor(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* a stall on this thread */ }
}

// A tick records a stall only when it runs, and a window ends by stopping its sampler. A stall that
// starts after the window's last tick and before its end timer holds the thread through both; the
// end timer was due first, so it runs first, and `stop()` used to cancel the overdue tick unread.
// The stall then belonged to no window. These three timers are ordered by their due times (3, 4, 5
// ms), which is the order Node runs expired timers in, so this case does not depend on load.
test('CONTROL: a stall between the last tick and stop() is still seen', async () => {
  const sampler = createLagSampler({ ...realClock(), intervalMs: 5 });
  sampler.start();
  setTimeout(() => blockFor(80), 3);
  const late = await new Promise((resolve) => setTimeout(() => resolve(sampler.stop()), 4));
  assert.ok(Math.max(0, ...late) > 50, `an 80 ms stall read as [${late.map((ms) => ms.toFixed(1)).join(' ')}]`);
});

// 🚨 This used to return at the FIRST window with no stall in it, and one quiet window is not a
// quiet thread. A real-library leg passed it after 1.0 s and one window -- every other leg took
// 4-7 windows and 5.3-7.5 s -- and the sampler control, which ran 1.0 s later, then measured
// Zotero's own remaining startup work: an idle maximum of 452.4 ms, with the 500 ms block
// over-read at 514.5 ms. The run was refused for it.
//
// The wait must cover the measurement that follows it, or it has shown nothing about the thread
// during that measurement. `runSamplerControl` is an idle second plus ~0.6 s of busy block, so
// three consecutive windows (3 s at the default) is the least that covers it. That is where the
// number comes from -- not from the failure.
test('the wait holds out for consecutive quiet windows, not the first quiet one', async () => {
  // Quiet, then a stall, then quiet for good: the first quiet window must not end the wait.
  setTimeout(() => blockFor(120), 80);
  const quiet = await waitForQuietThread(realClock(), { windowMs: 60, intervalMs: 5, quietWindows: 3, maxWaitMs: 4000 });
  assert.equal(quiet.quiet, true);
  assert.equal(quiet.consecutiveQuietWindows, 3);
  assert.ok(quiet.windows >= 4, `the stall's window cannot be one of the three, got ${quiet.windows}`);
  // And the three that ended it are the last three, each under the stall line.
  for (const summary of quiet.windowSummaries.slice(-3)) assert.ok(summary.maxMs <= 50, `window max ${summary.maxMs}`);
});

// The differential control for the fix. 🚨 Its first version asserted the exact window indices
// (`afterOne.windows === 2`, and that the third window held a stall). That passed four times in
// isolation and failed inside the full suite, where sibling test files are separate processes
// competing for CPU: a stray 60 ms stall lands in a 60 ms window and makes it noisy, and the
// indices move. A control that cries wolf is worse than none.
//
// So this asserts the PROPERTY instead: three consecutive quiet windows cannot be satisfied before
// the first quiet one, and the counter must reset at least once on a pattern with stalls in it.
//
// 🚨 That still failed under load (2026-11-29, load ~9 on 24 threads): `[83 2 1 6]`, the 150 ms
// stall in no window. The stall ran; the SAMPLER lost it. Contention started the first stall ~8 ms
// late instead of at 5, which moved the end of window 2 to ~150 ms, onto the second stall. That
// stall began after window 2's last tick and before its end timer, and `stop()` cancelled the
// overdue tick that would have recorded it (the sampler test above). Reproduced by delaying the
// first stall: 15 of 15 runs failed at 9-11 ms, none outside 7-12 ms, and none at all once `stop()`
// read the overdue tick. So both scripted stalls now always show, each in its own window.
//
// The window counts are compared within each run, never across the two: a stray stall in the
// one-window run alone would make it outlast the other run without the code doing anything wrong.
test('CONTROL: asking for three quiet windows outlasts asking for one, and the counter resets', async () => {
  const scripted = () => [setTimeout(() => blockFor(80), 5), setTimeout(() => blockFor(80), 150)];

  const timers = scripted();
  let afterOne;
  try {
    afterOne = await waitForQuietThread(realClock(), { windowMs: 60, intervalMs: 5, quietWindows: 1, maxWaitMs: 8000 });
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }

  const again = scripted();
  let afterThree;
  try {
    afterThree = await waitForQuietThread(realClock(), { windowMs: 60, intervalMs: 5, quietWindows: 3, maxWaitMs: 8000 });
  } finally {
    for (const timer of again) clearTimeout(timer);
  }

  assert.equal(afterOne.quiet, true);
  assert.equal(afterThree.quiet, true);
  const firstQuiet = (result) => result.windowSummaries.findIndex((summary) => summary.maxMs <= 50) + 1;
  assert.equal(afterOne.windows, firstQuiet(afterOne), 'asking for one quiet window stops at the first');
  assert.ok(afterThree.windows > firstQuiet(afterThree),
    `three in a row (${afterThree.windows} windows) must outlast its first quiet window (${firstQuiet(afterThree)})`);
  // The three that ended it are quiet, whatever came before them.
  for (const summary of afterThree.windowSummaries.slice(-3)) assert.ok(summary.maxMs <= 50, `window max ${summary.maxMs}`);
  // And the counter did reset: a noisy window follows a quiet one somewhere in the sequence, which
  // is the case a one-window wait stops on and this one does not.
  const maxima = afterThree.windowSummaries.map((summary) => summary.maxMs);
  const resetAt = maxima.findIndex((ms, i) => i > 0 && ms > 50 && maxima[i - 1] <= 50);
  assert.ok(resetAt > 0 || maxima.filter((ms) => ms > 50).length >= 2,
    `the pattern gave no reset to observe: [${maxima.map((ms) => ms.toFixed(0)).join(" ")}]`);
});

test('CONTROL: a thread that never stops stalling is reported as never quiet', async () => {
  // Measured, not assumed: a 70 ms block every 100 ms leaves no quiet window at all, so this is
  // the "never quiet" case rather than the isolated-window one above.
  const stalls = setInterval(() => blockFor(70), 100);
  try {
    const quiet = await waitForQuietThread(realClock(), { windowMs: 60, intervalMs: 5, quietWindows: 3, maxWaitMs: 900 });
    assert.equal(quiet.quiet, false);
    assert.equal(quiet.consecutiveQuietWindows, 0);
    assert.ok(quiet.waitedMs >= 900);
  } finally {
    clearInterval(stalls);
  }
});

test('the sampler control passes on a quiet thread', async () => {
  const control = await runSamplerControl(realClock(), { idleMs: 200, busyMs: 60, intervalMs: 5 });
  assert.equal(control.passed, true);
});

// Found by the real-copy runs of 2026-11-13: a 5.4 s stall in the idle second left three ticks, and
// the median of three -- 12.5 ms against a 20 ms interval -- passed the control. A stall eats the
// very ticks a median is taken over. An idle stretch holding a stall was not idle.
test('CONTROL: an idle stretch holding a stall fails the sampler control, whatever its median', async () => {
  setTimeout(() => blockFor(150), 100);
  const control = await runSamplerControl(realClock(), { idleMs: 600, busyMs: 60, intervalMs: 5 });
  assert.ok(control.idle.p50Ms < 5, 'the median alone reads as idle');
  assert.ok(control.idle.maxMs > 100);
  assert.equal(control.passed, false);
});

// --- what makes a run acceptable --------------------------------------------------------------
//
// The load peak during a run used to be the verdict, and it is the wrong instrument: it includes
// the measured work's OWN load. The apply this plan landed does the same 7,147 changes in ~481 s
// where the old one took 1,027.2 s, so it drives the load average about twice as hard, and three
// legs in a row were refused -- the last with the machine demonstrably quiet (its four scans took
// 69.7-72.5 s, the fastest of any leg, while the first sample over the limit fell exactly where
// the apply began).
//
// What the gate has to detect is EXTERNAL contention, and these two measure it directly: a sampler
// control taken after the work (our own work is finished, so it cannot confound it), and the
// spread of the warm scans, which repeat identical work inside the one run.

test("the warm scans' spread is measured over the repeats, ignoring the cold one", () => {
  const runs = [
    { label: 'cold', totalMs: 94700 },
    { label: 'warm-1', totalMs: 78000 },
    { label: 'warm-2', totalMs: 106100 },
    { label: 'warm-3', totalMs: 97700 }
  ];
  const spread = warmScanSpread(runs);
  assert.equal(spread.warmRuns, 3, 'the cold scan is a different measurement and is left out');
  assert.equal(spread.minMs, 78000);
  assert.equal(spread.maxMs, 106100);
  assert.equal(Math.round(spread.spread * 1000) / 1000, 0.36);
});

test('CONTROL: fewer than two warm scans leaves the spread unmeasured, never 0', () => {
  assert.equal(warmScanSpread([{ label: 'cold', totalMs: 70000 }]), null);
  assert.equal(warmScanSpread([{ label: 'cold', totalMs: 70000 }, { label: 'warm-1', totalMs: 70000 }]), null);
});

// The threshold, against the five real legs of this plan rather than against an opinion. Every leg
// whose own sampler control passed sits at 3.0-5.5%; the one leg with external contention sits at
// 36%. This test makes that claim checkable, and it is also the honest disclosure that the
// criterion accepts runs an earlier gate refused.
test('the spread ceiling separates every clean leg from the contended one', () => {
  const legs = {
    'sortcost2  (passed its control)': [69700, 70400, 67400],
    'nopace     (passed its control)': [69500, 71700, 73200],
    'clockfix   (passed its control)': [77600, 79900, 79800],
    'onenotice2 (passed its control)': [84700, 82600, 80300],
    'onenotice3 (control failed on startup work)': [71100, 72500, 69700],
    'onenotice  (externally contended)': [78000, 106100, 97700]
  };
  const spreadOf = (ms) => warmScanSpread(ms.map((totalMs, i) => ({ label: `warm-${i + 1}`, totalMs }))).spread;
  for (const [leg, ms] of Object.entries(legs)) {
    const spread = spreadOf(ms);
    assert.equal(spread > MAX_WARM_SCAN_SPREAD, leg.includes('contended'), `${leg}: spread ${(spread * 100).toFixed(1)}%`);
  }
  // And the ceiling has room on both sides rather than sitting on a measurement.
  assert.ok(MAX_WARM_SCAN_SPREAD > 2 * spreadOf(legs['onenotice2 (passed its control)']), 'well above clean noise');
  assert.ok(MAX_WARM_SCAN_SPREAD < 0.5 * spreadOf(legs['onenotice  (externally contended)']), 'well below contention');
});

const VALID = () => ({
  quietThread: { quiet: true },
  control: { passed: true },
  controlAfter: { passed: true },
  runs: [{ valid: true }, { valid: true }],
  apply: { summary: { failed: 0 } },
  spread: { spread: 0.04, warmRuns: 3 },
  hostQueues: { before: { extraction: 0, attachmentIndex: 0, noteIndex: 0 }, after: { extraction: 0, attachmentIndex: 0, noteIndex: 0 } }
});

test('a run is acceptable when every instrument it has says so', () => {
  const verdict = assessRun(VALID());
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.failures, []);
});

test('each instrument can refuse a run on its own, and says which did', () => {
  const cases = [
    ['quietThread', { quietThread: { quiet: false } }, /never went/],
    ['control', { control: { passed: false } }, /before the work/],
    ['controlAfter', { controlAfter: { passed: false } }, /after the work/],
    ['a scan', { runs: [{ valid: true }, { valid: false, invalidReason: 'no plan' }] }, /scan/],
    ['the apply', { apply: { summary: { failed: 3 } } }, /3 changes failed/],
    ['the spread', { spread: { spread: 0.36, warmRuns: 3 } }, /warm scans/],
    ['the host queues before', { hostQueues: { ...VALID().hostQueues, before: { extraction: 5, attachmentIndex: 0, noteIndex: 0 } } }, /extraction 5/],
    ['the host queues after', { hostQueues: { ...VALID().hostQueues, after: { extraction: 0, attachmentIndex: 2, noteIndex: 0 } } }, /attachmentIndex 2/]
  ];
  for (const [what, patch, matcher] of cases) {
    const verdict = assessRun({ ...VALID(), ...patch });
    assert.equal(verdict.ok, false, `${what} must refuse the run`);
    assert.equal(verdict.failures.length, 1, `${what}: ${verdict.failures.join('; ')}`);
    assert.match(verdict.failures[0], matcher);
  }
});

// 🚨 Found by using it: the frame-probe leg ran with no warm scans on purpose -- one cold scan and
// the three controls, four minutes instead of an hour -- and this verdict refused it for "the warm
// scans' spread was not measured". There was nothing to measure: a spread needs two repeats of the
// same work, and `warmScanSpread` returns null for fewer, which a test above pins.
//
// So the spread is required where it is APPLICABLE, which is not the same as accepting absence. A
// run that did have repeats and no spread is still refused, and the test below is what keeps those
// two apart.
test('a cold-only run is acceptable: a spread needs two repeats, and this one has none', () => {
  const verdict = assessRun({ ...VALID(), runs: [{ valid: true, label: 'cold' }], spread: null });
  assert.equal(verdict.ok, true, verdict.failures.join('; '));
});

test('CONTROL: a run WITH repeats and no spread is still refused', () => {
  const verdict = assessRun({
    ...VALID(),
    runs: [{ valid: true, label: 'cold' }, { valid: true, label: 'warm-1' }, { valid: true, label: 'warm-2' }],
    spread: null
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.failures.join('; '), /spread/);
});

test('CONTROL: an instrument that did not run cannot make a run acceptable', () => {
  // A missing control is not a passing one. The run path went a whole leg without threading a
  // sampler and reported "longest stall: 0 ms"; absence has to read as absence here too.
  // `spread` is not in this list any more: whether a missing spread refuses a run depends on
  // whether the run had repeats to compare, which the two tests above cover.
  for (const missing of ['control', 'controlAfter', 'quietThread']) {
    const parts = VALID();
    parts[missing] = null;
    const verdict = assessRun(parts);
    assert.equal(verdict.ok, false, `a missing ${missing} must refuse the run`);
    assert.match(verdict.failures.join('; '), /not measured/);
  }
  // Zotero's full-text queues: a host that could not report them has not reported them empty.
  for (const at of ['before', 'after']) {
    const parts = VALID();
    parts.hostQueues = { ...parts.hostQueues, [at]: null };
    const verdict = assessRun(parts);
    assert.equal(verdict.ok, false, `unread queues ${at} the work must refuse the run`);
    assert.match(verdict.failures.join('; '), /not measured/);
  }
  const verdict = assessRun({ ...VALID(), hostQueues: null });
  assert.equal(verdict.ok, false);
});

test('CONTROL: a run with no apply is still acceptable, because not every leg applies', () => {
  const verdict = assessRun({ ...VALID(), apply: null });
  assert.equal(verdict.ok, true);
});

// --- frames the window did not paint ----------------------------------------------------------
//
// The lag sampler measures a timer being late, which says the event loop was blocked. It does not
// say the window stopped painting, and that is what a person sees. The one-notice apply stalls
// 2,511 ms inside its single delivery, against 1,407 ms as the worst stall of the design it
// replaced, and everything known about that freeze is timer lateness on a window nobody watched.
//
// A gap between consecutive animation frames is the direct quantity: ~16.7 ms is a painting window,
// and 2,500 ms is a frozen one.

/** An rAF shim driven by a timer, as a window's would be driven by the refresh driver. */
function fakeFrames(clock, { everyMs = 16 } = {}) {
  return (callback) => clock.setTimeout(() => callback(clock.now()), everyMs);
}

test('the frame sampler records the gap between consecutive frames', async () => {
  const clock = realClock();
  const sampler = createFrameSampler({ ...clock, requestAnimationFrame: fakeFrames(clock) });
  sampler.start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const gaps = sampler.stop();
  assert.ok(gaps.length >= 5, `expected several frames in 200 ms, got ${gaps.length}`);
  // Every gap is a plausible frame interval, and none is negative.
  assert.ok(gaps.every((ms) => ms >= 0 && ms < 120), `gaps were ${gaps.join(", ")}`);
});

test('a block on the thread shows as one long gap, and the window of it can be read off the sampler', async () => {
  const clock = realClock();
  const sampler = createFrameSampler({ ...clock, requestAnimationFrame: fakeFrames(clock) });
  sampler.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const mark = sampler.mark();
  blockFor(300);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const during = sampler.since(mark);
  const gaps = sampler.stop();

  assert.ok(Math.max(...gaps) >= 280, `the longest gap was ${Math.max(...gaps).toFixed(0)} ms`);
  assert.ok(Math.max(...during) >= 280, 'and the window read off the sampler holds it');
  // The gaps before the mark are not in that window: a per-delivery figure must not inherit the
  // whole run's worst frame.
  assert.ok(during.length < gaps.length, `window ${during.length} of ${gaps.length} gaps`);
});

test('CONTROL: a window with no requestAnimationFrame reports the instrument absent, not zero frames', () => {
  const sampler = createFrameSampler({ ...realClock(), requestAnimationFrame: null });
  assert.equal(sampler.available, false);
  sampler.start();
  assert.equal(sampler.stop(), null, 'null, because a frame count of 0 would read as a frozen window');
  assert.equal(sampler.mark(), null);
  assert.deepEqual(sampler.since(null), null);
  assert.equal(summarizeFrameGaps(null), null);
});

test('the gap summary buckets what a person would notice, and totals the frozen time', () => {
  const summary = summarizeFrameGaps([16, 17, 16, 120, 16, 600, 16, 2500, 17]);
  assert.equal(summary.frames, 9);
  assert.equal(summary.maxMs, 2500);
  assert.equal(summary.over100, 3);
  assert.equal(summary.over500, 2);
  assert.equal(summary.over1000, 1);
  // The visibly frozen total: the gaps over 100 ms, which is 120 + 600 + 2500.
  assert.equal(summary.frozenMs, 3220);
  assert.equal(summary.p50Ms, 17);
});

test('the frame control passes on a painting window and fails on a blocked one', async () => {
  const clock = realClock();
  const quiet = await runFrameControl(clock, { requestAnimationFrame: fakeFrames(clock), idleMs: 200, busyMs: 150 });
  assert.equal(quiet.passed, true, JSON.stringify(quiet));
  assert.ok(quiet.idle.frames >= 5, `only ${quiet.idle.frames} frames in the idle stretch`);
  assert.ok(quiet.busy.maxMs >= 130, `the block read as ${quiet.busy.maxMs.toFixed(0)} ms`);
});

test('CONTROL: a window whose frames never arrive fails the frame control rather than reading as painted', async () => {
  // rAF that is never called back: Gecko suspends it for a window it treats as hidden, which is
  // the failure this control exists to catch -- a run reporting "no long gaps" because there were
  // no frames at all.
  const never = await runFrameControl(realClock(), { requestAnimationFrame: () => 1, idleMs: 120, busyMs: 60 });
  assert.equal(never.passed, false);
  assert.match(never.reason, /no frames|never/i);
});

test('summarizeLateness reports the tail and the stalls over 100 ms and 1 s', () => {
  const summary = summarizeLateness([0, 0, 5, 120, 0, 1500, 30, 0, 0, 0]);
  assert.equal(summary.samples, 10);
  assert.equal(summary.maxMs, 1500);
  assert.equal(summary.over100, 2);
  assert.equal(summary.over1000, 1);
  assert.equal(summary.stalledMs, 1620);
  assert.equal(summary.p50Ms, 0);
});

// --- one measured scan through the plugin's own methods -------------------------------------

// Each notice delivery reports the longest main-thread stall while it ran. One sampler
// already runs for the whole apply; a second one per delivery would both perturb the thread it
// measures and miss the stalls between deliveries. So the one sampler is marked and read instead.

test('the sampler reports only the ticks since a mark, so one window reads off the one sampler', () => {
  const clock = fakeClock();
  const sampler = createLagSampler({ ...clock, intervalMs: 20 });
  sampler.start();
  clock.advance(100, { busyFor: 300 }); // a stall BEFORE the window of interest
  const mark = sampler.mark();
  clock.advance(100);
  assert.equal(Math.max(0, ...sampler.since(mark)), 0, 'the earlier stall is not in this window');
  assert.ok(Math.max(...sampler.stop()) > 200, 'and the run as a whole still saw it');
});

test('CONTROL: a stall inside the marked window is reported, so the window is not blind to it', () => {
  const clock = fakeClock();
  const sampler = createLagSampler({ ...clock, intervalMs: 20 });
  sampler.start();
  clock.advance(100);
  const mark = sampler.mark();
  clock.advance(100, { busyFor: 300 });
  assert.ok(Math.max(0, ...sampler.since(mark)) > 200);
});

// Real timers, because the fake clock above fires an overdue tick INSIDE the busy stretch, before
// the delivery returns, and a real thread cannot: the tick that would record a block is a timer,
// and it runs only once the thread is free. A delivery whose block is its last synchronous work
// resolves through microtasks alone, and the window is read on that resolution -- before any timer.
// So a delivery that returned the moment its block ended read its own stall as 0 ms, and the tick
// that saw it landed in the gap before the next delivery's mark, in no delivery's window at all.
test("CONTROL: a delivery that blocks until it returns has that block in its own stall", async () => {
  const sampler = createLagSampler({ ...realClock(), intervalMs: 5 });
  sampler.start();
  const runtime = { deliverNotices: async () => { blockFor(80); return {}; } };
  const collected = instrumentNoticeDeliveries(runtime, { now: () => performance.now(), sampler });
  await runtime.deliverNotices([{}], 'final');
  sampler.stop();
  assert.ok(collected.rows[0].stallMs > 50, `an 80 ms block read as ${collected.rows[0].stallMs.toFixed(1)} ms`);
});

function fakePlugin({ ids = [1, 2, 3], actions = 4, calls = [] } = {}) {
  const clock = fakeClock();
  const plan = {
    summary: { actionCount: actions, byRule: [{ rule: 'metadata/x', total: actions, shown: actions }] },
    actions: Array.from({ length: actions }, (_, i) => ({ id: `a${i}`, risk: 'safe', changes: [{ kind: 'setFields' }] }))
  };
  return {
    clock,
    plan,
    calls,
    context: {
      readHealthOptions: () => ({ batchSize: 500 }),
      collectCurrentLibraryItemIDs: async () => { calls.push('ids'); clock.advance(10); return ids; },
      waitForLibraryItemData: async () => { calls.push('wait'); clock.advance(5); },
      hydrateHealthItemIDs: async (got) => {
        calls.push('hydrate');
        clock.advance(30);
        return { snapshots: got.map((id) => ({ id })), itemByRef: new Map(got.map((id) => [`1/${id}`, id])) };
      },
      PreflightCore: {
        createHealthScan: async ({ items }) => { calls.push(`scan:${items.length}`); clock.advance(50); return plan; }
      },
      partitionForPreview: async (scanned) => { calls.push('partition'); return { plan: scanned, dismissed: null }; },
      openPreviewThenCancel: async (_root, _options, shown) => {
        calls.push(`preview:${shown.actions.length}`);
        clock.advance(40);
        return { ran: true, cancelled: true, loadedAfterMs: 40, selected: [] };
      },
      createRepairPlanDialogModel: (p) => ({ groups: [{ actions: p.actions.map((a, i) => ({ id: a.id, selectedByDefault: i % 2 === 0 })) }] }),
      getMappedItem: (itemByRef, ref) => itemByRef.get(ref),
      repairApplyRuntime: (getItemByRef) => ({ getItemByRef, runTx: (fn) => fn() }),
      // As the real one does: one transaction per action that writes. The last field is the item
      // the runtime's lookup finds for the scan's third record, so the scan's own map reached it.
      applyRepairPlan: async ({ selectedActionIDs, runtime }) => {
        for (const _id of selectedActionIDs) await runtime.runTx(async () => {});
        calls.push(`apply:${selectedActionIDs.length}:${runtime.getItemByRef('1/3')}`);
        clock.advance(70);
        return { applied: selectedActionIDs.length, skipped: 0, failed: 0 };
      }
    }
  };
}

test('a measured scan runs the command\'s phases in order and times each one', async () => {
  const { context, clock, calls } = fakePlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now });
  // Scan Current Library waits for the library's item data between the search and hydration
  // (onScanCurrentLibrary in bootstrap.js), so the measured run does too.
  assert.deepEqual(calls, ['ids', 'wait', 'hydrate', 'scan:3', 'partition', 'preview:4']);
  assert.deepEqual(run.phasesMs, { ids: 10, wait: 5, hydrate: 30, scan: 50, partition: 0, preview: 40 });
  assert.equal(run.totalMs, 135);
  assert.equal(run.libraryItems, 3);
  assert.equal(run.scannedItems, 3);
  assert.equal(run.actions, 4);
  assert.equal(run.previewCancelled, true);
});

// The scan's partition step lists the plan's file renames (bootstrap partitionForPreview), so a run
// says how many it listed and how many it held back, by reason: over a library copy without its
// files every rename reads as held back, and only these counts show the listing ran at all.
test('a measured scan reports the file renames its plan listed and held back, by reason', async () => {
  const { context, clock, plan } = fakePlugin();
  const rename = { from: 'a.pdf', to: 'b.pdf' };
  context.partitionForPreview = async (scanned) => ({
    plan: {
      ...scanned,
      actions: scanned.actions.map((action, index) => ({
        ...action,
        fileRenames: index === 0 ? [rename] : [],
        fileRenameSkips: index > 0 ? [{ ...rename, reason: index === 1 ? 'missing' : 'moves' }] : []
      }))
    },
    dismissed: null
  });
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now });
  assert.equal(plan.actions.length, 4);
  assert.deepEqual(run.fileRenames, { listed: 1, heldBack: { missing: 1, moves: 2 } });
  const none = await measureLibraryScan(fakePlugin().context, { libraryID: 1, now: clock.now });
  assert.deepEqual(none.fileRenames, { listed: 0, heldBack: {} }, 'CONTROL: a plan with no renames says zero, not nothing');
});

test('a measured scan names each phase as it starts, and says when it is done', async () => {
  const { context, clock } = fakePlugin();
  const seen = [];
  await measureLibraryScan(context, { libraryID: 1, now: clock.now, onPhase: (phase) => seen.push(`${phase}@${clock.now()}`) });
  assert.deepEqual(seen, ['ids@0', 'wait@10', 'hydrate@15', 'scan@45', 'partition@95', 'preview@95', 'done@135']);
});

test('the progress log rewrites its file with every line so far, in order', async () => {
  let t = 0;
  const files = [];
  const log = createProgressLog({ now: () => t, write: async (text) => { files.push(text); } });
  log.note('settle');
  t = 2500;
  log.note('cold hydrate');
  await log.flushed();
  assert.equal(files.length, 2);
  const lines = files.at(-1).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\S+Z\s+\+0\.0 s\s+settle$/);
  assert.match(lines[1], /^\S+Z\s+\+2\.5 s\s+cold hydrate$/);
  assert.equal(files[0].trim().split('\n').length, 1);
});

test('CONTROL: a progress log whose writes fail says so instead of staying quiet', async () => {
  const log = createProgressLog({ now: () => 0, write: async () => { throw new Error('disk full'); } });
  log.note('settle');
  log.note('cold ids');
  await assert.rejects(log.flushed(), /disk full/);
});

test('CONTROL: a scan that saw fewer records than the library holds is marked invalid', async () => {
  const { context, clock } = fakePlugin();
  context.hydrateHealthItemIDs = async () => ({ snapshots: [{ id: 1 }], itemByRef: new Map() });
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now });
  assert.equal(run.valid, false);
  assert.match(run.invalidReason, /1 of 3/);
});

test('the apply step ticks what the preview ticks by default, through the command\'s own runtime', async () => {
  const { context, clock, calls } = fakePlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now, keepPlan: true });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(calls.at(-1), 'apply:2:3');
  assert.equal(applied.selected, 2);
  assert.equal(applied.summary.applied, 2);
  assert.equal(applied.totalMs, 70);
});

test('the apply step reports each transaction it starts, without changing what runs it', async () => {
  const { context, clock } = fakePlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now, keepPlan: true });
  const seen = [];
  const applied = await applyDefaultSelection(context, run, { now: clock.now, onProgress: (done, total) => seen.push(`${done}/${total}`) });
  assert.deepEqual(seen, ['1/2', '2/2']);
  assert.equal(applied.summary.applied, 2);
});

// A bounded apply, so a question about per-change cost can be answered in minutes instead of the
// hours a full default selection takes. It takes the FIRST n in plan order on purpose: that is the
// same prefix a timed-out full run gets through, so the two are comparable.
test('the apply can be bounded to the first n of the default selection', async () => {
  const { context, clock } = fakePlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now, keepPlan: true });
  const applied = await applyDefaultSelection(context, run, { now: clock.now, limit: 1 });
  assert.equal(applied.selected, 1, 'only the first change should be selected');
  assert.equal(applied.summary.applied, 1);
});

test('the apply can run with the progress window the product opens, so its redraws are measured', async () => {
  // The benchmark measures the apply with this window open (it redraws every 250 ms), so its
  // cost is inside the measured time and stalls. The bench apply called applyRepairPlan
  // directly, which is the path WITHOUT the window -- the product opens it at bootstrap.js:1197
  // and wires reportProgress/isStopRequested into the runtime.
  const { context, clock, run } = timedApplyHost();
  const opened = [];
  const events = [];
  context.openRunProgressWindow = (options) => {
    opened.push(options);
    return {
      started: (group) => events.push(`started:${group}`),
      finished: (group, detail) => events.push(`finished:${group}:${detail.status}`),
      isStopRequested: () => false,
      setMessage: () => {},
      close: () => events.push('closed')
    };
  };
  const applied = await applyDefaultSelection(context, run, { now: clock.now, withProgressWindow: true });
  assert.equal(opened.length, 1, 'the window was opened once');
  // One group per rule, with its change count, as the product builds them.
  assert.deepEqual(
    opened[0].groups.map((g) => `${g.label}=${g.total}`).sort(),
    ['citationKeys / Add citation key=2', 'duplicates / Merge duplicate records=1']
  );
  assert.ok(events.includes('started:citationKeys / Add citation key'), `saw ${events.join(', ')}`);
  assert.ok(events.includes('closed'), 'and it was closed');
  assert.equal(applied.timing.valid, true, 'the timing still pairs');
});

test('a change\'s listed renames, reported after the apply, are not counted again in the bench window', async () => {
  const { context, clock, run } = timedApplyHost();
  const events = [];
  context.openRunProgressWindow = () => ({
    started: () => {},
    finished: (group, detail) => events.push(`finished:${detail.status}`),
    renameNotMade: () => events.push('renameNotMade'),
    isStopRequested: () => false,
    close: () => {}
  });
  run.plan.actions[0].fileRenames = [{ recordRef: { libraryID: 1, key: 'A' }, from: 'a.pdf', to: 'b.pdf' }];
  const applied = await applyDefaultSelection(context, run, { now: clock.now, withProgressWindow: true });
  assert.equal(applied.summary.applied, 3);
  assert.deepEqual(events, ['finished:applied', 'finished:applied', 'finished:applied'], 'one finished per change, and nothing for a rename that was made');
});

// The bench window is the command's window, fed by the command's reporter: a rename the apply did
// not make is listed there with why, as a user's apply lists it.
test('a listed rename not made is listed in the bench window, with the row the command shows', async () => {
  const { context, clock, run } = timedApplyHost({ renameOutcome: (rename) => ({ ...rename, renamed: false, reason: 'the file is not on this computer' }) });
  const notMade = [];
  context.openRunProgressWindow = () => ({
    started: () => {},
    finished: () => {},
    renameNotMade: (outcome) => notMade.push(outcome),
    isStopRequested: () => false,
    close: () => {}
  });
  run.plan.actions[0].fileRenames = [{ recordRef: { libraryID: 1, key: 'A' }, from: 'a.pdf', to: 'b.pdf' }];
  await applyDefaultSelection(context, run, { now: clock.now, withProgressWindow: true });
  assert.deepEqual(notMade, [{ title: 'Benchmark record', reason: 'the file "a.pdf" is not renamed to "b.pdf": the file is not on this computer' }]);
});

test('CONTROL: without the flag the apply runs the path it always did, and opens nothing', async () => {
  const { context, clock, run } = timedApplyHost();
  let opened = 0;
  context.openRunProgressWindow = () => { opened += 1; return { started() {}, finished() {}, isStopRequested: () => false, close() {} }; };
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(opened, 0, 'no window unless asked for');
  assert.equal(applied.timing.valid, true);
});

test('the apply counts and times the items list\'s own re-sorts', async () => {
  // Our 66.9 ms per one-item commit is 3.5x cheaper than the upstream draft's curve predicts at
  // 184,918 rows, on the same `title` sort. The live possibility is that the list is not sorting
  // at all in our measurement -- in which case the figure is a commit WITHOUT a re-sort and a real
  // user's apply is worse than we reported. This counts the sorts the way the repro script does.
  const { context, clock, run } = timedApplyHost();
  const sorted = [];
  const provider = { _sort(ids) { clock.advance(41); sorted.push(ids); } };
  context.Zotero = {
    ...context.Zotero,
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider } } })
  };
  // The list sorts because a commit notified it, so the fake triggers it from the transaction --
  // not from an option invented for the test.
  const makeRuntime = context.repairApplyRuntime;
  context.repairApplyRuntime = (getItemByRef) => {
    const runtime = makeRuntime(getItemByRef);
    const runTx = runtime.runTx;
    runtime.runTx = async (fn) => {
      const value = await runTx(fn);
      provider._sort([1]);
      return value;
    };
    return runtime;
  };
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.viewSorts, 3, 'one re-sort per change');
  assert.equal(applied.timing.viewSortMs, 123, '41 ms each, inside the measured time');
  assert.equal(sorted.length, 3);
});

test('CONTROL: the sort probe finds the list through the sandbox global, as the plugin has it', async () => {
  // The real plugin has no `rootContext.Zotero`; getZotero falls back to the sandbox global. A
  // probe that read rootContext.Zotero directly reported "not instrumented" for a whole run while
  // this suite passed, because the test had set that property itself.
  const { context, clock, run } = timedApplyHost();
  delete context.Zotero;
  const provider = { _sort() { clock.advance(41); } };
  const previous = globalThis.Zotero;
  globalThis.Zotero = { getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider } } }) };
  try {
    const makeRuntime = context.repairApplyRuntime;
    context.repairApplyRuntime = (getItemByRef) => {
      const runtime = makeRuntime(getItemByRef);
      const runTx = runtime.runTx;
      runtime.runTx = async (fn) => { const value = await runTx(fn); provider._sort([1]); return value; };
      return runtime;
    };
    const applied = await applyDefaultSelection(context, run, { now: clock.now });
    assert.equal(applied.timing.viewSorts, 3, 'found through the global');
    assert.equal(applied.timing.viewSortMs, 123);
  } finally {
    if (previous === undefined) delete globalThis.Zotero;
    else globalThis.Zotero = previous;
  }
});

test('CONTROL: a run where the list never sorts says zero rather than leaving the field out', async () => {
  const { context, clock, run } = timedApplyHost();
  const provider = { _sort() {} };
  context.Zotero = {
    ...context.Zotero,
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider } } })
  };
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.viewSorts, 0, 'zero sorts is a finding, not a missing field');
  assert.equal(applied.timing.viewSortMs, 0);
});

// A view-sort probe that a test can have called from whichever phase it is measuring.
function sortingProvider(clock, ms = 41) {
  const calls = [];
  return { calls, provider: { _sort(ids) { clock.advance(ms); calls.push(ids); } } };
}

function withItemsView(context, provider) {
  context.Zotero = {
    ...context.Zotero,
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider } } })
  };
}

test('a sort inside a transaction is charged to that transaction and its rule', async () => {
  // Which phase pays for the sorts decided whether the fix is ours or upstream, and the first
  // reading of it was an inference from a *different* rule's transaction being too short to hold
  // one. That is an argument about two other numbers. This measures it.
  const { context, clock, run } = timedApplyHost();
  const { provider, calls } = sortingProvider(clock);
  withItemsView(context, provider);
  const makeRuntime = context.repairApplyRuntime;
  context.repairApplyRuntime = (getItemByRef) => {
    const runtime = makeRuntime(getItemByRef);
    const runTx = runtime.runTx;
    runtime.runTx = async (fn) => { const value = await runTx(fn); provider._sort([1]); return value; };
    return runtime;
  };
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(calls.length, 3);
  assert.equal(applied.timing.viewSorts, 3, 'the apply-wide total');
  assert.equal(applied.timing.viewSortsInTransactions, 3, 'and all of it inside the transactions');
  assert.equal(applied.timing.viewSortMsInTransactions, 123);
  const byRule = Object.fromEntries(applied.timing.byRule.map((row) => [row.rule, row]));
  assert.equal(byRule['citationKeys / Add citation key'].viewSorts, 2, 'per rule, by its change count');
  assert.equal(byRule['citationKeys / Add citation key'].viewSortMs, 82);
  assert.equal(byRule['duplicates / Merge duplicate records'].viewSorts, 1);
});

test('a sort inside a notice delivery is charged to the delivery, not to the transaction', async () => {
  const { context, clock, run } = timedApplyHost({
    deliveries: [
      { trigger: 'k', changes: 1, costMs: 0, reported: { items: 1, itemsMs: 0, waitMs: 0, mergedMs: 0 } },
      { trigger: 'k', changes: 1, costMs: 0, reported: { items: 1, itemsMs: 0, waitMs: 0, mergedMs: 0 } },
      { trigger: 'final', changes: 1, costMs: 0, reported: { items: 1, itemsMs: 0, waitMs: 0, mergedMs: 0 } }
    ]
  });
  const { provider, calls } = sortingProvider(clock);
  withItemsView(context, provider);
  const makeRuntime = context.repairApplyRuntime;
  context.repairApplyRuntime = (getItemByRef) => {
    const runtime = makeRuntime(getItemByRef);
    const deliver = runtime.deliverNotices;
    runtime.deliverNotices = async (...args) => { const out = await deliver(...args); provider._sort([1]); return out; };
    return runtime;
  };
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(calls.length, 3);
  assert.equal(applied.timing.viewSorts, 3);
  assert.equal(applied.timing.deliveries.viewSorts, 3, 'all of it inside the deliveries');
  assert.equal(applied.timing.deliveries.viewSortMs, 123);
  // The discriminating half, and the reason the two tests are a pair: a wiring that handed each
  // phase the apply-wide counter would report 3 here and pass every assertion above.
  assert.equal(applied.timing.viewSortsInTransactions, 0, 'and none of it inside a transaction');
  assert.equal(applied.timing.viewSortMsInTransactions, 0);
});

test('CONTROL: a phase whose sorts were never watched reports null, never zero', async () => {
  // The whole point of the attribution is to tell "this phase does not sort" from "nothing was
  // looking". A 0 says the first while meaning the second, and that is how a stall of 2.9 s was
  // once reported as 0 ms.
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'k', changes: 1, costMs: 4, reported: { items: 1, itemsMs: 3, waitMs: 1, mergedMs: 0 } }, null, null]
  });
  delete context.Zotero;           // no items view anywhere, as a headless host has none
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.viewSorts, null, 'the apply-wide total is unknown');
  assert.equal(applied.timing.viewSortsInTransactions, null);
  assert.equal(applied.timing.viewSortMsInTransactions, null);
  assert.equal(applied.timing.deliveries.viewSorts, null);
  assert.equal(applied.timing.deliveries.viewSortMs, null);
  for (const row of applied.timing.byRule) {
    assert.equal(row.viewSorts, null, `${row.rule} must not claim zero sorts`);
    assert.equal(row.viewSortMs, null);
  }
});

test('a named rule can be applied even though Tick Safe leaves it unticked', async () => {
  // `selectedByDefault` is `action.risk === 'safe' && !isReportOnly` (repair-plan-dialog.js:168),
  // so `duplicates / Merge duplicate records` -- 930 changes on the real library -- is never in a
  // default selection. A user can tick it; no default-selection run can ever measure it.
  const { context, clock, run } = timedApplyHost({ unsafeRule: 'duplicates / Merge duplicate records' });
  const applied = await applyDefaultSelection(context, run, {
    now: clock.now, rules: ['duplicates / Merge duplicate records'], perRule: 1
  });
  assert.equal(applied.selected, 1);
  assert.deepEqual(applied.timing.byRule.map((row) => row.rule), ['duplicates / Merge duplicate records']);
  assert.equal(applied.selectionKind, 'named rules', 'the result says it was not the default selection');
});

test('CONTROL: without `rules` an unticked rule stays out, however the run is bounded', async () => {
  const { context, clock, run } = timedApplyHost({ unsafeRule: 'duplicates / Merge duplicate records' });
  const applied = await applyDefaultSelection(context, run, { now: clock.now, perRule: 9 });
  const rules = applied.timing.byRule.map((row) => row.rule);
  assert.equal(rules.includes('duplicates / Merge duplicate records'), false, 'Tick Safe still decides');
  assert.equal(applied.selectionKind, 'default');
});

test('the apply can take the first n of EVERY rule, not a prefix of one of them', async () => {
  // The real default selection holds 304,257 applying changes across 13 rules, of which
  // `citationKeys / Add citation key` (172,490) and `organization / Add to review collection`
  // (127,298) are 98.5%. Its first 20 are all `metadata / Normalize DOI`, 820 changes and 0.27% of
  // the work, so every bounded run so far measured the rule that matters least.
  const { context, clock, run } = timedApplyHost();
  const applied = await applyDefaultSelection(context, run, { now: clock.now, perRule: 1 });
  assert.equal(applied.selected, 2, 'one change from each of the fixture\'s two rules');
  const rules = applied.timing.byRule.map((row) => row.rule).sort();
  assert.deepEqual(rules, ['citationKeys / Add citation key', 'duplicates / Merge duplicate records']);
});

test('CONTROL: per-rule sampling and a flat limit are different selections, and perRule wins', async () => {
  const flat = timedApplyHost();
  const byPrefix = await applyDefaultSelection(flat.context, flat.run, { now: flat.clock.now, limit: 2 });
  // The fixture's plan order is k1, m1, k2: a prefix of 2 misses nothing here only because the
  // second action happens to be the other rule. What matters is that perRule does not read `limit`.
  assert.equal(byPrefix.selected, 2);
  const sampled = timedApplyHost();
  const byRule = await applyDefaultSelection(sampled.context, sampled.run, { now: sampled.clock.now, limit: 2, perRule: 2 });
  assert.equal(byRule.selected, 3, 'two of citationKeys and the one merge there is');
});

test('CONTROL: no limit, a limit of 0 and a limit past the end all apply everything', async () => {
  for (const limit of [undefined, 0, null, 99]) {
    const { context, clock } = fakePlugin();
    const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now, keepPlan: true });
    const applied = await applyDefaultSelection(context, run, { now: clock.now, limit });
    assert.equal(applied.selected, 2, `limit ${limit} should leave the selection alone`);
  }
});

test('CONTROL: a runtime with no transaction runner is applied through untouched', async () => {
  const { context, clock } = fakePlugin();
  let runtimeSeen = null;
  context.repairApplyRuntime = (getItemByRef) => ({ getItemByRef });
  context.applyRepairPlan = async ({ selectedActionIDs, runtime }) => {
    runtimeSeen = runtime;
    return { applied: selectedActionIDs.length, skipped: 0, failed: 0 };
  };
  const run = await measureLibraryScan(context, { libraryID: 1, now: clock.now, keepPlan: true });
  await applyDefaultSelection(context, run, { now: clock.now, onProgress: () => {} });
  assert.equal('runTx' in runtimeSeen, false);
});

// The first apply over a real library copy took 838 s for 7,092 changes and reported only that 75
// failed. The rule each change belongs to, the time inside each change against the time its
// transaction added, and each failure's error are what say where that time went and why.
function timedApplyHost({ nestedIn = null, failing = {}, results = null, deliveries = null, unsafeRule = null, renameOutcome = (rename) => ({ ...rename, renamed: true }) } = {}) {
  const { context, clock } = fakePlugin();
  // The progress window's reporter and the row text the command uses, as the plugin loads them.
  context.applyProgressReporter = require('../plugin/modules/run-progress').applyProgressReporter;
  context.PreflightCore.describeFileRenameSkip = require('../plugin/core/file-renames').describeFileRenameSkip;
  const plan = {
    summary: { actionCount: 3, byRule: [] },
    actions: [
      { id: 'k1', category: 'citationKeys', label: 'Add citation key', changes: [{ kind: 'setFields' }] },
      { id: 'm1', category: 'duplicates', label: 'Merge duplicate records', changes: [{ kind: 'merge' }] },
      { id: 'k2', category: 'citationKeys', label: 'Add citation key', changes: [{ kind: 'setFields' }] }
    ]
  };
  const insideMs = { k1: 1, m1: 300, k2: 3 };
  // As repair-plan-dialog.js:168 does: safe and not report-only. `unsafeRule` stands in for a
  // rule whose risk is not 'safe', which Tick Safe leaves unticked.
  context.createRepairPlanDialogModel = (p) => ({
    groups: [{
      actions: p.actions.map((a) => ({
        id: a.id,
        selectedByDefault: `${a.category} / ${a.label}` !== unsafeRule
      }))
    }]
  });
  // As Zotero's does: the work, then a commit that costs 2 ms. A runner called inside an open
  // transaction joins it, as runZoteroTransaction does.
  let open = false;
  // The delivery the apply is about to make, so the fake host costs what that entry says and the
  // entry stays the one source of truth for it.
  let delivering = null;
  context.repairApplyRuntime = (getItemByRef) => {
    const runtime = {
      getItemByRef,
      runTx: async (fn) => {
        if (open) return fn();
        open = true;
        try {
          const value = await fn();
          clock.advance(2);
          return value;
        } finally {
          open = false;
        }
      }
    };
    // A host that holds notices: one queue per change, and a delivery that reports what it cost
    // (plugin/modules/health-runtime.js:270 hands whatever the host reports back to the caller).
    if (deliveries) {
      runtime.createNotifierQueue = () => ({});
      runtime.deliverNotices = async () => {
        clock.advance(delivering?.costMs || 0, { busyFor: delivering?.busyFor || 0 });
        return delivering?.reported || {};
      };
    }
    return runtime;
  };
  context.applyRepairPlan = async ({ plan: shown, selectedActionIDs, runtime }) => {
    const out = [];
    const actionByID = new Map((shown.actions || []).map((action) => [action.id, action]));
    for (const [index, id] of selectedActionIDs.entries()) {
      clock.advance(5); // between transactions: the yield and the bookkeeping
      // As applyRepairPlan does, so a runtime carrying a progress window hears the same phases
      // here as it does in the product: started and finished per change, then `renamed` for each
      // applied change that listed renames, once the apply is over.
      runtime.reportProgress?.({ phase: 'started', action: actionByID.get(id) });
      try {
        await runtime.runTx(async () => {
          clock.advance(insideMs[id]);
          if (id === nestedIn) await runtime.runTx(async () => {});
          if (failing[id]) throw new Error(failing[id]);
        });
        out.push({ actionID: id, status: 'applied' });
      } catch (error) {
        out.push({ actionID: id, status: 'failed', error: error.message });
      }
      runtime.reportProgress?.({ phase: 'finished', action: actionByID.get(id), result: out[out.length - 1] });
      // The batch this change's notices went out in, when the schedule delivered one here.
      delivering = deliveries?.[index] || null;
      if (delivering) {
        const queues = Array.from({ length: delivering.changes ?? 1 }, () => runtime.createNotifierQueue());
        await runtime.deliverNotices(queues, delivering.trigger);
      }
    }
    for (const result of out) {
      const action = actionByID.get(result.actionID);
      if (result.status !== 'applied' || !action?.fileRenames?.length) continue;
      result.fileRenames = action.fileRenames.map(renameOutcome);
      runtime.reportProgress?.({ phase: 'renamed', action, result });
    }
    return { applied: out.filter((r) => r.status === 'applied').length, skipped: 0, failed: out.filter((r) => r.status === 'failed').length, results: results || out, plan: shown };
  };
  return { context, clock, run: { plan, itemByRef: new Map() } };
}

test('the apply step times each change by rule: inside the change, and what its transaction added', async () => {
  const { context, clock, run } = timedApplyHost();
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.valid, true);
  const byRule = Object.fromEntries(applied.timing.byRule.map((row) => [row.rule, row]));
  assert.deepEqual(byRule['citationKeys / Add citation key'], {
    rule: 'citationKeys / Add citation key', changes: 2, applied: 2, failed: 0,
    totalMs: 8, insideMs: 4, transactionMs: 4, maxMs: 5,
    // No items view in this host, so the rule's sorts were never watched. Null, not 0: see the
    // attribution tests below.
    viewSorts: null, viewSortMs: null
  });
  assert.equal(byRule['duplicates / Merge duplicate records'].totalMs, 302);
  // Slowest rule first: it is the row a reader needs.
  assert.equal(applied.timing.byRule[0].rule, 'duplicates / Merge duplicate records');
  assert.equal(applied.timing.betweenMs, 15);
});

test('a transaction opened inside a change is part of that change, not a change of its own', async () => {
  const { context, clock, run } = timedApplyHost({ nestedIn: 'm1' });
  const seen = [];
  const applied = await applyDefaultSelection(context, run, { now: clock.now, onProgress: (done, total) => seen.push(`${done}/${total}`) });
  assert.equal(applied.timing.valid, true);
  assert.equal(applied.timing.byRule.reduce((acc, row) => acc + row.changes, 0), 3);
  assert.deepEqual(seen, ['1/3', '2/3', '3/3']);
});

test('failures are grouped by rule and error, with the actions that hit them', async () => {
  const { context, clock, run } = timedApplyHost({ failing: { k1: 'Item 12 not found', k2: 'Item 12 not found' } });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.deepEqual(applied.timing.failures, [
    { rule: 'citationKeys / Add citation key', error: 'Item 12 not found', count: 2, actionIDs: ['k1', 'k2'] }
  ]);
  assert.equal(applied.timing.byRule.find((row) => row.rule === 'citationKeys / Add citation key').failed, 2);
});

test('CONTROL: timings that cannot be paired with the apply\'s results are marked invalid, not guessed', async () => {
  const { context, clock, run } = timedApplyHost({ results: [{ actionID: 'k1', status: 'applied' }] });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.valid, false);
  assert.match(applied.timing.invalidReason, /3 transactions.*1 result/);
});

// The benchmark's delivery fields. 99.989% of a 20-change apply measured as `betweenMs`, which is
// a residual (the apply's total less its transactions) covering the notice deliveries, the idle
// waits and the progress window together. These fields separate the deliveries out of it.

// A delivery of the apply's held queues: one commit, and what it cost. The product makes exactly
// one of these per apply; the fixture keeps three so the per-row reporting is still exercised and a
// run that somehow delivers more than once is still readable.
const DELIVERED = [
  { trigger: 'final', changes: 1, costMs: 50, reported: { mergedMs: 41, commits: 1 } },
  { trigger: 'final', changes: 2, costMs: 120, reported: { mergedMs: 112, commits: 1 } },
  { trigger: 'final', changes: 1, costMs: 30, reported: { mergedMs: 25, commits: 1 } }
];

test('the apply step reports each notice delivery with the fields it must name', async () => {
  const { context, clock, run } = timedApplyHost({ deliveries: DELIVERED });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const d = applied.timing.deliveries;
  assert.equal(d.instrumented, true);
  assert.deepEqual(d.rows.map((r) => r.changes), [1, 2, 1]);
  assert.deepEqual(d.rows.map((r) => r.ms), [50, 120, 30]);
  assert.deepEqual(d.rows.map((r) => r.mergedMs), [41, 112, 25]);
  assert.deepEqual(d.rows.map((r) => r.commits), [1, 1, 1]);
  // The report lists deliveries and their triggers: a trigger that never fired is absent, not zero.
  assert.deepEqual(d.byTrigger, { final: 3 });
});

test('the delivery totals say how much of the gap between transactions the notices account for', async () => {
  const { context, clock, run } = timedApplyHost({ deliveries: DELIVERED });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const d = applied.timing.deliveries;
  // 5 ms of bookkeeping before each of the three changes, and 50 + 120 + 30 ms of delivery.
  assert.equal(applied.timing.betweenMs, 215);
  assert.equal(d.deliveries, 3);
  assert.equal(d.noticeMs, 200);
  // What is left is what nothing has measured yet, and it has to be reported to be found.
  assert.equal(d.unaccountedMs, 15);
  assert.equal(d.commits, 3, 'one commit per delivery');
});

test("each delivery's stall is the lateness inside its own window, not the run's", async () => {
  const { context, clock, run } = timedApplyHost({
    deliveries: [
      { trigger: 'first', changes: 1, costMs: 0, busyFor: 300, reported: {} },
      { trigger: 'final', changes: 1, costMs: 40, reported: {} }
    ]
  });
  const sampler = createLagSampler({ ...clock, intervalMs: 20 });
  sampler.start();
  const applied = await applyDefaultSelection(context, run, { now: clock.now, sampler });
  sampler.stop();
  const rows = applied.timing.deliveries.rows;
  // The first change costs 5 (bookkeeping) + 1 (inside) + 2 (commit) = 8 ms, so the tick due at
  // 20 ms has not fired when the delivery starts. The delivery holds the thread for 300 ms, to
  // t=308, and that tick runs 288 ms late.
  assert.equal(rows[0].stallMs, 288);
  // The second delivery's own window is quiet, though the run's longest stall is still 288.
  assert.equal(rows[1].stallMs, 0);
  assert.equal(applied.timing.deliveries.longestStallMs, 288);
});

test('the commits are counted, so a split batch or a mid-apply delivery is visible', async () => {
  // What the report flags. One commit for the whole apply is the design: more
  // deliveries than one means a schedule came back, and more commits than deliveries means the
  // per-item split did -- which cost 366.9 s of re-sorting in the three runs that measured it.
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'final', changes: 3, costMs: 400, reported: { mergedMs: 390, commits: 3 } }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.deliveries.commits, 3);
  assert.equal(applied.timing.deliveries.deliveries, 1);
});

test('CONTROL: deliveries that cost more than the gap between transactions are flagged, not rounded away', async () => {
  // A delivery that costs more than the whole gap can only have run while a transaction was open.
  // Delivering inside an open transaction is not allowed; this arithmetic would show it.
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'first', changes: 1, costMs: 0, reported: {} }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.deliveries.overlapsTransaction, false, 'an honest run is not flagged');
  // The same summary over a delivery longer than the gap it sits in.
  const impossible = { instrumented: true, rows: [{ trigger: 'final', changes: 1, ms: 99, mergedMs: 1, commits: 1, stallMs: 0 }] };
  const summarized = summarizeApplyTiming(run.plan, [], [], 0, impossible);
  assert.equal(summarized.deliveries.unaccountedMs < 0, true);
  assert.equal(summarized.deliveries.overlapsTransaction, true);
});

test('a delivery states what its own commit did not account for, rather than leaving it subtracted', async () => {
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'final', changes: 1, costMs: 900, reported: { mergedMs: 880, commits: 1 } }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const d = applied.timing.deliveries;
  assert.equal(d.noticeMs, 900);
  // 20 ms of the delivery was not its commit. Stated, rather than inferred by whoever reads the
  // table -- a dominant term that is only inferred is not measured.
  assert.equal(d.unexplainedMs, 20);
});

test("each delivery carries the worst frame gap inside it, so the freeze is one row", async () => {
  // A stub frame sampler: this pins the plumbing from the sampler to the delivery row, which is
  // what was missing twice before for other fields. What the sampler itself measures is tested
  // against a real rAF above.
  const gaps = [16, 17, 2500, 16];
  const frames = { available: true, mark: () => 2, since: () => gaps.slice(2), stop: () => gaps };
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'final', changes: 7147, costMs: 5291, reported: { mergedMs: 5291, commits: 1 } }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now, frames });
  const row = applied.timing.deliveries.rows[0];
  assert.equal(row.frameGapMs, 2500, 'the longest gap inside the delivery, not the run');
  assert.equal(applied.timing.deliveries.longestFrameGapMs, 2500);
});

test('CONTROL: with no frame sampler the delivery says so, rather than reporting a gap of zero', async () => {
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'final', changes: 1, costMs: 10, reported: { mergedMs: 10, commits: 1 } }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.deliveries.rows[0].frameGapMs, null);
  assert.equal(applied.timing.deliveries.longestFrameGapMs, null, 'absence, not a window that never froze');
});

test('CONTROL: a stall nothing measured is reported as not measured, never as zero', async () => {
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'k', changes: 1, costMs: 10, reported: {} }]
  });
  // No sampler passed: the run path forgot to thread one for a whole leg, and the report then
  // read "longest stall inside a delivery: 0 ms" while the run's own sampler had seen 2.9 s.
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  assert.equal(applied.timing.deliveries.rows[0].stallMs, null);
  assert.equal(applied.timing.deliveries.longestStallMs, null, 'absence, not zero');
});

test('sampled hands its sampler to the work, so a delivery can be read off the run\'s own sampler', async () => {
  const clock = fakeClock();
  let given = null;
  await sampled({ ...clock, intervalMs: 20 }, (sampler) => { given = sampler; return Promise.resolve({}); });
  assert.equal(typeof given?.mark, 'function', 'the work is handed the sampler');
  assert.equal(typeof given?.since, 'function');
});

// Measured 2026-12-18 on a real library copy: Zotero's tag selector re-renders AFTER the apply
// returns -- its notify ends in a React setState after an await -- and the freeze that render costs
// (216-225 ms over 113 changes, 377 ms over 5,013) fell outside the apply's figures and inside the
// sampler control that followed, which refused the run. A person sees that freeze as part of the
// apply, so the apply's samplers keep running through `after` before they stop.
test('a stall landing after the work returns is counted when `after` keeps the samplers running', async () => {
  const clock = realClock();
  let afterTookMs = 0;
  const result = await sampled(clock, async () => {
    setTimeout(() => blockFor(120), 10);
    return {};
  }, {
    after: async () => {
      const started = clock.now();
      await new Promise((resolve) => setTimeout(resolve, 300));
      afterTookMs = clock.now() - started;
    }
  });
  assert.ok(result.lag.maxMs >= 100, `the stall after the return must be read, got ${result.lag.maxMs}`);
  // Against what `after` took on the same clock, not the timer's 300: Node counts a timer on
  // libuv's loop clock, in whole milliseconds cached per loop turn, so on performance.now() it can
  // fire up to about a millisecond early (299.89 ms was read here once).
  assert.ok(afterTookMs > 0 && result.sampledMs >= afterTookMs,
    `the sampled span covers the wait after the work: sampled ${result.sampledMs} ms, after took ${afterTookMs} ms`);
});

test('CONTROL: without `after` the samplers stop at the return, and that stall is not read', async () => {
  const clock = realClock();
  const result = await sampled(clock, async () => {
    setTimeout(() => blockFor(120), 10);
    return {};
  });
  assert.ok(result.lag.maxMs < 100, `nothing kept the samplers running, got ${result.lag.maxMs}`);
  // Let the scheduled block run here, not inside the next test's window.
  await new Promise((resolve) => setTimeout(resolve, 200));
});

// Twice in one session a field was added to `deliver()` and never plumbed into the benchmark's
// row, so the measurement it existed for was absent from the result while every test passed.
// This compares the key sets rather than a list, so a new field in deliver() must be plumbed or
// this fails.
test('CONTROL: every field a real delivery reports reaches the benchmark row', async () => {
  const { createNoticeDelivery } = require('../plugin/modules/notice-delivery');
  const { zoteroNotifier, idleScheduler } = require('./helpers/zotero-notifier');
  const Notifier = zoteroNotifier();
  const idle = idleScheduler(Notifier, [{ timeRemaining: 50, didTimeout: false }]);
  const real = createNoticeDelivery({ Notifier, requestIdleCallback: idle.requestIdleCallback, now: () => 0 });
  const queue = real.createQueue();
  Notifier.queue('modify', 'item', [1], null, queue);
  const reported = await real.deliver([queue]);

  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'k', changes: 1, costMs: 1, reported }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const row = applied.timing.deliveries.rows[0];
  const missing = Object.keys(reported).filter((key) => !(key in row));
  assert.deepEqual(missing, [], `deliver() reports fields the benchmark row drops: ${missing.join(', ')}`);
});

test('CONTROL: a host that holds no notices reports the instrument as absent, not zero deliveries', async () => {
  const { context, clock, run } = timedApplyHost();
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const d = applied.timing.deliveries;
  assert.equal(d.instrumented, false);
  assert.match(d.reason, /holds no notices/);
  // No row list and no count: a zero here would read as "the deliveries were free".
  assert.equal(d.rows, undefined);
  assert.equal(d.deliveries, undefined);
  assert.equal(d.noticeMs, undefined);
});

test('CONTROL: instrumenting the deliveries leaves the per-rule timing exactly as it was', async () => {
  const plain = timedApplyHost();
  const before = await applyDefaultSelection(plain.context, plain.run, { now: plain.clock.now });
  const wired = timedApplyHost({ deliveries: DELIVERED });
  const after = await applyDefaultSelection(wired.context, wired.run, { now: wired.clock.now });
  // Per-rule timing is unchanged: still one transaction per change.
  assert.deepEqual(after.timing.byRule, before.timing.byRule);
  assert.deepEqual(after.timing.failures, before.timing.failures);
  assert.equal(after.timing.valid, true);
});

// --- starting it ------------------------------------------------------------------------------

test('the benchmark stays off unless the environment asks for it', () => {
  let scheduled = false;
  assert.equal(startDisposableBench({}, { env: {}, setTimeout: () => { scheduled = true; } }), false);
  assert.equal(scheduled, false);
  assert.equal(startDisposableBench({}, { env: { PREFLIGHT_BENCH: '1' }, setTimeout: () => { scheduled = true; } }), true);
  assert.equal(scheduled, true);
});

function fakeBenchHost() {
  const { context, calls } = fakePlugin();
  const host = { context, calls, quit: false, written: {}, waitedFor: null, startupSelection: Promise.resolve() };
  const win = {
    // Zotero's onCollectionSelected is a one-at-a-time queue (Zotero.serial): a call made while
    // startup's selection is loading resolves only once that load is done.
    ZoteroPane: {
      onCollectionSelected: async () => { await host.startupSelection; host.selectionSettled = true; },
      itemsView: {
        collectionTreeRows: [{ id: 'L1' }],
        rowCount: 123456,
        getSortField: () => 'title',
        getSortDirection: () => 1,
        waitForLoad: async () => { host.itemsViewWaited = true; }
      }
    },
    document: { readyState: 'complete' },
    performance: { now: () => performance.now() },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id)
  };
  context.Zotero = {
    ...runningIn('/tmp/preflight-bench.t'),
    Libraries: { userLibraryID: 1, get: () => ({ waitForDataLoad: async (type) => { host.waitedFor = type; } }) },
    getMainWindow: () => win,
    Utilities: { Internal: { quit: () => { host.quit = true; } } },
    // Zotero 10.0.6's three full-text queue counts (fulltext.js:1313, :1468, :1619), empty as a
    // settled library's are; host.queues lets a test fill one.
    Fulltext: {
      getAttachmentExtractionQueueCount: async () => host.queues.extraction,
      getAttachmentIndexQueueCount: async () => host.queues.attachmentIndex,
      getNoteIndexQueueCount: async () => host.queues.noteIndex
    }
  };
  host.queues = { extraction: 0, attachmentIndex: 0, noteIndex: 0 };
  host.run = (env) => runDisposableBench(context, {
    env: {
      PREFLIGHT_BENCH_PROFILE: '/tmp/preflight-bench.t',
      PREFLIGHT_BENCH_DATA_DIR: '/tmp/preflight-bench.t/zotero-data',
      PREFLIGHT_BENCH_RESULT: '/tmp/preflight-bench.t/measure.json',
      PREFLIGHT_BENCH_MODE: 'measure',
      PREFLIGHT_BENCH_SETTLE_MS: '1',
      PREFLIGHT_BENCH_AFTER_APPLY_MS: '1',
      ...env
    },
    controlTuning: { idleMs: 30, busyMs: 60, intervalMs: 5 },
    writeTextFile: async (path, text) => { host.written[path] = text; }
  });
  return host;
}

// Found by the first host run: the plan rode on a non-enumerable property, and two object spreads
// between the last scan and the apply dropped it, so the apply step received no plan at all. Each
// piece's own test passed; only the run as a whole could show it.
test('a measure run applies the plan its last warm scan produced, and quits Zotero', async () => {
  const host = fakeBenchHost();
  const result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '2', PREFLIGHT_BENCH_APPLY: '1' });
  assert.deepEqual(result.runs.map((run) => run.label), ['cold', 'warm-1', 'warm-2']);
  assert.equal(host.calls.at(-1), 'apply:2:3');
  assert.equal(result.apply.selected, 2);
  assert.equal(typeof result.runs[0].lag.maxMs, 'number');
  assert.equal(JSON.parse(host.written['/tmp/preflight-bench.t/measure.json']).apply.selected, 2);
  assert.equal(host.quit, true);
  // Found by the first 100K run: Zotero loads a large library's item data in the background after
  // startup, and a scan that starts before it finishes reads an item whose childItems are not
  // loaded yet. A person scans a library that is already on screen, so the run waits for it.
  assert.equal(host.waitedFor, 'item');
  assert.equal(typeof result.libraryLoadWaitMs, 'number');
  assert.equal(result.quietThread.quiet, true);
  assert.equal(typeof result.quietThread.waitedMs, 'number');
  // Found by the real-copy runs of 2026-11-13: after a quiet second, the main window's items view
  // built and sorted a row for each of 389,224 items in one 9 s stretch (collectionViewItemTree
  // _refresh), inside the sampler control. Zotero marks its UI ready only once that view has loaded
  // (zoteroPane.js, itemsView.waitForLoad), so the run waits on the same promise.
  assert.equal(host.itemsViewWaited, true);
  assert.equal(typeof result.itemsViewWaitMs, 'number');
});

test('the run records the items list\'s row count, which is the N every sort cost is measured at', async () => {
  // The list sorts ROWS; `items` in a scan row is the library's item count from
  // collectCurrentLibraryItemIDs, and attachments and notes nest under parents, so the two differ.
  // A one-item notice costs what it costs because of the row count, and a per-notice figure without
  // it cannot be compared with anyone else's -- the upstream sort proposal's whole argument is
  // about N.
  const host = fakeBenchHost();
  const result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' });
  assert.equal(result.itemsViewRowCount, 123456);
  // The column decides what a sort costs: a locale-collated Title is not a numeric column. The
  // upstream draft states "sorted by Title" for its figures; ours stated nothing, and our
  // per-notice cost came out 3.5x cheaper than the draft's curve predicts at our row count.
  assert.equal(result.itemsViewSortField, 'title');
});

test('CONTROL: a main window with no items view to wait on fails the run instead of skipping the wait', async () => {
  const host = fakeBenchHost();
  host.context.Zotero.getMainWindow().ZoteroPane.itemsView = false;
  await assert.rejects(host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' }), /items view/);
});

// Found by the real-copy runs of 2026-11-13, after the run began awaiting itemsView.waitForLoad():
// the wait took 0.2 ms and the 5.4 s sort of 389,224 rows still landed in the sampler control.
// Zotero replaces that promise only when the selected library's refresh starts, which comes after
// the library data has loaded, so the run read the promise left over from when the window mounted.
// Startup's collection selection is what loads the view, so the run queues behind it.
test('the run times nothing until the pane\'s in-flight collection selection has loaded the view', async () => {
  const host = fakeBenchHost();
  let finishStartup;
  host.startupSelection = new Promise((resolve) => { finishStartup = resolve; });
  const run = host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(host.selectionSettled, undefined);
  assert.equal(host.calls.includes('ids'), false, 'no scan starts while the view is still loading');
  finishStartup();
  const result = await run;
  assert.equal(host.selectionSettled, true);
  assert.equal(result.runs.length, 1);
});

test('CONTROL: a main window with no collection selection to queue behind fails the run', async () => {
  const host = fakeBenchHost();
  delete host.context.Zotero.getMainWindow().ZoteroPane.onCollectionSelected;
  await assert.rejects(host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' }), /collection selection/);
});

test('CONTROL: an items view showing no collection once the selection settles fails the run', async () => {
  const host = fakeBenchHost();
  host.context.Zotero.getMainWindow().ZoteroPane.itemsView.collectionTreeRows = [];
  await assert.rejects(host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' }), /no collection/);
});

test('CONTROL: a run whose main thread never went quiet is not ok, and says so', async () => {
  const host = fakeBenchHost();
  const stalls = setInterval(() => blockFor(70), 15);
  let result;
  try {
    result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0', PREFLIGHT_BENCH_QUIET_MAX_WAIT_MS: '200' });
  } finally {
    clearInterval(stalls);
  }
  assert.equal(result.quietThread.quiet, false);
  assert.equal(result.ok, false);
});

// Found by the first run over a real library copy: its cold scan ran for half an hour and the run
// said nothing, because the result is written only at the end. A cold-only run is one scan and no
// warm-up, and the progress file names every step as it starts.
test('a cold-only run scans once, with no warm-up, and writes each step to the progress file as it goes', async () => {
  const host = fakeBenchHost();
  const progressPath = '/tmp/preflight-bench.t/measure.progress';
  const result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0', PREFLIGHT_BENCH_PROGRESS: progressPath });
  assert.deepEqual(result.runs.map((run) => run.label), ['cold']);
  assert.equal(host.calls.filter((call) => call === 'hydrate').length, 1);
  assert.equal(result.warmupTotalMs, null);
  const steps = host.written[progressPath].trim().split('\n').map((line) => line.split(/\s{2,}/).at(-1));
  assert.deepEqual(steps, [
    'settle', 'wait for library data', 'wait for the items view',
    // Zotero's full-text queues, read before the controls so nothing sits between the settle and
    // the first timed point.
    'host queues (before the work)',
    // The frame sampler's own validity, proven before any figure from it is read -- and ABOVE the
    // settle, because its positive control blocks the thread for 500 ms on purpose. Below the
    // settle it was a perturbation sitting between the control and the first timed point.
    'frame control',
    'wait for a quiet main thread', 'sampler control',
    'cold ids', 'cold wait', 'cold hydrate', 'cold scan', 'cold partition', 'cold preview', 'cold done',
    // The second control is the one that says whether anything else was on the thread while the
    // work ran, so it is part of every run's sequence, not an extra for apply runs.
    'sampler control (after the work)',
    'host queues (after the work)',
    'write result'
  ]);
  assert.deepEqual(result.hostQueues, {
    before: { extraction: 0, attachmentIndex: 0, noteIndex: 0 },
    after: { extraction: 0, attachmentIndex: 0, noteIndex: 0 }
  });
  // Adjacency, asserted on its own so a future reorder fails for the right reason rather than as
  // one differing element in a list of sixteen. The control is evidence about the present only if
  // nothing runs between it and the first timed point: on the refused leg of 2026-11-19 that gap
  // was 1.7 s against bursts of 21 and 91 ms, and the frame control's deliberate 500 ms block was
  // inside it.
  const lastControl = steps.lastIndexOf('sampler control');
  assert.equal(steps[lastControl + 1], 'cold ids', 'nothing may run between the control and the first timed point');
});

test('a run over a host with full-text work queued is refused, and names the queue', async () => {
  const host = fakeBenchHost();
  host.queues.extraction = 7;
  const result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' });
  assert.equal(result.ok, false);
  assert.equal(result.hostQueues.before.extraction, 7);
  assert.match(result.failures.join('; '), /extraction 7/);
});

// The apply over a real library copy is the step whose length is unknown, so the progress file
// counts its transactions: the first, then one line every ten seconds, then the last.
test('an apply run writes how many of its changes it has started, as it goes', async () => {
  const host = fakeBenchHost();
  const progressPath = '/tmp/preflight-bench.t/measure.progress';
  await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0', PREFLIGHT_BENCH_APPLY: '1', PREFLIGHT_BENCH_PROGRESS: progressPath });
  const steps = host.written[progressPath].trim().split('\n').map((line) => line.split(/\s{2,}/).at(-1));
  // The second after the apply is sampled as part of it, BEFORE the control: the control says
  // whether something else was on the thread, so the apply's own aftermath must not reach it.
  assert.deepEqual(steps.slice(-7), ['apply', 'apply 1 of 2 changes', 'apply 2 of 2 changes',
    'after the apply', 'sampler control (after the work)', 'host queues (after the work)', 'write result']);
});

// The environment names the wait the window is asked for. That the samplers run through it is
// sampled()'s own test, which compares the span with what the wait took on the same clock: a timer's
// nominal delay is no floor (see "a stall landing after the work returns").
test('the apply\'s sampled span runs past its return by the time the environment names', async () => {
  const host = fakeBenchHost();
  const win = host.context.Zotero.getMainWindow();
  const asked = [];
  const setTimeoutOfWindow = win.setTimeout;
  win.setTimeout = (fn, ms) => { asked.push(ms); return setTimeoutOfWindow(fn, ms); };
  const result = await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0', PREFLIGHT_BENCH_APPLY: '1', PREFLIGHT_BENCH_AFTER_APPLY_MS: '40' });
  assert.equal(result.apply.afterMs, 40);
  assert.ok(asked.includes(40), `the run asks the window for the 40 ms wait, asked ${asked.join(', ')}`);
  // The scans write nothing, so nothing of theirs renders later: their span stays the work's.
  assert.equal(result.runs[0].afterMs, undefined);
});

test('CONTROL: a run without a progress path writes nothing but its result', async () => {
  const host = fakeBenchHost();
  await host.run({ PREFLIGHT_BENCH_WARM_RUNS: '0' });
  assert.deepEqual(Object.keys(host.written), ['/tmp/preflight-bench.t/measure.json']);
});

// --- what a notice costs the items list, by how many items it names -------------------------

// A view whose _sort costs `perSortMs` and whose notify sorts once per notice, as Zotero's does:
// one targeted sort for a single id, one full sort for several (collectionViewItemTree.jsx:923).
function sortCostHost(clock, { rows = 500, perSortMs = 40, firstNoticeExtraMs = 0 } = {}) {
  const provider = {
    rowCount: rows,
    getRow: (index) => ({ ref: { id: index + 1, isTopLevelItem: () => true } }),
    _sort() { clock.advance(perSortMs); }
  };
  const seen = [];
  let first = true;
  // The queue path the plugin pays, as the host has it: a queue holds the event, and commit()
  // merges and delivers it. A fake exposing only trigger() would let the probe time a function
  // the product never calls -- the shape that once hid a feature that had never worked.
  function Queue() { this._queue = {}; this.size = 0; }
  const Zotero = {
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider, getSortField: () => 'title' } } }),
    Notifier: {
      Queue,
      queue(event, type, ids, extraData, queue) {
        if (!queue) throw new Error("Can't queue event outside of a transaction");
        queue._queue.item = { [event]: { ids: [...ids], data: {} } };
        queue.size += 1;
      },
      // Merged first, then one notice per event, as the host does (notifier.js:334-359, 10.0.6):
      // a fake that notified once per QUEUE would sort N times for a commit that sorts once, and
      // the shape sweep would read as N full sorts the product never pays.
      async commit(queues) {
        const merged = {};
        for (const q of queues) {
          for (const event in q._queue.item || {}) {
            merged[event] = (merged[event] || []).concat(q._queue.item[event].ids);
          }
        }
        for (const event in merged) {
          const ids = merged[event];
          seen.push({ event, type: 'item', count: ids.length });
          // The cost a first notice of a size pays and a steady one does not.
          if (first) { clock.advance(firstNoticeExtraMs); first = false; }
          clock.advance(2);             // the notify path's own work
          provider._sort(ids.length === 1 ? [ids[0]] : false);
        }
      }
    }
  };
  return { Zotero, provider, seen };
}

test('the sort probe times a notice of each size, and the list\'s sort inside it', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, seen } = sortCostHost(clock, { rows: 500, perSortMs: 40 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1, 8], repeats: 3, at: 'after the scans' });
  assert.equal(out.measured, true);
  assert.equal(out.at, 'after the scans', 'the reading says where it was taken');
  assert.equal(out.rowCount, 500);
  assert.equal(out.sortField, 'title');
  assert.deepEqual(out.rows.map((r) => r.size), [1, 1, 8, 8], 'each size in both queue shapes');
  for (const row of out.rows) {
    assert.equal(row.sortMs, 40, 'the sort alone');
    assert.equal(row.totalMs, 42, 'and the notice around it');
    assert.equal(row.sorts, 1, 'one sort per notice, as the host does');
  }
  // A discarded warm-up plus 3 timed runs, for each of 2 sizes in each of 2 shapes.
  assert.equal(seen.length, 16, `triggered ${seen.length} notices`);
  assert.deepEqual(seen.map((s) => `${s.event}/${s.type}`)[0], 'modify/item');
});

test('CONTROL: the first notice of a size is discarded, so a warm-up cannot inflate the figure', async () => {
  // Without the discarded run the median of [1040, 42, 42] rows is still 42, so the control has to
  // put the cost where it would actually show: a measured figure that includes it is 1,000 ms out.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = sortCostHost(clock, { rows: 500, perSortMs: 40, firstNoticeExtraMs: 1000 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(out.rows[0].totalMs, 42, 'the warm-up ran and was not timed');
});

test('CONTROL: a size the list cannot fill is reported as unmeasured, not as a cheap sort', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = sortCostHost(clock, { rows: 3, perSortMs: 40 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1, 1024], repeats: 1 });
  assert.equal(out.rows[0].totalMs, 42);
  for (const row of out.rows.filter((r) => r.size === 1024)) {
    assert.equal(row.totalMs, null, 'not a number the reader could compare');
    assert.equal(row.available, 3, 'and it says what the list could offer');
  }
});

test('CONTROL: no items view means not measured, with a reason', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const out = await measureViewSortCost({}, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(out.measured, false);
  assert.match(out.reason, /items view/);
});

test('CONTROL: the probe restores the list\'s own sort when it is done', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, provider } = sortCostHost(clock, { rows: 500 });
  const before = provider._sort;
  await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(provider._sort, before, 'left wrapped, the probe would keep counting all run');
});

test('the probe measures the sizes a commit granularity would choose between', () => {
  // 1 is today's design, 85 the batch size the schedule reached on the real library, and 7147 a
  // whole default selection in one commit. A size list missing those answers a different question.
  for (const size of [1, 85, 7147]) {
    assert.ok(SORT_PROBE_SIZES.includes(size), `${size} must be measured`);
  }
});

test('CONTROL: a host with no notifier queue is not measured by a bare trigger instead', async () => {
  // The first version of this probe called Zotero.Notifier.trigger() directly, which is not the
  // function the plugin pays for: a one-item commit goes through a queue and Notifier.commit
  // (notice-delivery.js:130). Timing the wrong entry point is how a figure gets quoted against a
  // cost it never measured, so a host without the queue path must report not-measured.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = sortCostHost(clock, { rows: 500 });
  delete Zotero.Notifier.Queue;
  Zotero.Notifier.trigger = async () => { throw new Error('the probe must not reach for trigger()'); };
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(out.measured, false);
  assert.match(out.reason, /queue to commit/);
});

// --- the sweep: what ONE notice costs as the selection widens --------------------------------

// The one-notice apply's whole freeze is its single commit (5,291 ms of a 5.3 s delivery),
// and that commit's cost is set by how many ids it names. 7,147 is a whole default selection;
// a user can tick 172,490 by hand. Nothing had measured above 7,147, so the sweep needs sizes
// from outside the file, a frame gap per size (the freeze as a user sees it), and a budget, since
// an unbudgeted six commits at the top size can outlast the run.

/** A host whose commit really blocks the thread, so an rAF shim really misses frames. */
function blockingSortCostHost(clock, { rows = 500, blockMs = 150 } = {}) {
  const provider = {
    rowCount: rows,
    getRow: (index) => ({ ref: { id: index + 1, isTopLevelItem: () => true } }),
    _sort() { blockFor(blockMs); }
  };
  const commits = [];
  function Queue() { this._queue = {}; this.size = 0; }
  const Zotero = {
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider, getSortField: () => 'title' } } }),
    Notifier: {
      Queue,
      queue(event, type, ids, extraData, queue) {
        queue._queue.item = { [event]: { ids: [...ids], data: {} } };
        queue.size += 1;
      },
      async commit(queues) {
        const ids = [];
        for (const q of queues) {
          for (const event in q._queue.item || {}) ids.push(...q._queue.item[event].ids);
        }
        if (!ids.length) return;
        commits.push(ids.length);
        provider._sort(false);
      }
    }
  };
  return { Zotero, provider, commits };
}

test('each size reports the longest gap with no frame painted, beside its cost', async () => {
  const clock = realClock();
  const { Zotero } = blockingSortCostHost(clock, { rows: 50, blockMs: 180 });
  const out = await measureViewSortCost({ Zotero }, {
    ...clock, requestAnimationFrame: fakeFrames(clock), sizes: [8], repeats: 1
  });
  assert.equal(out.measured, true);
  const row = out.rows[0];
  // The commit blocks for 180 ms, so the window painted nothing for about that long. This is the
  // headline the sweep exists for: lateness says the loop was blocked, a frame gap says the
  // window froze.
  assert.ok(row.frameGapMs >= 150, `the frame gap was ${row.frameGapMs}`);
  assert.ok(row.frameGapMaxMs >= row.frameGapMs, 'and the worst of the repeats is not smaller');
});

test('CONTROL: a host that paints no frames reports a null gap, never a zero one', async () => {
  // A suspended rAF and a frozen window produce the same reading, so the instrument has to say
  // "absent" rather than "0 ms frozen" -- the same rule createFrameSampler follows.
  const clock = realClock();
  const { Zotero } = blockingSortCostHost(clock, { rows: 50, blockMs: 20 });
  const out = await measureViewSortCost({ Zotero }, { ...clock, requestAnimationFrame: null, sizes: [8], repeats: 1 });
  assert.equal(out.measured, true);
  assert.equal(out.frames, false, 'the reading says the instrument was not there');
  assert.equal(out.rows[0].frameGapMs, null);
  assert.equal(out.rows[0].frameGapMaxMs, null);
});

test('the per-size budget stops the repeats, and the row says how many it got', async () => {
  const clock = realClock();
  const { Zotero, commits } = blockingSortCostHost(clock, { rows: 50, blockMs: 60 });
  const out = await measureViewSortCost({ Zotero }, {
    ...clock, requestAnimationFrame: fakeFrames(clock), sizes: [8], shapes: [SORT_PROBE_SHAPES[0]],
    repeats: 5, budgetMs: 100
  });
  const row = out.rows[0];
  // A median of 5 and a single reading are not the same measurement, so the row cannot be read
  // without knowing which it is.
  assert.ok(row.repeatsUsed < 5, `it used ${row.repeatsUsed} of 5 repeats`);
  assert.equal(commits.length, 1 + row.repeatsUsed, 'the discarded warm-up plus what it timed');
  assert.equal(row.budgetSpent, true, 'and it says the budget is why');
});

test('CONTROL: however small the budget, a size still gets one timed repeat', async () => {
  // A budget that could zero the repeats would report `null` for the very size the sweep is for,
  // which looks identical to a size the list could not fill.
  const clock = realClock();
  const { Zotero } = blockingSortCostHost(clock, { rows: 50, blockMs: 40 });
  const out = await measureViewSortCost({ Zotero }, {
    ...clock, requestAnimationFrame: fakeFrames(clock), sizes: [8], repeats: 5, budgetMs: 0
  });
  assert.equal(out.rows[0].repeatsUsed, 1);
  assert.ok(out.rows[0].totalMs >= 30, 'and that one reading is a real number');
});

test('CONTROL: a row inside its budget does not claim the budget stopped it', async () => {
  const clock = realClock();
  const { Zotero } = blockingSortCostHost(clock, { rows: 50, blockMs: 5 });
  const out = await measureViewSortCost({ Zotero }, {
    ...clock, requestAnimationFrame: fakeFrames(clock), sizes: [8], repeats: 2, budgetMs: 60000
  });
  assert.equal(out.rows[0].repeatsUsed, 2);
  assert.equal(out.rows[0].budgetSpent, false);
});

test('the sizes to sweep can come from outside the file', () => {
  assert.deepEqual(parseProbeSizes('1,7147,172490'), [1, 7147, 172490]);
  assert.deepEqual(parseProbeSizes(' 8 , 1 , 8 '), [1, 8], 'sorted and deduplicated');
  assert.deepEqual(parseProbeSizes(''), SORT_PROBE_SIZES, 'unset means the default sweep');
  assert.deepEqual(parseProbeSizes(undefined), SORT_PROBE_SIZES);
});

test('CONTROL: junk in the sizes list is refused, not dropped', () => {
  // Dropping a bad token would sweep a different set of sizes than the one asked for, and the
  // table would not say so. A typo has to stop the run, not change the question.
  for (const raw of ['1,banana', '1,-5', '0', '1,2.5', '1,,2']) {
    assert.throws(() => parseProbeSizes(raw), /BENCH_SORT_PROBE_SIZES/, `"${raw}" must be refused`);
  }
});

test('a delivery row carries its commit, so the report can check the probe against it', async () => {
  // The apply announces everything in ONE commit, and the sort-cost probe's control compares its
  // largest row against that commit's cost. That needs `commits` and `mergedMs` per row: an
  // earlier control divided the whole notice time by the item commits instead and rejected two
  // correct tables, because that mean spanned two regimes ~30x apart.
  const { context, clock, run } = timedApplyHost({
    deliveries: [{ trigger: 'final', changes: 85, costMs: 2600, reported: { mergedMs: 2550, commits: 1 } }]
  });
  const applied = await applyDefaultSelection(context, run, { now: clock.now });
  const d = applied.timing.deliveries;
  assert.deepEqual(d.rows.map((r) => r.commits), [1]);
  assert.deepEqual(d.rows.map((r) => r.mergedMs), [2550]);
  assert.equal(d.commits, 1, 'one commit for the whole apply');
  assert.equal(d.deliveries, 1);
});

// --- where a commit's time goes: the merge, or the observers ---------------------------------

// `Zotero.Notifier.commit` does two things of its own before any observer runs: it merges every
// queue it was handed into one event per type (`notifier.js:334-359`, 10.0.6, whose `_mergeEvent`
// re-allocates the id array per queue at `:230`), then de-duplicates the merged ids with an
// `indexOf` per id and an `await Zotero.Items.getAsync(id)` for each `modify` (`:403-421`). Only
// then does it call `this.trigger` once per type and event (`:441-452`), which is where the views
// are. So a commit's time has two halves, and the sort lives in the second one -- this fake has
// both, because a fake that only sorted would let the probe report a merge of zero.
function mergeCostHost(clock, { rows = 500, perQueueMergeMs = 1, observerMs = 40, reachableTrigger = true } = {}) {
  const provider = {
    rowCount: rows,
    getRow: (index) => ({ ref: { id: index + 1, isTopLevelItem: () => true } }),
    _sort() { clock.advance(observerMs); }
  };
  const triggered = [];
  function Queue() { this._queue = {}; this.size = 0; }
  // The dispatch, and separately whether it can be reached by name. `reachableTrigger: false` is
  // a host whose observers the probe cannot time -- the commit still runs, and both halves of it
  // have to come back null rather than all of it being credited to the merge.
  const dispatch = async (event, type, ids) => {
    triggered.push({ event, type, count: ids.length });
    provider._sort(ids.length === 1 ? [ids[0]] : false);
    return true;
  };
  const Notifier = {
    Queue,
    queue(event, type, ids, extraData, queue) {
      if (!queue) throw new Error("Can't queue event outside of a transaction");
      queue._queue[type] = { [event]: { ids: [...ids], data: {} } };
      queue.size += 1;
    },
    async commit(queues) {
      const merged = {};
      for (const q of queues) {
        // What the host pays per queue handed to it, whatever the queue names.
        clock.advance(perQueueMergeMs);
        for (const type in q._queue) {
          for (const event in q._queue[type]) {
            merged[type] = merged[type] || {};
            merged[type][event] = (merged[type][event] || []).concat(q._queue[type][event].ids);
          }
        }
      }
      for (const type in merged) {
        for (const event in merged[type]) {
          await (this.trigger ? this.trigger(event, type, merged[type][event]) : dispatch(event, type, merged[type][event]));
        }
      }
    }
  };
  if (reachableTrigger) Notifier.trigger = dispatch;
  const Zotero = {
    getMainWindow: () => ({ ZoteroPane: { itemsView: { rowProvider: provider, getSortField: () => 'title' } } }),
    Notifier
  };
  return { Zotero, Notifier, provider, triggered };
}

test('the trigger instrument reports a running total, so a phase can be given its own share', () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { observerMs: 40 });
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  assert.equal(probe.available, true);
  return (async () => {
    await Notifier.trigger('modify', 'item', [1]);
    const before = probe.read();
    assert.equal(before.triggers, 1);
    assert.equal(before.ms, 40);
    await Notifier.trigger('modify', 'item', [1, 2]);
    const after = probe.read();
    assert.deepEqual({ triggers: after.triggers - before.triggers, ms: after.ms - before.ms },
      { triggers: 1, ms: 40 }, 'the delta is the phase, not the run');
    assert.deepEqual(probe.stop(), { triggers: 2, triggerMs: 80 });
  })();
});

test('CONTROL: a host with no notifier trigger reports the observers unmeasured, not free', () => {
  // A 0 ms observer share would read as "the commit was all merge", which is a finding. Absence
  // has to say so: the whole point of splitting the commit is to attribute its seconds.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const probe = instrumentNoticeTriggers({}, { now: clock.now.bind(clock) });
  assert.equal(probe.available, false);
  assert.equal(probe.read(), null);
  assert.deepEqual(probe.stop(), { triggers: null, triggerMs: null });
});

test('CONTROL: the trigger instrument puts the notifier back as it was', () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock);
  const before = Notifier.trigger;
  instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) }).stop();
  assert.equal(Notifier.trigger, before, 'left wrapped, it would count every notice of the run');
});

test('the sort probe commits each size in both shapes: one queue naming all, and one per item', async () => {
  // The apply hands `commit` one queue PER CHANGE (health-runtime.js:252) and the probe handed it
  // one queue naming every id. That difference was invisible in the sweep, and it is the only
  // difference between the two commits the CONTROL row compares -- so the sweep has to measure
  // both shapes or the control is comparing a shape the apply never commits.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = mergeCostHost(clock, { rows: 500, perQueueMergeMs: 1, observerMs: 40 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [8], repeats: 1 });
  assert.deepEqual(out.rows.map((r) => r.shape), ['one queue naming all', 'one queue per item']);
  assert.deepEqual(out.rows.map((r) => r.queues), [1, 8]);
  assert.equal(out.rows[0].totalMs, 41, 'one queue: one merge and the observers');
  assert.equal(out.rows[1].totalMs, 48, 'eight queues: eight merges and the same observers');
});

test('the probe says how much of a commit was the observers and how much was the host\'s own merge', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = mergeCostHost(clock, { rows: 500, perQueueMergeMs: 3, observerMs: 40 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [8], repeats: 1 });
  const [oneQueue, perItem] = out.rows;
  assert.equal(oneQueue.triggerMs, 40, 'the observers, timed at the host\'s own trigger');
  assert.equal(oneQueue.mergeMs, 3, 'and what the commit spent before reaching them');
  assert.equal(perItem.triggerMs, 40, 'the same observers, the same ids');
  assert.equal(perItem.mergeMs, 24, 'eight queues cost eight merges of the same work');
});

test('CONTROL: at one item the two shapes are the same commit, so their figures must agree', async () => {
  // One queue naming one id IS one queue per item. A sweep whose two shapes disagree here is
  // measuring its own bookkeeping, not the host.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = mergeCostHost(clock, { rows: 500, perQueueMergeMs: 3, observerMs: 40 });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(out.rows.length, 2);
  assert.equal(out.rows[0].totalMs, out.rows[1].totalMs);
  assert.equal(out.rows[0].mergeMs, out.rows[1].mergeMs);
});

test('CONTROL: a commit with no trigger to wrap reports both halves unmeasured', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero } = mergeCostHost(clock, { rows: 500, reachableTrigger: false });
  const out = await measureViewSortCost({ Zotero }, { now: clock.now.bind(clock), sizes: [1], repeats: 1 });
  assert.equal(out.rows[0].triggerMs, null);
  assert.equal(out.rows[0].mergeMs, null, 'not the whole commit credited to the merge');
  assert.ok(out.rows[0].totalMs > 0, 'the commit itself is still timed');
});

test('a delivery row says how much of its commit was the observers, and how much the merge', async () => {
  // The apply's own delivery, not a probe's: the final delivery measured 4,356 ms with 0.1 s
  // of re-sorting inside it, so ~4.2 s of it was something nothing had timed. The commit's two
  // halves are what that question is about, and the row has to carry both or the arithmetic is
  // left to the reader.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { perQueueMergeMs: 2, observerMs: 90 });
  const triggers = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  const runtime = {
    deliverNotices: async (queues) => {
      const started = clock.now();
      await Notifier.commit(queues);
      return { mergedMs: clock.now() - started, commits: 1 };
    }
  };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock), triggers });
  const queues = [1, 2, 3].map((id) => {
    const queue = new Notifier.Queue();
    Notifier.queue('modify', 'item', [id], {}, queue);
    return queue;
  });
  await runtime.deliverNotices(queues, 'final');
  const [row] = collected.rows;
  assert.equal(row.mergedMs, 96, 'three merges and one dispatch');
  assert.equal(row.triggerMs, 90, 'the observers');
  assert.equal(row.mergeMs, 6, 'and what the commit spent before reaching them');
  assert.equal(row.triggers, 1, 'one notice, however many queues named it');
  triggers.stop();
});

test('CONTROL: a delivery with no trigger instrument threaded reports both halves unmeasured', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const runtime = { deliverNotices: async () => ({ mergedMs: 40, commits: 1 }) };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock) });
  await runtime.deliverNotices([{}], 'final');
  assert.equal(collected.rows[0].triggerMs, null);
  assert.equal(collected.rows[0].mergeMs, null, 'not the whole commit credited to the merge');
  assert.equal(collected.rows[0].triggers, null);
});

test('the trigger instrument keeps a row per event and type, with the ids each notice named', async () => {
  // The apply's commit measured as 97.5% observer dispatch across FIVE notices, which left
  // which of them costs what unmeasured. One number for five events cannot answer that, and the
  // apply's events are nothing like each other: 5,000 `collection-item` adds beside 55 citation
  // key edits. The ids are carried too, because a cost per notice without its size is not a rate.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { observerMs: 40 });
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  await Notifier.trigger('add', 'collection-item', [1, 2, 3]);
  const snapshot = probe.read();
  await Notifier.trigger('modify', 'item', [4]);
  assert.deepEqual(snapshot.byKey, { 'add/collection-item': { event: 'add', type: 'collection-item', triggers: 1, ms: 40, ids: 3 } },
    'read() is a snapshot: a later notice must not reach a reading already taken');
  const after = probe.read();
  assert.deepEqual(Object.keys(after.byKey).sort(), ['add/collection-item', 'modify/item']);
  assert.equal(after.byKey['modify/item'].ids, 1);
  probe.stop();
});

test('CONTROL: a notice naming one id without an array counts as one named, not none', () => {
  // `Notifier.trigger` takes a single id or an array (notifier.js:118-140, 10.0.6) and flattens it
  // internally. Counting only arrays would report 0 ids for every single-item notice, and a rate
  // per item would divide by zero rather than fail.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { observerMs: 5 });
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  return Notifier.trigger('modify', 'item', 7).then(() => {
    assert.equal(probe.read().byKey['modify/item'].ids, 1);
    probe.stop();
  });
});

test('a delivery row carries its notices, dearest first, so one of the five can be named', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { perQueueMergeMs: 0, observerMs: 0 });
  // A host where the two notices cost different amounts, which is the whole question.
  const costs = { 'add/collection-item': 900, 'modify/item': 30 };
  Notifier.trigger = async (event, type, ids) => { clock.advance(costs[`${event}/${type}`] || 0); };
  Notifier.commit = async function (queues) {
    await this.trigger('add', 'collection-item', queues.map((_, i) => i + 1));
    await this.trigger('modify', 'item', [1]);
  };
  const triggers = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  const runtime = {
    deliverNotices: async (queues) => {
      const started = clock.now();
      await Notifier.commit(queues);
      return { mergedMs: clock.now() - started, commits: 1 };
    }
  };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock), triggers });
  await runtime.deliverNotices([{}, {}, {}], 'final');
  const [row] = collected.rows;
  assert.equal(row.triggers, 2);
  assert.deepEqual(row.byNotice, [
    { event: 'add', type: 'collection-item', triggers: 1, ms: 900, ids: 3 },
    { event: 'modify', type: 'item', triggers: 1, ms: 30, ids: 1 }
  ], 'dearest first, which is the row a reader acts on');
  assert.equal(row.mergeMs, 0, 'and the merge is still its own half');
  triggers.stop();
});

test('CONTROL: a delivery with no trigger instrument reports its notices unknown, not none', async () => {
  // An empty list would read as "this commit dispatched nothing", which is a finding about the
  // product rather than about the instrument that was not there.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const runtime = { deliverNotices: async () => ({ mergedMs: 40, commits: 1 }) };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock) });
  await runtime.deliverNotices([{}], 'final');
  assert.equal(collected.rows[0].byNotice, null);
});

// --- which observer raises the nested notice --------------------------------------------------

test('the instrument records a call per trigger, saying where it was raised from', async () => {
  // The apply's commit held four event/type pairs and fired FIVE triggers, the extra one a
  // second modify/item. Since modify/item is 63.5% of the dispatch, an observer whose own write
  // raises a second full dispatch of it is the one open lead that could shorten the freeze. The
  // aggregate cannot name it; a call list with the raising frames can.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { observerMs: 7 });
  // The writing observer goes INSIDE the host's dispatch, and the instrument wraps the result. A
  // first attempt wrapped it outside the instrument, where the nested call happens after the outer
  // one has already returned -- which is not nesting at all, and the test asserted a depth the
  // fixture could not produce. It also recursed without the `raised` guard: SIGABRT, not a failure.
  const dispatch = Notifier.trigger;
  let raised = false;
  Notifier.trigger = async function anObserversOwnWrite(event, type, ids, ...rest) {
    const out = await dispatch.call(this, event, type, ids, ...rest);
    if (!raised && event === 'add') {
      raised = true;
      await this.trigger('modify', 'item', [99]);
    }
    return out;
  };
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  await Notifier.trigger('add', 'collection-item', [1, 2]);
  const { calls } = probe.read();
  assert.equal(calls.length, 2, 'the outer notice and the one an observer raised inside it');
  assert.deepEqual(calls.map((c) => `${c.event}/${c.type}`), ['add/collection-item', 'modify/item']);
  assert.equal(calls[0].depth, 0, 'the commit raised the first one');
  assert.equal(calls[1].depth, 1, 'and an observer raised the second, inside the first');
  assert.equal(calls[1].raisedInside, 'add/collection-item', 'named by the notice it fired inside');
  assert.match(calls[1].origin, /anObserversOwnWrite/, 'and the frame that raised it is recorded');
  probe.stop();
});

test('CONTROL: a notice the commit raises is not reported as nested', async () => {
  // Every notice of a commit is raised by commit() in a loop, so a depth that counted loop
  // iterations rather than nesting would mark all but the first as nested and invent a finding.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { observerMs: 3 });
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  await Notifier.trigger('add', 'collection-item', [1]);
  await Notifier.trigger('modify', 'item', [2]);
  await Notifier.trigger('remove', 'item-tag', [3]);
  const { calls } = probe.read();
  assert.deepEqual(calls.map((c) => c.depth), [0, 0, 0], 'three notices in sequence, none inside another');
  assert.deepEqual(calls.map((c) => c.raisedInside), [null, null, null]);
  probe.stop();
});

test('a delivery row carries the nested notices its commit raised', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock, { perQueueMergeMs: 0, observerMs: 0 });
  let raised = false;
  Notifier.trigger = async function anObserversOwnWrite(event, type, ids) {
    clock.advance(10);
    // Guarded: an unguarded re-entry recursed until the process aborted.
    if (!raised && event === 'modify') {
      raised = true;
      await this.trigger('modify', 'item', [1]);
    }
  };
  Notifier.commit = async function (queues) { await this.trigger('modify', 'item', queues.map((_, i) => i + 1)); };
  const triggers = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  const runtime = {
    deliverNotices: async (queues) => {
      const started = clock.now();
      await Notifier.commit(queues);
      return { mergedMs: clock.now() - started, commits: 1 };
    }
  };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock), triggers });
  await runtime.deliverNotices([{}, {}], 'final');
  const [row] = collected.rows;
  assert.equal(row.triggers, 2, 'the commit raised one and an observer raised another');
  assert.equal(row.nested.length, 1, 'and the nested one is called out rather than summed away');
  assert.equal(row.nested[0].raisedInside, 'modify/item');
  assert.equal(row.nested[0].ids, 1);
  triggers.stop();
});

test('CONTROL: a delivery with no trigger instrument reports its nested notices unknown', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const runtime = { deliverNotices: async () => ({ mergedMs: 5, commits: 1 }) };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock) });
  await runtime.deliverNotices([{}], 'final');
  assert.equal(collected.rows[0].nested, null, 'not an empty list, which would read as "none raised"');
});

test('a nested notice is not counted twice in the dispatch total', async () => {
  // Found by a real run reporting a NEGATIVE merge: commit 809 ms, observers 812 ms. A nested
  // trigger's time is already inside the trigger it fired within, so summing every trigger counts
  // it twice, and `mergeMs = commit - observers` then goes below zero. The dispatch total is the
  // time the thread spent in the OUTERMOST triggers; nested ones keep their own figure for
  // attribution but must not be added to it.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock);
  let raised = false;
  Notifier.trigger = async function anObserversOwnWrite(event, type, ids) {
    clock.advance(100);
    if (!raised && event === 'modify') {
      raised = true;
      await this.trigger('modify', 'item', [1]);   // 100 ms, inside the 200 ms outer call
    }
  };
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  await Notifier.trigger('modify', 'item', [1, 2, 3]);
  const reading = probe.read();
  assert.equal(reading.calls.length, 2);
  assert.deepEqual(reading.calls.map((c) => c.ms), [200, 100], 'each call keeps its own measured time');
  assert.equal(reading.ms, 200, 'but the total is the outermost trigger alone, not 300');
  assert.equal(probe.stop().triggerMs, 200);
  probe.stop();
});

test('CONTROL: sibling notices are both counted, since neither is inside the other', async () => {
  // The fix must not undercount: a commit dispatches one trigger per type and event in sequence,
  // and those are siblings. Counting only the first would halve every real dispatch figure.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, Notifier } = mergeCostHost(clock);
  Notifier.trigger = async function hostDispatch() { clock.advance(50); };
  const probe = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  await Notifier.trigger('add', 'collection-item', [1]);
  await Notifier.trigger('modify', 'item', [2]);
  assert.equal(probe.read().ms, 100, 'two sequential notices of 50 ms are 100 ms of dispatch');
  probe.stop();
});

// --- which observer holds the dispatch ---------------------------------------------------------
//
// The apply's commit measured 98.2% observer dispatch with `modify`/`item` 63.5% of it, and the
// nested-notice lead was closed, leaving one question: which of the observers registered for
// that type holds the 3,301 ms. `Notifier`'s `_observers` is closure-private (notifier.js:31), so
// a plugin cannot enumerate them; the reachable ones are wrapped by name and the rest reported as
// a residual, which is the difference between the dispatch total and the sum of the named ones.

// Five objects, confirmed against Zotero 10.0.6: ZoteroPane.itemsView (collectionViewItemTree.jsx
// :660, :1213), .collectionsView, .tagSelector (zoteroPane.js:1652), .itemPane (the
// #zotero-item-pane element, elements/itemPane.js:180) and Zotero.Retractions (retractions.js:376).
function observerHost({ withTagSelector = true, prototypeNotify = false } = {}) {
  const seen = [];
  const make = (name) => ({ notify: async (event, type, ids) => { seen.push(`${name}:${event}/${type}`); } });
  const itemsView = prototypeNotify
    // A class instance, so `notify` is on the prototype and not an own property. Restoring such a
    // method by assignment leaves an own copy behind for the life of the window.
    ? new (class { async notify(event, type) { seen.push(`items list:${event}/${type}`); } })()
    : make('items list');
  const ZoteroPane = { itemsView, collectionsView: make('collections tree'), itemPane: make('item pane') };
  if (withTagSelector) ZoteroPane.tagSelector = make('tag selector');
  const Zotero = { getMainWindow: () => ({ ZoteroPane }), Retractions: make('retraction checker') };
  return { Zotero, ZoteroPane, itemsView, seen };
}

test('the observer instrument times each one it can reach, and names the ones it cannot', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, ZoteroPane } = observerHost({ withTagSelector: false });
  const probe = instrumentNoticeObservers({ Zotero }, { now: clock.now.bind(clock) });
  assert.deepEqual(probe.missing, ['tag selector'], 'a window without one says so rather than reporting 0 ms');
  await ZoteroPane.itemsView.notify('modify', 'item', [1, 2]);
  clock.advance(0);
  await Zotero.Retractions.notify('modify', 'item', [1, 2]);
  const reading = probe.read();
  assert.equal(reading.byName['items list'].calls, 1);
  assert.equal(reading.byName['retraction checker'].calls, 1);
  assert.equal(reading.byName['collections tree'].calls, 0, 'reached but never notified, which is a measurement');
  assert.equal(reading.byName['tag selector'], undefined, 'not reached, so not reported as a zero');
  probe.stop();
});

test('CONTROL: an observer whose notify is on its prototype is restored by deletion, not by assignment', async () => {
  // Assigning the original back would leave an own property shadowing the prototype for the life of
  // the window -- the instrument's own residue, invisible and permanent.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, itemsView } = observerHost({ prototypeNotify: true });
  assert.equal(Object.prototype.hasOwnProperty.call(itemsView, 'notify'), false, 'it starts on the prototype');
  const probe = instrumentNoticeObservers({ Zotero }, { now: clock.now.bind(clock) });
  assert.equal(Object.prototype.hasOwnProperty.call(itemsView, 'notify'), true, 'wrapped as an own property');
  probe.stop();
  assert.equal(Object.prototype.hasOwnProperty.call(itemsView, 'notify'), false, 'and the own property is gone again');
  assert.equal(typeof itemsView.notify, 'function', 'with the prototype method working');
});

test('a delivery row says what each observer cost and leaves the rest as a residual', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, ZoteroPane } = observerHost();
  const Notifier = {
    Queue: function Queue() { this._queue = {}; this.size = 0; },
    queue() {},
    // The dispatch: two observers we can reach, and 40 ms in ones we cannot.
    trigger: async function (event, type, ids) {
      const started = clock.now();
      clock.advance(40);                                   // the unreachable observers
      await ZoteroPane.itemsView.notify(event, type, ids); // 30 ms
      await Zotero.Retractions.notify(event, type, ids);   // 10 ms
      return started;
    },
    commit: async function (queues) { await this.trigger('modify', 'item', queues.map((_, i) => i + 1)); }
  };
  Zotero.Notifier = Notifier;
  ZoteroPane.itemsView.notify = async () => { clock.advance(30); };
  Zotero.Retractions.notify = async () => { clock.advance(10); };
  const triggers = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  const byObserver = instrumentNoticeObservers({ Zotero }, { now: clock.now.bind(clock) });
  const runtime = {
    deliverNotices: async (queues) => {
      const started = clock.now();
      await Notifier.commit(queues);
      return { mergedMs: clock.now() - started, commits: 1 };
    }
  };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock), triggers, observers: byObserver });
  await runtime.deliverNotices([{}, {}], 'final');
  const [row] = collected.rows;
  assert.equal(row.triggerMs, 80, 'the dispatch');
  assert.deepEqual(row.byObserver.filter((o) => o.ms > 0).map((o) => [o.name, o.ms]),
    [['items list', 30], ['retraction checker', 10]], 'dearest first, each named');
  assert.equal(row.observerResidualMs, 40, 'and what the ones it cannot reach cost, by subtraction');
  triggers.stop();
  byObserver.stop();
});

test('CONTROL: a delivery with no observer instrument reports them unknown, not free', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const runtime = { deliverNotices: async () => ({ mergedMs: 9, commits: 1 }) };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock) });
  await runtime.deliverNotices([{}], 'final');
  assert.equal(collected.rows[0].byObserver, null);
  assert.equal(collected.rows[0].observerResidualMs, null, 'a residual with nothing named is not a measurement');
});

test('the observer instrument records a call per notify, with the notice it was handling', async () => {
  // An inference: removing 1,267 ms of dispatch moved the worst freeze by 46 ms, so the
  // freeze is ONE contiguous block, and the items list's 1,514 ms total is 87% of that gap. Which
  // of its calls that total is spread over was not measured, and a per-observer counter cannot say.
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, ZoteroPane } = observerHost();
  ZoteroPane.itemsView.notify = async (event, type, ids) => { clock.advance(ids.length * 10); };
  const probe = instrumentNoticeObservers({ Zotero }, { now: clock.now.bind(clock) });
  await ZoteroPane.itemsView.notify('add', 'collection-item', [1, 2]);
  await ZoteroPane.itemsView.notify('modify', 'item', [1, 2, 3, 4, 5]);
  const { calls } = probe.read();
  assert.deepEqual(calls, [
    { name: 'items list', event: 'add', type: 'collection-item', ids: 2, ms: 20 },
    { name: 'items list', event: 'modify', type: 'item', ids: 5, ms: 50 }
  ], 'in the order they were called, each with what it was handling');
  probe.stop();
});

test('a delivery names its longest single observer call, which is what a freeze is', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const { Zotero, ZoteroPane } = observerHost();
  // One long call and two short ones, summing to less than the long one's share would suggest.
  ZoteroPane.itemsView.notify = async (event) => { clock.advance(event === 'modify' ? 900 : 40); };
  ZoteroPane.tagSelector.notify = async () => { clock.advance(300); };
  const Notifier = {
    Queue: function Queue() { this._queue = {}; this.size = 0; },
    queue() {},
    trigger: async function (event, type, ids) {
      await ZoteroPane.itemsView.notify(event, type, ids);
      await ZoteroPane.tagSelector.notify(event, type, ids);
    },
    commit: async function () {
      await this.trigger('add', 'collection-item', [1]);
      await this.trigger('modify', 'item', [1, 2]);
    }
  };
  Zotero.Notifier = Notifier;
  const triggers = instrumentNoticeTriggers({ Zotero }, { now: clock.now.bind(clock) });
  const observers = instrumentNoticeObservers({ Zotero }, { now: clock.now.bind(clock) });
  const runtime = {
    deliverNotices: async (queues) => {
      const started = clock.now();
      await Notifier.commit(queues);
      return { mergedMs: clock.now() - started, commits: 1 };
    }
  };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock), triggers, observers });
  await runtime.deliverNotices([{}], 'final');
  const [row] = collected.rows;
  // Dearest first: the one block a person would have felt is the first row, not a sum.
  assert.deepEqual(row.observerCalls.slice(0, 2).map((c) => [c.name, c.event, c.ms]),
    [['items list', 'modify', 900], ['tag selector', 'add', 300]]);
  assert.equal(row.longestObserverCallMs, 900, 'the longest single call, stated rather than derived');
  // The tag selector's TOTAL (600) exceeds the items list's shortest call, but no single call of
  // its own comes near 900: biggest total and longest block are different quantities.
  const totals = row.byObserver.reduce((m, o) => ({ ...m, [o.name]: o.ms }), {});
  assert.equal(totals['tag selector'], 600);
  assert.equal(totals['items list'], 940);
  triggers.stop();
  observers.stop();
});

test('CONTROL: a delivery with no observer instrument reports no longest call, rather than zero', async () => {
  const clock = { ms: 0, now() { return this.ms; }, advance(by) { this.ms += by; } };
  const runtime = { deliverNotices: async () => ({ mergedMs: 3, commits: 1 }) };
  const collected = instrumentNoticeDeliveries(runtime, { now: clock.now.bind(clock) });
  await runtime.deliverNotices([{}], 'final');
  assert.equal(collected.rows[0].observerCalls, null);
  assert.equal(collected.rows[0].longestObserverCallMs, null, 'a zero here would read as "nothing blocked"');
});

// The settle's stopping rule, and the incident that refuted the old one.
//
// Measured 2026-11-19 on the 389,539-item library: `waitForQuietThread` requires three consecutive
// 1 s windows with no tick more than STALL_MS (50 ms) late, and it got them. Its OWN window
// summaries then contained the counterexample -- maxMs of 502, 587, 616, 21, 91, 17, 0.5, 0.3 ms,
// so window 4 was clean and window 5 was not -- and the sampler control, 8 s later, saw 63.5 ms and
// refused a 23-minute run. A clean window does not predict the next one when the host's remaining
// startup work arrives in decaying bursts, so three of them is not a stopping rule.
//
// The control is the actual criterion, so it is what terminates the settle. These use injected
// quiet-wait and control functions: the loop's logic is the thing under test, and a real-clock
// version of it would be timing Zotero's startup rather than this decision.
test('the settle retries until the control itself passes, not until three windows look clean', async () => {
  let controls = 0;
  const settled = await settleUntilControlPasses(realClock(), {
    maxWaitMs: 4000,
    waitForQuiet: async () => ({ quiet: true, waitedMs: 1, windows: 3, consecutiveQuietWindows: 3, windowSummaries: [] }),
    runControl: async () => {
      controls += 1;
      return { available: true, passed: controls >= 3, idle: { maxMs: controls >= 3 ? 0.4 : 63.5 }, busy: { maxMs: 500 } };
    }
  });
  assert.equal(controls, 3, 'it keeps settling while the control says the thread is not clean');
  assert.equal(settled.control.passed, true);
  assert.equal(settled.attempts.length, 3, 'every attempt is recorded, so a run cannot hide how long it took to settle');
});

test('CONTROL: a thread that never settles is given up on, and assessRun still refuses the run', async () => {
  const settled = await settleUntilControlPasses(realClock(), {
    maxWaitMs: 30,
    waitForQuiet: async () => ({ quiet: false, waitedMs: 30, windows: 1, consecutiveQuietWindows: 0, windowSummaries: [] }),
    runControl: async () => ({ available: true, passed: false, idle: { maxMs: 500 }, busy: { maxMs: 500 } })
  });
  assert.equal(settled.control.passed, false, 'the budget expiring does not turn a dirty thread into a clean one');
  const verdict = assessRun({ ...VALID(), quietThread: settled.quietThread, control: settled.control });
  assert.equal(verdict.ok, false, 'the detector is preserved: waiting longer never becomes accepting');
  assert.match(verdict.failures.join(' '), /sampler control before the work failed/);
});

test('each settle attempt notes both phases, so a retry is visible in the progress file', async () => {
  // The progress file's stamps are what tied this leg's 63.5 ms to the host's startup rather than
  // to another session's load, by showing the control ran 8.1 s after the quiet wait. One note for
  // the whole settle would have deleted that instrument.
  const notes = [];
  let controls = 0;
  await settleUntilControlPasses(realClock(), {
    maxWaitMs: 4000,
    note: (what) => notes.push(what),
    waitForQuiet: async () => ({ quiet: true, waitedMs: 1, windows: 1, consecutiveQuietWindows: 1, windowSummaries: [] }),
    runControl: async () => { controls += 1; return { available: true, passed: controls >= 2, idle: { maxMs: 1 }, busy: { maxMs: 500 } }; }
  });
  assert.deepEqual(notes, [
    'wait for a quiet main thread', 'sampler control',
    'wait for a quiet main thread', 'sampler control'
  ], 'two attempts appear as two pairs, in order');
});

test('an absent sampler is not retried, because waiting cannot make an instrument appear', async () => {
  let controls = 0;
  const settled = await settleUntilControlPasses(realClock(), {
    maxWaitMs: 4000,
    waitForQuiet: async () => ({ quiet: true, waitedMs: 1, windows: 1, consecutiveQuietWindows: 1, windowSummaries: [] }),
    runControl: async () => { controls += 1; return { available: false, passed: false, reason: 'this host has no sampler' }; }
  });
  assert.equal(controls, 1, 'retrying an unavailable instrument is a busy-wait dressed as a settle');
  assert.equal(settled.control.available, false);
});
