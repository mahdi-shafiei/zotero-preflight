const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The settings pane rendered with every input at whatever x its label's width left it -- seventeen
// ragged rows -- no word about what a weight or a cap does, and an empty <html:div> heading the
// OpenAlex group. Measured on Zotero 10.0.1. These hold the structure of the fix: labelled inputs
// in an aligned grid, one sentence of help per group, nothing empty. They hold the markup, not how
// it looks; the pane was checked on screen as well.

const pane = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'preferences.xhtml'), 'utf8');

const tags = (name) => [...pane.matchAll(new RegExp(`<${name}\\b([^>]*?)/?>`, 'g'))].map((match) => match[1]);
const attribute = (attributes, name) => (new RegExp(`\\b${name}="([^"]*)"`).exec(attributes) || [])[1];

test('every input has an id and a label that names it', () => {
  const labelled = new Set(tags('html:label').map((attributes) => attribute(attributes, 'for')).filter(Boolean));
  const inputs = tags('html:input');
  assert.ok(inputs.length >= 17, `expected the pane's inputs, found ${inputs.length}`);
  for (const attributes of inputs) {
    const id = attribute(attributes, 'id');
    assert.ok(id, `an input without an id: ${attributes}`);
    assert.ok(labelled.has(id), `no <html:label for="${id}">`);
  }
});

test('each group explains itself in one description', () => {
  const groups = pane.split('<groupbox').slice(1);
  assert.equal(groups.length, 4, 'Duplicate Detection, Merging, OpenAlex, Scan Limits');
  for (const group of groups) {
    const descriptions = group.match(/<description\b[^>]*>[^<]{20,}<\/description>/g) || [];
    assert.equal(descriptions.length, 1, `a group without exactly one help line: ${group.slice(0, 80)}`);
  }
});

// The grids moved out of inline `style` attributes and into preferences.css, so the invariant is
// unchanged -- one aligned grid per group -- while the place it is declared is not. Both halves are
// checked here: markup that still has three grid containers, and a stylesheet that still makes them
// grids. Checking the markup alone would pass on a class no rule ever styled.
test('the numeric rows sit in an aligned grid', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'preferences.css'), 'utf8');
  const classes = tags('html:div')
    .map((attributes) => attribute(attributes, 'class'))
    .filter((className) => className && /^pr-grid(-wide)?$/.test(className));
  assert.equal(classes.length, 3, 'one grid container per group');

  const blocks = css.split('}').map((block) => {
    const [selectors, body = ''] = block.split('{');
    return { selectors, body };
  });
  for (const className of new Set(classes)) {
    const styled = blocks.some(
      (block) => block.selectors.includes(`#paper-reconciler-preferences .${className}`)
        && /display:\s*grid/.test(block.body)
    );
    assert.ok(styled, `.${className} is used in the pane but no scoped rule makes it a grid`);
  }
});

test('nothing in the pane is empty', () => {
  assert.doesNotMatch(pane, /<html:div>\s*<\/html:div>/, 'an empty <html:div>');
  assert.doesNotMatch(pane, /<description\b[^>]*>\s*<\/description>/, 'an empty <description>');
});
