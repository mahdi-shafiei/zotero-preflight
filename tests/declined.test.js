const test = require('node:test');
const assert = require('node:assert/strict');

const { declinedKey, filterDeclinedFromPlan, declinedKeysFor } = require('../plugin/core/declined');

// Declined findings. Every finding was re-proposed on every scan, because the plugin had no persistence
// of any kind -- measured: zero Prefs.set, zero SyncedSettings, zero file writes anywhere in
// plugin/ outside the e2e driver's result file.
//
// What identifies a finding well enough to suppress it is the whole problem, and the obvious
// answer is wrong. The action id looks stable -- `metadata-recover-doi-1:AAAAAAAA` is derived from
// the item -- and 31 of the 33 action ids in this plugin are. The other two are not:
//
//     core/health.js:801       const actionID = `duplicates-${i + 1}`;
//     modules/duplicates.js:127  const actionID = `duplicates-${index + 1}`;
//
// Those are positional. Declining `duplicates-3` would suppress whichever group happened to be
// third on the NEXT scan, which is a different set of records. So the key is built from what the
// action is ABOUT -- the items it names -- and from what it would WRITE, so that a changed
// proposal is a new question rather than a silenced one.

const ref = (key) => ({ key, libraryID: 1 });

const action = (overrides = {}) => ({
  id: 'metadata-recover-doi-1:AAAAAAAA',
  category: 'metadata',
  risk: 'review',
  label: 'Fill DOI from the item',
  itemRefs: [ref('AAAAAAAA')],
  changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1/x' } }],
  ...overrides
});

// ------------------------------------------------------------------ the key

test('the same finding on the same record yields the same key', () => {
  assert.equal(declinedKey(action()), declinedKey(action()));
});

// The reason the action id is not the key.
test('two duplicate groups with positional ids get different keys', () => {
  const first = action({
    id: 'duplicates-1',
    category: 'duplicates',
    itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')],
    changes: [{ kind: 'mergeDuplicateItems', survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: {} }]
  });
  const second = action({
    id: 'duplicates-1',
    category: 'duplicates',
    itemRefs: [ref('CCCCCCCC'), ref('DDDDDDDD')],
    changes: [{ kind: 'mergeDuplicateItems', survivor: ref('CCCCCCCC'), mergeFrom: [ref('DDDDDDDD')], updates: {} }]
  });
  assert.notEqual(declinedKey(first), declinedKey(second), 'same id, different records');
});

test('the same duplicate group keeps its key when the scan finds it in another position', () => {
  const asFirst = action({ id: 'duplicates-1', category: 'duplicates', itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')], changes: [{ kind: 'mergeDuplicateItems', survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: {} }] });
  const asThird = action({ id: 'duplicates-3', category: 'duplicates', itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')], changes: [{ kind: 'mergeDuplicateItems', survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: {} }] });
  assert.equal(declinedKey(asFirst), declinedKey(asThird));
});

test('the order the items are listed in does not change the key', () => {
  const one = action({ itemRefs: [ref('AAAAAAAA'), ref('BBBBBBBB')] });
  const other = action({ itemRefs: [ref('BBBBBBBB'), ref('AAAAAAAA')] });
  assert.equal(declinedKey(one), declinedKey(other));
});

// A declined proposal is declined; a DIFFERENT proposal about the same field is a new question.
test('a changed value yields a different key, so the user is asked again', () => {
  const first = action({ changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1/x' } }] });
  const second = action({ changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1/y' } }] });
  assert.notEqual(declinedKey(first), declinedKey(second));
});

test('a different field on the same record is a different question', () => {
  const doi = action({ changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1/x' } }] });
  const title = action({ changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { title: 'A title' } }] });
  assert.notEqual(declinedKey(doi), declinedKey(title));
});

// JSON.stringify is key-order dependent, so the fingerprint has to be canonical or the same
// proposal would hash differently depending on how the planner happened to build the object.
test('the key does not depend on the order of keys inside the change', () => {
  const one = action({ changes: [{ kind: 'setFields', itemRef: ref('AAAAAAAA'), fields: { DOI: '10.1/x', title: 'T' } }] });
  const other = action({ changes: [{ kind: 'setFields', fields: { title: 'T', DOI: '10.1/x' }, itemRef: ref('AAAAAAAA') }] });
  assert.equal(declinedKey(one), declinedKey(other));
});

test('the category separates two findings that would otherwise look alike', () => {
  const metadata = action({ category: 'metadata', changes: [{ kind: 'reportOnly', itemRef: ref('AAAAAAAA'), reason: 'missing DOI' }] });
  const attachments = action({ category: 'attachments', changes: [{ kind: 'reportOnly', itemRef: ref('AAAAAAAA'), reason: 'missing DOI' }] });
  assert.notEqual(declinedKey(metadata), declinedKey(attachments));
});

// A merge plan carries a nested copy of itself under `plan`, which repeats the survivor, the
// mergeFrom list and the updates. Hashing it twice would be harmless but hashing a future field
// added to it would churn every stored key, so the nested copy is excluded deliberately.
test('the nested plan copy a merge change carries does not affect the key', () => {
  const base = { kind: 'mergeDuplicateItems', survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: { DOI: '10.1/x' } };
  const withPlan = action({ category: 'duplicates', changes: [{ ...base, plan: { survivor: ref('AAAAAAAA'), mergeFrom: [ref('BBBBBBBB')], updates: { DOI: '10.1/x' }, somethingNew: 1 } }] });
  const withoutPlan = action({ category: 'duplicates', changes: [base] });
  assert.equal(declinedKey(withPlan), declinedKey(withoutPlan));
});

test('CONTROL: an action with no refs and no changes still yields a usable key', () => {
  const key = declinedKey({ id: 'x', category: 'metadata' });
  assert.equal(typeof key, 'string');
  assert.ok(key.length > 0);
});

// ------------------------------------------------------------------ filtering a plan

function plan(actions) {
  return {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: actions.length, actionCount: actions.length, byCategory: {} },
    issues: actions.map((a) => ({ id: `issue-${a.id}`, category: a.category, itemRefs: a.itemRefs, title: a.label, detail: '', evidence: {}, actionIDs: [a.id] })),
    actions
  };
}

test('a declined finding is not offered again', () => {
  const keep = action({ id: 'keep', changes: [{ kind: 'setFields', itemRef: ref('BBBBBBBB'), fields: { DOI: '10.1/keep' } }] });
  const gone = action({ id: 'gone' });
  const filtered = filterDeclinedFromPlan(plan([keep, gone]), new Set([declinedKey(gone)]));
  assert.deepEqual(filtered.actions.map((a) => a.id), ['keep']);
});

test('its finding goes with it, so the preview does not show an explanation for nothing', () => {
  const gone = action({ id: 'gone' });
  const filtered = filterDeclinedFromPlan(plan([gone]), new Set([declinedKey(gone)]));
  assert.deepEqual(filtered.issues, []);
  assert.deepEqual(filtered.actions, []);
});

test('the summary is recounted, so it does not promise rows that are not there', () => {
  const keep = action({ id: 'keep', changes: [{ kind: 'setFields', itemRef: ref('BBBBBBBB'), fields: { DOI: '10.1/keep' } }] });
  const gone = action({ id: 'gone' });
  const filtered = filterDeclinedFromPlan(plan([keep, gone]), new Set([declinedKey(gone)]));
  assert.equal(filtered.summary.actionCount, 1);
  assert.equal(filtered.summary.issueCount, 1);
});

test('CONTROL: an empty declined set changes nothing at all', () => {
  const original = plan([action({ id: 'a' }), action({ id: 'b', itemRefs: [ref('BBBBBBBB')] })]);
  const filtered = filterDeclinedFromPlan(original, new Set());
  assert.deepEqual(filtered.actions.map((a) => a.id), ['a', 'b']);
  assert.equal(filtered.summary.actionCount, 2);
});

test('CONTROL: a missing or malformed declined set is treated as empty, never as everything', () => {
  const original = plan([action({ id: 'a' })]);
  for (const declined of [undefined, null, 'not a set', []]) {
    assert.equal(filterDeclinedFromPlan(original, declined).actions.length, 1, `must not drop rows for: ${JSON.stringify(declined)}`);
  }
});

test('an issue naming several actions survives while any of them does', () => {
  const kept = action({ id: 'kept', changes: [{ kind: 'setFields', itemRef: ref('BBBBBBBB'), fields: { DOI: '10.1/keep' } }] });
  const dropped = action({ id: 'dropped' });
  const shared = plan([kept, dropped]);
  shared.issues = [{ id: 'issue-shared', category: 'metadata', itemRefs: [ref('AAAAAAAA')], title: 'Shared', detail: '', evidence: {}, actionIDs: ['kept', 'dropped'] }];
  const filtered = filterDeclinedFromPlan(shared, new Set([declinedKey(dropped)]));
  assert.equal(filtered.issues.length, 1, 'the finding still explains the action that remains');
  assert.deepEqual(filtered.issues[0].actionIDs, ['kept'], 'and stops pointing at one that is gone');
});

// ------------------------------------------------------------------ recording a decline

test('declinedKeysFor maps the ids the dialog returns back to keys', () => {
  const a = action({ id: 'a' });
  const b = action({ id: 'b', itemRefs: [ref('BBBBBBBB')], changes: [{ kind: 'setFields', itemRef: ref('BBBBBBBB'), fields: { DOI: '10.1/b' } }] });
  assert.deepEqual(declinedKeysFor(plan([a, b]), ['b']), [declinedKey(b)]);
});

test('CONTROL: an unknown id contributes nothing rather than a key for nothing', () => {
  assert.deepEqual(declinedKeysFor(plan([action({ id: 'a' })]), ['nope']), []);
});

test('CONTROL: dismissing nothing records nothing', () => {
  assert.deepEqual(declinedKeysFor(plan([action({ id: 'a' })]), []), []);
});
