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
// A green run here does not mean the dialog renders correctly; only a real Zotero shows that. The
// e2e leg does now open both of them -- `openPreviewThenCancel` drives the repair-plan window
// (`paper-reconciler:repair-plan`) and the applyProgress and scanProgress legs drive the progress
// window -- so a structural fault that stops a window opening would be caught there. What no leg
// asserts is how either one LOOKS, which is why the markup requirements below are pinned here.
//
// The preference pane is deliberately absent. It is a fragment Zotero inserts into its own
// Settings window, which brings the stylesheets with it; measured, it renders styled.

const DIALOGS = Object.freeze([
  { file: 'plugin/chrome/content/repair-plan-dialog.xhtml', scroller: 'actions' },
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

// Zotero 7 dropped `tooltiptext`: the migration is `title`, which renders by itself only in a window
// that already carries the host's tooltip element. The main window does; these two are top-level
// windows opened with `openDialog()`, and there `title` needs the window to supply a
// `<tooltip id="html-tooltip"/>` and to point at it with `tooltip="html-tooltip"`
// (zotero.org/support/dev/zotero_7_for_developers, Zotero Platform changes).
//
// Measured 2026-11-24 while auditing the plugin against that page: the repair-plan dialog carried
// three `tooltiptext` attributes, one of them set through the shared node factory, and neither the
// element nor the attribute was present. All three rendered nothing, silently -- a legacy attribute
// the platform ignores looks exactly like a tooltip nobody hovered.
function rootWindow(markup) {
  const match = markup.match(/<window\b[^>]*>/s);
  assert.ok(match, 'expected a XUL <window> root');
  return match[0];
}

// A tooltip the markup asks for, as opposed to the window's own title bar: `title="..."` on anything
// but the root, or a `title:` key handed to the node factory.
function declaresTooltips(markup) {
  const root = rootWindow(markup);
  const body = markup.replace(root, '');
  return /\stitle="/.test(body) || /\btitle:\s/.test(body);
}

test('no dialog uses tooltiptext, which Zotero 7 ignores', () => {
  for (const { file } of DIALOGS) {
    assert.equal(read(file).includes('tooltiptext'), false, `${file} still uses tooltiptext`);
  }
});

test('a dialog that declares tooltips gives the window the element they need', () => {
  // Liveness before the equality: with no dialog declaring a tooltip every assertion below is
  // skipped and the test passes on nothing, so the one dialog known to carry them is required to.
  const repairPlan = DIALOGS.find((dialog) => dialog.file.includes('repair-plan-dialog'));
  assert.equal(declaresTooltips(read(repairPlan.file)), true, 'the repair-plan dialog should declare tooltips');

  for (const { file } of DIALOGS) {
    const markup = read(file);
    if (!declaresTooltips(markup)) continue;
    assert.match(markup, /<tooltip\b[^>]*id="html-tooltip"/, `${file} declares tooltips but has no html-tooltip element`);
    assert.match(rootWindow(markup), /\stooltip="html-tooltip"/, `${file} does not point its window at the html-tooltip element`);
  }
});

// A dialog's initial size must have ONE source. The repair-plan window had two that disagreed: the
// markup asked for 1040x680 and `DIALOG_FEATURES` in modules/repair-plan-dialog.js asks for
// width=900,height=620. Measured 2026-11-24 on Zotero 10.0.6, the e2e preview leg recorded
// innerWidth 900 and innerHeight 620 -- the features win, and the markup's pair had never had any
// effect. Zotero's own dialogs still ship width/height on <window> (zoteroPane.xhtml 1000x600,
// note.xhtml 400x350 in 10.0.6's omni.ja), so the attribute is not the problem; carrying a second,
// losing answer in the markup is.
//
// run-progress.xhtml is deliberately left alone: its features string passes no size, so its markup
// pair is its only source, and whether the platform honours it there has not been measured.
test('a dialog whose opener passes a size does not also carry one in its markup', () => {
  const openers = Object.freeze([
    { markup: 'plugin/chrome/content/repair-plan-dialog.xhtml', module: 'plugin/modules/repair-plan-dialog.js' }
  ]);
  for (const { markup, module } of openers) {
    const features = read(module).match(/const DIALOG_FEATURES = '([^']*)'/);
    assert.ok(features, `${module} should define the features its dialog opens with`);
    // Liveness before the equality: with no size in the features there is no second source to
    // object to, and the assertion below would pass on a file that says nothing.
    assert.match(features[1], /\bwidth=\d+/, `${module} features should carry the window's width`);
    assert.match(features[1], /\bheight=\d+/, `${module} features should carry the window's height`);
    assert.doesNotMatch(
      rootWindow(read(markup)),
      /\s(width|height)=/,
      `${markup} carries a size its opener's features override`
    );
  }
});

// One structural fault, checked narrowly because a general XML check needs a parser this repo does
// not ship. Added 2026-11-24 after a comment placed between two attributes of the <window> start
// tag -- legal-looking, and invalid XML -- survived a passing unit run; only the host legs would
// have caught it, by the dialog failing to open at all.
//
// A first attempt counted element depth and reported 19 on a document Python's parser accepts: the
// regex cannot see into the `<script><![CDATA[ ... ]]>` blocks, whose JavaScript is full of `<`.
// That check measured itself, so it is gone. What survives is the one class that bit, detected on
// text with the CDATA removed, with a control proving it fires.
function startTagRegions(markup) {
  const withoutCData = markup.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  return [...withoutCData.matchAll(/<([A-Za-z][\w:.-]*)((?:[^<>]|"[^"]*"|'[^']*')*)>/g)];
}

test('no dialog hides markup between the attributes of a start tag', () => {
  const files = [...DIALOGS.map((dialog) => dialog.file), 'plugin/preferences.xhtml'];
  for (const file of files) {
    const regions = startTagRegions(read(file));
    // Liveness before the equality: a regex that matched nothing would pass every file.
    assert.ok(regions.length > 5, `${file}: only ${regions.length} start tags seen, so the scan is broken`);
    for (const [, name, attrs] of regions) {
      assert.doesNotMatch(attrs, /<!--/, `${file}: a comment sits inside the <${name}> start tag`);
    }
  }
});

test('CONTROL: that check fires on a comment inside a start tag', () => {
  const broken = '<window a="1"\n  <!-- note -->\n  b="2">\n  <box/>\n  <box/>\n  <box/>\n  <box/>\n  <box/>\n  <box/>\n</window>';
  const regions = startTagRegions(broken);
  assert.ok(regions.some(([, , attrs]) => /<!--/.test(attrs)), 'the control markup should be flagged');
});

// The preview's controls say "select", as Zotero's own checkbox list does ("Select All" / "Deselect
// All", zotero.dtd:5-6 at 10.0.9, used by longTagFixer.xhtml:49-50). They said "tick", a word
// Zotero's strings never use, beside an Apply button that already said "Selected".
const REPAIR_PLAN = 'plugin/chrome/content/repair-plan-dialog.xhtml';

test('the repair-plan footer reads Select Safe, Deselect All, Cancel, Dismiss Selected, Apply Selected', () => {
  const markup = read(REPAIR_PLAN);
  const footer = markup.slice(markup.indexOf('class="pr-footer"'));
  const labels = [...footer.matchAll(/<button\b[^>]*\slabel="([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(labels, ['Select Safe', 'Deselect All', 'Cancel', 'Dismiss Selected', 'Apply Selected']);
});

// Prose is a quoted string with a space in its text: attribute values, and the script's literals.
// Strings are consumed left to right, so a closing quote is never read as the next one's opening;
// a template's ${...} is code, not text; a class name such as `pr-tick-space` has no space, so it
// is not prose. Comments go first: an apostrophe in one ("the tick's width") opens no string.
function quotedProse(markup) {
  const code = markup.replace(/<!--[\s\S]*?-->/g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  return [...code.matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)]
    .map((match) => match[2].replace(/\$\{[^}]*\}/g, ''))
    .filter((text) => /[ \t]/.test(text.trim()));
}

test('no text the repair-plan dialog shows says tick', () => {
  const prose = quotedProse(read(REPAIR_PLAN));
  // Liveness: the dialog carries dozens of such strings; a scan that read none would pass on nothing.
  assert.ok(prose.length > 20, `only ${prose.length} quoted strings were read`);
  const ticks = prose.filter((text) => /\b(un)?tick(s|ed)?\b/i.test(text));
  assert.deepEqual(ticks, []);
});

test('CONTROL: the prose scan finds a tick in a button and a template, and skips a class name', () => {
  const sample = [
    '<button label="Tick Safe"/> x = `${n} of ${m} ticked`; y = { class: \'pr-tick-space\' };',
    "    // Holds the tick's width, so 'every' rule lines up",
    "z = f('a', { class: 'b' }, s ? 'Would write' : 'Will write, if ticked');",
    'w = `Apply ${this.count(ticked)} Selected`;'
  ].join('\n');
  const ticks = quotedProse(sample).filter((text) => /\b(un)?tick(s|ed)?\b/i.test(text));
  assert.deepEqual(ticks, ['Tick Safe', ' of  ticked', 'Will write, if ticked']);
});
