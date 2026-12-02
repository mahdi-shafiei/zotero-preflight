const test = require('node:test');
const assert = require('node:assert/strict');

const { zoteroItemToMetadata } = require('../plugin/modules/openalex-update');

// zoteroItemToMetadata reads a live item through getField and getCreators, and nothing else.
function makeItem(fields) {
  return {
    getField: (field) => fields[field] || '',
    getCreators: () => fields.creators || []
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

