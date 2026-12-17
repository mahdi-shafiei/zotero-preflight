const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeAuthorName, isHighConfidenceTitleMatch } = require('../plugin/core/openalex');

// hasAuthorOverlap guards the OpenAlex high-confidence title match: an exact normalized title and
// a compatible year are not enough on their own, the authors must overlap too. normalizeAuthorName
// reduced a name to [a-z0-9\s] and took the last space-separated part as the surname, so a name in
// any non-Latin script became the empty string. hasAuthorOverlap then found no query names at all
// and returned true -- "no information, so do not block" -- which is the right rule for a record
// with no creators and the wrong one for a record whose creators it simply could not read.
//
// The direction matters. This failed OPEN, on a path whose result is written to the item with
// setField: a wrong OpenAlex work could be accepted on title and year alone and its metadata
// proposed. Measured on 2,356 records built from real OpenAlex authorships, the gate accepted a
// work carrying DIFFERENT authors 22.7% of the time for Russian records, 28.5% for Chinese and
// 38.2% for Japanese, against 2.2% for English.
//
// Zotero's own creators arrive as "firstName lastName" through creatorName, so the surname is the
// last space-separated part; a script written without spaces yields one part, which is the whole
// name and is the right comparable unit for it.

const WORK = (title, names) => ({
  display_name: title,
  publication_year: 2026,
  authorships: names.map((name) => ({ author: { display_name: name } }))
});
const ITEM = (title, creators) => ({ title, year: '2026', creators });

test('a name in any script reduces to a comparable surname', () => {
  assert.equal(normalizeAuthorName('Kaiming He'), 'he');
  assert.equal(normalizeAuthorName('张素贞'), '张素贞');
  assert.equal(normalizeAuthorName('Иван Иванов'), 'иванов');
  assert.equal(normalizeAuthorName('田中 太郎'), '太郎');
  assert.equal(normalizeAuthorName('Γεώργιος Παπαδόπουλος'), 'παπαδοπουλος');
});

test('the fold applies to names, so an accent is not a difference', () => {
  assert.equal(normalizeAuthorName('Gerhard Müller'), 'muller');
  assert.equal(normalizeAuthorName('Gerhard Muller'), 'muller');
  assert.equal(normalizeAuthorName('Søren Kierkegaard'), 'kierkegaard');
});

test('CONTROL: a name with nothing to read is still empty', () => {
  assert.equal(normalizeAuthorName(''), '');
  assert.equal(normalizeAuthorName('   '), '');
  assert.equal(normalizeAuthorName('---'), '');
});

// The defect: the author check was skipped entirely for non-Latin creators.
test('a work with different CJK authors is rejected', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(
    isHighConfidenceTitleMatch(ITEM(title, ['张素贞']), WORK(title, ['李永林'])),
    false
  );
});

test('a work with different Cyrillic authors is rejected', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(
    isHighConfidenceTitleMatch(ITEM(title, ['Иван Иванов']), WORK(title, ['Петр Петров'])),
    false
  );
});

test('the same CJK author is still an overlap, so the correct work is accepted', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(
    isHighConfidenceTitleMatch(ITEM(title, ['张素贞']), WORK(title, ['张素贞', '李永林'])),
    true
  );
});

test('the same Cyrillic author is still an overlap', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(
    isHighConfidenceTitleMatch(ITEM(title, ['Иван Иванов']), WORK(title, ['Иван Иванов'])),
    true
  );
});

test('CONTROL: Latin behaviour is unchanged in both directions', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, ['Kaiming He']), WORK(title, ['Kaiming He'])), true);
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, ['Kaiming He']), WORK(title, ['Ada Lovelace'])), false);
});

// Genuinely absent information must still not block: that rule is correct, it was only being
// reached for the wrong reason. It holds for a title specific enough to identify a work, which
// this one is. Below isDiscriminatingTitle's floor absent names no longer pass -- the "SPADE"
// case of a 2026-11-29 review -- and tests/title-gate-short-titles.test.js holds that half.
test('CONTROL: an item with no creators, or a work with no authorships, still matches', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, []), WORK(title, ['Kaiming He'])), true);
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, ['Kaiming He']), WORK(title, [])), true);
});

// A cross-script pair carries no overlap and is therefore rejected. This is a deliberate choice,
// not an oversight: a rejection reports "no match", while an acceptance writes metadata that may
// belong to another paper. Romanising one side to compare them would need a transliteration table
// this repository has no basis to invent.
test('a cross-script author pair is rejected, which is the safe direction', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(
    isHighConfidenceTitleMatch(ITEM(title, ['张素贞']), WORK(title, ['Suzhen Zhang'])),
    false
  );
});
