const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// OpenAlex's lookups in the progress window: a failed lookup is listed with its message,
// and Stop is the lookups' cancel -- the remaining items are not looked up, and no preview opens,
// as Cancel did before. The lookups are stubbed to report as openalex-update.js does.
test('a failed lookup is listed with its message, and Stop cancels the rest with no preview', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const alerts = [];
  context.Zotero.alert = (_window, title, message) => alerts.push(message);
  const items = ['A', 'B', 'C'].map((key) => ({ key, libraryID: 1, itemTypeID: 2, getDisplayTitle: () => `Paper ${key}` }));
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  const window = () => context.menuCalls.find((call) => call[0] === 'dialog' && /run-progress\.xhtml$/.test(call[1].url))?.[1];
  let previewOpened = false;
  let cancelledSeen = null;
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async (_items, runtime) => {
    runtime.reportProgress({ item: items[0], status: 'checking', message: 'Looking up OpenAlex metadata' });
    runtime.reportProgress({ item: items[0], status: 'failed', message: 'api.openalex.org unavailable: HTTP 429, rate limited, not retried' });
    window().io.stopRequested = true;
    cancelledSeen = runtime.isCancelled();
    runtime.reportProgress({ item: items[1], status: 'cancelled', message: 'Cancelled' });
    runtime.reportProgress({ item: items[2], status: 'cancelled', message: 'Cancelled' });
    return { id: 'openalex', scope: { kind: 'selection', libraryID: 1, itemCount: 3 }, summary: { issueCount: 0, actionCount: 0, byCategory: {} }, issues: [], actions: [] };
  };
  context.PaperReconciler.selectRepairActions = async () => { previewOpened = true; return { selected: [], dismissed: [] }; };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  const { view } = window().io;
  assert.equal(cancelledSeen, true, 'the lookups see Stop as their cancel');
  assert.equal(previewOpened, false);
  assert.deepEqual(JSON.parse(JSON.stringify(view.failures)), [
    { title: 'Paper A', reason: 'api.openalex.org unavailable: HTTP 429, rate limited, not retried' }
  ]);
  assert.equal(view.summary, '1 of 3 checked · 0 with updates · 0 unchanged · 1 failed', 'cancelled lookups are not counted as checked');
  assert.equal(view.message, 'OpenAlex metadata lookup cancelled.');
  assert.deepEqual(alerts, [], 'the window says the lookups were cancelled; no alert repeats it');
});
