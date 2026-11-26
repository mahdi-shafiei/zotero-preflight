const test = require('node:test');
const assert = require('node:assert/strict');

const { assessPdfMerge, PDF_MERGE_RECORDS } = require('../plugin/modules/e2e-driver');

// What readPdfMergeOutcome stores for a merge that did what the preview said: record R1 survives,
// R2 is trashed, the preview keeps P2 (the copy on the trashed record) and trashes P1.
function passing(overrides = {}) {
  return {
    ran: true,
    planned: true,
    seededKeys: { records: ['R1', 'R2'], pdfs: ['P1', 'P2'], annotations: ['A1', 'A2'] },
    summary: { applied: 1, failed: 0, results: [] },
    survivor: 'R1',
    mergeFrom: ['R2'],
    keep: 'P2',
    trash: ['P1'],
    keptFromTrashedRecord: true,
    deleted: ['P1', 'R2'],
    pdfParent: { P1: 'R1', P2: 'R1' },
    annotationParents: ['P2', 'P2'],
    replacedRecorded: true,
    ...overrides
  };
}

test('the PDF-merge leg seeds one pair', () => {
  assert.equal(PDF_MERGE_RECORDS, 2);
});

test('a merge that keeps the previewed copy with every annotation on it passes', () => {
  assert.equal(assessPdfMerge(passing()), true);
});

test('a merge that trashes every copy of the PDF fails', () => {
  assert.equal(assessPdfMerge(passing({ deleted: ['P1', 'P2', 'R2'] })), false);
});

test('a merge that keeps a copy other than the previewed one fails', () => {
  assert.equal(assessPdfMerge(passing({ deleted: ['P2', 'R2'] })), false);
});

test('a merge that leaves an annotation on the trashed copy fails', () => {
  assert.equal(assessPdfMerge(passing({ annotationParents: ['P1', 'P2'] })), false);
});

test('a merge whose kept copy is not under the surviving record fails', () => {
  assert.equal(assessPdfMerge(passing({ pdfParent: { P1: 'R1', P2: 'R2' } })), false);
});

test('a seed whose preview keeps the surviving record\'s own copy fails, as it misses the shape under test', () => {
  assert.equal(assessPdfMerge(passing({ keptFromTrashedRecord: false })), false);
});

test('a merge that records no replaced copy fails', () => {
  assert.equal(assessPdfMerge(passing({ replacedRecorded: false })), false);
});

test('a merge that failed or applied nothing fails', () => {
  assert.equal(assessPdfMerge(passing({ summary: { applied: 0, failed: 1, results: [] } })), false);
});

test('a scan that offers no PDF merge fails', () => {
  assert.equal(assessPdfMerge({ ran: true, planned: false }), false);
});

test('a host that cannot seed a PDF is left to run-zotero-e2e.sh to refuse', () => {
  assert.equal(assessPdfMerge({ ran: false, reason: 'node fakes' }), true);
});
