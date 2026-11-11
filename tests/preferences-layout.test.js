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
  assert.equal(groups.length, 3, 'Duplicate Detection, OpenAlex, Scan Limits');
  for (const group of groups) {
    const descriptions = group.match(/<description\b[^>]*>[^<]{20,}<\/description>/g) || [];
    assert.equal(descriptions.length, 1, `a group without exactly one help line: ${group.slice(0, 80)}`);
  }
});

test('the numeric rows sit in an aligned grid', () => {
  const grids = tags('html:div').filter((attributes) => /display:\s*grid/.test(attribute(attributes, 'style') || ''));
  assert.equal(grids.length, 3, 'one grid per group');
});

test('nothing in the pane is empty', () => {
  assert.doesNotMatch(pane, /<html:div>\s*<\/html:div>/, 'an empty <html:div>');
  assert.doesNotMatch(pane, /<description\b[^>]*>\s*<\/description>/, 'an empty <description>');
});
