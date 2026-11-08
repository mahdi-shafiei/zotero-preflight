const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeComparableTitle, isHighConfidenceTitleMatch } = require('../plugin/core/openalex');

// normalizeComparableTitle is the OpenAlex high-confidence gate's title key, and it carried two
// defects, both of which the shared comparison normalizer already handles:
//
//   1. It reduced to [a-z0-9], so a title in any non-Latin script became the empty string and the
//      gate rejected even two IDENTICAL Chinese titles -- an item with no DOI could never be
//      matched, and was reported as having no OpenAlex record. It fails closed, so this is a
//      capability gap rather than a hazard, but it is the markup defect's shape for script instead of
//      markup.
//   2. It did not fold. So even keeping every script would have left "Méthodes" failing to match
//      "Methodes", and CO₂ failing to match CO2, in the gate -- while duplicate detection, which
//      uses the shared normalizer, matches them. The two halves of the plugin disagreed about
//      whether two titles are the same.
//
// The `&` -> " and " step is kept: sanitizeFieldText has already decoded &amp; by then, so this is
// what makes "Algae & Fungi" match "Algae and Fungi", which the reduction alone would not.

const work = (title, extra = {}) => ({
  display_name: title,
  publication_year: 2026,
  authorships: [{ author: { display_name: 'Wei Zhang' } }],
  ...extra
});
const item = (title, extra = {}) => ({ title, year: '2026', creators: ['Wei Zhang'], ...extra });

test('a non-Latin title produces a comparable key instead of nothing', () => {
  assert.equal(normalizeComparableTitle('氢气交换的速率'), '氢气交换的速率');
  assert.equal(
    normalizeComparableTitle('Скорость обмена'),
    'скорость обмена'
  );
});

test('the gate matches two identical non-Latin titles', () => {
  const zh = '氢气交换的速率';
  assert.equal(isHighConfidenceTitleMatch(item(zh, { creators: ['张素贞'] }), work(zh, { authorships: [{ author: { display_name: '张素贞' } }] })), true);
});

test('CONTROL: the gate still refuses two different non-Latin titles', () => {
  assert.equal(
    isHighConfidenceTitleMatch(
      item('氢气交换的速率', { creators: ['张素贞'] }),
      work('水素交換速度', { authorships: [{ author: { display_name: '张素贞' } }] })
    ),
    false
  );
});

// The second defect: the gate did not fold, so it disagreed with duplicate detection.
test('the gate folds, so an accent or a subscript is not a difference', () => {
  assert.equal(normalizeComparableTitle('Méthodes de culture'), 'methodes de culture');
  assert.equal(normalizeComparableTitle('CO₂ fixation'), 'co2 fixation');
  assert.equal(normalizeComparableTitle('Søren and the algae'), 'soren and the algae');
  assert.equal(isHighConfidenceTitleMatch(item('Méthodes de culture'), work('Methodes de culture')), true);
  assert.equal(isHighConfidenceTitleMatch(item('CO₂ fixation in algae'), work('CO2 fixation in algae')), true);
});

test('the ampersand still reads as the word, which the reduction alone would not do', () => {
  assert.equal(normalizeComparableTitle('Algae & Fungi'), 'algae and fungi');
  assert.equal(normalizeComparableTitle('Algae &amp; Fungi'), 'algae and fungi');
  assert.equal(isHighConfidenceTitleMatch(item('Algae & Fungi in culture'), work('Algae and Fungi in culture')), true);
});

test('CONTROL: markup in a title still matches its clean twin', () => {
  assert.equal(
    isHighConfidenceTitleMatch(item('Flux in <i>Chlamydomonas</i> sp.'), work('Flux in Chlamydomonas sp.')),
    true
  );
});

test('CONTROL: an inequality in a title is still content, not markup', () => {
  assert.equal(normalizeComparableTitle('Growth at p<0.05 and n>30'), 'growth at p 0 05 and n 30');
});

test('CONTROL: the year and author checks still reject', () => {
  const zh = '氢气交换的速率';
  assert.equal(isHighConfidenceTitleMatch(item(zh, { year: '1998', creators: ['张素贞'] }), work(zh, { authorships: [{ author: { display_name: '张素贞' } }] })), false);
  assert.equal(isHighConfidenceTitleMatch(item(zh, { creators: ['张素贞'] }), work(zh, { authorships: [{ author: { display_name: '李永林' } }] })), false);
});
