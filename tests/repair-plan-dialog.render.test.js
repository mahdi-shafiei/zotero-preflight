const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// This runs the real script from the dialog's CDATA block against a fake document that records
// what it builds. It cannot tell you whether the result is legible -- that needs eyes on a XUL
// window, and the dialog was checked on screen -- but it pins what the preview must do: which rows
// carry a tick and which cannot, that a tick survives rows being re-rendered or never rendered,
// that the field values, records and findings reach the screen, and what each button answers.

function fakeDocument() {
  const byID = new Map();
  const make = (tag) => {
    const node = {
      tag,
      localName: tag,
      attributes: {},
      children: [],
      textContent: '',
      checked: false,
      hidden: false,
      value: '',
      listeners: {},
      setAttribute(name, value) { this.attributes[name] = `${value}`; },
      getAttribute(name) { return this.attributes[name]; },
      parent: null,
      closest(name) {
        for (let node = this; node; node = node.parent) if (node.localName === name) return node;
        return null;
      },
      appendChild(child) { this.children.push(child); child.parent = this; return child; },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; return child; },
      get firstChild() { return this.children[0] || null; },
      addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    };
    return node;
  };
  for (const id of ['summary', 'truncated', 'filter', 'category-filter', 'category-filter-items', 'risk-filter', 'actions', 'detail', 'selection', 'apply']) {
    byID.set(id, make(id));
  }
  return { byID, createXULElement: make, getElementById: (id) => byID.get(id) };
}

const flatten = (node) => [node, ...node.children.flatMap(flatten)];
const fire = (node, type, event = { target: node }) => (node.listeners[type] || []).forEach((handler) => handler(event));

// A mouse click on a XUL checkbox, in the order Gecko delivers it: the click event bubbles from the
// checkbox through every ancestor first, and only then does the checkbox toggle and fire `command`
// -- and only if it is still in the document. A fake that fires `command` directly cannot see a
// row handler that re-renders the tree and throws the checkbox away mid-click, which is exactly the
// defect this models (measured on Zotero 10.0.1: the tick never took). And the event's target is
// not the checkbox: Zotero 10's checkbox draws itself with light-DOM children, image.checkbox-check
// and hbox.checkbox-label-box (read off a live dialog), so a click lands on the inner image. A guard
// testing `event.target.localName === 'checkbox'` never matches; it has to ask `closest`.
function clickCheckbox(checkbox) {
  const glyph = { tag: 'image', localName: 'image', parent: checkbox, listeners: {} };
  glyph.closest = (name) => (name === 'image' ? glyph : checkbox.closest(name));
  const event = { target: glyph };
  for (let node = glyph; node; node = node.parent) fire(node, 'click', event);
  let connected = checkbox;
  while (connected.parent) connected = connected.parent;
  if (!['actions', 'detail'].includes(connected.tag)) return;
  checkbox.checked = !checkbox.checked;
  fire(checkbox, 'command');
}

function runDialog(plan, { selected, dismissed = null } = {}) {
  const document = fakeDocument();
  const model = createRepairPlanDialogModel(plan, { dismissed });
  const io = {
    plan,
    model,
    selectedActionIDs: selected ?? model.groups.flatMap((group) => group.actions).filter((view) => view.selectedByDefault).map((view) => view.id),
    dismissedActionIDs: [],
    restoredActionIDs: [],
    accepted: false
  };
  const source = fs
    .readFileSync(path.join(__dirname, '..', 'plugin', 'chrome', 'content', 'repair-plan-dialog.xhtml'), 'utf8')
    .match(/<!\[CDATA\[([\s\S]*?)\]\]>/)[1];
  // The shared tree helpers load first, as the dialog's <script src="dialog-tree.js"> does.
  const shared = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'chrome', 'content', 'dialog-tree.js'), 'utf8');
  const closes = [];
  const context = vm.createContext({ document, window: { arguments: [io], close: () => closes.push(true) } });
  vm.runInContext(`${shared}\n${source}\nPaperReconcilerRepairPlanDialog.init();`, context);
  const tree = () => flatten(document.getElementById('actions'));
  const detail = () => flatten(document.getElementById('detail'));
  return {
    io,
    closes,
    document,
    dialog: context.PaperReconcilerRepairPlanDialog,
    tree,
    detail,
    detailText: () => detail().filter((node) => node.tag === 'description').map((node) => node.textContent),
    ticks: () => tree().filter((node) => node.tag === 'checkbox' && node.getAttribute('data-action-id')),
    ruleRow: (label) => tree().find((node) => node.getAttribute('data-rule-key')?.endsWith(` / ${label}`)),
    sectionRow: (id) => tree().find((node) => node.getAttribute('data-section-id') === id),
    row: (id) => tree().find((node) => node.getAttribute('data-row-id') === id)
  };
}

const ref = (key) => ({ key, libraryID: 1 });

function plan() {
  return {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 3 },
    summary: {
      issueCount: 1,
      actionCount: 4,
      byRule: [{ rule: 'metadata / Report missing DOI', reportOnly: true, total: 14286, shown: 1 }]
    },
    records: new Map([
      ['1:AAAAAAAA', { title: 'Deep residual learning', year: '2016' }],
      ['1:BBBBBBBB', { title: 'Deep residual learning for image recognition', year: '2015' }],
      ['1:CCCCCCCC', { title: 'Learning representations', year: '1986' }]
    ]),
    issues: [{
      id: 'i-1',
      severity: 'warning',
      itemRefs: [ref('AAAAAAAA')],
      title: 'DOI can be recovered',
      detail: 'The item has no DOI, but one appears in its url.',
      evidence: { source: 'url' },
      actionIDs: ['fill-doi']
    }],
    actions: [
      {
        id: 'normalize-doi',
        category: 'metadata',
        risk: 'safe',
        label: 'Normalize DOI',
        itemRefs: [ref('CCCCCCCC')],
        changes: [{ kind: 'setFields', itemRef: ref('CCCCCCCC'), fields: { DOI: '10.1000/x' }, overwrite: true }]
      },
      {
        id: 'fill-doi',
        category: 'metadata',
        risk: 'review',
        label: 'Fill DOI from the item',
        itemRefs: [ref('AAAAAAAA')],
        changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1109/cvpr.2016.90' } }]
      },
      {
        id: 'missing-doi',
        category: 'metadata',
        risk: 'safe',
        label: 'Report missing DOI',
        itemRefs: [ref('CCCCCCCC')],
        changes: [{ kind: 'reportOnly', itemRef: ref('CCCCCCCC'), reason: 'missing DOI' }]
      },
      {
        id: 'merge-1',
        category: 'duplicates',
        risk: 'review',
        label: 'Merge duplicate records',
        itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')],
        changes: [{ kind: 'mergeDuplicateItems', survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: {} }]
      }
    ]
  };
}

// A plan with one safe rule of 450 rows, more than a page.
function largePlan() {
  const actions = Array.from({ length: 450 }, (_, index) => ({
    id: `n-${index}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Normalize DOI',
    itemRefs: [ref(`K${index}`)],
    changes: [{ kind: 'setFields', itemRef: ref(`K${index}`), fields: { DOI: `10.1000/${index}` }, overwrite: true }]
  }));
  return { id: 'large', scope: { kind: 'library', libraryID: 1 }, summary: { issueCount: 0, actionCount: 450 }, issues: [], actions };
}

test('the preview opens on the changes to review, its first rule, and that rule\'s first row', () => {
  const view = runDialog(plan());
  assert.ok(view.sectionRow('apply'), 'the changes section is there');
  assert.ok(view.row('normalize-doi'), 'the first rule is open');
  assert.equal(view.row('missing-doi'), undefined, 'the report-only section starts closed');
  assert.ok(view.detailText().includes('Normalize DOI'), 'the detail pane is never empty on arrival');
});

test('the summary counts what is to review and what is reported only', () => {
  const view = runDialog(plan());
  assert.equal(view.document.getElementById('summary').getAttribute('value'), '3 to review · 14,286 reported only');
});

test('every applicable row carries one tick with its action id, and the preselection arrives', () => {
  const view = runDialog(plan());
  fire(view.ruleRow('Fill DOI from the item'), 'click');
  fire(view.ruleRow('Merge duplicate records'), 'click');
  const ticks = view.ticks();
  assert.deepEqual(ticks.map((node) => node.getAttribute('data-action-id')).sort(), ['fill-doi', 'merge-1', 'normalize-doi']);
  assert.equal(ticks.find((node) => node.getAttribute('data-action-id') === 'normalize-doi').checked, true, 'safe and writing: pre-ticked');
  assert.equal(ticks.find((node) => node.getAttribute('data-action-id') === 'merge-1').checked, false, 'a merge is never pre-ticked');
});

test('a report-only row has no tick at all, and cannot be applied however it is reached', () => {
  const view = runDialog(plan());
  fire(view.sectionRow('report'), 'click');
  fire(view.ruleRow('Report missing DOI'), 'click');
  const row = view.row('missing-doi');
  assert.ok(row, 'the report-only row is listed once its section is opened');
  assert.equal(flatten(row).some((node) => node.tag === 'checkbox'), false);

  fire(row, 'click');
  assert.ok(view.detailText().includes('Nothing to apply'));
  view.dialog.selectDefault();
  view.dialog.accept();
  assert.equal([...view.io.selectedActionIDs].includes('missing-doi'), false);
});

test('a rule cut by the scan says how many it found', () => {
  const view = runDialog(plan());
  fire(view.sectionRow('report'), 'click');
  fire(view.ruleRow('Report missing DOI'), 'click');
  const texts = view.tree().map((node) => node.textContent || node.getAttribute('value') || '');
  assert.ok(texts.includes('The scan found 14,286; the preview lists the first 1.'), JSON.stringify(texts));
});

test('only a rule whose every row is safe offers one tick for all of it', () => {
  const view = runDialog(plan());
  const bulk = (label) => flatten(view.ruleRow(label)).find((node) => node.getAttribute('data-bulk-key'));
  assert.ok(bulk('Normalize DOI'), 'a safe rule can be ticked whole');
  assert.equal(bulk('Fill DOI from the item'), undefined, 'a review rule is ticked row by row');
  assert.equal(bulk('Merge duplicate records'), undefined, 'a merge trashes a record, so never in bulk');
});

// A merge offer the DOI's registrar confirms is safe (core/duplicates.js mergeOfferRisk), under the
// merge offer's one label (decided 2026-11-30: the safe tier needs no UI change). It is ticked when
// the preview opens and by Select Safe; a rule holding merges for review too is ticked row by row.
test('a safe merge is ticked when the preview opens and by Select Safe, in one rule with merges for review', () => {
  const { MERGE_OFFER_LABEL } = require('../plugin/core/duplicates');
  const merge = (id, risk, keys) => ({
    id, category: 'duplicates', risk, label: MERGE_OFFER_LABEL, itemRefs: keys.map(ref),
    changes: [{ kind: 'mergeDuplicateItems', survivor: ref(keys[0]), mergeFrom: [ref(keys[1])], updates: {} }]
  });
  const mixed = { ...plan(), actions: [merge('safe-1', 'safe', ['AAAAAAAA', 'BBBBBBBB']), merge('review-1', 'review', ['DDDDDDDD', 'EEEEEEEE'])] };
  const view = runDialog(mixed);
  assert.deepEqual([...view.io.selectedActionIDs], ['safe-1']);
  const bulk = flatten(view.ruleRow(MERGE_OFFER_LABEL)).find((node) => node.getAttribute('data-bulk-key'));
  assert.equal(bulk, undefined, 'a rule holding a merge for review is ticked row by row');
  view.dialog.selectDefault();
  view.dialog.accept();
  assert.deepEqual([...view.io.selectedActionIDs], ['safe-1'], 'Select Safe takes the safe merge and leaves the other');
});

test('a rule lists its rows a page at a time', () => {
  const view = runDialog(largePlan(), { selected: [] });
  assert.equal(view.ticks().length, 200);
  const more = view.tree().find((node) => node.getAttribute('data-more-key'));
  assert.equal(more.getAttribute('label'), 'List 200 more (250 not listed yet)');
  fire(more, 'command');
  assert.equal(view.ticks().length, 400);
});

test('the bulk tick covers every row of the rule, listed or not', () => {
  const view = runDialog(largePlan(), { selected: [] });
  const bulk = flatten(view.ruleRow('Normalize DOI')).find((node) => node.getAttribute('data-bulk-key'));
  bulk.checked = true;
  fire(bulk, 'command');
  view.dialog.accept();
  assert.equal(view.io.selectedActionIDs.length, 450, 'all 450, though only 200 were ever on screen');
});

test('a mouse click on a row\'s tick ticks it', () => {
  const view = runDialog(plan(), { selected: [] });
  fire(view.ruleRow('Merge duplicate records'), 'click');
  clickCheckbox(view.ticks().find((node) => node.getAttribute('data-action-id') === 'merge-1'));
  view.dialog.accept();
  assert.deepEqual([...view.io.selectedActionIDs], ['merge-1']);
});

test('a mouse click on a rule\'s bulk tick ticks the rule', () => {
  const view = runDialog(largePlan(), { selected: [] });
  clickCheckbox(flatten(view.ruleRow('Normalize DOI')).find((node) => node.getAttribute('data-bulk-key')));
  view.dialog.accept();
  assert.equal(view.io.selectedActionIDs.length, 450);
});

test('a tick survives its row being closed and re-rendered', () => {
  const view = runDialog(plan(), { selected: [] });
  fire(view.ruleRow('Merge duplicate records'), 'click');
  const tick = view.ticks().find((node) => node.getAttribute('data-action-id') === 'merge-1');
  tick.checked = true;
  fire(tick, 'command');
  fire(view.ruleRow('Merge duplicate records'), 'click');
  assert.equal(view.row('merge-1'), undefined, 'the rule is closed again');

  view.dialog.accept();
  assert.deepEqual([...view.io.selectedActionIDs], ['merge-1']);
  assert.equal(view.io.accepted, true);
  assert.deepEqual(view.closes, [true]);
});

test('the detail pane carries the field, the value, the record and the finding', () => {
  const view = runDialog(plan());
  fire(view.ruleRow('Fill DOI from the item'), 'click');
  fire(view.row('fill-doi'), 'click');
  const lines = view.detailText();
  for (const expected of [
    'set DOI to "10.1109/cvpr.2016.90"',
    '"Deep residual learning" (2016)',
    'DOI can be recovered - The item has no DOI, but one appears in its url.',
    'source: url'
  ]) assert.ok(lines.includes(expected), `${expected} in ${JSON.stringify(lines)}`);
});

test('the merge row names the record it will trash', () => {
  const view = runDialog(plan());
  fire(view.ruleRow('Merge duplicate records'), 'click');
  fire(view.row('merge-1'), 'click');
  assert.ok(view.detailText().includes(
    'keep "Deep residual learning" (2016); trash "Deep residual learning for image recognition" (2015); links and citations to the trashed record lead to the kept one'
  ), JSON.stringify(view.detailText()));
});

// Two records a merge would join usually share a title, so the title cannot say which is which.
// Each record gets a line beneath it: kept or to the Trash, then what tells it apart.
test('the detail pane says which record a merge keeps, and what tells the two apart', () => {
  const withFacts = plan();
  withFacts.records.set('1:AAAAAAAA', { title: 'Deep residual learning', year: '2016', itemType: 'conferencePaper', DOI: '10.1109/CVPR.2016.90', host: 'ieeexplore.ieee.org', attachmentCount: 1 });
  withFacts.records.set('1:BBBBBBBB', { title: 'Deep residual learning for image recognition', year: '2015', itemType: 'conferencePaper', DOI: '', host: 'arxiv.org', attachmentCount: 0 });
  const view = runDialog(withFacts);
  fire(view.ruleRow('Merge duplicate records'), 'click');
  fire(view.row('merge-1'), 'click');
  const lines = view.detailText();
  const kept = lines.indexOf('"Deep residual learning" (2016)');
  assert.equal(lines[kept + 1], 'kept · conferencePaper · DOI 10.1109/CVPR.2016.90 · ieeexplore.ieee.org · 1 attachment', JSON.stringify(lines));
  const trashed = lines.indexOf('"Deep residual learning for image recognition" (2015)');
  assert.equal(lines[trashed + 1], 'to the Trash · conferencePaper · arxiv.org · no attachments', JSON.stringify(lines));
});

test('the detail pane names each record on its own line, and never lists their database keys', () => {
  const withEvidence = plan();
  withEvidence.issues.push({
    id: 'i-merge', severity: 'warning', itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')], title: 'Duplicate records',
    detail: 'Duplicate group with 2 records.', evidence: { refs: ['1:AAAAAAAA', '1:BBBBBBBB'] }, actionIDs: ['merge-1']
  });
  const view = runDialog(withEvidence);
  fire(view.ruleRow('Merge duplicate records'), 'click');
  fire(view.row('merge-1'), 'click');
  const lines = view.detailText();
  assert.ok(lines.includes('"Deep residual learning" (2016)'), JSON.stringify(lines));
  assert.ok(lines.includes('"Deep residual learning for image recognition" (2015)'), JSON.stringify(lines));
  assert.equal(lines.some((line) => /AAAAAAAA|BBBBBBBB/.test(line)), false, JSON.stringify(lines));
});

test('CONTROL: nothing shows a bare change kind or a bare database key', () => {
  const view = runDialog(plan());
  for (const label of ['Fill DOI from the item', 'Merge duplicate records']) fire(view.ruleRow(label), 'click');
  fire(view.row('merge-1'), 'click');
  const texts = [...view.tree(), ...view.detail()].flatMap((node) => [node.getAttribute('label') || '', node.getAttribute('value') || '', node.textContent || '']).filter(Boolean);
  for (const text of texts) {
    assert.ok(!/^mergeDuplicateItems$|^setFields$|^reportOnly$/.test(text), `a bare change kind: ${text}`);
    assert.ok(!/^1:[A-Z0-9]+(; 1:[A-Z0-9]+)*$/.test(text), `a bare key list: ${text}`);
  }
});

test('the footer counts the ticks and says nothing is written until Apply', () => {
  const view = runDialog(plan());
  assert.equal(
    view.document.getElementById('selection').getAttribute('value'),
    '1 of 3 changes selected. Nothing is written until you press Apply Selected.'
  );
  assert.equal(view.document.getElementById('apply').getAttribute('label'), 'Apply 1 Selected');
  view.dialog.selectNone();
  assert.equal(view.document.getElementById('apply').getAttribute('label'), 'Apply Selected');
});

test('Dismiss Ticked declines exactly the findings ticked for dismissal, and applies nothing', () => {
  const view = runDialog(plan());
  fire(view.ruleRow('Merge duplicate records'), 'click');
  fire(view.row('merge-1'), 'click');
  const dismiss = view.detail().find((node) => node.getAttribute('data-dismiss-id') === 'merge-1');
  dismiss.checked = true;
  fire(dismiss, 'command');

  view.dialog.dismiss();

  assert.deepEqual([...view.io.selectedActionIDs], [], 'dismissing applies nothing');
  assert.deepEqual([...view.io.dismissedActionIDs], ['merge-1']);
  assert.equal(view.io.accepted, true);
});

test('CONTROL: a finding left untouched is not dismissed, and Apply is not a dismissal', () => {
  const view = runDialog(plan());
  view.dialog.accept();
  assert.deepEqual([...view.io.selectedActionIDs], ['normalize-doi']);
  assert.deepEqual([...view.io.dismissedActionIDs], [], 'applying is not declining');
});

test('Cancel accepts nothing', () => {
  const view = runDialog(plan());
  view.dialog.cancel();
  assert.equal(view.io.accepted, false);
  assert.deepEqual(view.closes, [true]);
});

test('a previously dismissed finding can be restored, and never applied from here', () => {
  const dismissed = { ...plan(), actions: [{ ...plan().actions[1], id: 'old-fill' }], issues: [] };
  const view = runDialog({ ...plan(), actions: plan().actions.slice(0, 1) }, { dismissed });
  fire(view.sectionRow('dismissed'), 'click');
  fire(view.ruleRow('Fill DOI from the item'), 'click');
  const row = view.row('old-fill');
  assert.equal(flatten(row).some((node) => node.tag === 'checkbox'), false, 'no apply tick on a dismissed row');
  fire(row, 'click');
  const restore = view.detail().find((node) => node.getAttribute('data-restore-id') === 'old-fill');
  restore.checked = true;
  fire(restore, 'command');

  view.dialog.accept();
  assert.deepEqual([...view.io.restoredActionIDs], ['old-fill']);
  assert.equal([...view.io.selectedActionIDs].includes('old-fill'), false);
});

test('the filter narrows the tree to matching rows and opens what holds them', () => {
  const view = runDialog(plan());
  view.dialog.setFilter('residual');
  assert.ok(view.row('merge-1'), 'the merge names "Deep residual learning"');
  assert.ok(view.row('fill-doi'));
  assert.equal(view.row('normalize-doi'), undefined, 'a row that does not match is hidden');
  view.dialog.setFilter('');
  assert.ok(view.row('normalize-doi'));
});

// The README's follow-up: filters by category and risk, beside the text filter. They are XUL
// menulists, as in Zotero's own dialogs: choosing an item sets the value and fires `command`.
function choose(view, id, value) {
  const list = view.document.getElementById(id);
  list.value = value;
  fire(list, 'command');
}

test('the category filter offers only the categories the plan holds', () => {
  const view = runDialog(plan());
  const options = view.document.getElementById('category-filter-items').children
    .map((item) => [item.getAttribute('value'), item.getAttribute('label')]);
  assert.deepEqual(options, [['', 'All categories'], ['metadata', 'Metadata'], ['duplicates', 'Duplicates']]);
});

test('choosing a category shows only its rows, opening what holds them', () => {
  const view = runDialog(plan());
  choose(view, 'category-filter', 'duplicates');
  assert.ok(view.row('merge-1'), 'the merge is shown, though its rule started closed');
  assert.equal(view.row('normalize-doi'), undefined);
  assert.equal(view.row('fill-doi'), undefined);
  assert.equal(view.ruleRow('Normalize DOI'), undefined, 'a rule with no matching row is hidden');
});

test('choosing a risk shows only rows of that risk, and report only means report-only rows', () => {
  const view = runDialog(plan());
  choose(view, 'risk-filter', 'review');
  assert.ok(view.row('fill-doi'));
  assert.ok(view.row('merge-1'));
  assert.equal(view.row('normalize-doi'), undefined);

  choose(view, 'risk-filter', 'report');
  assert.ok(view.row('missing-doi'), 'the report-only section opens to show it');
  assert.equal(view.row('fill-doi'), undefined);

  // "safe" means a safe change: a report-only row carries its own badge, not "safe".
  choose(view, 'risk-filter', 'safe');
  assert.ok(view.row('normalize-doi'));
  assert.equal(view.row('missing-doi'), undefined);
});

test('the filters combine with each other and with the text filter', () => {
  const view = runDialog(plan());
  choose(view, 'category-filter', 'metadata');
  choose(view, 'risk-filter', 'review');
  assert.ok(view.row('fill-doi'));
  assert.equal(view.row('merge-1'), undefined, 'review, but not metadata');
  assert.equal(view.row('normalize-doi'), undefined, 'metadata, but not review');
  view.dialog.setFilter('nothing matches this');
  assert.equal(view.row('fill-doi'), undefined);
});

test('a ticked row a filter hides stays ticked, is counted, and is applied', () => {
  const view = runDialog(plan());
  choose(view, 'category-filter', 'duplicates');
  assert.equal(view.row('normalize-doi'), undefined, 'the pre-ticked row is hidden');
  assert.match(view.document.getElementById('selection').getAttribute('value'), /^1 of 3 changes selected/);
  view.dialog.accept();
  assert.deepEqual([...view.io.selectedActionIDs], ['normalize-doi']);
});

test('when a filter hides the selected row, the detail pane moves to a row still shown', () => {
  const view = runDialog(plan());
  assert.ok(view.detailText().includes('Normalize DOI'), 'the first row is selected on arrival');
  choose(view, 'risk-filter', 'report');
  assert.ok(view.detailText().includes('Report missing DOI'), JSON.stringify(view.detailText()));
  choose(view, 'risk-filter', 'review');
  assert.ok(view.detailText().includes('Fill DOI from the item'), JSON.stringify(view.detailText()));
});

// Measured live on Zotero 10: "Duplicates" with "Review" left a blank tree beside "Select a row to
// see what it would change." -- an invitation with nothing to select, and no word that the filters
// were the reason.
test('filters that hide every row say so, in the tree and in the detail pane', () => {
  const view = runDialog(plan());
  choose(view, 'category-filter', 'duplicates');
  choose(view, 'risk-filter', 'safe');
  const said = view.tree().filter((node) => node.tag === 'description').map((node) => node.textContent);
  assert.deepEqual(said, ['Nothing matches these filters.']);
  assert.deepEqual(view.detailText(), ['Choose All categories and All risks, or clear the text filter, to see every row.']);

  view.dialog.setFilter('nothing matches this');
  choose(view, 'category-filter', '');
  choose(view, 'risk-filter', '');
  assert.deepEqual(view.tree().filter((node) => node.tag === 'description').map((node) => node.textContent),
    ['Nothing matches these filters.'], 'the text filter alone can empty the tree too');
});

test('CONTROL: back to all categories and all risks, every row is reachable again', () => {
  const view = runDialog(plan());
  choose(view, 'category-filter', 'duplicates');
  choose(view, 'risk-filter', 'review');
  choose(view, 'category-filter', '');
  choose(view, 'risk-filter', '');
  assert.ok(view.row('normalize-doi'), 'the first rule is open as on arrival');
  assert.equal(view.row('merge-1'), undefined, 'and the others closed again, as the user left them');
  assert.ok(view.ruleRow('Merge duplicate records'));
});

test('an evidence value holding objects is never shown as [object Object]', () => {
  const withMembers = plan();
  withMembers.issues.push({
    id: 'i-members', severity: 'warning', itemRefs: [ref('AAAAAAAA')], title: 'Preprint beside a published version',
    detail: 'One record looks like a preprint of the other.',
    evidence: { duplicateClass: 'preprintAndPublished', members: [{ ref: ref('AAAAAAAA'), type: 'preprint' }], cue: [{ field: 'DOI' }] },
    actionIDs: ['merge-1']
  });
  const view = runDialog(withMembers);
  fire(view.ruleRow('Merge duplicate records'), 'click');
  fire(view.row('merge-1'), 'click');
  const lines = view.detailText();
  assert.equal(lines.some((line) => line.includes('[object Object]')), false, JSON.stringify(lines));
  assert.ok(lines.some((line) => line.includes('duplicateClass: preprintAndPublished')), 'the plain evidence still shows');
});

test('a preview with nothing to apply says so, rather than counting nought of nought', () => {
  const reportOnly = { ...plan(), actions: plan().actions.filter((action) => action.id === 'missing-doi'), issues: [] };
  const view = runDialog(reportOnly);
  assert.equal(
    view.document.getElementById('selection').getAttribute('value'),
    'Nothing in this preview writes to your library. Dismiss a finding to stop it being reported.'
  );
});

test('a report-only row says plainly that it writes nothing', () => {
  const view = runDialog(plan());
  fire(view.sectionRow('report'), 'click');
  fire(view.ruleRow('Report missing DOI'), 'click');
  fire(view.row('missing-doi'), 'click');
  assert.ok(view.detailText().includes('missing DOI. This row writes nothing; dismiss it if the next scan should stop reporting it.'), JSON.stringify(view.detailText()));
});

test('CONTROL: an empty plan renders no rows and does not throw', () => {
  const empty = { id: 'p', scope: { kind: 'selection' }, summary: { issueCount: 0, actionCount: 0 }, issues: [], actions: [] };
  const view = runDialog(empty);
  assert.deepEqual(view.document.getElementById('actions').children, []);
  assert.equal(view.document.getElementById('summary').getAttribute('value'), 'Nothing to review');
  assert.ok(view.detailText().includes('Select a row to see what it would change.'));
});
