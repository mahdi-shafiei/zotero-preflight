const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createOpenAlexUpdateRepairPlan,
  updateItemsFromOpenAlex
} = require('../plugin/modules/openalex-update');

function makeItem(fields, overrides = {}) {
  const state = { ...fields };
  return {
    key: fields.key,
    libraryID: fields.libraryID || 1,
    itemTypeID: 2,
    state,
    getField(field) { return state[field] || ''; },
    getCreators() { return fields.creators || []; },
    setField(field, value) { state[field] = value; overrides.calls?.push(['setField', fields.key, field, value]); },
    setCreators(creators) { overrides.calls?.push(['setCreators', fields.key, creators]); },
    isRegularItem: () => overrides.regular !== false,
    isTopLevelItem: () => overrides.topLevel !== false,
    save: async () => overrides.calls?.push(['save', fields.key])
  };
}

test('createOpenAlexUpdateRepairPlan previews DOI and creator updates without writing items', async () => {
  const calls = [];
  const item = makeItem({ key: 'A', title: 'Paper', DOI: '', date: '2024' }, { calls });

  const plan = await createOpenAlexUpdateRepairPlan([item], {
    fetchOpenAlexMetadataForItem: async (metadata) => {
      calls.push(['fetch', metadata.title, metadata.DOI]);
      return {
        matchSource: 'title',
        title: 'Paper',
        DOI: '10.1000/openalex',
        publicationTitle: 'Journal',
        creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }]
      };
    }
  });

  assert.deepEqual(calls, [['fetch', 'Paper', '']]);
  assert.equal(plan.summary.issueCount, 1);
  assert.equal(plan.actions.length, 1);
  assert.deepEqual(plan.actions[0].changes, [
    {
      kind: 'setFields',
      itemRef: { key: 'A', libraryID: 1 },
      fields: { DOI: '10.1000/openalex', publicationTitle: 'Journal' },
      overwrite: false
    },
    {
      kind: 'setCreators',
      itemRef: { key: 'A', libraryID: 1 },
      creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }],
      overwrite: true
    }
  ]);
  assert.equal(item.state.DOI, '');
});

test('createOpenAlexUpdateRepairPlan marks replacements as review risk', async () => {
  const item = makeItem({ key: 'A', title: 'Old Title', DOI: '10.1000/old', publicationTitle: 'Old Journal' });

  const plan = await createOpenAlexUpdateRepairPlan([item], {
    showReplacements: true,
    fetchOpenAlexMetadataForItem: async () => ({
      matchSource: 'doi',
      title: 'New Title',
      DOI: '10.1000/old',
      publicationTitle: 'New Journal'
    })
  });

  assert.equal(plan.actions[0].risk, 'review');
  assert.deepEqual(plan.actions[0].changes[0].fields, {
    title: 'New Title',
    publicationTitle: 'New Journal'
  });
});

test('createOpenAlexUpdateRepairPlan skips unsupported, unmatched, and failed items without blocking later matches', async () => {
  const unsupported = makeItem({ key: 'N', title: 'Note' }, { regular: false });
  const unmatched = makeItem({ key: 'B', title: 'Missing' });
  const failed = makeItem({ key: 'C', title: 'Broken' });
  const matched = makeItem({ key: 'D', title: 'Matched' });

  const plan = await createOpenAlexUpdateRepairPlan([unsupported, unmatched, failed, matched], {
    fetchOpenAlexMetadataForItem: async (metadata) => {
      if (metadata.title === 'Broken') throw new Error('network down');
      if (metadata.title === 'Matched') return { title: 'Matched', DOI: '10.1000/matched', matchSource: 'title' };
      return null;
    }
  });

  assert.equal(plan.summary.issueCount, 3);
  assert.equal(plan.actions.length, 3);
  assert.deepEqual(plan.issues.map((issue) => issue.severity), ['info', 'warning', 'warning']);
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'setFields')));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'reportOnly' && /network down/.test(change.reason))));
});

test('createOpenAlexUpdateRepairPlan reports per-item lookup progress', async () => {
  const unsupported = makeItem({ key: 'U', title: 'Unsupported' }, { regular: false });
  const unmatched = makeItem({ key: 'N', title: 'No Match' });
  const failed = makeItem({ key: 'F', title: 'Failure' });
  const matched = makeItem({ key: 'M', title: 'Matched' });
  const progress = [];

  await createOpenAlexUpdateRepairPlan([unsupported, unmatched, failed, matched], {
    reportProgress: (event) => progress.push([event.item?.key, event.status, event.message]),
    fetchOpenAlexMetadataForItem: async (metadata) => {
      if (metadata.title === 'No Match') return null;
      if (metadata.title === 'Failure') throw new Error('timeout');
      return { matchSource: 'title', DOI: `10.1000/${metadata.title}` };
    }
  });

  assert.deepEqual(progress, [
    ['U', 'unsupported', 'Unsupported item'],
    ['N', 'checking', 'Looking up OpenAlex metadata'],
    ['N', 'unchanged', 'No OpenAlex match'],
    ['F', 'checking', 'Looking up OpenAlex metadata'],
    ['F', 'failed', 'timeout'],
    ['M', 'checking', 'Looking up OpenAlex metadata'],
    ['M', 'updates', '1 metadata change available']
  ]);
});

test('createOpenAlexUpdateRepairPlan stops between items when cancelled', async () => {
  const items = [
    makeItem({ key: 'A', title: 'One' }),
    makeItem({ key: 'B', title: 'Two' }),
    makeItem({ key: 'C', title: 'Three' })
  ];
  const progress = [];
  let fetchCount = 0;

  const plan = await createOpenAlexUpdateRepairPlan(items, {
    isCancelled: () => fetchCount >= 1,
    reportProgress: (event) => progress.push([event.item?.key, event.status, event.message]),
    fetchOpenAlexMetadataForItem: async () => {
      fetchCount += 1;
      return { matchSource: 'title', DOI: '10.1000/one' };
    }
  });

  assert.equal(fetchCount, 1);
  assert.equal(plan.actions.length, 1);
  assert.deepEqual(progress, [
    ['A', 'checking', 'Looking up OpenAlex metadata'],
    ['A', 'updates', '1 metadata change available'],
    ['B', 'cancelled', 'Cancelled']
  ]);
});

test('updateItemsFromOpenAlex preserves existing direct-update API for existing callers', async () => {
  const calls = [];
  const item = makeItem({ key: 'A', title: 'Old', DOI: '' }, { calls });
  const summary = await updateItemsFromOpenAlex([item], {
    fetchOpenAlexMetadataForItem: async () => ({ title: 'New', DOI: '10.1000/new', matchSource: 'title' }),
    runTx: async (fn) => fn()
  });

  assert.equal(summary.updated, 1);
  assert.deepEqual(calls, [
    ['setField', 'A', 'title', 'New'],
    ['setField', 'A', 'DOI', '10.1000/new'],
    ['save', 'A']
  ]);
});
