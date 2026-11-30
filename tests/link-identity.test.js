const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { linkConflicts } = require('../plugin/core/link-identity');
const { createHealthScan } = require('../plugin/core/health');
const { runSubScript } = require('./helpers/bootstrap-context');

// A record's own link and its DOI are two witnesses to which paper it is, and nothing compared
// them: the url and extra were read for a DOI only when the DOI field was blank (recoverableDoi).
//
// The 2026-11-29 audit of 1,870 library records a pipeline had resolved by title found 75 holding
// another paper's DOI, and the record's own link was the evidence that exposed them -- it
// confirmed 1,115 records and contradicted the wrong ones where a title check, by construction,
// could not: the resolver had written the wrong paper's title too. Two of them, as they stood
// before their repair:
//
//   EYGFAKE2  DOI 10.1186/1755-8794-3-21 (Gribov 2010, BMC)  link: its list's entry for Stuart 2019
//             Cell, 10.1016/j.cell.2019.05.031 (the record held it cut to a cell.com PII url, which
//             carries no registrant and is not compared -- see the PII control below)
//   3V3FAKE2  DOI 10.1109/34.506794 (Liu & Picard 1996, IEEE)  link doi.org/10.1002/(SICI
//             -- a Wiley SICI DOI cut short, Wold 1996 J. Chemometrics
//
// The finding is report-only and does not say which side is wrong: the record's own url can be
// the stale one.

const EYGFAKE2 = { DOI: '10.1186/1755-8794-3-21', url: 'https://doi.org/10.1016/j.cell.2019.05.031', extra: 'Paper(s): https://doi.org/10.1016/j.cell.2019.05.031 | Source: awesome-multi-omics' };
const V35FAKE2 = { DOI: '10.1109/34.506794', url: 'https://doi.org/10.1002/(SICI', extra: 'Paper(s): https://doi.org/10.1002/(SICI | Source: awesome-multi-omics' };

test('a DOI in the link from another registrant is a conflict', () => {
  const [conflict] = linkConflicts(EYGFAKE2);
  assert.equal(conflict.kind, 'doi');
  assert.equal(conflict.value, '10.1016/j.cell.2019.05.031');
});

// Measured on the library: a conference paper's DOI on the record of Nature's EchoNet-Dynamic.
test('a DOI in the link naming another paper is a conflict', () => {
  const [conflict] = linkConflicts({ DOI: '10.1109/idciot64235.2025.10914862', url: 'https://doi.org/10.1038/s41586-020-2145-8' });
  assert.equal(conflict.kind, 'doi');
});

test('a DOI in the link that the DOI field does not continue is a conflict, even cut short', () => {
  const [conflict] = linkConflicts(V35FAKE2);
  assert.equal(conflict.kind, 'doi');
  assert.equal(conflict.value, '10.1002/(sici');
});

test('an arXiv id in the link that differs from the record\'s arXiv DOI is a conflict', () => {
  const [conflict] = linkConflicts({ DOI: '10.48550/arXiv.2401.00001', url: 'https://arxiv.org/abs/2502.11057' });
  assert.equal(conflict.kind, 'arxiv');
});

// The noise an earlier review listed, and the shapes the audit confirmed, all read as agreement.
const AGREEING = [
  ['the DOI\'s own doi.org link', { DOI: '10.1038/s41586-021-03819-2', url: 'https://doi.org/10.1038/s41586-021-03819-2' }],
  ['a publisher url embedding the DOI with a viewer tail', { DOI: '10.1101/2020.01.14.905760', url: 'https://www.biorxiv.org/content/10.1101/2020.01.14.905760v1.full' }],
  ['a mirror whose path is the DOI plus .pdf', { DOI: '10.1109/34.506794', url: 'https://sci.example/pdf/10.1109/34.506794.pdf#view=FitH' }],
  ['a link DOI cut short of the record\'s', { DOI: '10.1093/bioinformatics/btx196', url: 'https://academic.oup.com/bioinformatics/article/doi/10.1093/bioinformatics/btx196/3611270' }],
  ['a different case', { DOI: '10.1002/CEM.1234', url: 'https://doi.org/10.1002/cem.1234' }],
  ['an arXiv page beside the journal DOI it was published as', { DOI: '10.1016/j.jcp.2019.07.048', url: 'https://arxiv.org/abs/1806.07366' }],
  ['an Elsevier PII beside an Elsevier DOI', { DOI: '10.1016/j.jcp.2024.112781', url: 'https://www.sciencedirect.com/science/article/pii/S0021999124000305' }],
  // All 22 PII-beside-another-registrant records on the library were society journals ScienceDirect
  // hosts under their own prefix; a PII carries no registrant, so it is never compared.
  ['a society journal hosted on ScienceDirect', { DOI: '10.1074/jbc.M111.314666', url: 'https://linkinghub.elsevier.com/retrieve/pii/S0021925820535278' }],
  ['a truncated Cell Press PII', { DOI: '10.1186/1755-8794-3-21', url: 'https://www.cell.com/cell/fulltext/S0092-8674(19' }],
  // Hosts rewrite a DOI's punctuation (all three measured on the library).
  ['the IET printing ":" as "_"', { DOI: '10.1049/cp:20030692', url: 'https://digital-library.theiet.org/content/conferences/10.1049/cp_20030692' }],
  ['a host printing "-" as "/"', { DOI: '10.51257/a-v1-re209', url: 'https://www.techniques-ingenieur.fr/doi/10.51257/a/v1/re209' }],
  ['a host dropping a dot', { DOI: '10.2312/STAG.20251327', url: 'https://diglib.eg.org/handle/10.2312/stag20251327' }],
  ['an OUP reference entry linking its work', { DOI: '10.1093/ww/9780199540884.013.U176620', url: 'http://www.ukwhoswho.com/view/10.1093/ww/9780199540891.001.0001/ww-9780199540884-e-176620' }],
  ['ACM\'s Digital Library id for a hosted paper', { DOI: '10.24963/ijcai.2019/151', url: 'https://dl.acm.org/doi/abs/10.5555/3367032.3367186' }],
  ['a preprint-server link, which the provenance check reports', { DOI: '10.1038/nbt.4096', url: 'https://www.biorxiv.org/content/10.1101/164889v1' }],
  ['a record that is itself a preprint', { DOI: '10.1101/2025.07.03.663009', url: 'https://doi.org/10.1038/s41467-025-58699-1' }],
  ['a link with no identifier', { DOI: '10.1145/3394486.3403168', url: 'https://github.com/example/tool' }],
  ['no DOI at all', { DOI: '', url: 'https://doi.org/10.1038/s41586-021-03819-2' }],
  ['the arXiv DOI\'s own abs page, with a version', { DOI: '10.48550/arXiv.2502.11057', url: 'https://arxiv.org/abs/2502.11057v2' }]
];

for (const [name, record] of AGREEING) {
  test(`CONTROL: ${name} is not a conflict`, () => {
    assert.deepEqual(linkConflicts(record), []);
  });
}

// An identifier written in prose is a reference to some work, not the record's own.
test('CONTROL: a DOI or PII in a prose note in extra is not the record\'s link', () => {
  const prose = { DOI: '10.1186/1755-8794-3-21', url: '', extra: 'Listed as: see also https://doi.org/10.1016/j.cell.2019.05.031 and S0092-8674(19)30559-8' };
  assert.deepEqual(linkConflicts(prose), []);
});

// ------------------------------------------------------------------ the scan's finding

const record = (key, fields) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title: 'A paper title for testing',
  url: '', DOI: '', date: '2024', year: '2024', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});

test('the scan reports a DOI that disagrees with its own link, and writes nothing', async () => {
  for (const fields of [EYGFAKE2, V35FAKE2]) {
    const plan = await createHealthScan({ items: [record('AAAAAAAA', fields)] });
    const issue = plan.issues.find((candidate) => candidate.title === 'DOI and its own link disagree');
    assert.ok(issue, `reported for ${fields.DOI}`);
    const action = plan.actions.find((candidate) => issue.actionIDs.includes(candidate.id));
    assert.ok(action.changes.every((change) => change.kind === 'reportOnly'), 'it never proposes a write');
    assert.equal(issue.evidence.DOI, fields.DOI);
  }
});

test('CONTROL: a record whose link agrees with its DOI gets no such finding', async () => {
  const plan = await createHealthScan({ items: [record('AAAAAAAA', AGREEING[0][1])] });
  assert.equal(plan.issues.filter((issue) => issue.title === 'DOI and its own link disagree').length, 0);
});

// Zotero loads core/link-identity.js before core/duplicate-classes.js and core/health.js, which
// read it at load time, and after the modules it reads itself.
test('the module works with only the modules Zotero has loaded before it', () => {
  const context = vm.createContext({ console });
  const target = {};
  for (const script of ['common', 'preprints', 'openalex', 'arxiv', 'duplicates', 'link-identity']) {
    runSubScript(context, target, `plugin/core/${script}.js`);
  }
  assert.equal(target.PaperReconcilerCore.linkConflicts(EYGFAKE2).length, 1);
});
