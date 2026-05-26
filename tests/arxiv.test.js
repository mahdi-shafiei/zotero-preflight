const test = require('node:test');
const assert = require('node:assert/strict');

const { extractArxivId, buildArxivPdfUrl, mergeArxivMetadata } = require('../plugin/core/arxiv');

test('extractArxivId parses modern abs URL', () => {
  assert.equal(extractArxivId({ url: 'https://arxiv.org/abs/2401.12345v2', extra: '' }), '2401.12345');
});

test('extractArxivId parses legacy arXiv id in extra field', () => {
  assert.equal(extractArxivId({ url: '', extra: 'arXiv:hep-th/9901001v3' }), 'hep-th/9901001');
});

test('extractArxivId returns null when no id found', () => {
  assert.equal(extractArxivId({ url: 'https://example.com', extra: 'notes' }), null);
});

test('buildArxivPdfUrl returns canonical pdf url', () => {
  assert.equal(buildArxivPdfUrl('2401.12345'), 'https://arxiv.org/pdf/2401.12345.pdf');
});

test('mergeArxivMetadata overlays only non-empty incoming fields', () => {
  const current = { title: 'Old', DOI: '', abstractNote: 'existing' };
  const incoming = { title: 'New', DOI: '10.1000/test', abstractNote: '' };
  assert.deepEqual(mergeArxivMetadata(current, incoming), {
    title: 'New',
    DOI: '10.1000/test',
    abstractNote: 'existing'
  });
});
