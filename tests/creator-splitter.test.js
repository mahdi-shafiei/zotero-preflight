const test = require('node:test');
const assert = require('node:assert/strict');

const { hydrateZoteroCreatorsFromAuthorships } = require('../plugin/core/openalex');

// OpenAlex gives one display string per author, and this splits it into the firstName/lastName
// pair Zotero stores. The result reaches the item through setCreators -- only when the item has no
// creators of its own, or when the user has turned on replacements, so a wrong split writes a
// wrong structure into an empty field rather than overwriting good data. Previewed either way.
//
// Measured over 6,118 distinct real OpenAlex display names: 77.7% are a plain "Given Family"
// pair, 19.9% a single token, 1.2% carry a lowercase particle, 1.1% a comma, and 0.03% are
// organisations. The three shapes below are the ones with a convention clear enough to follow.
//
// Suffixes are deliberately NOT handled. "Masahiro II" appears in the corpus and Ii is a real
// Japanese surname, so a rule that moved a trailing "II" out of lastName would corrupt a correct
// name to fix a rarer one. Distinguishing the two needs a name database, not a pattern.

const split = (displayName) => hydrateZoteroCreatorsFromAuthorships([{ author: { display_name: displayName } }])[0];

test('CONTROL: a plain given-family name is unchanged', () => {
  assert.deepEqual(split('Yingchun Liu'), { firstName: 'Yingchun', lastName: 'Liu', creatorType: 'author' });
  assert.deepEqual(split('Kaiming He'), { firstName: 'Kaiming', lastName: 'He', creatorType: 'author' });
  assert.deepEqual(split('Ada King Lovelace'), { firstName: 'Ada King', lastName: 'Lovelace', creatorType: 'author' });
});

test('CONTROL: a single token stays a single-field name', () => {
  assert.deepEqual(split('张素贞'), { lastName: '张素贞', creatorType: 'author', fieldMode: 1 });
  assert.deepEqual(split('Anonymous'), { lastName: 'Anonymous', creatorType: 'author', fieldMode: 1 });
});

// "DASH, SN" is the common inverted form, and the old splitter produced firstName "DASH," --
// reversed and still carrying the comma.
test('an inverted name is read family-first, and the comma goes', () => {
  assert.deepEqual(split('DASH, SN'), { firstName: 'SN', lastName: 'DASH', creatorType: 'author' });
  assert.deepEqual(split('Zhang, Suzhen'), { firstName: 'Suzhen', lastName: 'Zhang', creatorType: 'author' });
  assert.deepEqual(split('van Beethoven, Ludwig'), { firstName: 'Ludwig', lastName: 'van Beethoven', creatorType: 'author' });
});

// More than one comma means the string is not one inverted name -- the corpus holds
// "RANIA A. ANAN, M.Sc.; MOHAMED A. EL-ADALANY, M.D.", which is two authors and two degrees in one
// field. Guessing a split there invents structure; one field preserves what the source said.
test('a string with more than one comma is kept as one field rather than guessed at', () => {
  assert.deepEqual(
    split('Osipov, Oleg (Осипов, Олег)'),
    { lastName: 'Osipov, Oleg (Осипов, Олег)', creatorType: 'author', fieldMode: 1 }
  );
  const many = split('RANIA A. ANAN, M.Sc.; MOHAMED A. EL-ADALANY, M.D.');
  assert.equal(many.fieldMode, 1);
  assert.equal(many.lastName, 'RANIA A. ANAN, M.Sc.; MOHAMED A. EL-ADALANY, M.D.');
});

test('an empty or comma-only side is not treated as inverted', () => {
  assert.deepEqual(split('Smith,'), { lastName: 'Smith,', creatorType: 'author', fieldMode: 1 });
  assert.deepEqual(split(', Smith'), { lastName: ', Smith', creatorType: 'author', fieldMode: 1 });
});

// An organisation split into a given and family name is visibly wrong, and Zotero has a
// single-field mode for exactly this.
test('an organisation is a single-field name', () => {
  for (const name of [
    'South Carolina Department of Health and Environmental Control',
    'the SELCoH study team',
    'World Health Organization',
    'The Cochrane Collaboration',
    'National Institute of Mental Health'
  ]) {
    const creator = split(name);
    assert.equal(creator.fieldMode, 1, `must be single-field: ${name}`);
    assert.equal(creator.lastName, name);
    assert.equal(creator.firstName, undefined);
  }
});

// The precision guard for that, in the spirit of the generic-title lesson: a keyword alone would
// catch people. These are plain personal names that contain an organisation-ish word.
test('a person whose name contains an organisation-ish word is still a person', () => {
  for (const name of ['Mary Church', 'Peter Hospital', 'Anna Schule', 'John Institute']) {
    const creator = split(name);
    assert.equal(creator.fieldMode, undefined, `must stay a person: ${name}`);
  }
});

// A lowercase particle belongs to the surname. Case does the work: "Nguyen Van Vinh" is a
// Vietnamese name where "Van" is capitalised and the family name leads, so a lowercase-only rule
// leaves it alone rather than guessing at an order it cannot detect.
test('a lowercase particle joins the surname', () => {
  assert.deepEqual(split('Valentine Henry de Frahan'), { firstName: 'Valentine Henry', lastName: 'de Frahan', creatorType: 'author' });
  assert.deepEqual(split('Ludwig van Beethoven'), { firstName: 'Ludwig', lastName: 'van Beethoven', creatorType: 'author' });
  assert.deepEqual(split('Vincent van der Waals'), { firstName: 'Vincent', lastName: 'van der Waals', creatorType: 'author' });
});

test('CONTROL: a capitalised middle word is not treated as a particle', () => {
  assert.deepEqual(split('Nguyen Van Vinh'), { firstName: 'Nguyen Van', lastName: 'Vinh', creatorType: 'author' });
  assert.deepEqual(split('Mohammad Al-Rawi'), { firstName: 'Mohammad', lastName: 'Al-Rawi', creatorType: 'author' });
});

// Walking back over particles can reach the first word, leaving no given name. Such a string is
// not a "Given Family" pair, so it is kept whole rather than split into an empty firstName.
test('a name made only of particles stays a single-field name', () => {
  assert.deepEqual(split('van der'), { lastName: 'van der', creatorType: 'author', fieldMode: 1 });
});

test('CONTROL: absent and blank names still yield nothing', () => {
  assert.deepEqual(hydrateZoteroCreatorsFromAuthorships([]), []);
  assert.deepEqual(hydrateZoteroCreatorsFromAuthorships([{ author: { display_name: '   ' } }]), []);
  assert.deepEqual(hydrateZoteroCreatorsFromAuthorships([{ author: {} }]), []);
});
