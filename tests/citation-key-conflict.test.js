const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// A record can hold two citation keys: Zotero 10's native field, and a `Citation Key:` line in
// Extra. Zotero uses the field and leaves the line in place once the field is set
// (Zotero.Utilities.Internal.extractExtraFields skips a field that already has a value), so when
// the two differ, anything that still reads the line -- an export, a script, a citation added
// before the field existed -- cites the record under a key Zotero no longer answers to.
//
// Measured on the maintainer's library copy (184,924 regular, non-deleted records; global schema
// 44): 109 records hold both, and 54 of those hold two different keys -- most a disambiguating
// suffix on one side only (`wangQSparseAllLarge2024a` against `wangQSparseAllLarge2024`).
//
// Which key is right is the user's call: either may be the one their manuscripts cite. So this is
// reported and never rewritten.

const record = (key, fields = {}) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'journalArticle',
  deleted: false,
  title: `A distinct paper about subject ${key}`,
  date: '2024',
  DOI: `10.1/${key.toLowerCase()}`,
  publicationTitle: 'Journal',
  extra: '',
  citationKey: '',
  tags: [],
  collections: [1],
  ...fields
});

async function citationFindings(items) {
  const plan = await createHealthScan({ items, scope: { kind: 'selection', libraryID: 1 } });
  return {
    actions: plan.actions.filter((action) => action.category === 'citationKeys'),
    issues: plan.issues.filter((issue) => issue.category === 'citationKeys')
  };
}

const conflicts = ({ issues }) => issues.filter((issue) => /conflicting/i.test(issue.title));

test('a field key and a different Extra key are reported as conflicting', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'wangQSparseAllLarge2024a', extra: 'Citation Key: wangQSparseAllLarge2024' })
  ]);
  const [issue] = conflicts(found);
  assert.ok(issue, 'two different keys on one record must be reported');
  assert.equal(issue.severity, 'warning');
  assert.equal(issue.evidence.fieldKey, 'wangQSparseAllLarge2024a');
  assert.equal(issue.evidence.extraKey, 'wangQSparseAllLarge2024');
  assert.deepEqual(issue.itemRefs.map((ref) => ref.key), ['A']);
});

test('the conflict is reported only, never rewritten', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'smith2024a', extra: 'Citation Key: smith2024' })
  ]);
  const [issue] = conflicts(found);
  const actions = found.actions.filter((action) => issue.actionIDs.includes(action.id));
  assert.equal(actions.length, 1);
  assert.ok(actions[0].changes.every((change) => change.kind === 'reportOnly'));
  const reason = actions[0].changes[0].reason;
  assert.match(reason, /smith2024a/);
  assert.match(reason, /smith2024(?!a)/);
  const writes = found.actions.flatMap((action) => action.changes).filter((change) => change.kind !== 'reportOnly');
  assert.deepEqual(writes, [], 'neither key is a valid repair the plugin may choose');
});

test('CONTROL: the same key in both places is not a conflict', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'smith2024', extra: 'PMID: 1\nCitation Key: smith2024' })
  ]);
  assert.deepEqual(conflicts(found), []);
  // The repeated line is redundant rather than conflicting (citation-key-extra-line.test.js).
  assert.deepEqual(found.issues.map((issue) => issue.title), ['Redundant citation key line']);
});

test('CONTROL: a key in only one place is not a conflict', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'smith2024' }),
    record('B', { extra: 'Citation Key: jones2024' })
  ]);
  assert.deepEqual(conflicts(found), []);
});

// BibTeX keys are case-sensitive, so a difference of case is a different key. (None of the 54 on
// the library copy differs only in case; this pins the comparison rather than a measured case.)
test('keys that differ only in case conflict', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'Smith2024', extra: 'Citation Key: smith2024' })
  ]);
  assert.equal(conflicts(found).length, 1);
});

// The Extra line is ignored by Zotero once the field is set, so it must not create a duplicate
// group with another record's field key either.
test('the Extra key of a conflicting record does not join a duplicate group', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'smith2024a', extra: 'Citation Key: smith2024' }),
    record('B', { citationKey: 'smith2024' })
  ]);
  assert.equal(conflicts(found).length, 1);
  assert.equal(found.issues.filter((issue) => /duplicate/i.test(issue.title)).length, 0);
});

test('a conflicting record with a malformed field key is reported for both', async () => {
  const found = await citationFindings([
    record('A', { citationKey: 'bad key!', extra: 'Citation Key: smith2024' })
  ]);
  assert.equal(conflicts(found).length, 1);
  assert.equal(found.issues.filter((issue) => /malformed/i.test(issue.title)).length, 1);
});
