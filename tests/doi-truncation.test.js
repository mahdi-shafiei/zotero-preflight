const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, normalizeDoi } = require('../plugin/core/health');
const { extractDoi } = require('../plugin/core/preprints');

// A DOI's suffix may hold any printable character. Wiley's SICI-form DOIs carry `<` and `>`, and
// Crossref documents them as the shape its common pattern `[-._;()/:A-Z0-9]` misses. Both DOI
// patterns here used that class, so normalizeDoi cut a SICI DOI at its first `<`. The Normalize
// DOI repair is safe, overwrites the field and is pre-ticked in the preview, so applying it wrote
// the shortened value over the real one (24 records in one library).
//
// The DOIs below are real registrations. SICI is from that library; HOST_ENCODED is the case
// Zotero's own cleanDOI is tested against (zotero/utilities, its utilitiesTest.js).
const SICI = '10.1002/(SICI)1099-128X(199609)10:5/6<463::AID-CEM445>3.0.CO;2-L';
const HOST_ENCODED = '10.1002/1096-9128(200005)12:6%3C375::AID-CPE480%3E3.0.CO;2-M';
const HOST_DECODED = '10.1002/1096-9128(200005)12:6<375::AID-CPE480>3.0.CO;2-M';

const snapshot = (fields) => ({
  key: 'AAAAAAAA',
  id: 1,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({ title: 'Chemometric analysis of mixtures', date: '1996-09-01', ...fields }[field] || ''),
  getTags: () => [],
  getCollections: () => []
});

async function doiWrites(item) {
  const plan = await createHealthScan({ items: [item], scope: { kind: 'selection', libraryID: 1 } });
  return plan.actions
    .flatMap((action) => action.changes.map((change) => ({ label: action.label, change })))
    .filter((entry) => entry.change.kind === 'setFields' && entry.change.fields && 'DOI' in entry.change.fields);
}

test('normalizeDoi keeps a SICI DOI whole, in every form a field holds it', () => {
  const whole = SICI.toLowerCase();
  assert.equal(normalizeDoi(SICI), whole);
  assert.equal(normalizeDoi(`https://doi.org/${SICI}`), whole);
  assert.equal(normalizeDoi(`doi: ${SICI}`), whole);
});

test('normalizeDoi decodes a percent-encoded < and >, as the host does', () => {
  assert.equal(normalizeDoi(HOST_ENCODED), HOST_DECODED.toLowerCase());
  assert.equal(normalizeDoi(`https://doi.org/${HOST_ENCODED}`), HOST_DECODED.toLowerCase());
});

// Case alone is never a finding (addDoiFormIssues compares lower-cased), so the url form is what
// makes the field need normalizing.
test('the safe Normalize DOI repair writes the whole SICI DOI', async () => {
  const writes = await doiWrites(snapshot({ DOI: `https://doi.org/${SICI}` }));
  assert.equal(writes.length, 1, JSON.stringify(writes));
  assert.equal(writes[0].label, 'Normalize DOI');
  assert.equal(writes[0].change.fields.DOI, SICI.toLowerCase());
});

test('a SICI DOI already in normal form is left alone', async () => {
  assert.deepEqual(await doiWrites(snapshot({ DOI: SICI.toLowerCase() })), []);
});

test('extractDoi finds a whole SICI DOI in text, encoded or not', () => {
  assert.equal(extractDoi(`DOI: ${SICI}`), SICI.toLowerCase());
  assert.equal(extractDoi(`https://onlinelibrary.wiley.com/doi/${HOST_ENCODED}`), HOST_DECODED.toLowerCase());
});

test('a SICI DOI recovered from the url is proposed whole', async () => {
  const writes = await doiWrites(snapshot({ DOI: '', url: `https://onlinelibrary.wiley.com/doi/abs/${HOST_ENCODED}` }));
  assert.equal(writes.length, 1, JSON.stringify(writes));
  assert.equal(writes[0].change.fields.DOI, HOST_DECODED.toLowerCase());
});

test('CONTROL: text after a DOI is still not swallowed', () => {
  assert.equal(extractDoi('see 10.1038/s41586-025-08628-5, then more'), '10.1038/s41586-025-08628-5');
  assert.equal(normalizeDoi('10.1038/s41586-025-08628-5 (published)'), '10.1038/s41586-025-08628-5');
  assert.equal(extractDoi('https://www.biorxiv.org/content/10.1101/2026.01.02.688526v1?versioned=true'), '10.1101/2026.01.02.688526');
});

// The rule cut more than SICI DOIs on one library (counted by the session repairing it against a
// 2026-08-23 snapshot): ACS DOIs ending in `+`, AMS DOIs carrying `<...>`, DOIs ending in their
// own `)`, a BibTeX-escaped `\_`, and `.full.pdf` reduced only to `.full`. Every value below is a
// DOI field as that snapshot stored it.
test('normalizeDoi keeps a trailing + and an AMS <...> that belong to the DOI', () => {
  assert.equal(normalizeDoi('10.1021/ja069111+'), '10.1021/ja069111+');
  assert.equal(normalizeDoi('10.1175/1520-0477(1997)078<2577:WIAAM>2.0.CO;2'), '10.1175/1520-0477(1997)078<2577:wiaam>2.0.co;2');
  assert.equal(normalizeDoi('10.1175/1520-0450(1990)029<0353:TRSOTC>2.0.CO;2'), '10.1175/1520-0450(1990)029<0353:trsotc>2.0.co;2');
});

test('a closing bracket is kept when the DOI opened it, and dropped when it did not', () => {
  assert.equal(normalizeDoi('10.30848/PJB2021-4(11)'), '10.30848/pjb2021-4(11)');
  assert.equal(normalizeDoi('(10.1234/abcd)'), '10.1234/abcd');
  assert.equal(normalizeDoi('[10.1234/abcd]'), '10.1234/abcd');
});

test('a chain of url artifacts is stripped whole, not one link of it', () => {
  assert.equal(normalizeDoi('10.1101/2020.04.01.020586v1.full.pdf'), '10.1101/2020.04.01.020586');
  assert.equal(normalizeDoi('10.1101/2020.04.22.055822v1.full.pdf+html'), '10.1101/2020.04.22.055822');
  assert.equal(normalizeDoi('10.64898/2026.05.05.722888.full.pdf'), '10.64898/2026.05.05.722888');
});

test('no Normalize DOI is offered that would cut a DOI', async () => {
  for (const doi of ['10.1021/ja069111+', '10.30848/pjb2020-5(38)', '10.1200/jco.2022.40.16\\_suppl.5075']) {
    assert.deepEqual(await doiWrites(snapshot({ DOI: doi })), [], doi);
  }
});
