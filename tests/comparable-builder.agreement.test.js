const test = require('node:test');
const assert = require('node:assert/strict');

const { createDuplicateRepairPlan, zoteroItemToComparable } = require('../plugin/modules/duplicates');
const { findDuplicateCandidateGroups } = require('../plugin/core/health');

// Two commands find duplicates: the health scan, and the standalone Reconcile Duplicates. They
// built the object they compare from two separate functions -- core/health.js's
// comparableFromItem and modules/duplicates.js's zoteroItemToComparable -- and the two did not
// agree. The standalone one read the DOI field raw and took Zotero's `year` field with no
// fallback to `date`, so on the same pair of items one command proposed a merge and the other
// found nothing. Nothing in the suite compared them, which is why it survived.

// A DOI stored as a URL with mixed case, against the same DOI stored bare. Zotero's `year` field
// is empty here and the year lives in `date`, which is the common shape for an imported item.
const item = (key, doi) => ({
  key,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({
    title: 'Flux shifts in green algae',
    DOI: doi,
    year: '',
    date: '2026-03-01',
    abstractNote: ''
  }[field] || '')
});

const SAME_PAPER = [
  item('AAAAAAAA', 'https://doi.org/10.1038/S41586-025-08628-5'),
  item('BBBBBBBB', '10.1038/s41586-025-08628-5')
];

test('the standalone command normalizes the DOI it compares', () => {
  const [a, b] = SAME_PAPER.map((entry) => zoteroItemToComparable(entry, () => ''));
  assert.equal(a.DOI, '10.1038/s41586-025-08628-5');
  assert.equal(b.DOI, '10.1038/s41586-025-08628-5');
});

test('the standalone command falls back to the date for the year', () => {
  const [a] = SAME_PAPER.map((entry) => zoteroItemToComparable(entry, () => ''));
  assert.equal(a.year, '2026');
});

test('the comparable still carries the item it was built from', () => {
  const [a] = SAME_PAPER.map((entry) => zoteroItemToComparable(entry, () => ''));
  assert.equal(a.raw, SAME_PAPER[0]);
});

// The defect, stated as the contract: one library, one pair, two commands, one answer.
test('both commands reach the same verdict on one pair of records', async () => {
  const scanGroups = findDuplicateCandidateGroups(SAME_PAPER);
  const plan = await createDuplicateRepairPlan(SAME_PAPER, { scope: { kind: 'selection' } });
  assert.equal(scanGroups.length, 1, 'the health scan should see one candidate group');
  assert.equal(plan.actions.length, 1, 'the standalone command should propose one merge');
  const merge = plan.actions[0].changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.ok(merge, 'the proposed action should be a merge');
  assert.equal([merge.survivor, ...merge.mergeFrom].length, 2);
});

// CONTROL: both commands must still decline a pair that is genuinely two different papers, or
// the assertion above would pass for the wrong reason.
test('CONTROL: neither command merges two unrelated records', async () => {
  const unrelated = [
    item('CCCCCCCC', '10.1038/s41586-025-08628-5'),
    {
      ...item('DDDDDDDD', '10.1234/entirely-different'),
      getField: (field) => ({
        title: 'A hydrology survey of upland catchments',
        DOI: '10.1234/entirely-different',
        year: '',
        date: '1998-01-01',
        abstractNote: ''
      }[field] || '')
    }
  ];
  assert.equal(findDuplicateCandidateGroups(unrelated).length, 0);
  const plan = await createDuplicateRepairPlan(unrelated, { scope: { kind: 'selection' } });
  assert.equal(plan.actions.length, 0);
});

// The arXiv id is the one field the two builders legitimately source differently: the scan reads
// it off a prepared snapshot, the command extracts it from the item's url and extra. The shared
// builder takes the resolver as an argument rather than growing two copies again.
test('the shared builder takes the arXiv resolver from its caller', () => {
  const [a] = SAME_PAPER.map((entry) => zoteroItemToComparable(entry, () => '2601.00001'));
  assert.equal(a.arxivId, '2601.00001');
  const [b] = SAME_PAPER.map((entry) => zoteroItemToComparable(entry, undefined));
  assert.equal(b.arxivId, '');
});
