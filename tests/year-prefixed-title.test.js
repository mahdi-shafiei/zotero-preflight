const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// A list that writes "2017. <title>" for each entry leaves the year in the title when its entries
// are imported. Measured on a 185,201-record library (2026-11-29): 4 records, all from such lists,
// e.g. "2017. Differential analysis of RNA-seq incorporating quantification uncertainty", whose
// registered title (10.1038/nmeth.4324) has no year. No maintained tool was found that checks for
// this (Linter for Zotero, JabRef, Better BibTeX, Zotero core; searched 2026-11-29).
//
// Reported, not repaired: removing it would be a new write.

const record = (key, title) => ({
  key, id: key, libraryID: 1, itemType: 'journalArticle', deleted: false, title,
  url: '', DOI: '', date: '2017', year: '2017', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: []
});

const TITLE = 'Title starts with a year';
const scanIssue = async (title) => (await createHealthScan({ items: [record('YEARTITL', title)] })).issues
  .find((issue) => issue.title === TITLE);

const MEASURED = [
  ['2017. Differential analysis of RNA-seq incorporating quantification uncertainty', 'Differential analysis of RNA-seq incorporating quantification uncertainty'],
  ['2021. Characterizing RNA stability genome-wide through combined analysis of PRO-seq and RNA-seq data', 'Characterizing RNA stability genome-wide through combined analysis of PRO-seq and RNA-seq data'],
  ['2019. Modular and efficient pre-processing of single-cell RNA-seq', 'Modular and efficient pre-processing of single-cell RNA-seq']
];

for (const [title, withoutYear] of MEASURED) {
  test(`"${title.slice(0, 30)}..." is reported, naming the title without the year`, async () => {
    const plan = await createHealthScan({ items: [record('YEARTITL', title)] });
    const issue = plan.issues.find((candidate) => candidate.title === TITLE);
    assert.ok(issue, 'reported');
    assert.equal(issue.evidence.withoutYear, withoutYear);
    const action = plan.actions.find((candidate) => issue.actionIDs.includes(candidate.id));
    assert.ok(action.changes.every((change) => change.kind === 'reportOnly'), 'report only');
  });
}

for (const title of ['2001: A Space Odyssey and the history of film', '2019 Novel Coronavirus outbreak in Wuhan',
  '1984 revisited: surveillance and the state', 'Results of the 2017. season', '3.14. Pi in practice']) {
  test(`CONTROL: "${title}" is not reported`, async () => {
    assert.equal(await scanIssue(title), undefined);
  });
}
