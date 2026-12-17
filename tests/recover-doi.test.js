const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, supplementaryParentDoi } = require('../plugin/core/health');

// Two recoveries of the same shape: the item already carries enough to recover an
// identifier, and the scan reported the absence instead of proposing the fill.
//
// A DOI in the URL: core/preprints.js has extractDoi and it works -- on
// https://www.nature.com/articles/10.1038/s41586-025-08628-5 it returns
// 10.1038/s41586-025-08628-5 -- but addMetadataIssues never consulted it, so the only finding was
// "Missing DOI" with a reportOnly action and nothing to apply.
//
// A supplementary DOI's parent: a supplementary DOI identifies its parent article. ACS's .s001, IEEE's /mm1 and eLife's .sa1
// are suffixes ON the article's own identifier, and those records "inherit the article's title but
// carry no authors". Detecting one and excluding it from merge candidacy, which is all that
// happened before, leaves a dead record; deriving the parent turns it into a correct one.
//
// The evidence rule is taken from the cited pipeline: an identifier taken from the URL is
// authoritative and is NOT subjected to a title check, because only title-searched results can
// silently return the wrong paper. So this proposes the DOI it found without a corroborating
// lookup -- and, being a repair plan, shows it before anything is written.

const snapshot = (fields) => ({
  key: 'AAAAAAAA',
  id: 1,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({ title: 'Flux shifts in green algae', date: '2026-01-01', ...fields }[field] || ''),
  getTags: () => [],
  getCollections: () => []
});

async function doiActions(item) {
  const plan = await createHealthScan({ items: [item], scope: { kind: 'selection', libraryID: 1 } });
  return plan.actions
    .flatMap((action) => action.changes.map((change) => ({ label: action.label, risk: action.risk, change })))
    .filter((entry) => entry.change.kind === 'setFields' && entry.change.fields && 'DOI' in entry.change.fields);
}

test('a DOI sitting in the url is proposed as a fill', async () => {
  const found = await doiActions(snapshot({ DOI: '', url: 'https://www.nature.com/articles/10.1038/s41586-025-08628-5' }));
  assert.equal(found.length, 1);
  assert.equal(found[0].change.fields.DOI, '10.1038/s41586-025-08628-5');
  assert.equal(found[0].risk, 'review', 'a recovered identifier is reviewed, not applied as safe');
});

test('a DOI sitting in extra is proposed as a fill', async () => {
  const found = await doiActions(snapshot({ DOI: '', extra: 'DOI: 10.1038/s41586-025-08628-5' }));
  assert.equal(found.length, 1);
  assert.equal(found[0].change.fields.DOI, '10.1038/s41586-025-08628-5');
});

test('the finding says the DOI can be recovered, not merely that it is missing', async () => {
  const plan = await createHealthScan({
    items: [snapshot({ DOI: '', url: 'https://doi.org/10.1038/s41586-025-08628-5' })],
    scope: { kind: 'selection', libraryID: 1 }
  });
  assert.ok(plan.issues.some((issue) => /recover/i.test(issue.title)), JSON.stringify(plan.issues.map((i) => i.title)));
  assert.ok(!plan.issues.some((issue) => issue.title === 'Missing DOI'), 'it is no longer merely missing');
});

test('CONTROL: an item with nothing to recover from still reports a missing DOI', async () => {
  const plan = await createHealthScan({
    items: [snapshot({ DOI: '', url: 'https://example.org/no-doi-here' })],
    scope: { kind: 'selection', libraryID: 1 }
  });
  assert.ok(plan.issues.some((issue) => issue.title === 'Missing DOI'));
  assert.equal((await doiActions(snapshot({ DOI: '', url: 'https://example.org/no-doi-here' }))).length, 0);
});

test('CONTROL: an item that already has a DOI is untouched', async () => {
  const found = await doiActions(snapshot({ DOI: '10.1038/s41586-025-08628-5', url: 'https://www.nature.com/articles/10.1038/other' }));
  assert.equal(found.length, 0);
});

// The parent is derived from the suffix convention that identified the record.
test('a supplementary DOI yields its parent article DOI', () => {
  assert.equal(supplementaryParentDoi('10.1021/acs.jcim.6c00286.s001'), '10.1021/acs.jcim.6c00286');
  assert.equal(supplementaryParentDoi('10.1371/journal.pone.0123456.s002'), '10.1371/journal.pone.0123456');
  assert.equal(supplementaryParentDoi('10.1109/tpami.2026.3726307/mm1'), '10.1109/tpami.2026.3726307');
  assert.equal(supplementaryParentDoi('10.7554/elife.12345.sa1'), '10.7554/elife.12345');
  assert.equal(supplementaryParentDoi('10.7554/elife.12345.2.sa2'), '10.7554/elife.12345.2');
});

test('CONTROL: a DOI that is not supplementary has no parent to derive', () => {
  for (const doi of ['10.1038/s41586-025-08628-5', '10.1198/tech.2004.s749', '', 'not a doi']) {
    assert.equal(supplementaryParentDoi(doi), null, `must not derive a parent from: ${doi}`);
  }
});

test('a supplementary record is told what its parent is', async () => {
  const plan = await createHealthScan({
    items: [snapshot({ DOI: '10.1021/acs.jcim.6c00286.s001', title: 'Flux shifts in green algae' })],
    scope: { kind: 'selection', libraryID: 1 }
  });
  const issue = plan.issues.find((entry) => /supplementary/i.test(entry.title));
  assert.ok(issue, JSON.stringify(plan.issues.map((i) => i.title)));
  assert.equal(issue.evidence.parentDOI, '10.1021/acs.jcim.6c00286');
  const action = plan.actions.find((entry) => entry.id === issue.actionIDs[0]);
  assert.deepEqual(action.changes.map((change) => change.kind), ['reportOnly'], 'reported, not rewritten');
});
