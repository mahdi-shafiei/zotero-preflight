const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A health scan through bootstrap opens the progress window and drives its phases from
// the scan's own yields: loading the records (hydration yields once per batch), then each phase
// createHealthScan names when it yields. Stop pressed in the window ends the scan at its next
// yield: no preview opens and nothing is written. The scan itself is stubbed to yield as the real
// one does (core/health.js: maybeYield and runStepsYielding name their phase).
const plain = (value) => JSON.parse(JSON.stringify(value));

async function scanHost({ stopDuring = null } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.alert = () => {};
  const reconciler = context.PaperReconciler;
  const window = () => context.menuCalls.find((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url))?.[1];
  const seen = { previewOpened: false, closedBeforePreview: null, applied: false, phases: [] };
  const record = () => seen.phases.push(plain(window().io.view.groups.map(({ id, state }) => `${id}:${state}`)));

  reconciler.hydrateHealthItems = async (items, options) => {
    await options.onYield();
    record();
    return { snapshots: items.map((item) => ({ key: item.key })), itemByRef: new Map() };
  };
  reconciler.PaperReconcilerCore.createHealthScan = async ({ options }) => {
    for (const phase of ['metadata', 'duplicate-buckets', 'duplicate-scoring', 'duplicates', 'attachments', 'tags', 'citation-keys', 'organization']) {
      if (phase === stopDuring) window().io.stopRequested = true;
      await options.onYield(1, phase);
      record();
    }
    return {
      id: 'scan',
      scope: { kind: 'library', libraryID: 1, itemCount: 3 },
      summary: { issueCount: 1, actionCount: 1, byCategory: { metadata: 1 } },
      issues: [],
      actions: [{ id: 'a1', category: 'metadata', risk: 'safe', label: 'Normalize DOI', itemRefs: [], changes: [{ kind: 'reportOnly' }] }]
    };
  };
  reconciler.selectRepairActions = async () => {
    seen.previewOpened = true;
    seen.closedBeforePreview = window().io.closeRequested === true;
    return { selected: [], dismissed: [] };
  };
  reconciler.applyRepairPlan = async () => { seen.applied = true; return { applied: 0, skipped: 0, failed: 0, results: [] }; };

  const items = ['A', 'B', 'C'].map((key) => ({ key, libraryID: 1 }));
  const result = await reconciler.runHealthScanForItems(items, { kind: 'library', libraryID: 1, itemCount: 3 });
  return { result, seen, io: window()?.io };
}

test('a scan opens the progress window and moves through its phases, the duplicate check as one', async () => {
  const { seen, io } = await scanHost();

  assert.ok(io, 'the progress window was opened');
  assert.deepEqual(plain(io.view.groups.map(({ label, indeterminate }) => [label, indeterminate])), [
    ['Loading records', false],
    ['Checking metadata', false],
    ['Checking for duplicates', true],
    ['Checking attachments', false],
    ['Checking tags', false],
    ['Checking citation keys', false],
    ['Checking collections', false]
  ]);
  assert.deepEqual(seen.phases[0], ['load:active', 'metadata:waiting', 'duplicates:waiting', 'attachments:waiting', 'tags:waiting', 'citation-keys:waiting', 'organization:waiting']);
  assert.deepEqual(seen.phases[3], ['load:done', 'metadata:done', 'duplicates:active', 'attachments:waiting', 'tags:waiting', 'citation-keys:waiting', 'organization:waiting'],
    'the duplicate sub-phases all drive the one indeterminate bar');
  assert.equal(io.view.etaMs, null, 'a scan shows no time left');
  assert.equal(seen.previewOpened, true);
  assert.equal(seen.closedBeforePreview, true, 'the window hands over to the preview');
});

test('Stop pressed during a scan ends it at the next phase: no preview, nothing applied, and it says so', async () => {
  const { result, seen, io } = await scanHost({ stopDuring: 'tags' });

  assert.equal(result, null);
  assert.equal(seen.previewOpened, false);
  assert.equal(seen.applied, false);
  assert.equal(io.view.finished, true);
  assert.match(io.view.message, /^Stopped\. The scan ended before it finished; nothing was written\.$/);
  assert.equal(seen.phases.length, 1 + 5, 'loading and the five phases before tags; tags itself never completed');
});
