const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeComparableTitle,
  isHighConfidenceTitleMatch,
  fetchOpenAlexMetadataForItem
} = require('../plugin/core/openalex');

const CLEAN = 'Flux shifts in Chlamydomonas reinhardtii under N limitation';
const work = (overrides = {}) => ({
  display_name: CLEAN,
  publication_year: 2026,
  doi: 'https://doi.org/10.1038/s41586-025-08628-5',
  authorships: [{ author: { display_name: 'Kaiming He' } }],
  ...overrides
});
// creators is a list of display STRINGS here, matching what zoteroItemToMetadata produces
// via creatorName -- hasAuthorOverlap stringifies each entry, so creator objects normalize to
// "[object Object]" and silently fail the overlap check.
const item = (title, overrides = {}) => ({
  title,
  year: '2026',
  creators: ['Kaiming He'],
  ...overrides
});

// The gate demands exact equality of normalized titles, and normalizeComparableTitle reduces
// every non-alphanumeric run to a space -- so a tag did not vanish, it left its letters
// behind and the gate rejected the correct work. The item was then reported as having no
// OpenAlex match. This only ever affected items with no DOI, because the DOI filter returns
// before the title path is reached.
test('a title carrying italic markup matches its unmarked OpenAlex title', () => {
  assert.equal(isHighConfidenceTitleMatch(item(`Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation`), work()), true);
});

test('a subscript tag matches, which a tag-to-space rule would not have', () => {
  const clean = 'CO2 fixation in cyanobacteria';
  assert.equal(normalizeComparableTitle('CO<sub>2</sub> fixation in cyanobacteria'), normalizeComparableTitle(clean));
  assert.equal(isHighConfidenceTitleMatch(item('CO<sub>2</sub> fixation in cyanobacteria'), work({ display_name: clean })), true);
});

test('an escaped ampersand matches its literal form', () => {
  const clean = 'Chlamydomonas & Chlorella co-culture';
  assert.equal(isHighConfidenceTitleMatch(item('Chlamydomonas &amp; Chlorella co-culture'), work({ display_name: clean })), true);
});

test('CONTROL: identical unmarked titles still match', () => {
  assert.equal(isHighConfidenceTitleMatch(item(CLEAN), work()), true);
});

test('CONTROL: a genuinely different title still does not match', () => {
  assert.equal(isHighConfidenceTitleMatch(item('Carbon shifts in Chlorella vulgaris under P limitation'), work()), false);
});

// Sanitizing the title must not weaken the gate's other two checks.
test('the year check still rejects a markup title from the wrong year', () => {
  const marked = item('Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation', { year: '2019' });
  assert.equal(isHighConfidenceTitleMatch(marked, work()), false);
});

test('the author check still rejects a markup title with no author overlap', () => {
  const marked = item('Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation', {
    creators: ['Ada Lovelace']
  });
  assert.equal(isHighConfidenceTitleMatch(marked, work()), false);
});

// Cleaning only the comparison key would leave the request itself polluted: the raw title is
// also the search query, so OpenAlex's own matcher would still be asked about "<i>".
test('the OpenAlex search query carries the sanitized title, not the markup', async () => {
  let requested = '';
  await fetchOpenAlexMetadataForItem(item('Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation'), {
    fetchImpl: async (url) => {
      requested = url;
      return { ok: true, status: 200, json: async () => ({ results: [work()] }) };
    }
  });
  assert.ok(requested.includes(encodeURIComponent(CLEAN)), `query should carry the clean title, got: ${requested}`);
  assert.ok(!requested.includes('%3Ci%3E'), 'query must not carry an encoded tag');
});

test('an end-to-end lookup of a markup-titled item now returns metadata', async () => {
  const metadata = await fetchOpenAlexMetadataForItem(
    item('Flux shifts in <i>Chlamydomonas reinhardtii</i> under N limitation'),
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ results: [work()] }) }) }
  );
  assert.ok(metadata, 'a markup-titled item should resolve against a clean OpenAlex record');
  assert.equal(metadata.matchSource, 'title');
});
