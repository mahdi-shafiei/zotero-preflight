const test = require('node:test');
const assert = require('node:assert/strict');

const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// Paths in bootstrap.js that no other test reached. The preview fallbacks are the product rule's
// last line: whatever the dialog cannot do, the prompt must not apply more than the user named.
//
// bootstrap runs in a vm, so what it returns is built from that context's Array and Object, and a
// strict deep comparison with a value built here fails on the prototypes alone. Compared by shape.
const plain = (value) => JSON.parse(JSON.stringify(value));

async function started(options) {
  const context = makeBootstrapContext(options);
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return context;
}

const ref = (key) => ({ key, libraryID: 1 });
const action = (id, key) => ({
  id, category: 'metadata', risk: 'safe', label: `Label ${id}`, itemRefs: [ref(key)],
  changes: [{ kind: 'setFields', itemRef: ref(key), fields: { title: `T ${id}` } }]
});
const plan = (count = 3, extra = {}) => ({
  id: 'p', scope: { kind: 'selection', libraryID: 1, itemCount: count }, issues: [],
  actions: Array.from({ length: count }, (_, index) => action(`a${index + 1}`, `K${index + 1}`)), ...extra
});

function answering(context, answer, accepted = true) {
  context.Services.prompt = {
    prompt: (_parent, _title, _text, input) => {
      input.value = answer;
      return accepted;
    }
  };
}

test('the prompt fallback applies exactly the numbers named, once each, and nothing out of range', async () => {
  const context = await started();
  answering(context, ' 2, 2, 9, x, 0 ');
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan())), ['a2']);
});

test('the prompt fallback applies every listed action for "all" or "*", and none for a blank or a cancel', async () => {
  const context = await started();
  for (const answer of ['all', 'ALL', '*']) {
    answering(context, answer);
    assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan())), ['a1', 'a2', 'a3'], answer);
  }
  answering(context, '   ');
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan())), []);
  answering(context, 'all', false);
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan())), []);
});

test('without a text prompt, a confirmation applies the listed actions only when accepted', async () => {
  const context = await started();
  context.Services.prompt = { confirm: () => true };
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan(2))), ['a1', 'a2']);
  context.Services.prompt = { confirm: () => false };
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan(2))), []);
});

test('CONTROL: an empty plan asks nothing and applies nothing', async () => {
  const context = await started();
  context.Services.prompt = { prompt: () => assert.fail('asked'), confirm: () => assert.fail('asked') };
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(plan(0))), []);
  assert.deepEqual(plain(context.PaperReconciler.confirmRepairPlanPreview(null)), []);
});

test('the text preview names what it left out and a truncated scan, and counts from the summary', async () => {
  const context = await started();
  const many = plan(55, { summary: { issueCount: 4, actionCount: 55, truncated: true } });
  const text = context.PaperReconciler.previewRepairPlan(many);
  assert.ok(text.startsWith('Paper Reconciler repair preview\nIssues: 4; Actions: 55\n\n'), text.slice(0, 80));
  assert.ok(text.includes('5 more actions not shown.'));
  assert.ok(text.includes('Scan results were truncated.'));

  const bare = context.PaperReconciler.previewRepairPlan(plan(1));
  assert.ok(bare.includes('Issues: 0; Actions: 0'));
  assert.ok(!bare.includes('more actions not shown'));
  assert.equal(context.PaperReconciler.previewRepairPlan(plan(0)), 'No repair actions found.');
});

test('a dialog that fails falls back to the prompt; a cancelled one does not', async () => {
  const context = await started();
  let asked = 0;
  context.Services.prompt = { confirm: () => { asked += 1; return true; } };

  context.PaperReconciler.openRepairPlanDialog = async () => { throw new Error('no window'); };
  assert.deepEqual(plain(await context.PaperReconciler.selectRepairActions(plan(1))), { selected: ['a1'], dismissed: [], restored: [] });
  assert.equal(asked, 1);

  context.PaperReconciler.openRepairPlanDialog = async () => ({ cancelled: true, selected: [] });
  assert.deepEqual(plain(await context.PaperReconciler.selectRepairActions(plan(1))), { selected: [], dismissed: [], restored: [] });
  assert.equal(asked, 1, 'a cancel must not be followed by a second preview');
});

test('a dialog answer without dismissals or restores reads as none of either', async () => {
  const context = await started();
  context.PaperReconciler.openRepairPlanDialog = async () => ({ selected: ['a1'] });
  assert.deepEqual(plain(await context.PaperReconciler.selectRepairActions(plan(1))), { selected: ['a1'], dismissed: [], restored: [] });
});

test('CONTROL: with nothing live and nothing to restore, no preview opens', async () => {
  const context = await started();
  context.PaperReconciler.openRepairPlanDialog = async () => assert.fail('opened');
  context.Services.prompt = { confirm: () => assert.fail('asked') };
  assert.deepEqual(plain(await context.PaperReconciler.selectRepairActions(plan(0)), { actions: [] }), { selected: [], dismissed: [], restored: [] });
});

test('a command needing a selection says so when there is none, and does nothing without a pane', async () => {
  const context = await started();
  const alerts = [];
  context.Zotero.alert = (_parent, _title, text) => alerts.push(text);

  context.Zotero.getActiveZoteroPane = () => null;
  await context.PaperReconciler.onReconcileSelectedItems();
  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();
  assert.deepEqual(alerts, []);

  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [] });
  await context.PaperReconciler.onReconcileSelectedItems();
  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();
  await context.PaperReconciler.onScanSelectedItems();
  assert.deepEqual(alerts, Array(3).fill('Select at least one item first.'));
});

test('the item-type schema answers no fields for an unknown type, and nothing when the host throws', async () => {
  const context = await started();
  context.Zotero.ItemTypes = { getID: (type) => ({ preprint: 1, journalArticle: 2 })[type] || null };
  context.Zotero.ItemFields = {
    getName: (id) => ({ 10: 'title', 11: 'publicationTitle', 12: 'repository' })[id] || null,
    getItemTypeFields: (typeID) => (typeID === 1 ? [10, 12] : [10, 11]),
    getBaseIDFromTypeAndField: () => null,
    getFieldIDFromTypeAndBase: () => null
  };
  const schema = context.PaperReconciler.itemTypeSchema();
  assert.ok(schema, 'control: a usable host gives a schema');
  assert.deepEqual(plain(schema.itemTypeFields('nosuchtype')), []);

  context.Zotero.ItemFields = { ...context.Zotero.ItemFields, getItemTypeFields: () => { throw new Error('schema not loaded'); } };
  assert.equal(context.PaperReconciler.itemTypeSchema(), null);
});

test('chrome registration happens once, and a failing registration reports false', async () => {
  const context = await started({ chromeRegistration: true });
  const registered = context.chromeCalls.filter((call) => call[0] === 'registerChrome').length;
  assert.equal(context.PaperReconciler.registerChromeResources(), true);
  assert.equal(context.chromeCalls.filter((call) => call[0] === 'registerChrome').length, registered);

  context.PaperReconciler.unregisterChromeResources();
  context.Components.classes['@mozilla.org/addons/addon-manager-startup;1'].getService = () => ({ registerChrome: () => { throw new Error('refused'); } });
  assert.equal(context.PaperReconciler.registerChromeResources(), false);
});

test('an attachment without a key is left out of the item snapshot', async () => {
  const context = await started();
  const attachments = { 7: { id: 7, libraryID: 1 } };
  context.Zotero.Items = { get: (id) => attachments[id] };
  const item = { key: 'P', id: 1, libraryID: 1, getField: () => '', getAttachments: () => [7], isAttachment: () => false };
  const snapshot = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, new Map());
  assert.deepEqual(plain(snapshot.attachments), []);
});
