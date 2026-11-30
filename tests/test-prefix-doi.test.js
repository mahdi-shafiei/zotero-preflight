const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// Crossref keeps the prefix 10.5555 for testing: "a prefix that we use for testing" (G. Bilder,
// "DOI-like strings and fake DOIs", Crossref blog, 2016-06-29), and 10.5555/12345678 is
// registered to a fake article in a fake journal. ACM's Digital Library also prints
// `10.5555/<id>` for papers it cross-lists from other publishers. Either way the value names no
// real work, registered or not -- so the finding says that, rather than "not registered".
//
// Measured on a 185,201-record library (2026-11-29): 19 records held a 10.5555 value in the DOI
// field, all ACM ids (NeurIPS 2020, ICML 2020, JMLR, AAMAS), and every one answered 404 /
// responseCode 100 at doi.org's handle API. The scan reported none of them: each passes the DOI
// pattern (Crossref's 2015 regex and Zotero's cleanDOI accept them too).

const record = (key, DOI, fields = {}) => ({
  key, id: key, libraryID: 1, itemType: 'conferencePaper', deleted: false, title: 'A paper title for testing',
  url: '', DOI, date: '2020', year: '2020', abstractNote: '', extra: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});

const TITLE = 'DOI uses a test prefix';
const findIssue = (plan) => plan.issues.find((issue) => issue.title === TITLE);

for (const DOI of ['10.5555/3495724.3496237', '10.5555/2048943', 'https://doi.org/10.5555/3524938.3525722', '10.5555/12345678']) {
  test(`${DOI} is reported as naming no real work`, async () => {
    const plan = await createHealthScan({ items: [record('ACMID001', DOI)] });
    const issue = findIssue(plan);
    assert.ok(issue, 'reported');
    assert.equal(issue.evidence.DOI, DOI);
    const action = plan.actions.find((candidate) => issue.actionIDs.includes(candidate.id));
    assert.ok(action.changes.every((change) => change.kind === 'reportOnly'), 'report only');
  });
}

test('a test-prefix DOI is never written, not even normalized', async () => {
  const plan = await createHealthScan({ items: [record('ACMID002', 'https://doi.org/10.5555/3524938.3525722')] });
  const writes = plan.actions.filter((action) => action.changes.some((change) => change.fields && 'DOI' in change.fields));
  assert.deepEqual(writes, []);
});

test('CONTROL: a registered NeurIPS DOI under another prefix is not reported', async () => {
  const plan = await createHealthScan({ items: [record('NEURIPS1', '10.52202/079017-4033')] });
  assert.equal(findIssue(plan), undefined);
});

test('CONTROL: a 10.5555 string elsewhere in the DOI is not the prefix', async () => {
  const plan = await createHealthScan({ items: [record('OTHER001', '10.1000/10.5555.abc')] });
  assert.equal(findIssue(plan), undefined);
});
