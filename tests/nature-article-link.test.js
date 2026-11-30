const test = require('node:test');
const assert = require('node:assert/strict');

const { linkConflicts } = require('../plugin/core/link-identity');
const { createHealthScan } = require('../plugin/core/health');

// A nature.com article link spells no DOI: `nature.com/articles/s42255-024-01024-9` is the path of
// DOI 10.1038/s42255-024-01024-9, so the link check never compared it with the record's DOI. Its
// path is the DOI's suffix, though, and Springer Nature also hosts Palgrave's journals there under
// their own prefix (10.1057/s41599-...), so the path is compared with the DOI's SUFFIX -- letters and
// digits only, as doisAgree compares every link -- never mapped onto 10.1038.
//
// Measured through the scan on a 185,201-record library (2026-11-29): 12 records disagree, and
// every DOI was looked up at Crossref. 3 records hold another paper's DOI (the cases below), 6 link
// another work, 2 link a related work (a ScienceDB dataset record its Scientific Data descriptor,
// an F1000 poster the later Nature Methods paper), and 1 is a Nature legacy path for the same
// article (`nbt0801_751`). A DOI cut short of its path (`10.1038/nmeth` beside `nmeth.4324`) and a
// legacy path extending its DOI (`ng881z`) agree, as doisAgree reads every link; the DOI
// registration check is what finds the cut DOI.
//
// The finding feeds the duplicate classifier's conflictingEvidence like any other link conflict, so
// a group holding such a record is refused, never merged. No maintained tool was found that
// compares a Nature article link with the record's DOI (searched 2026-11-29).

const WRONG_DOI = [
  // record title "Elucidation of genes enhancing natural product biosynthesis..."; its DOI is
  // "Effects of riboflavin deficiency and high dietary fat on hepatic lipid accumulation..."
  ['NBCFAKE2', '10.1186/s12986-023-00775-8', 'https://www.nature.com/articles/s42255-024-01024-9'],
  // "Identifying spatial single-cell-level interactions with graph transformer" (NMI); its DOI is a
  // TPAMI paper on prompt disentanglement
  ['F28FAKE2', '10.1109/TPAMI.2026.3661049', 'https://www.nature.com/articles/s42256-026-01191-2'],
  // "SweHLA..." (EJHG); its DOI is "De Novo Assembly of Two Swedish Genomes..." (Genes)
  ['FZHFAKE2', '10.3390/genes9100486', 'https://www.nature.com/articles/s41431-019-0559-2']
];

for (const [key, DOI, url] of WRONG_DOI) {
  test(`${key}: a Nature article link naming another work is a conflict`, () => {
    const [conflict] = linkConflicts({ DOI, url });
    assert.ok(conflict, 'a conflict');
    assert.equal(conflict.kind, 'Nature article');
    assert.equal(conflict.value, url.split('/articles/')[1]);
  });
}

test('a Nature link to another 10.1038 article is a conflict (53XFAKE2)', () => {
  assert.equal(linkConflicts({ DOI: '10.1038/nbt.4042', url: 'https://www.nature.com/articles/nbt.4096#supplementary-information' }).length, 1);
});

const AGREEING = [
  ['the article\'s own path', { DOI: '10.1038/s41586-021-03819-2', url: 'https://www.nature.com/articles/s41586-021-03819-2' }],
  ['a Palgrave DOI hosted at nature.com', { DOI: '10.1057/s41599-024-04044-8', url: 'https://www.nature.com/articles/s41599-024-04044-8' }],
  ['a Scientific Data path without the DOI\'s dots', { DOI: '10.1038/sdata.2016.25', url: 'https://www.nature.com/articles/sdata201625' }],
  ['a PDF of the article', { DOI: '10.1038/nbt.3383', url: 'https://www.nature.com/articles/nbt.3383.pdf' }],
  ['an .epdf sharing link', { DOI: '10.1038/s41587-023-01794-9', url: 'https://www.nature.com/articles/s41587-023-01794-9.epdf?sharing_token=abc' }],
  ['a sign-in redirect carrying the article path', { DOI: '10.1038/s41556-024-01546-0', url: 'https://idp.nature.com/authorize/casa?redirect_uri=https://www.nature.com/articles/s41556-024-01546-0&casa_token=x' }],
  ['a trailing full stop', { DOI: '10.1038/nbt.3383', url: 'https://www.nature.com/articles/nbt.3383.' }],
  ['a legacy path extending the DOI', { DOI: '10.1038/ng881', url: 'https://www.nature.com/articles/ng881z' }],
  ['a preprint record linking its published version', { DOI: '10.1101/2022.11.21.517444', url: 'https://www.nature.com/articles/s41592-023-02157-7' }],
  ['a page that is not an article', { DOI: '10.1038/s41586-021-03819-2', url: 'https://www.nature.com/nature/volumes/596' }]
];

for (const [name, record] of AGREEING) {
  test(`CONTROL: ${name} is not a conflict`, () => {
    assert.deepEqual(linkConflicts(record), []);
  });
}

const item = (key, fields) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title: 'A paper title for testing',
  url: '', DOI: '', date: '2024', year: '2024', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});

test('the scan reports it as a DOI that disagrees with its own link, and writes nothing', async () => {
  const [key, DOI, url] = WRONG_DOI[0];
  const plan = await createHealthScan({ items: [item(key, { DOI, url })] });
  const issue = plan.issues.find((candidate) => candidate.title === 'DOI and its own link disagree');
  assert.ok(issue, 'reported');
  const action = plan.actions.find((candidate) => issue.actionIDs.includes(candidate.id));
  assert.ok(action.changes.every((change) => change.kind === 'reportOnly'));
});
