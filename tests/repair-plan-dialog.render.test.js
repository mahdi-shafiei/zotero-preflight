const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// The dialog's own script had no test of any kind, because node has no DOM and neither host script
// opens the dialog: smoke only checks that the plugin starts, and the e2e driver selects action IDs
// programmatically. So the one place the preview is actually rendered was unverified, which is why
// it could show `mergeDuplicateItems` and two database keys for as long as it did.
//
// This runs the real init() from the XHTML's CDATA block against a fake document that records the
// calls it makes. It cannot tell you whether the result is legible -- that needs eyes on a XUL
// window -- but it does pin that one row is built per action, that the checkbox still carries
// data-action-id (selectAll / selectNone / accept query for exactly that), and that the field
// values, record titles and findings reach the tree instead of being dropped.

function fakeDocument() {
  const byID = new Map();
  const make = (tag) => ({
    tag,
    attributes: {},
    children: [],
    textContent: '',
    checked: false,
    hidden: false,
    setAttribute(name, value) { this.attributes[name] = `${value}`; },
    getAttribute(name) { return this.attributes[name]; },
    appendChild(child) { this.children.push(child); return child; }
  });
  for (const id of ['summary', 'truncated', 'actions']) byID.set(id, make(id));
  const walk = (node, out = []) => {
    out.push(node);
    for (const child of node.children || []) walk(child, out);
    return out;
  };
  return {
    byID,
    createXULElement: make,
    getElementById: (id) => byID.get(id),
    // Honours its selector, because the dialog's behaviour depends on that and nothing else:
    // selectAll, accept and dismiss all find their rows by attribute. A fake that returned every
    // checkbox whatever was asked for let three tests stub it away entirely, and once accept()
    // began making more than one query it handed the dismiss lookup the selection boxes.
    // Supports the one form the dialog uses: tag[attribute].
    querySelectorAll: (selector) => {
      const match = /^([a-z]+)\[([a-z-]+)\]$/i.exec(`${selector}`);
      if (!match) return [];
      const [, tag, attribute] = match;
      return walk(byID.get('actions')).filter((node) => node.tag === tag && node.getAttribute(attribute));
    }
  };
}

function runDialogScript(document, io) {
  const source = fs
    .readFileSync(path.join(__dirname, '..', 'plugin', 'chrome', 'content', 'repair-plan-dialog.xhtml'), 'utf8')
    .match(/<!\[CDATA\[([\s\S]*?)\]\]>/)[1];
  const closes = [];
  const context = vm.createContext({ document, window: { arguments: [io], close: () => closes.push(true) } });
  vm.runInContext(`${source}\nPaperReconcilerRepairPlanDialog.init();`, context);
  return { dialog: context.PaperReconcilerRepairPlanDialog, closes };
}

const ref = (key) => ({ key, libraryID: 1 });

function plan() {
  return {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 1, actionCount: 2 },
    records: new Map([
      ['1:AAAAAAAA', { title: 'Deep residual learning', year: '2016' }],
      ['1:BBBBBBBB', { title: 'Deep residual learning for image recognition', year: '2015' }]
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
        id: 'fill-doi',
        category: 'metadata',
        risk: 'review',
        label: 'Fill DOI from the item',
        itemRefs: [ref('AAAAAAAA')],
        changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1109/cvpr.2016.90' } }]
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

const flatten = (node) => [node, ...node.children.flatMap(flatten)];

function renderedTree() {
  const document = fakeDocument();
  const model = createRepairPlanDialogModel(plan());
  runDialogScript(document, { plan: plan(), model, selectedActionIDs: ['fill-doi'], accepted: false });
  return flatten(document.getElementById('actions'));
}

test('one selection checkbox per action, each still carrying its action id', () => {
  const selectable = renderedTree().filter((node) => node.tag === 'checkbox' && node.getAttribute('data-action-id'));
  assert.deepEqual(selectable.map((node) => node.getAttribute('data-action-id')), ['fill-doi', 'merge-1']);
  assert.equal(selectable[0].checked, true, 'the preselection still arrives');
  assert.equal(selectable[1].checked, false);
});

// Each live row also carries its own dismiss tick now, which is what stops a dismissal meaning
// "everything you left unticked". It starts unticked: dismissing is never a default.
test('each live row carries its own dismiss checkbox, unticked', () => {
  const dismissals = renderedTree().filter((node) => node.tag === 'checkbox' && node.getAttribute('data-dismiss-id'));
  assert.deepEqual(dismissals.map((node) => node.getAttribute('data-dismiss-id')), ['fill-doi', 'merge-1']);
  for (const node of dismissals) assert.equal(node.checked, false);
});

test('the checkbox label carries the decision, not the mechanism', () => {
  const [first] = renderedTree().filter((node) => node.tag === 'checkbox');
  assert.equal(first.getAttribute('label'), '[review] Fill DOI from the item');
});

test('the field, the value, the record and the finding all reach the tree', () => {
  const lines = renderedTree().filter((node) => node.tag === 'description').map((node) => node.textContent);
  assert.ok(lines.includes('set DOI to "10.1109/cvpr.2016.90"'), JSON.stringify(lines));
  assert.ok(lines.includes('"Deep residual learning" (2016)'), JSON.stringify(lines));
  assert.ok(
    lines.includes('why: DOI can be recovered - The item has no DOI, but one appears in its url.'),
    JSON.stringify(lines)
  );
  assert.ok(lines.includes('source: url'), JSON.stringify(lines));
});

test('the merge row names the record it will trash', () => {
  const lines = renderedTree().filter((node) => node.tag === 'description').map((node) => node.textContent);
  assert.ok(
    lines.includes('keep "Deep residual learning" (2016); trash "Deep residual learning for image recognition" (2015)'),
    JSON.stringify(lines)
  );
});

// What the old row said, in full. If any of this comes back, the preview has regressed.
test('CONTROL: no row shows a bare change kind or a bare database key', () => {
  const texts = renderedTree()
    .flatMap((node) => [node.getAttribute?.('label') || '', node.textContent || ''])
    .filter(Boolean);
  for (const text of texts) {
    assert.ok(!/^mergeDuplicateItems$|^setFields$/.test(text), `a bare change kind: ${text}`);
    assert.ok(!/^1:[A-Z0-9]+(; 1:[A-Z0-9]+)*$/.test(text), `a bare key list: ${text}`);
  }
});

test('the category headers are still there, one per group', () => {
  const headers = renderedTree().filter((node) => node.tag === 'label').map((node) => node.getAttribute('value'));
  assert.deepEqual(headers, ['metadata', 'duplicates']);
});

test('CONTROL: an empty plan renders no rows and does not throw', () => {
  const document = fakeDocument();
  const empty = { id: 'p', scope: { kind: 'selection' }, summary: { issueCount: 0, actionCount: 0 }, issues: [], actions: [] };
  runDialogScript(document, { plan: empty, model: createRepairPlanDialogModel(empty), selectedActionIDs: [] });
  assert.deepEqual(document.getElementById('actions').children, []);
  assert.equal(document.getElementById('summary').getAttribute('value'), 'Issues: 0; Actions: 0');
});

// The selection round trip, which is what the row restructuring could most easily have broken:
// the checkbox moved inside a vbox, and accept() finds it by attribute rather than by position.
test('accept returns the ids of the checked boxes, through the same attribute', () => {
  const document = fakeDocument();
  const io = { plan: plan(), model: createRepairPlanDialogModel(plan()), selectedActionIDs: ['fill-doi'], accepted: false };
  const { dialog, closes } = runDialogScript(document, io);

  const selectable = flatten(document.getElementById('actions'))
    .filter((node) => node.tag === 'checkbox' && node.getAttribute('data-action-id'));
  selectable[1].checked = true;

  dialog.accept();

  // `io.selectedActionIDs` is an Array from the vm realm, so deepStrictEqual would reject it on
  // prototype identity alone; spreading it into this realm makes the comparison about contents.
  assert.deepEqual([...io.selectedActionIDs], ['fill-doi', 'merge-1']);
  assert.equal(io.accepted, true);
  assert.deepEqual(closes, [true], 'and the window is closed');
});

test('cancel returns nothing accepted', () => {
  const document = fakeDocument();
  const io = { plan: plan(), model: createRepairPlanDialogModel(plan()), selectedActionIDs: ['fill-doi'], accepted: true };
  const { dialog, closes } = runDialogScript(document, io);
  dialog.cancel();
  assert.equal(io.accepted, false);
  assert.deepEqual(closes, [true]);
});

// The decline affordance, corrected. Unticking a row and pressing Apply must not mean "declined",
// and nor may pressing Dismiss decline every row the user happened to leave unticked -- which is
// what it used to do, so applying one safe fix silently declined every other finding in the plan.
// A dismissal is ticked for, per row.
test('the dismiss button reports the rows ticked for dismissal, and selects nothing', () => {
  const document = fakeDocument();
  const io = { plan: plan(), model: createRepairPlanDialogModel(plan()), selectedActionIDs: ['fill-doi'], dismissedActionIDs: [], accepted: false };
  const { dialog, closes } = runDialogScript(document, io);

  const ticked = flatten(document.getElementById('actions'))
    .find((node) => node.tag === 'checkbox' && node.getAttribute('data-dismiss-id') === 'merge-1');
  ticked.checked = true;

  dialog.dismiss();

  assert.deepEqual([...io.selectedActionIDs], [], 'dismissing applies nothing');
  assert.deepEqual([...io.dismissedActionIDs], ['merge-1'], 'exactly the row ticked for dismissal');
  assert.equal(io.accepted, true);
  assert.deepEqual(closes, [true]);
});

// The row the user did not tick is NOT declined, which is the whole correction.
test('CONTROL: a row left untouched is not dismissed', () => {
  const document = fakeDocument();
  const io = { plan: plan(), model: createRepairPlanDialogModel(plan()), selectedActionIDs: ['fill-doi'], dismissedActionIDs: [], accepted: false };
  const { dialog } = runDialogScript(document, io);

  dialog.dismiss();

  assert.deepEqual([...io.dismissedActionIDs], [], 'ticking nothing declines nothing');
});

test('CONTROL: accept still reports a selection and dismisses nothing', () => {
  const document = fakeDocument();
  const io = { plan: plan(), model: createRepairPlanDialogModel(plan()), selectedActionIDs: ['fill-doi'], dismissedActionIDs: [], accepted: false };
  const { dialog } = runDialogScript(document, io);

  dialog.accept();

  assert.deepEqual([...io.selectedActionIDs], ['fill-doi']);
  assert.deepEqual([...io.dismissedActionIDs], [], 'applying is not declining');
});
