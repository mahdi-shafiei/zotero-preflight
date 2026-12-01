const test = require('node:test');
const assert = require('node:assert/strict');

const { surnamesAgree, isGarbledCreatorList, acceptsRegistryCreators } = require('../plugin/core/registry');

// Whether two author lists name the same people decides two writes before a merge: whether the
// registrar's list replaces the kept record's, and whether a record with only a placeholder title is
// the paper its DOI names. The cases here are the ones measured against the registrars on
// 2026-11-30, where an exact ordered last-name match misread 33 correct records.
//
// Each case is asserted in both shapes a library holds names in: with full given names ("Smith,
// John") and in citation form ("Smith, J."). A surname is the evidence; the given name is not, and
// an initial in place of a given name must not take the surname out of the comparison.

const person = (lastName, firstName) => ({ lastName, firstName, fieldMode: 0 });
const oneField = (name) => ({ name });

const SHARED = ['Smith', 'Jones', 'Brown', 'Taylor'];
const GIVEN = Object.freeze({ full: (surname) => `${surname[0]}lex`, initials: (surname) => `${surname[0]}.` });

const listOf = (surnames, shape) => surnames.map((surname) => person(surname, GIVEN[shape](surname)));
const withLast = (last, shape) => listOf([...SHARED, last], shape);

// The surname spelt two ways that both name one person.
const SAME_PERSON = Object.freeze({
  'a particle one side keeps apart': ['Impe', 'van Impe'],
  'a particle one side drops': ['Pomereu', 'de Pomereu'],
  'a compound surname split two ways': ['Hernández', 'Venegas'],
  'a compound surname held whole on one side': ['Hernández Venegas', 'Venegas'],
  'a transliteration': ['Froehlich', 'Fröhlich']
});

for (const shape of Object.keys(GIVEN)) {
  for (const [name, [held, registered]] of Object.entries(SAME_PERSON)) {
    test(`${name} still names the same people (${shape} given names)`, () => {
      assert.equal(surnamesAgree(withLast(held, shape), withLast(registered, 'full')), true);
    });
  }

  test(`one different surname in five is tolerated (${shape} given names)`, () => {
    assert.equal(surnamesAgree(withLast('Adams', shape), withLast('Baker', 'full')), true);
  });

  test(`CONTROL: two different surnames in five are not (${shape} given names)`, () => {
    const held = listOf(['Smith', 'Jones', 'Brown', 'Adams', 'Cole'], shape);
    const registered = listOf(['Smith', 'Jones', 'Brown', 'Baker', 'Dunn'], 'full');
    assert.equal(surnamesAgree(held, registered), false);
  });

  test(`CONTROL: different people do not agree (${shape} given names)`, () => {
    const held = listOf(['Wu', 'Li', 'Zhao', 'Sun', 'Ma'], shape);
    const registered = listOf(['Garcia', 'Lopez', 'Perez', 'Diaz', 'Ruiz'], 'full');
    assert.equal(surnamesAgree(held, registered), false);
  });
}

test('a list in citation form agrees with the same people written out in full', () => {
  assert.equal(surnamesAgree(listOf(SHARED, 'initials'), listOf(SHARED, 'full')), true);
});

test('two identical lists in citation form agree', () => {
  assert.equal(surnamesAgree(listOf(SHARED, 'initials'), listOf(SHARED, 'initials')), true);
});

test('a creator who is only an initial carries no surname and is left out', () => {
  assert.equal(surnamesAgree([...listOf(SHARED, 'full'), oneField('J.')], listOf(SHARED, 'full')), true);
  assert.equal(surnamesAgree([...listOf(SHARED, 'full'), person('A.', 'P.')], listOf(SHARED, 'full')), true);
});

test('CONTROL: a list holding no surname at all agrees with nothing', () => {
  assert.equal(surnamesAgree([oneField('J.'), oneField('M.')], listOf(SHARED, 'full')), false);
});

// ------------------------------------------------------------------ a garbled list

// The shape a PDF import leaves, measured on 106 records: the first surname alone, then each later
// surname with the NEXT person's initial as its given name, often a lone initial at the end. The
// surnames survive; only the given names are wrong.
const GARBLED = [oneField('Diederen'), person('Merzbacher', 'T.'), person('Patz', 'C.'), person('Ruiz', 'L.'), oneField('M.')];
const REGISTERED = [person('Diederen', 'Tom'), person('Merzbacher', 'Charlotte'), person('Patz', 'Lena'), person('Ruiz', 'Maria')];
const SHARES_FIRST_ONLY = [person('Diederen', 'Tom'), person('Okafor', 'Ada'), person('Lindqvist', 'Per'), person('Moreau', 'Anne')];

test('the garbled shape is recognised, and a clean list in citation form is not', () => {
  assert.equal(isGarbledCreatorList(GARBLED), true);
  assert.equal(isGarbledCreatorList(listOf(SHARED, 'initials')), false);
  assert.equal(isGarbledCreatorList(REGISTERED), false);
  assert.equal(isGarbledCreatorList([oneField('ATLAS Collaboration'), person('Aad', 'G.')]), false, 'a name with a space is an organisation, not a bare surname');
});

test('a garbled list is compared on every surname it kept, not on its first alone', () => {
  assert.equal(surnamesAgree(GARBLED, REGISTERED), true);
  assert.equal(surnamesAgree(GARBLED, SHARES_FIRST_ONLY), false);
});

test("a garbled list is replaced by the registrar's only when the registrar's names the same people", () => {
  assert.equal(acceptsRegistryCreators(GARBLED, REGISTERED), true);
  assert.equal(acceptsRegistryCreators(GARBLED, SHARES_FIRST_ONLY), false);
});

test("a longer registrar list replaces a citation-form one of the same people", () => {
  const held = listOf(SHARED.slice(0, 3), 'initials');
  assert.equal(acceptsRegistryCreators(held, listOf(SHARED, 'full')), true);
});

// Measured 2026-11-30 and again 2026-12-01: a registrar record that swaps one author's given and
// family names ("Kristy, Chang Yi Wen" for Chang Yi Wen Kristy) while adding an author the record
// lacks. Five of six surnames agree, which is the same people; but taking that list would write
// the swapped name over a correct one. A clean list is extended, never re-spelt.
test("a longer registrar list that drops a surname the record holds is not taken", () => {
  const held = [person('Chang', 'K. Y. W.'), person('Song', 'Y.'), person('Hing', 'N. Y. K.'), person('Vethathirri', 'R. S.'), person('Wang', 'Y.'), person('Thompson', 'J. R.')];
  const registered = [person('Kristy', 'Chang Yi Wen'), person('Song', 'Yoseb'), person('Hing', 'Nathaphon Yu King'), person('Vethathirri', 'Ramanujam Srinivasan'), person('Prather', 'Kristala'), person('Wang', 'Yulan'), person('Thompson', 'Janelle R.')];
  assert.equal(surnamesAgree(held, registered), true, 'the same people');
  assert.equal(acceptsRegistryCreators(held, registered), false, 'but Chang would be lost');
});

test("a longer registrar list that keeps every surname and adds one is taken", () => {
  const held = [person('Impe', 'J.'), person('Froehlich', 'K.'), person('Smith', 'J.')];
  const registered = [person('van Impe', 'Jan'), person('Fröhlich', 'Karl'), person('Smith', 'John'), person('Okafor', 'Ada')];
  assert.equal(acceptsRegistryCreators(held, registered), true);
});

test("CONTROL: a longer list that moves a particle the record keeps out of the surname is not taken", () => {
  const held = [person('van Impe', 'J.'), person('Smith', 'J.'), person('Jones', 'K.')];
  const registered = [person('Impe', 'Jan van'), person('Smith', 'John'), person('Jones', 'Kim'), person('Okafor', 'Ada')];
  assert.equal(acceptsRegistryCreators(held, registered), false);
});

// ------------------------------------------------------------------ what an initial is

// Zotero's own rule, ported (cleanAuthor, zotero/utilities 1dd38e27 -- the commit Zotero 10.0.9
// ships -- utilities.js:231-232 and :263-266): a part is an initial when it is one capital, and a
// given name written in capitals is initials only when it is under four characters and the
// surname is not itself in capitals. An all-capitals word is not, by being in capitals, an initial.

test('a surname written in capitals is a surname, not an initial', () => {
  const held = [person('WANG', 'L.'), person('LI', 'Z.'), person('OUYANG', 'H.')];
  const registered = [person('Wang', 'Lei'), person('Li', 'Zhao'), person('Ouyang', 'Hui')];
  assert.equal(surnamesAgree(held, registered), true);
});

test('CONTROL: a surname that is one capital is still an initial', () => {
  const held = [...listOf(SHARED, 'full'), person('R', 'A.')];
  assert.equal(surnamesAgree(held, listOf(SHARED, 'full')), true, 'R names nobody, so it is left out');
});

// Measured 2026-12-01: of the 129 lists the garbled test accepted in a collection of 5,891
// records, 124 were garbled and these four were not. Each is a software or organisation author
// list, and the last carries an arXiv DOI.
const NOT_GARBLED = Object.freeze({
  'a given name in capitals that is a word': [oneField('SYannL'), person('SNOW', 'TEAM'), person('Zhao', 'Xuejiao')],
  'a single-field name in capitals that is a word': [oneField('Henry'), oneField('JZXXX'), person('Zheng', 'Zilong')],
  'one initial among full names': [oneField('btaba'), person('Service', 'Copybara'), person('Zakka', 'Kevin'), person('Mustafa', 'H')],
  'an organisation first, then mostly full names': [oneField('DeepSeek-AI'), person('Zhu', 'Qihao'), person('Guo', 'Daya'), person('Shao', 'Zhihong'), person('Yang', 'Dejian'), person('Li', 'J.')]
});

for (const [name, creators] of Object.entries(NOT_GARBLED)) {
  test(`${name} is not the garbled shape`, () => {
    assert.equal(isGarbledCreatorList(creators), false);
  });
}

// Every surname kept, every given name dropped: a different defect, with nothing shifted to read.
test('a list of surnames alone is not the garbled shape', () => {
  const creators = [oneField('Standley'), oneField('Zamir'), person('R', 'A.'), oneField('Chen'), oneField('Guibas'), oneField('Malik')];
  assert.equal(isGarbledCreatorList(creators), false);
});

// A PDF import often leaves the next token after a ";" in the given name ("T.;", "J.; De"). The
// given name is what precedes it.
test('a garbled list whose initials carry the import\'s ";" is still garbled', () => {
  assert.equal(isGarbledCreatorList([oneField('Diederen'), person('Merzbacher', 'T.;'), person('Patz', 'C.;')]), true);
  assert.equal(isGarbledCreatorList([oneField('Francois'), person('Moor', 'J.; De'), person('Noort', 'B.; van'), oneField('V.')]), true);
});

test('initials written without points ("JZ") count, as Zotero reads them', () => {
  assert.equal(isGarbledCreatorList([oneField('Smith'), person('Jones', 'JZ'), person('Brown', 'AK')]), true);
});

test('CONTROL: a given name in capitals beside a surname in capitals is a name', () => {
  assert.equal(isGarbledCreatorList([oneField('Smith'), person('WANG', 'LEI'), person('LI', 'ZHAO')]), false);
  assert.equal(isGarbledCreatorList([oneField('Smith'), person('WANG', 'LI'), person('ZHU', 'AN')]), false, 'under four letters, but the surname is in capitals too');
});

test('CONTROL: a clean list of the same people is never rewritten', () => {
  assert.equal(acceptsRegistryCreators(listOf(SHARED, 'initials'), listOf(SHARED, 'full')), false);
});
