const test = require('node:test');
const assert = require('node:assert/strict');

const { updateItemsFromOpenAlex, zoteroItemToMetadata } = require('../plugin/modules/openalex-update');

function makeItem(fields, overrides = {}) {
  const state = { ...fields };
  return {
    key: overrides.key || fields.key || Math.random().toString(36).slice(2),
    libraryID: overrides.libraryID || 1,
    itemTypeID: overrides.itemTypeID || 1,
    deleted: Boolean(overrides.deleted),
    state,
    creators: fields.creators || [],
    getField(field) {
      return state[field] || '';
    },
    getCreators() {
      return this.creators;
    },
    setField(field, value) {
      state[field] = value;
      overrides.calls?.push(['setField', this.key, field, value]);
    },
    setCreators(creators) {
      this.creators = creators;
      overrides.calls?.push(['setCreators', this.key, creators]);
    },
    isRegularItem: () => overrides.regular !== false,
    isTopLevelItem: () => overrides.topLevel !== false,
    save: async () => overrides.calls?.push(['save', overrides.key || fields.key]),
    saveTx: async () => {
      throw new Error('saveTx must not be used by OpenAlex metadata updates');
    }
  };
}

test('zoteroItemToMetadata reads fields and creator names needed for DOI discovery', () => {
  const item = makeItem({
    title: 'Paper',
    DOI: '',
    date: '2024',
    url: 'https://example.org',
    publicationTitle: 'Journal',
    creators: [
      { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' },
      { name: 'The Collaboration', fieldMode: 1, creatorType: 'author' }
    ]
  });

  assert.deepEqual(zoteroItemToMetadata(item), {
    title: 'Paper',
    DOI: '',
    date: '2024',
    year: '2024',
    url: 'https://example.org',
    abstractNote: '',
    publicationTitle: 'Journal',
    volume: '',
    issue: '',
    pages: '',
    publisher: '',
    language: '',
    creators: ['Ada Lovelace', 'The Collaboration']
  });
});

test('updateItemsFromOpenAlex fetches outside transactions and saves each item inside its own transaction', async () => {
  const calls = [];
  let inTx = false;
  const item = makeItem({ key: 'A', title: 'Old Title', DOI: '' }, { key: 'A', calls });

  const summary = await updateItemsFromOpenAlex([item], {
    overwrite: true,
    resolveField: (_item, field) => field,
    fetchOpenAlexMetadataForItem: async (metadata) => {
      assert.equal(inTx, false);
      calls.push(['fetch', metadata.title]);
      return {
        matchSource: 'title',
        title: 'New Title',
        DOI: '10.1000/openalex',
        publicationTitle: 'Journal',
        creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }]
      };
    },
    runTx: async (fn) => {
      assert.equal(inTx, false);
      inTx = true;
      calls.push(['tx:start']);
      await fn();
      calls.push(['tx:end']);
      inTx = false;
    }
  });

  assert.deepEqual(calls, [
    ['fetch', 'Old Title'],
    ['tx:start'],
    ['setField', 'A', 'title', 'New Title'],
    ['setField', 'A', 'DOI', '10.1000/openalex'],
    ['setField', 'A', 'publicationTitle', 'Journal'],
    ['setCreators', 'A', [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }]],
    ['save', 'A'],
    ['tx:end']
  ]);
  assert.equal(item.state.DOI, '10.1000/openalex');
  assert.deepEqual(summary, {
    updated: 1,
    skipped: 0,
    failed: 0,
    results: [
      {
        key: 'A',
        status: 'updated',
        matchSource: 'title',
        fields: ['title', 'DOI', 'publicationTitle'],
        creators: 1
      }
    ]
  });
});

test('updateItemsFromOpenAlex skips unsupported and unmatched items without blocking later updates', async () => {
  const calls = [];
  const unsupported = makeItem({ key: 'N', title: 'Note' }, { key: 'N', calls, regular: false });
  const unmatched = makeItem({ key: 'B', title: 'Missing' }, { key: 'B', calls });
  const matched = makeItem({ key: 'C', title: 'Matched' }, { key: 'C', calls });

  const summary = await updateItemsFromOpenAlex([unsupported, unmatched, matched], {
    fetchOpenAlexMetadataForItem: async (metadata) => {
      calls.push(['fetch', metadata.title]);
      if (metadata.title === 'Matched') return { title: 'Matched', DOI: '10.1000/matched', matchSource: 'title' };
      return null;
    },
    runTx: async (fn) => {
      calls.push(['tx']);
      await fn();
    }
  });

  assert.deepEqual(calls, [
    ['fetch', 'Missing'],
    ['fetch', 'Matched'],
    ['tx'],
    ['setField', 'C', 'DOI', '10.1000/matched'],
    ['save', 'C']
  ]);
  assert.equal(summary.updated, 1);
  assert.equal(summary.skipped, 2);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.results.map((result) => result.status), ['skipped', 'skipped', 'updated']);
});

test('updateItemsFromOpenAlex records per-item failures and continues', async () => {
  const good = makeItem({ key: 'G', title: 'Good' }, { key: 'G' });
  const bad = makeItem({ key: 'B', title: 'Bad' }, { key: 'B' });

  const summary = await updateItemsFromOpenAlex([bad, good], {
    fetchOpenAlexMetadataForItem: async (metadata) => {
      if (metadata.title === 'Bad') throw new Error('network down');
      return { title: 'Good', DOI: '10.1000/good', matchSource: 'title' };
    },
    runTx: async (fn) => fn()
  });

  assert.equal(summary.updated, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.results[0].status, 'failed');
  assert.equal(summary.results[0].error, 'network down');
  assert.equal(summary.results[1].status, 'updated');
});
