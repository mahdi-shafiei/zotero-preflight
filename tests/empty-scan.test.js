const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// A health scan that found nothing said nothing. selectRepairActions returns an empty answer for an
// empty plan without opening anything, runHealthScanForSnapshots then returned null, and the user
// saw no window, no alert and no change -- indistinguishable from a command that never ran. The
// OpenAlex and duplicate commands already say "No ... found" in the same case; the scans did not.

async function startedPlugin() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const alerts = [];
  context.Zotero.alert = (_window, title, message) => alerts.push([title, message]);
  return { context, alerts };
}

const scope = { kind: 'selection', libraryID: 1, itemCount: 3 };

test('a scan that finds nothing says so, and opens no preview', async () => {
  const { context, alerts } = await startedPlugin();
  let previews = 0;
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => ({
    id: 'empty', scope, summary: { issueCount: 0, actionCount: 0, byCategory: {} }, issues: [], actions: []
  });
  context.PaperReconciler.selectRepairActions = async () => {
    previews += 1;
    return { selected: [], dismissed: [], restored: [] };
  };

  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope });

  assert.equal(previews, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /No repair actions found/);
  assert.match(alerts[0][1], /3 scanned items/, 'the message says how much was scanned');
});

test('CONTROL: a scan that finds something opens the preview and shows no empty-scan message', async () => {
  const { context, alerts } = await startedPlugin();
  let previews = 0;
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async () => ({
    id: 'one',
    scope,
    summary: { issueCount: 1, actionCount: 1, byCategory: {} },
    issues: [],
    actions: [{ id: 'a1', category: 'metadata', risk: 'safe', label: 'x', itemRefs: [], changes: [] }]
  });
  context.PaperReconciler.selectRepairActions = async () => {
    previews += 1;
    return { selected: [], dismissed: [], restored: [] };
  };

  await context.PaperReconciler.runHealthScanForSnapshots({ snapshots: [], itemByRef: new Map(), scope });

  assert.equal(previews, 1);
  assert.equal(alerts.filter(([, message]) => /No repair actions found/.test(message)).length, 0);
});
