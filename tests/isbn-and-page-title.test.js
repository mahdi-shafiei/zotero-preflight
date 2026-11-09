const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeIsbn, firstIsbn, expectsIsbn, cleanPageTitle } = require('../plugin/core/health');

// Measured before this: zero occurrences of "isbn" anywhere in plugin/ or tests/,
// against a control that finds publicationTitle in seven files.
//
// The ISBN half is a PORT, not an invention. Zotero ships Zotero.Utilities.cleanISBN
// (xpcom/translate/modules/utilities/utilities.js:435), which strips dashes including the unicode
// ones, matches both ISBN-10 and ISBN-13 shapes tolerating internal spaces, verifies both
// checksums, and -- the subtle part -- on a checksum failure resumes scanning at index + 1 rather
// than past the whole match, so a valid ISBN that overlaps an invalid candidate is still found.
// That last behaviour is what makes one function serve as both norm_isbn and first_isbn. Porting
// it with a citation follows this repository's precedent for the tag allowlist taken from
// Zotero's utilities_internal.js, and keeps core/ free of host calls so it stays testable here.
//
// The page-title half has no host equivalent -- Zotero ships cleanAuthor, cleanDOI, cleanISBN,
// cleanISSN, cleanTags, cleanURL and capitalizeTitle, and nothing that strips a site name -- so
// the precision rule is this plugin's to justify. See below.

// ------------------------------------------------------------------ normalizeIsbn

test('a valid ISBN-10 is accepted, in the shapes a library actually stores', () => {
  for (const stored of ['0-306-40615-2', '0306406152', '0 306 40615 2', '  0-306-40615-2  ']) {
    assert.equal(normalizeIsbn(stored), '0306406152', `must accept: ${stored}`);
  }
});

// Both fixtures here were invented wrong the first time and checked against an independent
// implementation rather than argued about: 80-85955-08-X is NOT a valid ISBN-10 (its weighted sum
// is 304, and 304 % 11 is 7), and the "obviously invalid" 9999999999 used below IS valid (sum 495,
// which 11 divides). The port was right both times.
test('an ISBN-10 whose check digit is X is accepted', () => {
  assert.equal(normalizeIsbn('0-8044-2957-X'), '080442957X');
  assert.equal(normalizeIsbn('043942089x'), '043942089X', 'and the lowercase x a user may type');
});

test('a valid ISBN-13 is accepted', () => {
  assert.equal(normalizeIsbn('978-3-16-148410-0'), '9783161484100');
  assert.equal(normalizeIsbn('9780306406157'), '9780306406157');
});

// Zotero's implementation ignores several unicode dash characters, not just the ASCII hyphen,
// because that is what arrives from a publisher page.
test('unicode dashes are ignored the way the host ignores them', () => {
  assert.equal(normalizeIsbn('978‐3‑16‒148410–0'), '9783161484100');
});

test('CONTROL: a bad check digit is refused, not merely reformatted', () => {
  assert.equal(normalizeIsbn('0-306-40615-3'), '', 'ISBN-10 with the wrong check digit');
  assert.equal(normalizeIsbn('978-3-16-148410-1'), '', 'ISBN-13 with the wrong check digit');
});

test('CONTROL: something that is not an ISBN at all is refused', () => {
  for (const value of ['', '   ', 'not an isbn', '123', '12345678901234567890', '10.1038/s41586']) {
    assert.equal(normalizeIsbn(value), '', `must refuse: ${JSON.stringify(value)}`);
  }
});

// ------------------------------------------------------------------ firstIsbn

test('an ISBN is pulled out of the free text around it', () => {
  assert.equal(firstIsbn('ISBN: 978-3-16-148410-0 (hardback)'), '9783161484100');
  assert.equal(firstIsbn('Print ISBN 0306406152, online something else'), '0306406152');
  assert.equal(firstIsbn('https://example.org/books/9783161484100/chapter-2'), '9783161484100');
});

// The behaviour that makes one function do both jobs: a candidate whose checksum fails must not
// consume the text, or a valid ISBN overlapping it would be missed.
test('a valid ISBN is still found after an invalid candidate', () => {
  assert.equal(firstIsbn('9999999998 0306406152'), '0306406152');
});

test('CONTROL: free text with no ISBN yields nothing', () => {
  for (const text of ['', 'Citation Key: smith2026', 'PMID: 12345678', 'https://doi.org/10.1/x']) {
    assert.equal(firstIsbn(text), '', `must find nothing in: ${JSON.stringify(text)}`);
  }
});

// ------------------------------------------------------------------ expectsIsbn

// Measured from Zotero's own schema (resource/schema/global/schema.json, version 44): twelve item
// types carry an ISBN field -- audioRecording, book, bookSection, computerProgram,
// conferencePaper, dictionaryEntry, encyclopediaArticle, map, report, standard, thesis,
// videoRecording. Carrying the field is not the same as normally having one, exactly as with DOI,
// where 37 types carry the field and this plugin expects one on 9. A thesis or a report rarely has
// an ISBN, and reporting its absence is noise in a preview a human reads.
test('the book-shaped types expect an ISBN', () => {
  for (const itemType of ['book', 'bookSection', 'encyclopediaArticle', 'dictionaryEntry']) {
    assert.equal(expectsIsbn({ itemType }), true, `${itemType} normally has one`);
  }
});

test('CONTROL: types that carry the field but rarely have one do not expect it', () => {
  for (const itemType of ['thesis', 'report', 'conferencePaper', 'map', 'standard', 'computerProgram']) {
    assert.equal(expectsIsbn({ itemType }), false, `${itemType} carries the field but rarely a value`);
  }
});

test('CONTROL: a journal article neither carries nor expects one', () => {
  assert.equal(expectsIsbn({ itemType: 'journalArticle' }), false);
});

// Unlike expectsDoi, an unknown type fails CLOSED here. A missing DOI is worth reporting on
// anything; a missing ISBN on an unrecognised type is a guess about a type we know nothing about.
test('CONTROL: an unknown or absent type does not expect an ISBN', () => {
  assert.equal(expectsIsbn({ itemType: 'somethingNew' }), false);
  assert.equal(expectsIsbn({}), false);
});

// ------------------------------------------------------------------ cleanPageTitle

// The hazard is a legitimate title containing " - ", so the trailing segment is only stripped when
// the item's OWN url says it is a site name. That is evidence the item already carries, rather
// than a list of publisher names to maintain and to be wrong about.
test('a site name that matches the item url is stripped', () => {
  assert.equal(
    cleanPageTitle('Flux shifts in green algae - Wiley Online Library', 'https://onlinelibrary.wiley.com/doi/10.1002/x'),
    'Flux shifts in green algae'
  );
  assert.equal(
    cleanPageTitle('Deep residual learning | IEEE Xplore', 'https://ieeexplore.ieee.org/document/7780459'),
    'Deep residual learning'
  );
});

// "applied up to three times because a title can carry more than one"
test('more than one appended site name is stripped, up to three', () => {
  assert.equal(
    cleanPageTitle('A paper - ScienceDirect - ScienceDirect', 'https://www.sciencedirect.com/science/article/pii/X'),
    'A paper'
  );
});

test('CONTROL: a title whose dash is part of the title is left alone', () => {
  assert.equal(
    cleanPageTitle('Deep learning - a review', 'https://www.nature.com/articles/x'),
    'Deep learning - a review'
  );
  assert.equal(
    cleanPageTitle('Self-supervised learning - theory and practice', 'https://arxiv.org/abs/2101.00001'),
    'Self-supervised learning - theory and practice'
  );
});

// Without a url there is no evidence the trailing segment is a site name, so nothing is stripped.
test('CONTROL: with no url to corroborate it, nothing is stripped', () => {
  assert.equal(cleanPageTitle('Flux shifts - Wiley Online Library', ''), 'Flux shifts - Wiley Online Library');
  assert.equal(cleanPageTitle('Flux shifts - Wiley Online Library'), 'Flux shifts - Wiley Online Library');
});

test('CONTROL: a trailing segment unrelated to the host stays', () => {
  assert.equal(
    cleanPageTitle('Flux shifts in green algae - Wiley Online Library', 'https://www.nature.com/articles/x'),
    'Flux shifts in green algae - Wiley Online Library',
    'the url does not corroborate this one'
  );
});

test('CONTROL: stripping never empties the title', () => {
  assert.equal(cleanPageTitle('Wiley Online Library', 'https://onlinelibrary.wiley.com/x'), 'Wiley Online Library');
  assert.equal(cleanPageTitle(' - Wiley Online Library', 'https://onlinelibrary.wiley.com/x'), ' - Wiley Online Library');
});

test('CONTROL: an empty or missing title is returned unchanged', () => {
  assert.equal(cleanPageTitle('', 'https://onlinelibrary.wiley.com/x'), '');
  assert.equal(cleanPageTitle(undefined, 'https://onlinelibrary.wiley.com/x'), '');
});

// A one- or two-letter trailing token would match almost any host by accident, so corroboration
// only counts tokens long enough to mean something.
test('CONTROL: a short trailing word is not corroborated by coincidence', () => {
  assert.equal(
    cleanPageTitle('A study of X - II', 'https://www.sciencedirect.com/x'),
    'A study of X - II',
    'II appears inside no host in a meaningful way'
  );
});

// ------------------------------------------------------------------ what the scan does with them

const { createHealthScan } = require('../plugin/core/health');

const snapshot = (fields) => ({
  key: 'AAAAAAAA',
  libraryID: 1,
  deleted: false,
  itemType: fields.itemType || 'book',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => `${({ title: 'A book about algae', date: '2026', ...fields })[field] ?? ''}`,
  getTags: () => [],
  getCollections: () => []
});

async function scan(fields) {
  return createHealthScan({ items: [snapshot(fields)], scope: { kind: 'selection', libraryID: 1 } });
}

const titled = (plan, pattern) => plan.issues.filter((issue) => pattern.test(issue.title));
const fieldChanges = (plan, field) => plan.actions
  .flatMap((action) => action.changes.map((change) => ({ risk: action.risk, change })))
  .filter((entry) => entry.change.kind === 'setFields' && entry.change.fields && field in entry.change.fields);

test('an ISBN that fails its checksum is reported', async () => {
  const plan = await scan({ ISBN: '978-3-16-148410-1' });
  assert.equal(titled(plan, /ISBN/i).length, 1, JSON.stringify(plan.issues.map((i) => i.title)));
  assert.deepEqual(plan.actions.find((a) => /ISBN/i.test(a.label)).changes.map((c) => c.kind), ['reportOnly']);
});

test('CONTROL: a valid ISBN is not reported, in any of its stored shapes', async () => {
  for (const ISBN of ['978-3-16-148410-0', '9783161484100', '0-306-40615-2']) {
    assert.equal(titled(await scan({ ISBN }), /ISBN/i).length, 0, `must not flag: ${ISBN}`);
  }
});

// Unlike a DOI, a malformed ISBN is checked on ANY type that holds one: if the field has a value
// it should be a valid ISBN, whether or not the type normally carries one.
test('a malformed ISBN is reported even on a type that does not expect one', async () => {
  const plan = await scan({ itemType: 'thesis', ISBN: '978-3-16-148410-1' });
  assert.equal(titled(plan, /ISBN/i).length, 1);
});

test('an ISBN sitting in extra is proposed as a fill, on a type that expects one', async () => {
  const found = fieldChanges(await scan({ ISBN: '', extra: 'ISBN: 978-3-16-148410-0' }), 'ISBN');
  assert.equal(found.length, 1);
  assert.equal(found[0].change.fields.ISBN, '9783161484100');
  assert.equal(found[0].risk, 'review', 'a recovered identifier is reviewed, not applied as safe');
});

test('CONTROL: nothing is proposed on a type that does not expect an ISBN', async () => {
  const found = fieldChanges(await scan({ itemType: 'journalArticle', ISBN: '', extra: 'ISBN: 978-3-16-148410-0' }), 'ISBN');
  assert.deepEqual(found, []);
});

test('CONTROL: an item that already has a valid ISBN is left alone', async () => {
  const found = fieldChanges(await scan({ ISBN: '9783161484100', extra: 'ISBN: 0-306-40615-2' }), 'ISBN');
  assert.deepEqual(found, []);
});

test('a scraped page title is proposed cleaned', async () => {
  const found = fieldChanges(await scan({ title: 'A book about algae - Wiley Online Library', url: 'https://onlinelibrary.wiley.com/doi/10.1002/x' }), 'title');
  assert.equal(found.length, 1);
  assert.equal(found[0].change.fields.title, 'A book about algae');
  assert.equal(found[0].risk, 'review', 'it overwrites a title the user has');
});

test('CONTROL: a title the url does not corroborate is left alone', async () => {
  const found = fieldChanges(await scan({ title: 'Deep learning - a review', url: 'https://www.nature.com/articles/x' }), 'title');
  assert.deepEqual(found, []);
});
