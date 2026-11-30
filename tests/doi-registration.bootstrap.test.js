const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// The menu command runs the real planner against a faked doi.org, through the same preview the
// other commands use. Nothing is ever applied: every row is report-only.

const handles = (answers) => async (url) => {
  const doi = decodeURIComponent(url.slice('https://doi.org/api/handles/'.length));
  const registered = answers.includes(doi);
  return { ok: registered, status: registered ? 200 : 404, json: async () => ({ responseCode: registered ? 1 : 100, handle: doi }) };
};

const item = (key, DOI, title) => ({ key, libraryID: 1, itemTypeID: 2, getField: (field) => ({ DOI, title }[field] || ''), getDisplayTitle: () => title });

async function startedContext(fetchImpl) {
  const context = makeBootstrapContext({ chromeRegistration: true });
  context.fetch = fetchImpl;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return context;
}

test('Check DOI Registration previews a report for a DOI registered nowhere, and applies nothing', async () => {
  const context = await startedContext(handles(['10.1038/nmeth.4324']));
  const items = [item('GOODDOI1', '10.1038/nmeth.4324', 'Sleuth'), item('CUTDOI01', '10.1038/nmeth', 'Cut')];
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  let previewed = null;
  context.PaperReconciler.openRepairPlanDialog = async (plan) => { previewed = plan; return { selected: [], dismissed: [] }; };
  context.PaperReconciler.applyRepairPlan = async () => { throw new Error('a report-only check must not apply'); };

  await context.PaperReconciler.onCheckDoiRegistration();

  assert.ok(previewed, 'the preview opened');
  assert.deepEqual(Array.from(previewed.issues, (issue) => issue.title), ['DOI is registered nowhere']);
  assert.deepEqual(Array.from(previewed.actions[0].itemRefs, (ref) => ref.key), ['CUTDOI01']);
  const lookups = context.menuCalls.find((call) => call[0] === 'dialog' && call[1].name === 'paper-reconciler-run-progress');
  assert.equal(lookups[1].io.view.title, 'Checking DOI registration');
  assert.equal(lookups[1].io.view.summary, '2 of 2 checked · 1 registered nowhere · 0 could not be checked');
});

test('Check DOI Registration says so when every DOI is registered, with no preview', async () => {
  const context = await startedContext(handles(['10.1038/nmeth.4324']));
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item('GOODDOI1', '10.1038/nmeth.4324', 'Sleuth')] });
  context.PaperReconciler.selectRepairActions = async () => { throw new Error('no preview when nothing is reported'); };

  await context.PaperReconciler.onCheckDoiRegistration();

  const lookups = context.menuCalls.find((call) => call[0] === 'dialog' && call[1].name === 'paper-reconciler-run-progress');
  assert.equal(lookups[1].io.view.message, 'No unregistered DOIs found.');
});
