const test = require('node:test');
const assert = require('node:assert/strict');

const { groupDuplicates } = require('../plugin/core/duplicates');

test('groupDuplicates returns connected components (transitive matches)', () => {
  // The shared title carries three content words on purpose: a shorter one earns no title
  // weight, so the B~C title+year edge this test depends on would not exist.
  const items = [
    { key: 'A', title: 'Paper A variations', DOI: '10.1/shared', year: '2020', arxivId: '' },
    { key: 'B', title: 'Paper A variations', DOI: '10.1/shared', year: '2021', arxivId: '' },
    { key: 'C', title: 'Paper A variations', DOI: '', year: '2021', arxivId: '' }
  ];

  // A~B by DOI, B~C by title+year; transitivity should place A,B,C in one group
  const groups = groupDuplicates(items, 8);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((i) => i.key).sort(), ['A', 'B', 'C']);
});
