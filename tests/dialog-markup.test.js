const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The plugin's two chrome dialogs are top-level windows, and a top-level XUL window gets none of
// Zotero's styling unless it asks for it. Neither asked. Measured on Zotero 10.0.1 with a 16-action
// plan: the repair-plan dialog had document.styleSheets empty, a serif font, and no checkbox glyph
// drawn at all (the image.checkbox-check element was there, unstyled); and its action list never
// scrolled -- #actions grew to its content (scrollHeight == clientHeight == 2385), which pushed the
// whole button row, Apply Selected included, to y=2408 in a 620px window. The preview a user must
// tick before anything is written could be neither read as a checklist nor confirmed.
//
// What this file holds is the MARKUP, not the rendering. It pins the three things the live fix
// needed -- the host's stylesheets, a flex window, and min-height: 0 on every box between the
// window and the list that scrolls -- because each one, removed, reproduces a measured failure.
// A green run here does not mean the dialog renders correctly; only a real Zotero shows that, and
// neither host leg opens these dialogs.
//
// The preference pane is deliberately absent. It is a fragment Zotero inserts into its own
// Settings window, which brings the stylesheets with it; measured, it renders styled.

const DIALOGS = Object.freeze([
  { file: 'plugin/chrome/content/repair-plan-dialog.xhtml', scroller: 'actions' },
  { file: 'plugin/chrome/content/progress-dialog.xhtml', scroller: 'rows' },
  { file: 'plugin/chrome/content/run-progress.xhtml', scroller: 'failures' }
]);

// What Zotero's own dialogs load (progressQueueDialog.xhtml, fileRenamingDialog.xhtml in the
// 10.0.1 omni.ja): the toolkit skin, which styles the XUL widgets, and Zotero's platform sheet,
// which gives a dialog the application's font and colours.
const REQUIRED_SHEETS = Object.freeze([
  'chrome://global/skin/',
  'chrome://zotero-platform/content/zotero.css'
]);

function read(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

// Stylesheet processing instructions, only those before the root element count.
function stylesheetHrefs(text) {
  const prolog = text.slice(0, text.indexOf('<window'));
  return [...prolog.matchAll(/<\?xml-stylesheet\s+[^?]*href="([^"]+)"[^?]*\?>/g)].map((match) => match[1]);
}

function styleOf(attributes) {
  return (/\bstyle="([^"]*)"/.exec(attributes) || [])[1] || '';
}

function declares(style, property, value) {
  return style
    .split(';')
    .map((declaration) => declaration.split(':').map((part) => part.trim()))
    .some(([name, given]) => name === property && given === value);
}

// The element with the given id and every element enclosing it, outermost first. Script bodies are
// removed first: the dialogs build their rows in a CDATA block full of angle brackets.
function ancestry(text, id) {
  const markup = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<\?[\s\S]*?\?>/g, '');
  const stack = [];
  for (const match of markup.matchAll(/<(\/?)([A-Za-z][\w:.-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, attributes, selfClosing] = match;
    if (closing) {
      stack.pop();
      continue;
    }
    const element = { name, attributes };
    if (new RegExp(`\\bid="${id}"`).test(attributes)) return [...stack, element];
    if (!selfClosing) stack.push(element);
  }
  return null;
}

for (const { file, scroller } of DIALOGS) {
  test(`${path.basename(file)} loads the stylesheets Zotero's own dialogs load`, () => {
    const hrefs = stylesheetHrefs(read(file));
    for (const sheet of REQUIRED_SHEETS) {
      assert.ok(hrefs.includes(sheet), `${file} does not load ${sheet}; it loads: ${hrefs.join(', ') || 'nothing'}`);
    }
  });

  test(`${path.basename(file)} lays its window out as a flex box`, () => {
    const chain = ancestry(read(file), scroller);
    assert.ok(chain, `#${scroller} not found in ${file}`);
    assert.equal(chain[0].name, 'window');
    assert.ok(declares(styleOf(chain[0].attributes), 'display', 'flex'), `${file}: <window> needs display: flex`);
  });

  test(`${path.basename(file)} lets #${scroller} scroll instead of growing past the window`, () => {
    const chain = ancestry(read(file), scroller);
    const list = chain[chain.length - 1];
    assert.ok(declares(styleOf(list.attributes), 'overflow', 'auto'), `#${scroller} must scroll`);
    // A flex item's min-height defaults to its content, so one box anywhere in the chain without
    // min-height: 0 is enough to let the list push the buttons out of the window.
    for (const box of chain.slice(1)) {
      assert.ok(
        declares(styleOf(box.attributes), 'min-height', '0'),
        `${file}: <${box.name}${box.attributes}> needs min-height: 0, or #${scroller} grows to its content`
      );
    }
  });
}

test('CONTROL: the ancestry walk finds a nested id and ignores markup inside a script', () => {
  const text = [
    '<?xml version="1.0"?>',
    '<?xml-stylesheet href="chrome://global/skin/" type="text/css"?>',
    '<window style="display: flex;"><script><![CDATA[ const x = "<vbox id=\\"rows\\">"; ]]></script>',
    '<vbox flex="1" style="min-height: 0;"><label value="a"/><vbox id="rows" style="overflow: auto; min-height: 0;"/></vbox>',
    '</window>'
  ].join('\n');
  const chain = ancestry(text, 'rows');
  assert.deepEqual(chain.map((element) => element.name), ['window', 'vbox', 'vbox']);
  assert.deepEqual(stylesheetHrefs(text), ['chrome://global/skin/']);
});

test('CONTROL: a box without min-height: 0 is reported, and a stylesheet after the root is not counted', () => {
  const text = '<window style="display: flex;"><vbox flex="1"><vbox id="rows" style="overflow: auto; min-height: 0;"/></vbox></window>'
    + '<?xml-stylesheet href="chrome://global/skin/"?>';
  const chain = ancestry(text, 'rows');
  assert.equal(declares(styleOf(chain[1].attributes), 'min-height', '0'), false);
  assert.deepEqual(stylesheetHrefs(text), []);
});
