const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, normalizeDoi, isDuplicateMergeCandidate, doiTailParent } = require('../plugin/core/health');

// Normalize DOI is a SAFE, pre-ticked repair that OVERWRITES the DOI field. For a field holding a
// publisher URL it extracted whatever followed the DOI, so the junk a URL carries after the
// identifier was written into the field as part of it. Measured through createHealthScan at
// 1b40743, each as `safe Normalize DOI`, `overwrite=true`:
//
//   journals.plos.org/...file?id=10.1371/journal.pone.0271395&type=printable
//     -> 10.1371/journal.pone.0271395&type=printable
//   academic.oup.com/.../doi/10.1093/bioinformatics/btx196/3611270/Removal-of-Batch-Effects
//     -> 10.1093/bioinformatics/btx196/3611270/removal-of-batch-effects
//   pubs.acs.org/doi/suppl/10.1021/acs.jproteome.7b00595/suppl_file/pr7b00595_si_001.pdf
//     -> 10.1021/acs.jproteome.7b00595/suppl_file/pr7b00595_si_001
//
// None of the three is a registered DOI. The same three values sat in bare DOI fields in the
// 2026-11-29 audit (records 3JUFAKE2, A9AFAKE2, NLSFAKE2), where the scan said nothing at all.
//
// The rules are anchored to the registrant that mints the shape, and kept out of normalizeDoi,
// because 1c93a44 had to stop the DOI rules cutting real DOIs short. A looser rule measured on
// Crossref samples: `10.1093/<one segment>/<digits>` cuts 132 of 390 real OUP DOIs (Oxford English
// Dictionary and ODNB components such as 10.1093/oed/9829002802); an unanchored numeric-tail rule
// cuts 10.1209/0295-5075/91/18001 (EPL) and Wiley's 10.1002/jbmr.4793/v2/decision1.

const record = (key, DOI) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title: 'A paper title for testing',
  url: '', DOI, date: '2024', year: '2024', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: []
});

async function doiActions(DOI) {
  const plan = await createHealthScan({ items: [record('AAAAAAAA', DOI)] });
  return plan.actions.filter((action) => action.changes.some((change) => change.fields && 'DOI' in change.fields));
}

const TAILS = [
  ['a PLOS printable query tail', 'https://journals.plos.org/plosone/article/file?id=10.1371/journal.pone.0271395&type=printable', '10.1371/journal.pone.0271395'],
  ['an OUP article-id tail', 'https://academic.oup.com/bioinformatics/article-abstract/doi/10.1093/bioinformatics/btx196/3611270/Removal-of-Batch-Effects', '10.1093/bioinformatics/btx196'],
  ['a bare OUP article-id tail', '10.1093/bioinformatics/btx196/3611270/Removal-of-Batch-Effects-using-Distribution', '10.1093/bioinformatics/btx196'],
  ['a bare OUP numeric tail', '10.1093/bib/bbz144/5669856', '10.1093/bib/bbz144']
];

// Reported, not repaired: removing the tail would be a new write, and this is a fix that only ever
// writes less. The report names the DOI before the tail so the field can be corrected by hand.
for (const [name, DOI, parent] of TAILS) {
  test(`${name} is never written; it is reported naming the DOI before the tail`, async () => {
    assert.deepEqual(await doiActions(DOI), [], 'nothing writes the DOI field');
    const plan = await createHealthScan({ items: [record('AAAAAAAA', DOI)] });
    const issue = plan.issues.find((candidate) => candidate.title === 'DOI carries a URL tail');
    assert.ok(issue, 'reported');
    assert.equal(issue.evidence.doiBeforeTail, parent);
    const action = plan.actions.find((candidate) => issue.actionIDs.includes(candidate.id));
    assert.ok(action.changes.every((change) => change.kind === 'reportOnly'));
  });
}

test('an ACS supporting-information file is a supplementary record, not a DOI to normalize', async () => {
  for (const DOI of ['http://pubs.acs.org/doi/suppl/10.1021/acs.jproteome.7b00595/suppl_file/pr7b00595_si_001.pdf',
    '10.1021/acs.jproteome.7b00595/suppl_file/pr7b00595_si_001']) {
    assert.deepEqual(await doiActions(DOI), [], `nothing is written for ${DOI}`);
    const plan = await createHealthScan({ items: [record('AAAAAAAA', DOI)] });
    const supplementary = plan.issues.find((issue) => issue.title === 'Supplementary record');
    assert.ok(supplementary, 'reported as a supplementary record');
    assert.match(JSON.stringify(supplementary), /10\.1021\/acs\.jproteome\.7b00595/, 'naming the article it belongs to');
    assert.equal(isDuplicateMergeCandidate(record('AAAAAAAA', DOI)), false, 'and kept out of merging');
  }
});

// Real DOIs shaped like the tails. Each was measured against the anchored rules.
const REAL = [
  '10.1093/oed/9829002802', '10.1093/ref:odnb/86863', '10.1093/law/9780199654635.003.0001',
  '10.1093/pnasnexus/pgad147', '10.1093/bioinformatics/btx196', '10.1209/0295-5075/91/18001',
  '10.1002/jbmr.4793/v2/decision1', '10.1111/jeb.13704/v2/review2', '10.1371/journal.pone.0271395',
  '10.1021/acs.jproteome.7b00595', '10.1002/(sici)1099-128x(199609)10:5/6<463::aid-cem445>3.0.co;2-l'
];

test('CONTROL: real DOIs shaped like the tails are not read as tails', () => {
  for (const DOI of REAL) assert.equal(doiTailParent(normalizeDoi(DOI)), null, DOI);
});

test('CONTROL: a doi.org URL around a clean DOI is still normalized, safe, as before', async () => {
  const [action] = await doiActions('https://doi.org/10.1093/bioinformatics/btx196');
  assert.equal(action.risk, 'safe');
  assert.equal(action.changes[0].fields.DOI, '10.1093/bioinformatics/btx196');
});
