// The progress window an apply opens, run for real against a fake document: the window's own script
// (plugin/chrome/content/run-progress.xhtml), after dialog-tree.js as the window loads it, reading
// the `io` the plugin side writes. Shared by the render tests and the e2e driver's node tests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const IDS = ['title', 'eta', 'bar', 'summary', 'message', 'groups', 'failures-section', 'failures-heading', 'failures', 'renames-section', 'renames-heading', 'renames', 'stop', 'minimize', 'close'];
// The buttons' labels are markup; the fake document does not parse it, so they are set as it says.
const BUTTON_LABELS = { stop: 'Stop after this change', minimize: 'Minimize', close: 'Close' };

const read = (file) => fs.readFileSync(path.join(__dirname, '..', '..', 'plugin', 'chrome', 'content', file), 'utf8');

function fakeDocument() {
  const byID = new Map();
  const make = (tag) => ({
    tag,
    attributes: {},
    children: [],
    textContent: '',
    hidden: false,
    listeners: {},
    setAttribute(name, value) { this.attributes[name] = `${value}`; },
    getAttribute(name) { return this.attributes[name]; },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; },
    get firstChild() { return this.children[0] || null; },
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  });
  for (const id of IDS) byID.set(id, make(id));
  for (const [id, label] of Object.entries(BUTTON_LABELS)) byID.get(id).setAttribute('label', label);
  return {
    byID,
    readyState: 'complete',
    documentElement: { getAttribute: (name) => (name === 'windowtype' ? 'paper-reconciler:run-progress' : null) },
    createXULElement: make,
    createElementNS: (_ns, tag) => make(tag),
    getElementById: (id) => byID.get(id),
    querySelectorAll: (selector) => (selector === '.pr-footer button' ? ['stop', 'minimize', 'close'].map((id) => byID.get(id)) : [])
  };
}

/**
 * Run the window's script on `io`, as Zotero would on opening it.
 *
 * @param {object} io what the plugin side hands the window
 * @returns {object} document, dialog (the script's object), windowCalls, and a `win` shaped like
 *   the window a watcher sees: document, close, setTimeout, addEventListener('load')
 */
function openRunProgressWindow(io) {
  const document = fakeDocument();
  const windowCalls = [];
  const source = read('run-progress.xhtml').match(/<!\[CDATA\[([\s\S]*?)\]\]>/)[1];
  const timers = [];
  const win = {
    arguments: [io],
    document,
    // A real Window reads `closed` false while it is up and true once it is gone; the plugin
    // reads it to decide whether a run's last line is on screen.
    closed: false,
    close: () => { windowCalls.push('close'); win.closed = true; },
    minimize: () => windowCalls.push('minimize'),
    setTimeout: (fn) => setImmediate(fn),
    addEventListener: (type, handler) => { if (type === 'load') setImmediate(handler); }
  };
  // The window's own poll, run for real but fast, so a caller that waits sees it redraw.
  const context = vm.createContext({
    document,
    window: win,
    setInterval: (fn) => {
      timers.push(fn);
      const timer = setInterval(fn, 5);
      timer.unref?.();
      return timer;
    },
    clearInterval: (timer) => clearInterval(timer)
  });
  vm.runInContext(`${read('dialog-tree.js')}\n${source}\nPaperReconcilerRunProgress.init();`, context);
  const dialog = context.PaperReconcilerRunProgress;
  // A button's command runs its oncommand, which in this window calls the script object.
  document.byID.get('stop').doCommand = () => dialog.stop();
  document.byID.get('close').doCommand = () => dialog.closeWindow();
  document.byID.get('minimize').doCommand = () => dialog.minimize();
  // The window polls io for a new view; here the poll runs on demand.
  const poll = () => timers.forEach((fn) => fn());
  return { document, dialog, windowCalls, win, poll, byID: (id) => document.getElementById(id) };
}

module.exports = { openRunProgressWindow, read };
