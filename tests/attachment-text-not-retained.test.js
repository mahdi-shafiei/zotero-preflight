const test = require('node:test');
const assert = require('node:assert/strict');

const { pdfTextFingerprint, attachmentTextSignals } = require('../plugin/core/duplicates');
const { normalizeComparisonText } = require('../plugin/core/common');
const { createHealthScan, attachmentFingerprint } = require('../plugin/core/health');
const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// Measured 2026-11-24 against a 390,000-record library: a scan held 25.25 GiB of strings, of a
// 26.87 GiB heap, because zoteroAttachmentToHealthSnapshot stored each attachment's extracted
// text on its snapshot and the scan holds every snapshot at once. Gecko's memory report filed
// those strings under the zone rather than the add-on's realm -- the realm read 0.114 GiB -- so
// the per-realm figure could only ever have exonerated the plugin falsely. Every consumer of that
// text needs two scalars: what identifies the PDF, and how much text there is.
const LONG = 'real extracted text '.repeat(20);
const SHORT = 'short text';

// A fixture's own arithmetic, never a literal: these are what the product's own functions say.
const LONG_LENGTH = normalizeComparisonText(LONG).length;
const SHORT_LENGTH = normalizeComparisonText(SHORT).length;

function pdfAttachment(id, key, text) {
  return {
    id,
    key,
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentText: Promise.resolve(text),
    attachmentSize: 4096,
    getField: () => '',
    getTags: () => []
  };
}

function parentItem(attachmentID) {
  return {
    id: 10,
    key: 'A',
    libraryID: 1,
    itemType: 'journalArticle',
    getAttachments: () => [attachmentID],
    getField: () => '',
    getTags: () => [],
    getCollections: () => []
  };
}

async function hydrateOne(attachment, overrides = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.Items = { get: (id) => (id === attachment.id ? attachment : null) };
  const options = { ...context.PaperReconciler.readHealthOptions(), ...overrides };
  const { snapshots } = await context.PaperReconciler.hydrateHealthItems([parentItem(attachment.id)], options);
  return snapshots[0].attachments[0];
}

test('a hydrated attachment snapshot retains no extracted text', async () => {
  const snapshot = await hydrateOne(pdfAttachment(20, 'PDF', LONG));

  // The contract: the text itself is never carried out of hydration.
  assert.equal(snapshot.text, undefined);
  assert.equal(snapshot.attachmentText, undefined);

  // And the two derived signals are there instead. A non-zero length also proves the promise was
  // awaited: an unresolved one stringifies to "[object Promise]", which normalizes to 14
  // characters and fingerprints as "" -- the regression this replaces was pinned on exactly that.
  assert.equal(snapshot.textSignals.normalizedLength, LONG_LENGTH);
  assert.equal(snapshot.textSignals.textFingerprint, pdfTextFingerprint(LONG));
  assert.match(snapshot.textSignals.textFingerprint, /^text:/);
});

test('a timed-out attachment text yields empty signals, not a retained placeholder', async () => {
  const attachment = pdfAttachment(21, 'SLOW', LONG);
  attachment.attachmentText = new Promise(() => {});
  const snapshot = await hydrateOne(attachment, { attachmentTextTimeoutMs: 20 });

  assert.equal(snapshot.text, undefined);
  assert.equal(snapshot.attachmentText, undefined);
  assert.equal(snapshot.textSignals.normalizedLength, 0);
  assert.equal(snapshot.textSignals.textFingerprint, '');
});

test('the fingerprint is the same whether it comes from signals or from raw text', () => {
  const fromSignals = attachmentFingerprint({
    key: 'PA', contentType: 'application/pdf', textSignals: attachmentTextSignals(LONG)
  });
  const fromText = attachmentFingerprint({ key: 'PA', contentType: 'application/pdf', text: LONG });

  assert.match(fromSignals, /^text:/);
  assert.equal(fromSignals, fromText);
});

test('signals alone still fall back to the stored hash below the text floor', () => {
  const fingerprint = attachmentFingerprint({
    key: 'PC', contentType: 'application/pdf', textSignals: attachmentTextSignals(SHORT), md5: 'abc123'
  });

  assert.equal(attachmentTextSignals(SHORT).textFingerprint, '', 'the fixture must be below the floor');
  assert.equal(fingerprint, 'raw:abc123');
});

test('the short and missing full-text rules fire from signals alone', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [{
      key: 'A',
      id: 10,
      libraryID: 1,
      title: 'A paper with attachments',
      tags: [],
      collections: [1],
      attachments: [
        { key: 'PS', id: 100, parentItemID: 10, contentType: 'application/pdf', size: 20, fileExists: true, textSignals: attachmentTextSignals(SHORT) },
        { key: 'PM', id: 101, parentItemID: 10, contentType: 'application/pdf', size: 30, fileExists: true, textSignals: attachmentTextSignals('') }
      ]
    }]
  });

  const titles = plan.issues.filter((issue) => issue.category === 'attachments').map((issue) => issue.title);
  assert.ok(titles.some((title) => /short full-text/i.test(title)), `expected a short full-text issue, got ${JSON.stringify(titles)}`);
  assert.ok(titles.some((title) => /missing full-text/i.test(title)), `expected a missing full-text issue, got ${JSON.stringify(titles)}`);
  assert.ok(SHORT_LENGTH > 0, 'the short fixture must have some text for the two rules to differ');
});

test('attachmentTextSignals and pdfTextFingerprint share one normalization', () => {
  for (const text of [LONG, SHORT, '', 'x'.repeat(99), 'y'.repeat(400)]) {
    assert.equal(attachmentTextSignals(text).textFingerprint, pdfTextFingerprint(text), `fingerprints diverged for a ${text.length}-character input`);
    assert.equal(attachmentTextSignals(text).normalizedLength, normalizeComparisonText(text).length, `length diverged for a ${text.length}-character input`);
  }
});
