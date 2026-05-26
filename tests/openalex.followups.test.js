const test = require('node:test');
const assert = require('node:assert/strict');

const { reconstructAbstract, hydrateCreatorsFromAuthorships, hydrateFromOpenAlexWork } = require('../plugin/core/openalex');

test('reconstructAbstract rebuilds text from inverted index', () => {
  const text = reconstructAbstract({
    hello: [0],
    world: [1],
    again: [2]
  });
  assert.equal(text, 'hello world again');
});

test('hydrateCreatorsFromAuthorships maps author names', () => {
  const creators = hydrateCreatorsFromAuthorships([
    { author: { display_name: 'Ada Lovelace' } },
    { author: { display_name: 'Alan Turing' } }
  ]);
  assert.deepEqual(creators, ['Ada Lovelace', 'Alan Turing']);
});

test('hydrateFromOpenAlexWork includes abstract and creators', () => {
  const md = hydrateFromOpenAlexWork({
    display_name: 'Paper',
    publication_year: 2024,
    ids: { doi: 'https://doi.org/10.1/x' },
    authorships: [{ author: { display_name: 'A' } }],
    abstract_inverted_index: { test: [0] }
  });
  assert.equal(md.abstractNote, 'test');
  assert.deepEqual(md.creators, ['A']);
});
