const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createProgressDialogModel, updateProgressDialogModel } = require('../plugin/modules/progress-dialog');

// The progress window's own script had no test of any kind, and on screen it was a dump of text:
// no progress bar, statuses as bare words ("failed", "pending") in one column with titles and a
// message cropped with no way to read the rest (measured on Zotero 10.0.1). It now uses the
// preview's layout -- records grouped by what happened to them, the selected one's message in a
// detail pane -- built from the same shared helpers. This runs the real script, after
// dialog-tree.js as the window loads it, against a fake document.

function fakeDocument() {
  const byID = new Map();
  const make = (tag) => ({
    tag,
    attributes: {},
    children: [],
    textContent: '',
    hidden: false,
    listeners: {},
    parent: null,
    setAttribute(name, value) { this.attributes[name] = `${value}`; },
    getAttribute(name) { return this.attributes[name]; },
    appendChild(child) { this.children.push(child); child.parent = this; return child; },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; return child; },
    get firstChild() { return this.children[0] || null; },
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  });
  for (const id of ['title', 'bar', 'summary', 'message', 'hidden', 'rows', 'detail', 'cancel']) byID.set(id, make(id));
  return { byID, createXULElement: make, getElementById: (id) => byID.get(id) };
}

const flatten = (node) => [node, ...node.children.flatMap(flatten)];
const fire = (node, type) => (node.listeners[type] || []).forEach((handler) => handler({ target: node }));
const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'plugin', 'chrome', 'content', file), 'utf8');

function runWindow(model) {
  const document = fakeDocument();
  const io = { model, cancelled: false, closed: false };
  const source = read('progress-dialog.xhtml').match(/<!\[CDATA\[([\s\S]*?)\]\]>/)[1];
  const context = vm.createContext({
    document,
    window: { arguments: [io], close: () => {} },
    setInterval: () => 1,
    clearInterval: () => {}
  });
  vm.runInContext(`${read('dialog-tree.js')}\n${source}\nPaperReconcilerProgressDialog.init();`, context);
  const tree = () => flatten(document.getElementById('rows'));
  return {
    document,
    io,
    dialog: context.PaperReconcilerProgressDialog,
    tree,
    sections: () => tree().filter((node) => node.getAttribute('data-section-id')),
    row: (key) => tree().find((node) => node.getAttribute('data-row-key') === key),
    detail: () => flatten(document.getElementById('detail')).filter((node) => node.tag === 'description').map((node) => node.textContent)
  };
}

const item = (index) => ({ key: `K${index}`, libraryID: 1, getDisplayTitle: () => `Paper ${index}` });
const RATE_LIMITED = 'api.openalex.org unavailable: HTTP 429, rate limited, not retried';

function model() {
  const m = createProgressDialogModel({ title: 'Checking OpenAlex metadata', items: [item(1), item(2), item(3)] });
  updateProgressDialogModel(m, { key: '1:K1', status: 'updates', message: 'Found 3 field updates' });
  updateProgressDialogModel(m, { key: '1:K2', status: 'failed', message: RATE_LIMITED });
  return m;
}

test('the bar shows how much of the run is done', () => {
  const { document } = runWindow(model());
  assert.equal(document.getElementById('bar').getAttribute('max'), '3');
  assert.equal(document.getElementById('bar').getAttribute('value'), '2');
});

test('the summary counts what was checked, in words', () => {
  const { document } = runWindow(model());
  assert.equal(document.getElementById('summary').getAttribute('value'), '2 of 3 checked · 1 with updates · 0 unchanged · 1 failed');
});

test('records are grouped by what happened to them, what failed first', () => {
  const view = runWindow(model());
  const sections = view.sections().map((node) => [node.getAttribute('data-section-id'), node.children.map((cell) => cell.getAttribute('value'))]);
  assert.deepEqual(sections, [
    ['failed', ['▾', 'Failed', '1']],
    ['updates', ['▾', 'Updates found', '1']],
    ['pending', ['▾', 'Waiting', '1']]
  ]);
});

test('a row reads as its title and a status a person can read', () => {
  const view = runWindow(model());
  const row = view.row('1:K2');
  assert.deepEqual(row.children.map((cell) => cell.getAttribute('value')), ['Paper 2', 'Failed']);
  assert.match(row.children[1].getAttribute('class'), /pr-badge-failed/, 'styled by what it is, from the shared sheet');
});

test('the selected record\'s whole message is in the detail pane', () => {
  const view = runWindow(model());
  assert.ok(view.detail().includes(RATE_LIMITED), 'the first row is selected on arrival');
  fire(view.row('1:K1'), 'click');
  assert.ok(view.detail().includes('Found 3 field updates'));
  assert.ok(view.detail().includes('Paper 1'));
});

test('a selection survives the model updating underneath it', () => {
  const m = model();
  const view = runWindow(m);
  fire(view.row('1:K1'), 'click');
  updateProgressDialogModel(m, { key: '1:K3', status: 'unchanged', message: 'No metadata changes' });
  view.dialog.render();
  assert.ok(view.detail().includes('Found 3 field updates'));
});

test('a section closes and opens again', () => {
  const view = runWindow(model());
  fire(view.sections().find((node) => node.getAttribute('data-section-id') === 'failed'), 'click');
  assert.equal(view.row('1:K2'), undefined);
  fire(view.sections().find((node) => node.getAttribute('data-section-id') === 'failed'), 'click');
  assert.ok(view.row('1:K2'));
});

test('CONTROL: every status the lookups report has a label, and an unknown one shows itself', () => {
  const statuses = ['checking', 'updates', 'unchanged', 'unsupported', 'failed', 'cancelled', 'somethingNew'];
  const m = createProgressDialogModel({ items: statuses.map((_, index) => item(index)) });
  statuses.forEach((status, index) => updateProgressDialogModel(m, { key: `1:K${index}`, status }));
  const titles = runWindow(m).sections().map((node) => node.children[1].getAttribute('value'));
  assert.deepEqual(titles, ['somethingNew', 'Failed', 'Updates found', 'Checking', 'No change', 'Not supported', 'Cancelled']);
});

test('Cancel is withdrawn once the run is over', () => {
  const m = model();
  const view = runWindow(m);
  assert.equal(view.document.getElementById('cancel').getAttribute('disabled'), undefined);
  m.finished = true;
  m.message = 'OpenAlex preview ready.';
  view.dialog.render();
  assert.equal(view.document.getElementById('cancel').getAttribute('disabled'), 'true');
  assert.equal(view.document.getElementById('message').getAttribute('value'), 'OpenAlex preview ready.');
});

test('both dialogs are built from the same tree: one script and one stylesheet, loaded by each', () => {
  for (const file of ['repair-plan-dialog.xhtml', 'progress-dialog.xhtml']) {
    const text = read(file);
    assert.match(text, /<script type="application\/javascript" src="dialog-tree\.js"\/>/, `${file} loads the shared helpers`);
    assert.match(text, /<\?xml-stylesheet href="dialog-tree\.css" type="text\/css"\?>/, `${file} loads the shared sheet`);
  }
});
