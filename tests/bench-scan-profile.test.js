const test = require('node:test');
const assert = require('node:assert/strict');

const { measureLibraryScan } = require('../plugin/modules/bench-driver');

// The scan profile splits what measureLibraryScan used to report as two numbers -- `hydrate` and
// `scan` -- into the parts that have to be measured before the scan is restructured:
// text reads and file checks against the rest of hydration (the serial stage), each rule phase,
// process memory, and the attachment mix. It does this by wrapping the plugin's own methods for
// the length of one run, so no product code knows it is being measured.

function clock() {
  let time = 0;
  return { now: () => time, advance: (ms) => { time += ms; } };
}

/**
 * A plugin whose hydration goes through its own per-attachment methods, as the real one does
 * (zoteroAttachmentToHealthSnapshot calls this.safeGetAttachmentText and
 * this.safeAttachmentFileExists), so wrapping those methods on the object is observable.
 */
function profiledPlugin({
  attachments = [
    { key: 'P0', contentType: 'application/pdf', text: 'abc', exists: true },
    { key: 'P1', contentType: 'application/pdf', text: 'defgh', exists: false },
    { key: 'H0', contentType: 'text/html', text: '', exists: undefined }
  ],
  // Each entry: [phase, ms the scan works before it reports that phase through onYield].
  yields = [['metadata', 5], ['metadata', 5], ['attachments', 10], ['tags', 4]],
  scanTailMs = 6,
  failScan = false
} = {}) {
  const c = clock();
  const spy = { text: 0, file: 0 };
  const plan = { summary: { byRule: [] }, actions: [] };
  const context = {
    readHealthOptions: () => ({ batchSize: 500, yieldEvery: 10, onYield: async () => {} }),
    collectCurrentLibraryItemIDs: async () => { c.advance(10); return [1]; },
    waitForLibraryItemData: async () => {},
    async safeGetAttachmentText(attachment) { spy.text += 1; c.advance(7); return attachment.text; },
    async safeAttachmentFileExists(attachment) { spy.file += 1; c.advance(2); return attachment.exists; },
    async hydrateHealthItemIDs(ids, options) {
      c.advance(20);
      const snaps = [];
      for (const a of attachments) {
        const text = await this.safeGetAttachmentText(a, options);
        const fileExists = await this.safeAttachmentFileExists(a);
        snaps.push({ key: a.key, contentType: a.contentType, fileExists, textSignals: { normalizedLength: text.length } });
      }
      return { snapshots: ids.map((id) => ({ id, attachments: snaps })), itemByRef: new Map() };
    },
    PaperReconcilerCore: {
      createHealthScan: async ({ options }) => {
        for (const [phase, ms] of yields) { c.advance(ms); await options.onYield(10, phase); }
        c.advance(scanTailMs);
        if (failScan) throw new Error('scan failed');
        return plan;
      }
    },
    partitionForPreview: async (scanned) => ({ plan: scanned, dismissed: null }),
    openPreviewThenCancel: async () => ({ ran: true, cancelled: true, loadedAfterMs: 0, selected: [] })
  };
  return { context, clock: c, spy };
}

test('hydration is split into text reads, file checks, and the rest', async () => {
  const { context, clock: c } = profiledPlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now });

  // 20 ms of data layer, then per attachment 7 ms of text and 2 ms of file check, three times.
  assert.equal(run.phasesMs.hydrate, 20 + 3 * (7 + 2));
  assert.equal(run.hydration.textReads, 3);
  assert.equal(run.hydration.textChars, 3 + 5 + 0);
  assert.equal(run.hydration.textMs, 21);
  assert.equal(run.hydration.fileChecks, 3);
  assert.equal(run.hydration.fileMs, 6);
  assert.equal(run.hydration.otherMs, 20, 'the serial stage: hydration with neither text nor file work');
  assert.equal(run.skippedText, false);
});

test('the plugin\'s own methods are restored after the run', async () => {
  const { context, clock: c } = profiledPlugin();
  const text = context.safeGetAttachmentText;
  const file = context.safeAttachmentFileExists;
  await measureLibraryScan(context, { libraryID: 1, now: c.now });
  assert.equal(context.safeGetAttachmentText, text);
  assert.equal(context.safeAttachmentFileExists, file);
});

test('the plugin\'s own methods are restored even when the run fails', async () => {
  const { context, clock: c } = profiledPlugin({ failScan: true });
  const text = context.safeGetAttachmentText;
  const file = context.safeAttachmentFileExists;
  await assert.rejects(measureLibraryScan(context, { libraryID: 1, now: c.now }), /scan failed/);
  assert.equal(context.safeGetAttachmentText, text);
  assert.equal(context.safeAttachmentFileExists, file);
});

test('a no-text run never reads text, and says so', async () => {
  const { context, clock: c, spy } = profiledPlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now, skipText: true });

  assert.equal(spy.text, 0, 'the real text read is never called');
  assert.equal(spy.file, 3, 'file checks still run: they are not text');
  assert.equal(run.skippedText, true);
  assert.equal(run.hydration.textSkipped, 3);
  assert.equal(run.hydration.textReads, 0);
  assert.equal(run.phasesMs.hydrate, 20 + 3 * 2);
});

test('rule phases are timed from the phase names the scan reports', async () => {
  const { context, clock: c } = profiledPlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now });

  // Scan starts at t0. Reports: metadata at t0+5 (and +10), attachments at t0+20, tags at t0+24,
  // scan ends at t0+30. A phase runs from its first report to the next phase's first report; the
  // first runs from the scan's start, the last to the scan's end.
  assert.deepEqual(run.rulePhasesSeen, ['metadata', 'attachments', 'tags']);
  assert.deepEqual({ ...run.rulePhasesMs }, { metadata: 20, attachments: 4, tags: 6 });
  assert.equal(run.rulePhasesMs.metadata + run.rulePhasesMs.attachments + run.rulePhasesMs.tags, run.phasesMs.scan);
});

test('a phase the scan never reported is absent, never zero', async () => {
  const { context, clock: c } = profiledPlugin({ yields: [['metadata', 5], ['tags', 4]] });
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now });

  assert.deepEqual(run.rulePhasesSeen, ['metadata', 'tags']);
  assert.equal('attachments' in run.rulePhasesMs, false, 'unseen is not measured, so it is not a number');
});

test('memory is read at the phase boundaries, and no reader gives null rather than zero', async () => {
  const { context, clock: c } = profiledPlugin();
  let resident = 100;
  const memory = () => { resident += 10; return { resident, residentPeak: resident + 1 }; };
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now, memory });

  assert.deepEqual(run.memory.map((m) => m.at), ['start', 'hydrated', 'scanned', 'done']);
  assert.deepEqual(run.memory.map((m) => m.resident), [110, 120, 130, 140]);

  const { context: other, clock: c2 } = profiledPlugin();
  const bare = await measureLibraryScan(other, { libraryID: 1, now: c2.now, memory: null });
  assert.equal(bare.memory, null);
});

test('attachments are counted by content type and by file state', async () => {
  const { context, clock: c } = profiledPlugin();
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now });

  assert.deepEqual({ ...run.attachments.byContentType }, { 'application/pdf': 2, 'text/html': 1 });
  assert.deepEqual({ ...run.attachments.fileExists }, { present: 1, missing: 1, unknown: 1 });
});

test('a plugin without the per-attachment methods leaves those figures unmeasured', async () => {
  const { context, clock: c } = profiledPlugin();
  delete context.safeGetAttachmentText;
  delete context.safeAttachmentFileExists;
  context.hydrateHealthItemIDs = async (ids) => { c.advance(20); return { snapshots: ids.map((id) => ({ id })), itemByRef: new Map() }; };
  const run = await measureLibraryScan(context, { libraryID: 1, now: c.now });

  assert.equal(run.hydration.textReads, null);
  assert.equal(run.hydration.fileChecks, null);
  assert.equal(run.hydration.otherMs, null, 'the split is unknown, so the remainder is too');
});
