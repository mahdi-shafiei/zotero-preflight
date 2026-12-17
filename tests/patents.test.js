const test = require('node:test');
const assert = require('node:assert/strict');

const { patentNumberFrom, missingPatentFields, createHealthScan } = require('../plugin/core/health');

// Patents. Measured before this: zero occurrences of "patent" anywhere in plugin/ or tests/,
// against a control that finds journalArticle in two files. The plugin's hygiene ignored the type
// entirely, while the library holds 58 of them -- 39 with no inventor, 53 missing assignee,
// country, issuingAuthority, patentNumber, applicationNumber and filingDate, 25 with no abstract,
// and all 58 with no place and no legalStatus.
//
// Zotero's schema (resource/schema/global/schema.json, v44) says a patent carries exactly those:
//
//   title, abstractNote, place, country, assignee, issuingAuthority(base authority),
//   patentNumber(base number), filingDate, pages, applicationNumber, priorityNumbers,
//   issueDate(base date), priorityDate, references, legalStatus(base status), DOI, citationKey,
//   url, accessDate, shortTitle, language, rights, extra
//
// with `inventor` as the primary creator type.
//
// THE USPTO ENRICHMENT IS NOT HERE, and not for want of trying: api.uspto.gov answers
// {"message":"Unauthorized"} with HTTP 401 to an unauthenticated request, and PatentsView's open
// endpoint now 301s away. Patent metadata needs a user-supplied API key, which is a preference,
// a privacy decision and a feature that does nothing until someone obtains one. What is here is
// the half that needs no network, and it is the half that is preview-first by nature.

// ------------------------------------------------------------------ the number

// Anchored to the sites that mint these URLs, the way the supplementary-DOI recogniser is anchored
// to the publishers that mint those suffixes. A bare "US 10,000,000" in free prose is not matched:
// the cost of a false positive here is writing someone else's patent number into a record.
test('a patent number is read from a Google Patents url', () => {
  assert.equal(patentNumberFrom({ url: 'https://patents.google.com/patent/US10000000B2/en' }), 'US10000000B2');
  assert.equal(patentNumberFrom({ url: 'https://patents.google.com/patent/EP1234567A1' }), 'EP1234567A1');
});

test('a patent number is read from an Espacenet or USPTO url', () => {
  assert.equal(patentNumberFrom({ url: 'https://worldwide.espacenet.com/patent/search?q=US10000000B2' }), 'US10000000B2');
  assert.equal(patentNumberFrom({ url: 'https://patents.uspto.gov/patent/US10000000B2' }), 'US10000000B2');
});

test('a labelled line in extra is read', () => {
  assert.equal(patentNumberFrom({ extra: 'Patent Number: US 10,000,000 B2' }), 'US10000000B2');
  assert.equal(patentNumberFrom({ extra: 'Citation Key: x\npatent number: EP1234567A1\nPMID: 9' }), 'EP1234567A1');
});

test('the url is preferred over extra, being the less ambiguous of the two', () => {
  assert.equal(
    patentNumberFrom({ url: 'https://patents.google.com/patent/US10000000B2/en', extra: 'Patent Number: EP1234567A1' }),
    'US10000000B2'
  );
});

// The precision guards. Every one of these is a shape that would be matched by a pattern keyed on
// "two letters then digits", which is why the recogniser is anchored instead.
test('CONTROL: a number in ordinary prose is not read as a patent number', () => {
  for (const extra of [
    'Published in the US 2020 edition',
    'See also US patents generally',
    'ISBN: 978-3-16-148410-0',
    'PMID: 12345678',
    'Citation Key: smith2026'
  ]) {
    assert.equal(patentNumberFrom({ extra }), '', `must not match: ${extra}`);
  }
});

test('CONTROL: a url from a site that does not mint patent numbers yields nothing', () => {
  assert.equal(patentNumberFrom({ url: 'https://www.nature.com/articles/US10000000B2' }), '');
  assert.equal(patentNumberFrom({ url: 'https://example.org/patent/US10000000B2' }), '');
});

test('CONTROL: too few digits is not a patent number', () => {
  assert.equal(patentNumberFrom({ url: 'https://patents.google.com/patent/US123/en' }), '');
  assert.equal(patentNumberFrom({ extra: 'Patent Number: US 42' }), '');
});

test('CONTROL: nothing to read yields nothing', () => {
  assert.equal(patentNumberFrom({}), '');
  assert.equal(patentNumberFrom({ url: '', extra: '' }), '');
});

// ------------------------------------------------------------------ what is missing

const patent = (fields = {}) => ({
  key: 'AAAAAAAA',
  libraryID: 1,
  deleted: false,
  itemType: 'patent',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => `${fields[field] ?? ''}`,
  // The scan reads snapshots, whose creators carry the type's name (bootstrap's safeGetCreators).
  // A live item's getCreators() carries only creatorTypeID (Zotero 10.0.9, item.js:1361).
  creators: fields.creators || [],
  getTags: () => [],
  getCollections: () => []
});

test('the fields that identify a patent are the ones reported missing', () => {
  assert.deepEqual(
    missingPatentFields(patent({ title: 'A method for something' })),
    ['patentNumber', 'inventor', 'assignee', 'issuingAuthority', 'filingDate']
  );
});

test('a field the item has is not reported', () => {
  const held = patent({
    title: 'A method',
    patentNumber: 'US10000000B2',
    assignee: 'Example Corp',
    issuingAuthority: 'USPTO',
    filingDate: '2016-01-01',
    creators: [{ creatorType: 'inventor', lastName: 'Lovelace' }]
  });
  assert.deepEqual(missingPatentFields(held), []);
});

// An inventor is a CREATOR, not a field, so it is read from the creators -- and only an inventor
// counts: a patent whose only creator is an attorney still has no inventor recorded.
test('an inventor is read from the creators, and only an inventor counts', () => {
  const withAttorney = patent({ creators: [{ creatorType: 'attorneyAgent', lastName: 'Turing' }] });
  assert.ok(missingPatentFields(withAttorney).includes('inventor'));
  const withInventor = patent({ creators: [{ creatorType: 'inventor', lastName: 'Lovelace' }] });
  assert.ok(!missingPatentFields(withInventor).includes('inventor'));
});

// place and legalStatus are missing on all 58 items measured, and neither identifies the patent.
// Reporting a gap every record shares teaches the reader to skip the row.
test('CONTROL: place and legalStatus are deliberately not reported', () => {
  const missing = missingPatentFields(patent({ title: 'A method' }));
  assert.ok(!missing.includes('place'));
  assert.ok(!missing.includes('legalStatus'));
  assert.ok(!missing.includes('abstractNote'), 'an abstract is reported for every type already');
});

test('CONTROL: a non-patent item reports nothing, whatever it is missing', () => {
  const article = { ...patent({ title: 'An article' }), itemType: 'journalArticle' };
  assert.deepEqual(missingPatentFields(article), []);
});

// ------------------------------------------------------------------ in the scan

async function scan(fields) {
  return createHealthScan({ items: [patent(fields)], scope: { kind: 'selection', libraryID: 1 } });
}

const patentIssues = (plan) => plan.issues.filter((issue) => /patent/i.test(issue.title));

// One finding per item, not one per field. 53 of 58 items missing six fields each would be over
// three hundred rows, which is the noise the DOI type-gate comment warns about.
test('an incomplete patent produces one finding naming what is missing', async () => {
  const plan = await scan({ title: 'A method for something' });
  const found = patentIssues(plan);
  assert.equal(found.length, 1, JSON.stringify(plan.issues.map((i) => i.title)));
  assert.deepEqual(found[0].evidence.missing, ['patentNumber', 'inventor', 'assignee', 'issuingAuthority', 'filingDate']);
  const action = plan.actions.find((entry) => entry.id === found[0].actionIDs[0]);
  assert.deepEqual(action.changes.map((change) => change.kind), ['reportOnly'], 'nothing to write without a source');
});

test('a patent number sitting in the item is proposed as a fill', async () => {
  const plan = await scan({ title: 'A method', url: 'https://patents.google.com/patent/US10000000B2/en' });
  const fill = plan.actions
    .flatMap((action) => action.changes.map((change) => ({ risk: action.risk, change })))
    .filter((entry) => entry.change.kind === 'setFields' && entry.change.fields?.patentNumber);
  assert.equal(fill.length, 1);
  assert.equal(fill[0].change.fields.patentNumber, 'US10000000B2');
  assert.equal(fill[0].risk, 'review', 'a recovered identifier is reviewed, not applied as safe');
});

test('CONTROL: a complete patent produces no patent finding at all', async () => {
  const plan = await scan({
    title: 'A method',
    patentNumber: 'US10000000B2',
    assignee: 'Example Corp',
    issuingAuthority: 'USPTO',
    filingDate: '2016-01-01',
    creators: [{ creatorType: 'inventor', lastName: 'Lovelace' }]
  });
  assert.deepEqual(patentIssues(plan), []);
});

test('CONTROL: the recovered number is not also reported as missing', async () => {
  const plan = await scan({ title: 'A method', url: 'https://patents.google.com/patent/US10000000B2/en' });
  const found = patentIssues(plan);
  assert.ok(!found.some((issue) => (issue.evidence.missing || []).includes('patentNumber')),
    'it is recoverable, so the finding is the fill rather than the gap');
});
