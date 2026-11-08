const test = require('node:test');
const assert = require('node:assert/strict');

const { attachmentFingerprint } = require('../plugin/core/health');
const { getPdfContentFingerprint } = require('../plugin/modules/duplicates-runtime');

// core/health.js computes the fingerprint that decides which PDF attachment a repair plan
// PREVIEWS as the one to keep. plugin/modules/duplicates-runtime.js recomputes it at apply time
// and sets `deleted = true` on the others -- it does not read the preview's decision. The two
// must therefore agree on every input, or the plugin writes something a human never saw, which
// is the one thing this plugin exists not to do.
//
// They were separate implementations of the same pipeline, so sanitizing one of them was enough
// to part them: on text carrying an entity or a tag, the planner and the applier produced
// different fingerprints. Nothing asserted the agreement, which is why that went unnoticed.

const LONG = ' across every replicate measured in this experiment, with the control group left unchanged throughout the full observation window of the study.';

const SHAPES = [
  ['plain prose', `Results. Growth increased significantly${LONG}`],
  ['an inequality', `Results. Growth increased at p<0.05 and n>30${LONG}`],
  ['an XML entity', `Results. Smith &amp; Jones reported the same effect${LONG}`],
  ['a numeric entity', `Results. Measured at 25&#8211;30 degrees${LONG}`],
  ['a recognised tag', `Results. The <i>Chlamydomonas</i> strain grew faster${LONG}`],
  ['a block tag', `<h4>Results</h4>Growth increased significantly${LONG}`],
  ['a control character', `Results. Growth increased significantly\u000c${LONG}`],
  ['an unrecognised tag', `Results. Growth <nosuchtag> increased significantly${LONG}`],
  ['an undecodable entity', `Results. Measured at 25&ndash;30 degrees${LONG}`],
];

const plannerAttachment = (text) => ({ key: 'AAA', contentType: 'application/pdf', text });
const applierItem = (text) => ({
  key: 'AAA',
  attachmentContentType: 'application/pdf',
  attachmentText: text,
  getField: () => undefined
});

for (const [label, text] of SHAPES) {
  test(`planner and applier agree on a PDF carrying ${label}`, async () => {
    const planner = attachmentFingerprint(plannerAttachment(text));
    const applier = await getPdfContentFingerprint(applierItem(text), {});
    assert.ok(planner.startsWith('text:'), `planner should reach the text fingerprint, got ${planner}`);
    assert.equal(applier, planner);
  });
}

// CONTROL: the test must be able to tell the two apart, or the assertions above pass for the
// wrong reason. A different body has to produce a different fingerprint on both sides.
test('CONTROL: different text produces different fingerprints on both sides', async () => {
  const one = `Results. Growth increased significantly${LONG}`;
  const two = `Results. Growth decreased sharply instead${LONG}`;
  assert.notEqual(attachmentFingerprint(plannerAttachment(one)), attachmentFingerprint(plannerAttachment(two)));
  assert.notEqual(
    await getPdfContentFingerprint(applierItem(one), {}),
    await getPdfContentFingerprint(applierItem(two), {})
  );
});

// Below the text floor both sides must fall back to the stored hash, and to the same form of it.
test('both sides fall back to the raw hash below the text floor', async () => {
  const short = 'Too short to fingerprint by text.';
  assert.equal(attachmentFingerprint({ key: 'A', contentType: 'application/pdf', text: short, md5: 'abc123' }), 'raw:abc123');
  assert.equal(
    await getPdfContentFingerprint(
      { key: 'A', attachmentContentType: 'application/pdf', attachmentText: short, md5: 'abc123', getField: () => undefined },
      {}
    ),
    'raw:abc123'
  );
});

// The one place the applier is allowed to differ: a host that offers its own fingerprint.
test('the applier still prefers a runtime-supplied fingerprint', async () => {
  const fingerprint = await getPdfContentFingerprint(applierItem(`Results.${LONG}`), {
    getAttachmentFingerprint: async () => 'host-provided'
  });
  assert.equal(fingerprint, 'custom:host-provided');
});
