const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArxivAtomMetadata } = require('../plugin/core/arxiv');

// The arXiv Atom parse had two implementations chosen by host capability:
//
//   function parseArxivAtomWithDom(xml, arxivId) {
//     if (typeof DOMParser === 'undefined') return null;   // node: always
//     ...
//   function parseArxivAtomMetadata(xml, arxivId) {
//     return parseArxivAtomWithDom(xml, arxivId) || parseArxivAtomWithRegex(xml, arxivId);
//
// Node has no DOMParser and Zotero does, so every test exercised the fallback while the product
// ran only the DOM path. The tested implementation was never the shipped one, and no gate could
// have noticed the two diverging. The DOM path is gone; this file is what now stands behind the
// single remaining one.
//
// Before deleting anything, the kept implementation was checked against a THIRD reading of the
// same documents -- Python's namespace-aware xml.etree, which is neither of the two -- over the
// three real responses fetched from export.arxiv.org on 2026-11-09. Every field of every record
// was identical: title, creators, abstractNote, DOI. Agreement with an independent parser says the
// document is being read correctly, which comparing the two implementations to each other could
// not have said.
//
// Every fixture below is real text from those responses, not invented, except where a test says
// otherwise. The two synthetic cases are marked, and both exist because deleting the DOM path
// makes compactXmlText solely responsible for what an XML parser used to do for free.

const entry = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title type="html">ArXiv Query: search_query=&amp;id_list=0704.0001&amp;start=0</title>
  <id>http://arxiv.org/api/feed-level-id</id>
  <entry>
${body}
  </entry>
</feed>`;

const parse = (body) => parseArxivAtomMetadata(entry(body), '0704.0001');

// From 1512.03385: "submissions to ILSVRC &amp; COCO 2015 competitions". A DOM parser decodes an
// entity for free; the regex path has to be told to, and now nothing else will.
test('an entity in the real summary text decodes', () => {
  const parsed = parse(`    <title>Deep Residual Learning for Image Recognition</title>
    <summary>  Deep residual nets are foundations of our submissions to ILSVRC &amp; COCO 2015
competitions, where we also won the 1st places on the tasks of ImageNet detection.
</summary>`);
  assert.match(parsed.abstractNote, /ILSVRC & COCO 2015 competitions/);
  assert.ok(!parsed.abstractNote.includes('&amp;'), parsed.abstractNote);
});

// From 0704.0001. The author's name is not ASCII, and the summary is hard-wrapped across lines
// with two leading spaces -- the shape every real response has.
test('accented names and hard-wrapped text come through as one clean value', () => {
  const parsed = parse(`    <title>Calculation of prompt diphoton production cross sections at Tevatron and LHC
  energies</title>
    <summary>  A fully differential calculation in perturbative quantum chromodynamics is
presented for the production of massive photon pairs at hadron colliders.
</summary>
    <author><name>C. Balázs</name></author>
    <author><name>C. -P. Yuan</name></author>`);
  assert.equal(parsed.title, 'Calculation of prompt diphoton production cross sections at Tevatron and LHC energies');
  assert.equal(
    parsed.abstractNote,
    'A fully differential calculation in perturbative quantum chromodynamics is presented for the production of massive photon pairs at hadron colliders.'
  );
  assert.deepEqual(parsed.creators, ['C. Balázs', 'C. -P. Yuan']);
});

test('the namespaced element is read, and the feed around the entry is not', () => {
  const parsed = parse(`    <title>Calculation of prompt diphoton production cross sections</title>
    <summary>  A fully differential calculation.
</summary>
    <arxiv:comment>37 pages, 15 figures; published version</arxiv:comment>
    <arxiv:journal_ref>Phys.Rev.D76:013009,2007</arxiv:journal_ref>
    <arxiv:doi>10.1103/PhysRevD.76.013009</arxiv:doi>`);
  assert.equal(parsed.DOI, '10.1103/physrevd.76.013009');
  assert.equal(parsed.title, 'Calculation of prompt diphoton production cross sections', 'the entry title, not the feed title');
});

test('CONTROL: a record genuinely without the DOI field reports none', () => {
  const parsed = parse(`    <title>Deep Residual Learning for Image Recognition</title>
    <summary>  Deeper neural networks are more difficult to train.
</summary>
    <arxiv:comment>Tech report</arxiv:comment>`);
  assert.equal(parsed.DOI, '');
  assert.equal(parsed.title, 'Deep Residual Learning for Image Recognition');
});

// SYNTHETIC. arXiv does not send CDATA in the records measured, but compactXmlText unwraps it and
// is now the only thing that would, so the behaviour is pinned rather than left to be rediscovered.
test('CDATA is unwrapped rather than carried through as markup', () => {
  const parsed = parse(`    <title><![CDATA[A title wrapped in CDATA]]></title>
    <summary><![CDATA[An abstract wrapped in CDATA.]]></summary>`);
  assert.equal(parsed.title, 'A title wrapped in CDATA');
  assert.equal(parsed.abstractNote, 'An abstract wrapped in CDATA.');
});

// SYNTHETIC, and the one place the order inside sanitizeFieldText is visible: tags are stripped
// BEFORE entities are decoded, so an escaped angle bracket survives as the character the author
// wrote instead of being eaten as markup. A parser that decoded first would lose "<i>".
test('an escaped angle bracket is text, not markup to strip', () => {
  const parsed = parse(`    <title>Bounds for p &lt; 0.05 and n &gt; 30</title>
    <summary>  Emphasis written as &lt;i&gt;x&lt;/i&gt; by the author.
</summary>`);
  assert.equal(parsed.title, 'Bounds for p < 0.05 and n > 30');
  assert.equal(parsed.abstractNote, 'Emphasis written as <i>x</i> by the author.');
});

test('CONTROL: a response with no entry at all yields nothing rather than throwing', () => {
  const empty = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>ArXiv Query</title></feed>`;
  assert.equal(parseArxivAtomMetadata(empty, '0704.0001'), null);
});

test('CONTROL: the arXiv id it was asked about is what comes back', () => {
  assert.equal(parse('    <title>Anything</title>').arxivId, '0704.0001');
});
