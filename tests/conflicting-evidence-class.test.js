const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups } = require('../plugin/core/health');
const { classifyDuplicateGroup, duplicateClassWording } = require('../plugin/core/duplicate-classes');

// A shared DOI is worth 10 against a threshold of 10, so it groups two records on sight,
// and the pair-sized case -- two different papers carrying one DOI -- was once left as an
// upstream data problem with nothing to do here. A 2026-11-29 review of 1,870 records a DOI
// pipeline resolved by title is that case at scale: 75 records held another paper's DOI. Measured
// at 1b40743 through createHealthScan, the reviewed list record "Seurat" (link: Stuart 2019, Cell)
// beside the genuine SEURAT 2010 paper whose DOI it carried: one group, class sameType, MERGEABLE,
// offered as `review: mergeDuplicateItems` -- a row identical to a real duplicate's.
//
// The evidence that tells them apart is a member's OWN link contradicting the DOI it is grouped on
// (core/link-identity.js). So the group is refused as a whole, at the classifier, rather than one
// pair being vetoed in the scorer: groups are connected components, and vetoing an edge would let
// a clique larger than MAX_DUPLICATE_SET_SIZE fall apart into pieces small enough for the
// same-type branch to call MERGEABLE -- the outcome dataDefect exists to prevent. dataDefect is
// still decided first. Both duplicate paths already report a refused group.

const G = [{ lastName: 'Gribov', firstName: 'Alexander', creatorType: 'author' }];
const record = (key, fields) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title: '', url: '', DOI: '', date: '2024',
  year: '2024', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});
const LIST_RECORD = () => record('LIST0001', {
  title: 'Seurat: SEURAT: Visual analytics for the integrated analysis of microarray data', DOI: '10.1186/1755-8794-3-21',
  date: '2019', year: '2019', url: 'https://doi.org/10.1016/j.cell.2019.05.031', creators: G
});
const GENUINE = () => record('REAL0001', {
  title: 'SEURAT: Visual analytics for the integrated analysis of microarray data', DOI: '10.1186/1755-8794-3-21',
  date: '2010', year: '2010', url: 'https://doi.org/10.1186/1755-8794-3-21', creators: G
});
const MERGEABLE_PAIR = () => [
  record('M1', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp', url: 'https://doi.org/10.1000/ucomp' }),
  record('M2', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp' })
];

const mergeActions = (plan) => plan.actions.filter((action) => action.changes.some((change) => change.kind === 'mergeDuplicateItems'));

test('CONTROL: the reviewed pair still forms one group, so the class below is measuring something', () => {
  assert.equal(findDuplicateCandidateGroups([LIST_RECORD(), GENUINE()]).length, 1);
});

test('a group whose member\'s own link contradicts its DOI is not mergeable', () => {
  const [group] = findDuplicateCandidateGroups([LIST_RECORD(), GENUINE()]);
  const classified = classifyDuplicateGroup(group);
  assert.equal(classified.kind, 'conflictingEvidence');
  assert.equal(classified.mergeable, false);
});

test('the scan reports that group instead of offering the merge', async () => {
  const plan = await createHealthScan({ items: [LIST_RECORD(), GENUINE()] });
  assert.deepEqual(mergeActions(plan), [], 'no merge is offered');
  const duplicateActions = plan.actions.filter((action) => action.category === 'duplicates');
  assert.equal(duplicateActions.length, 1, 'the group is still reported');
  assert.ok(duplicateActions[0].changes.every((change) => change.kind === 'reportOnly'));
  // Its own rule, so the per-rule cap on "Duplicate records needing review" cannot hold it back.
  assert.equal(duplicateActions[0].label, 'Duplicate records whose own links disagree');
});

// The record as it actually stood: its list's link was cut to a cell.com PII url, which names no
// registrant, so its links say nothing. Its year still does -- the list's 2019 beside the DOI's
// 2010 paper. Measured on a 185,189-record library: of 861 merge offers, the only one whose members
// share one non-preprint DOI with years two or more apart was this pair, planted as a control.
test('a shared published DOI on records two or more years apart is not mergeable', () => {
  const truncatedLink = record('LIST0002', {
    title: 'Seurat: SEURAT: Visual analytics for the integrated analysis of microarray data', DOI: '10.1186/1755-8794-3-21',
    date: '2019', year: '2019', url: 'https://www.cell.com/cell/fulltext/S0092-8674(19', creators: G
  });
  const [group] = findDuplicateCandidateGroups([truncatedLink, GENUINE()]);
  assert.equal(classifyDuplicateGroup(group).kind, 'conflictingEvidence');
});

test('CONTROL: an online-first year one apart from the issue year still merges', () => {
  const early = record('E1', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp', date: '2023', year: '2023' });
  const late = record('E2', { title: 'Universal cell embeddings for comparative transcriptomics', DOI: '10.1000/ucomp', date: '2024', year: '2024' });
  assert.equal(classifyDuplicateGroup([early, late]).mergeable, true);
});

test('CONTROL: a shared preprint DOI years apart is not refused for its years', () => {
  const posted = record('P1', { title: 'A preprint posted once and revised later on', DOI: '10.1101/2020.01.14.905760', date: '2020', year: '2020', itemType: 'preprint' });
  const revised = record('P2', { title: 'A preprint posted once and revised later on', DOI: '10.1101/2020.01.14.905760', date: '2023', year: '2023', itemType: 'preprint' });
  assert.notEqual(classifyDuplicateGroup([posted, revised]).kind, 'conflictingEvidence');
});

// A preprint record and the journal record of the same work often share the journal's DOI and lie
// years apart: posted in one year, published two later. On a 185,189-record library 32 such
// groups, already refused as mixed-type pairs, were relabelled when the years were read before the
// type -- which took away their own explanation and Reconcile Duplicates' type correction. The
// years only decide a group that would otherwise merge.
test('CONTROL: a preprint and its journal record years apart keep their own class', () => {
  const preprint = record('V1', { title: 'Benchmarking joint multi-omics dimensionality reduction approaches for cancer study', DOI: '10.1038/s41467-020-20430-7', date: '2020', year: '2020', itemType: 'preprint', url: 'https://www.biorxiv.org/content/10.1101/2020.01.14.905760v1' });
  const published = record('V2', { title: 'Benchmarking joint multi-omics dimensionality reduction approaches for cancer study', DOI: '10.1038/s41467-020-20430-7', date: '2023', year: '2023' });
  assert.notEqual(classifyDuplicateGroup([preprint, published]).kind, 'conflictingEvidence');
});

test('the refused class has words of its own in the preview', () => {
  const { title, why } = duplicateClassWording('conflictingEvidence');
  assert.notEqual(title, duplicateClassWording('unclassified').title);
  assert.match(why, /link/i);
});

test('CONTROL: a genuine duplicate pair whose links agree is still offered as a merge', async () => {
  const plan = await createHealthScan({ items: MERGEABLE_PAIR() });
  assert.equal(mergeActions(plan).length, 1);
});

// More records than a set of duplicates can hold, sharing one value: still dataDefect, even when
// a member's link contradicts the value too, because that branch is decided before this one.
test('CONTROL: dataDefect is decided before conflictingEvidence', () => {
  const many = Array.from({ length: 11 }, (_, index) => record(`D${index}`, {
    title: `Record number ${index} about a shared value`, DOI: '10.1000/shared',
    url: index === 0 ? 'https://doi.org/10.1016/j.cell.2019.05.031' : ''
  }));
  assert.equal(classifyDuplicateGroup(many).kind, 'dataDefect');
});
