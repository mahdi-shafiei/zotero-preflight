const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeFieldText } = require('../plugin/core/common');

// A block tag must become a SPACE. Measured over the corpus of the maintainer's earlier DOI
// pipeline: structured abstracts carry '<h4>Background</h4>The genetic architecture...' and
// removing the tag outright produced 'BackgroundThe genetic architecture' in 24 records.
test('sanitizeFieldText replaces a block tag with a space', () => {
  assert.equal(
    sanitizeFieldText('<h4>Background</h4>The genetic architecture of X.'),
    'Background The genetic architecture of X.'
  );
  assert.equal(sanitizeFieldText('<p>One</p><p>Two</p>'), 'One Two');
  assert.equal(sanitizeFieldText('Line one<br/>Line two'), 'Line one Line two');
});

// An inline tag must be REMOVED, not spaced. 'CO<sub>2</sub>' has to normalise to 'CO2'
// to match a publisher record that writes it as 'CO2'; a space yields 'CO 2', which
// compares unequal just as the markup did, so the defect would survive the fix.
test('sanitizeFieldText removes an inline tag without inserting a space', () => {
  assert.equal(sanitizeFieldText('CO<sub>2</sub> fixation'), 'CO2 fixation');
  assert.equal(sanitizeFieldText('x<sup>2</sup>+1'), 'x2+1');
  assert.equal(sanitizeFieldText('<i>Chlamydomonas</i>'), 'Chlamydomonas');
  assert.equal(sanitizeFieldText('<b>A</b><em>B</em>'), 'AB');
});

// Surrounding spaces already in the text are what separate the words here, so removing
// the inline tag is still correct in the common case.
test('sanitizeFieldText keeps words separated when the text already spaces them', () => {
  assert.equal(
    sanitizeFieldText('Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation'),
    'Flux shifts in Chlamydomonas reinhardtii under N limitation'
  );
});

test('sanitizeFieldText decodes the XML character entities', () => {
  assert.equal(sanitizeFieldText('Chlamydomonas &amp; Chlorella'), 'Chlamydomonas & Chlorella');
  assert.equal(sanitizeFieldText('&quot;quoted&quot;'), '"quoted"');
  assert.equal(sanitizeFieldText("it&apos;s"), "it's");
  assert.equal(sanitizeFieldText('a&nbsp;b'), 'a b');
  assert.equal(sanitizeFieldText('x &lt; y &gt; z'), 'x < y > z');
});

// Tags are stripped BEFORE entities are decoded, so markup that arrived double-escaped
// survives as literal text. This is the tested precedent's order and the limit is
// recorded rather than guessed at: no corpus measurement showed double-escaped markup.
test('sanitizeFieldText leaves double-escaped markup as text', () => {
  assert.equal(sanitizeFieldText('&lt;i&gt;x&lt;/i&gt;'), '<i>x</i>');
});

test('sanitizeFieldText collapses whitespace runs and trims', () => {
  assert.equal(sanitizeFieldText('  Sample\n    Paper  '), 'Sample Paper');
  assert.equal(sanitizeFieldText('a\t\tb'), 'a b');
});

test('sanitizeFieldText returns an empty string for absent values', () => {
  assert.equal(sanitizeFieldText(undefined), '');
  assert.equal(sanitizeFieldText(null), '');
  assert.equal(sanitizeFieldText(''), '');
});

test('sanitizeFieldText stringifies non-string input', () => {
  assert.equal(sanitizeFieldText(2026), '2026');
});

test('sanitizeFieldText leaves unmarked text untouched', () => {
  const plain = 'Flux shifts in Chlamydomonas reinhardtii under N limitation';
  assert.equal(sanitizeFieldText(plain), plain);
});

// A string of only markup must not come back as a word. The abstract bucket key is built
// from the sanitized length, so this is the input that decides whether a mostly-markup
// abstract keeps a bucket key at all.
test('sanitizeFieldText reduces a markup-only string to empty', () => {
  assert.equal(sanitizeFieldText('<p></p><div></div>'), '');
  assert.equal(sanitizeFieldText('<i></i>'), '');
});
