const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups } = require('../plugin/core/health');

// One url on records whose DOIs name different works. A list that reuses an entry's link for the
// next entry leaves two records pointing at one paper: 9WEFAKE2 (an EAAI paper on thermofluids,
// DOI 10.1016/j.engappai.2024.108216) carried IEEE document 10433641, the link of S3NFAKE2, a
// horn-antenna paper. Both DOIs are right; one record's link is not.
//
// Measured on a 185,201-record library (2026-11-29): 92 pairs share a url with two different DOIs.
// 79 are a preprint beside its published version, a supplement or tail beside its article, or one
// DOI extending the other, and are left alone. Of the 13 left, every DOI was looked up at Crossref or
// DataCite: 10 are real (6 links to another work, 3 pairs on one generic link, and NBCFAKE2, whose
// DOI is another paper's), 2 are not (two Zenodo deposits of one post; a ResearchHub post beside its
// Nature paper), and 1 is related (an F1000 poster carrying the later Nature Methods link).
//
// Judged by title instead, the rule missed 9WEFAKE2 itself (it shares "physics-informed neural
// networks" with the horn-antenna paper), so it compares DOIs, not titles. No maintained tool was
// found that checks for this (Zotero's duplicates.js never reads url; JabRef, Linter for Zotero;
// searched 2026-11-29). A url is not a duplicate bucket key, so this changes no group.

const record = (key, DOI, url, fields = {}) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title: `A paper titled for ${key}`,
  url, DOI, date: '2024', year: '2024', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});

const LABEL = 'Report records sharing one link';
const sharedLinkActions = (plan) => plan.actions.filter((action) => action.label === LABEL);
const scan = (items) => createHealthScan({ items });

const IEEE = 'https://ieeexplore.ieee.org/abstract/document/10433641';

test('two records on one link with unrelated DOIs are reported together', async () => {
  const plan = await scan([
    record('9WEFAKE2', '10.1016/j.engappai.2024.108216', IEEE, { title: 'Combined analysis of thermofluids and electromagnetism using physics-informed neural networks' }),
    record('S3NFAKE2', '10.1109/lawp.2024.3365690', IEEE, { title: 'Inverse design method for horn antennas based on knowledge-embedded physics-informed neural networks' })
  ]);
  const [action] = sharedLinkActions(plan);
  assert.ok(action, 'reported');
  assert.deepEqual(action.itemRefs.map((ref) => ref.key).sort(), ['9WEFAKE2', 'S3NFAKE2']);
  assert.ok(action.changes.every((change) => change.kind === 'reportOnly'), 'report only');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(action.id));
  assert.equal(issue.title, 'Records share one link but carry different DOIs');
  assert.equal(issue.evidence.url, IEEE);
  assert.deepEqual([...issue.evidence.DOIs].sort(), ['10.1016/j.engappai.2024.108216', '10.1109/lawp.2024.3365690']);
});

test('a record carrying a link that belongs to another record\'s DOI is reported', async () => {
  const url = 'https://www.nature.com/articles/s42255-024-01024-9';
  const plan = await scan([record('NBCFAKE2', '10.1186/s12986-023-00775-8', url), record('WNSFAKE2', '10.1038/s42255-024-01024-9', url)]);
  assert.equal(sharedLinkActions(plan).length, 1);
});

test('only the records whose DOIs conflict are named, not a version beside them', async () => {
  const url = 'https://example.org/paper/42';
  const plan = await scan([
    record('PUBLISH1', '10.1000/journal.42', url),
    record('PREPRIN1', '10.1101/2024.01.01.000042', url, { itemType: 'preprint' }),
    record('OTHERWK1', '10.2000/another.work', url)
  ]);
  const [action] = sharedLinkActions(plan);
  assert.deepEqual(action.itemRefs.map((ref) => ref.key).sort(), ['OTHERWK1', 'PUBLISH1']);
});

const CONTROLS = [
  ['a preprint and its published version on one arXiv link', [
    record('ARXIVPRE', '10.48550/arXiv.2501.18708', 'http://arxiv.org/abs/2501.18708', { itemType: 'preprint' }),
    record('JOURNAL1', '10.1142/S0218202525500125', 'http://arxiv.org/abs/2501.18708')]],
  ['an article and its supporting-information deposit', [
    record('ARTICLE1', '10.1021/acs.jctc.5c00784', 'https://openreview.net/forum?id=nbEL4JhOLi'),
    record('SUPPORT1', '10.1021/acs.jctc.5c00784.s001', 'https://openreview.net/forum?id=nbEL4JhOLi')]],
  ['an article and its IEEE media deposit', [
    record('ARTICLE2', '10.1109/tpami.2025.3548673', 'https://ieeexplore.ieee.org/abstract/document/10916840'),
    record('MEDIA001', '10.1109/tpami.2025.3548673/mm1', 'https://ieeexplore.ieee.org/abstract/document/10916840')]],
  ['an eLife reviewed preprint and its version', [
    record('ELIFE001', '10.7554/eLife.89679', 'https://elifesciences.org/reviewed-preprints/89679'),
    record('ELIFE002', '10.7554/eLife.89679.2', 'https://elifesciences.org/reviewed-preprints/89679')]],
  ['records sharing one DOI as well as the link', [
    record('SAMEDOI1', '10.1000/same', 'https://example.org/x'), record('SAMEDOI2', '10.1000/same', 'https://example.org/x')]],
  ['a record with no DOI beside one with a DOI', [
    record('NODOI001', '', 'https://example.org/y'), record('HASDOI01', '10.1000/y', 'https://example.org/y')]],
  ['different DOIs on different links', [
    record('APART001', '10.1000/a', 'https://example.org/a'), record('APART002', '10.1000/b', 'https://example.org/b')]],
  ['a bare site link with no path', [
    record('SITEONL1', '10.1000/c', 'https://www.example.org/'), record('SITEONL2', '10.1000/d', 'https://www.example.org/')]]
];

for (const [name, items] of CONTROLS) {
  test(`CONTROL: ${name} is not reported`, async () => {
    assert.deepEqual(sharedLinkActions(await scan(items)), []);
  });
}

test('CONTROL: sharing a link does not group records as duplicates', () => {
  const items = [
    record('9WEFAKE2', '10.1016/j.engappai.2024.108216', IEEE, { title: 'Combined analysis of thermofluids and electromagnetism using physics-informed neural networks' }),
    record('S3NFAKE2', '10.1109/lawp.2024.3365690', IEEE, { title: 'Inverse design method for horn antennas based on knowledge-embedded physics-informed neural networks' })
  ];
  assert.deepEqual(findDuplicateCandidateGroups(items), []);
});
