const test = require('node:test');
const assert = require('node:assert/strict');

const { extractArxivId } = require('../plugin/core/arxiv');

test('extractArxivId parses pdf URLs and strips version suffix', () => {
  const id = extractArxivId({
    url: 'https://arxiv.org/pdf/2401.12345v3.pdf',
    extra: ''
  });
  assert.equal(id, '2401.12345');
});
