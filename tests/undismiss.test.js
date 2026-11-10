const test = require('node:test');
const assert = require('node:assert/strict');

const { declinedKey, filterDeclinedFromPlan, partitionDeclinedFromPlan } = require('../plugin/core/declined');
const { readDeclinedKeys, recordDeclinedKeys, forgetDeclinedKeys } = require('../plugin/modules/declined-store');

// A dismissal was one-way: `filterDeclinedFromPlan` removed the declined
// findings from the plan, and the store's own module said in a comment that hand-editing the JSON
// "is the only way to un-decline something".
//
// The un-dismiss interface renders the declined findings from the LIVE plan rather than from the
// store, which is why no label has to be persisted and no existing declined file needs migrating.
// That works because `declinedKey` hashes the action's CHANGES: a decline only suppresses a
// finding while the same proposal recurs, so the findings worth restoring are exactly the ones the
// current scan would re-propose.

const action = (id, key, fields) => ({
  id,
  category: 'metadata',
  risk: 'review',
  label: `Fill ${Object.keys(fields).join(', ')}`,
  itemRefs: [{ key, libraryID: 1 }],
  changes: [{ kind: 'setFields', itemRef: { key, libraryID: 1 }, fields }]
});

const planWith = (actions, issues) => ({
  id: 'p',
  scope: { kind: 'selection', libraryID: 1, itemCount: actions.length },
  summary: { issueCount: issues.length, actionCount: actions.length },
  issues,
  actions
});

// ------------------------------------------------------------------ partitioning the plan

test('a declined finding is handed back separately rather than only removed', () => {
  const kept = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const plan = planWith([kept, gone], [
    { id: 'i1', category: 'metadata', severity: 'info', itemRefs: kept.itemRefs, title: 'A', detail: '', evidence: {}, actionIDs: ['a1'] },
    { id: 'i2', category: 'metadata', severity: 'info', itemRefs: gone.itemRefs, title: 'B', detail: '', evidence: {}, actionIDs: ['a2'] }
  ]);

  const result = partitionDeclinedFromPlan(plan, new Set([declinedKey(gone)]));

  assert.deepEqual(result.plan.actions.map((a) => a.id), ['a1'], 'the live plan loses the declined one');
  assert.deepEqual(result.dismissed.actions.map((a) => a.id), ['a2'], 'and it comes back on the other side');
  assert.deepEqual(result.plan.issues.map((i) => i.id), ['i1']);
  assert.deepEqual(result.dismissed.issues.map((i) => i.id), ['i2'], 'with the issue that explained it');
});

test('the live half is identical to what filterDeclinedFromPlan already returned', () => {
  const kept = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const plan = planWith([kept, gone], [
    { id: 'i1', category: 'metadata', severity: 'info', itemRefs: kept.itemRefs, title: 'A', detail: '', evidence: {}, actionIDs: ['a1'] },
    { id: 'i2', category: 'metadata', severity: 'info', itemRefs: gone.itemRefs, title: 'B', detail: '', evidence: {}, actionIDs: ['a2'] }
  ]);
  const keys = new Set([declinedKey(gone)]);

  const filtered = filterDeclinedFromPlan(plan, keys);
  const partitioned = partitionDeclinedFromPlan(plan, keys);

  assert.deepEqual(partitioned.plan.actions.map((a) => a.id), filtered.actions.map((a) => a.id));
  assert.deepEqual(partitioned.plan.issues.map((i) => i.id), filtered.issues.map((i) => i.id));
  assert.deepEqual(partitioned.plan.summary, filtered.summary, 'the counts agree too');
});

test('an issue naming a declined action and a live one stays on both sides, trimmed', () => {
  const live = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const gone = action('a2', 'AAAAAAAA', { title: 'T' });
  const plan = planWith([live, gone], [
    { id: 'i1', category: 'metadata', severity: 'info', itemRefs: live.itemRefs, title: 'Both', detail: '', evidence: {}, actionIDs: ['a1', 'a2'] }
  ]);

  const result = partitionDeclinedFromPlan(plan, new Set([declinedKey(gone)]));

  assert.deepEqual(result.plan.issues[0].actionIDs, ['a1'], 'the live side keeps only live actions');
  assert.deepEqual(result.dismissed.issues[0].actionIDs, ['a2'], 'the dismissed side keeps only dismissed ones');
});

test('CONTROL: with nothing declined the plan passes through and nothing is dismissed', () => {
  const only = action('a1', 'AAAAAAAA', { DOI: '10.1/a' });
  const plan = planWith([only], [
    { id: 'i1', category: 'metadata', severity: 'info', itemRefs: only.itemRefs, title: 'A', detail: '', evidence: {}, actionIDs: ['a1'] }
  ]);

  for (const keys of [new Set(), null, undefined, 'nonsense', { has: 'not a function' }]) {
    const result = partitionDeclinedFromPlan(plan, keys);
    assert.deepEqual(result.plan.actions.map((a) => a.id), ['a1'], JSON.stringify(keys));
    assert.deepEqual(result.dismissed.actions, [], JSON.stringify(keys));
  }
});

// A Set built in a sub-script or a vm fails instanceof across the realm boundary, and treating an
// unrecognised value as "everything is declined" would hide every finding in the plugin.
test('a set-like from another realm is honoured, and a non-set hides nothing', () => {
  const gone = action('a2', 'BBBBBBBB', { DOI: '10.1/b' });
  const plan = planWith([action('a1', 'AAAAAAAA', { DOI: '10.1/a' }), gone], []);
  const keys = declinedKey(gone);
  const alien = { has: (k) => k === keys, size: 1 };

  const result = partitionDeclinedFromPlan(plan, alien);
  assert.deepEqual(result.dismissed.actions.map((a) => a.id), ['a2']);
});

// ------------------------------------------------------------------ forgetting a decline

function fakeHost(files = {}) {
  return {
    files,
    Zotero: { DataDirectory: { dir: '/data' }, debug() {} },
    IOUtils: {
      async readUTF8(path) {
        if (!(path in files)) { const e = new Error('missing'); e.name = 'NotFoundError'; throw e; }
        return files[path];
      },
      async writeUTF8(path, text) { files[path] = text; },
      async makeDirectory() {}
    }
  };
}

test('forgetting a key removes it and leaves the others', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k1', 'k2', 'k3']);

  const removed = await forgetDeclinedKeys(host, ['k2']);

  assert.equal(removed, 1);
  assert.deepEqual([...(await readDeclinedKeys(host))].sort(), ['k1', 'k3']);
});

test('the date a surviving key was first declined is not reset by forgetting another', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k1', 'k2']);
  const before = JSON.parse(host.files['/data/paper-reconciler/declined.json']).declined.k1;

  await forgetDeclinedKeys(host, ['k2']);

  const after = JSON.parse(host.files['/data/paper-reconciler/declined.json']).declined.k1;
  assert.equal(after, before, 'k1 was declined once and that moment does not change');
});

test('forgetting what was never declined changes nothing and reports nothing removed', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k1']);

  assert.equal(await forgetDeclinedKeys(host, ['absent']), 0);
  assert.deepEqual([...(await readDeclinedKeys(host))], ['k1']);
});

test('CONTROL: forgetting with no store, no keys, or no IOUtils is a no-op, never a throw', async () => {
  assert.equal(await forgetDeclinedKeys(fakeHost(), ['k1']), 0, 'no file yet');
  assert.equal(await forgetDeclinedKeys(fakeHost(), []), 0, 'nothing asked for');
  assert.equal(await forgetDeclinedKeys({ Zotero: { DataDirectory: { dir: '/data' }, debug() {} } }, ['k1']), 0, 'no IOUtils');
  assert.equal(await forgetDeclinedKeys({ Zotero: { debug() {} } }, ['k1']), 0, 'no data directory');
});

// The asymmetry the rest of this store is built on, in the direction that matters here: a write
// that fails must not claim to have forgotten anything, because the caller tells the user the
// finding is back.
test('a write that fails reports nothing forgotten rather than claiming success', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k1', 'k2']);
  host.IOUtils.writeUTF8 = async () => { throw new Error('read-only volume'); };

  assert.equal(await forgetDeclinedKeys(host, ['k1']), 0);
  assert.deepEqual([...(await readDeclinedKeys(host))].sort(), ['k1', 'k2'], 'the store is untouched');
});

test('forgetting every key leaves a readable, empty store rather than a broken one', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k1', 'k2']);

  assert.equal(await forgetDeclinedKeys(host, ['k1', 'k2']), 2);
  assert.deepEqual([...(await readDeclinedKeys(host))], []);
  const parsed = JSON.parse(host.files['/data/paper-reconciler/declined.json']);
  assert.deepEqual(parsed.declined, {});
});
