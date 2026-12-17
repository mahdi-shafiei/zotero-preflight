const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArxivAtomMetadata, enrichMetadataFromResolvers } = require('../plugin/core/arxiv');

// arXiv's Atom feed carries the DOI the author registered for the published version,
// and parseArxivAtomMetadata read only title, authors and summary -- so an item the library knows
// only as a preprint stayed unconnected to its published record.
//
// Measured against export.arxiv.org on 2026-11-09, re-fetched rather than recalled:
//
//   <arxiv:doi>10.1103/PhysRevD.76.013009</arxiv:doi>          0704.0001
//   <arxiv:journal_ref>Phys.Rev.D76:013009,2007</arxiv:journal_ref>
//   xmlns:arxiv="http://arxiv.org/schemas/atom"                 declared on the feed root
//
// Three measured facts shape what this does:
//
// 1. A BARE DOI, mixed case -- not the URL arXiv's own API manual claims in its section 5.2
//    table. The manual's own example in 3.3.2.4 is bare too, so the document contradicts itself
//    and the value cannot be trusted to have a known shape. It goes through extractDoi, which
//    finds a DOI inside either form, lowercases it, and yields null when there is no DOI at all.
// 2. COVERAGE IS PARTIAL. 1512.03385 (ResNet, published at CVPR 2016) and 2505.17595 return no
//    arxiv:doi at all -- only an arxiv:comment. The field is author-supplied. So the absence of
//    a DOI here is NOT evidence that there is no published version, which is the
//    "unavailable is not absent" trap one level in, and nothing may report it as one.
// 3. journal_ref IS NOT A VENUE. "Phys.Rev.D76:013009,2007" is a citation string with no field
//    to map it to, and nothing would read it, so it is deliberately not carried.

const NS = 'http://arxiv.org/schemas/atom';

// Trimmed from the real response, keeping the shape that matters: a feed-level <title> and <id>
// before the entry, so an extractor that does not scope itself to the entry is caught.
function feed({ doi = '', journalRef = '', comment = '' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="${NS}">
  <title type="html">ArXiv Query: search_query=&amp;id_list=0704.0001</title>
  <id>http://arxiv.org/api/feed-level-id-that-is-not-the-entry</id>
  <entry>
    <id>http://arxiv.org/abs/0704.0001v2</id>
    <title>Calculation of prompt diphoton production cross sections</title>
    <summary>  A fully differential calculation in perturbative quantum chromodynamics.
</summary>
    <author><name>Carlos Balazs</name></author>
    <author><name>Edmond L. Berger</name></author>
${comment ? `    <arxiv:comment>${comment}</arxiv:comment>\n` : ''}${journalRef ? `    <arxiv:journal_ref>${journalRef}</arxiv:journal_ref>\n` : ''}${doi ? `    <arxiv:doi>${doi}</arxiv:doi>\n` : ''}  </entry>
</feed>`;
}

const parse = (options) => parseArxivAtomMetadata(feed(options), '0704.0001');

test('CONTROL: what the parser already read still comes through', () => {
  const parsed = parse({ doi: '10.1103/PhysRevD.76.013009' });
  assert.match(parsed.title, /^Calculation of prompt diphoton production cross sections$/);
  assert.deepEqual(parsed.creators, ['Carlos Balazs', 'Edmond L. Berger']);
  assert.match(parsed.abstractNote, /^A fully differential calculation/);
  assert.equal(parsed.arxivId, '0704.0001');
});

test("the published DOI the author registered is read, and normalized the way every reader compares it", () => {
  assert.equal(parse({ doi: '10.1103/PhysRevD.76.013009' }).DOI, '10.1103/physrevd.76.013009');
});

// The API manual's section 5.2 calls this "a url for the resolved DOI", while its own example is
// bare. Both forms have to yield the same identifier, because the document does not say which
// arrives and a future arXiv could change it without warning.
test('a DOI arriving as a resolver URL yields the same identifier', () => {
  assert.equal(parse({ doi: 'https://doi.org/10.1103/PhysRevD.76.013009' }).DOI, '10.1103/physrevd.76.013009');
  assert.equal(parse({ doi: 'doi:10.1103/PhysRevD.76.013009' }).DOI, '10.1103/physrevd.76.013009');
});

// The absence-is-not-evidence rule, measured on two real records that genuinely lack the field.
test('CONTROL: a record without the field reports no DOI, and claims nothing about publication', () => {
  const parsed = parse({ comment: 'Tech report' });
  assert.equal(parsed.DOI, '');
  assert.ok(!('publishedVersion' in parsed), 'absence of the field is not a finding');
  assert.ok(!('noPublishedVersion' in parsed));
});

test('CONTROL: a field holding something that is not a DOI yields no DOI rather than junk', () => {
  for (const value of ['to appear', 'n/a', '', '   ', 'see journal_ref']) {
    assert.equal(parse({ doi: value }).DOI, '', `must not accept: ${JSON.stringify(value)}`);
  }
});

// A citation string, not a venue name, and nothing reads it. Carrying it would be data with no
// consumer, which is what put url, date and extra into MERGE_UPDATE_FIELDS unreachable for years.
test('journal_ref is deliberately not carried', () => {
  const parsed = parse({ doi: '10.1103/PhysRevD.76.013009', journalRef: 'Phys.Rev.D76:013009,2007' });
  assert.equal(parsed.journalRef, undefined);
  assert.equal(parsed.publicationTitle, undefined, 'a citation string is not a venue');
  assert.ok(!JSON.stringify(parsed).includes('Phys.Rev.D76'), JSON.stringify(parsed));
});

test('the entry is what is read, not the feed around it', () => {
  // A feed-level <id> precedes the entry's; the title must be the entry's.
  assert.match(parse({ doi: '10.1/x' }).title, /^Calculation of/);
});

// ---------------------------------------------------------------- the branch this brings to life

// enrichMetadataFromResolvers has always read `preprintData.DOI` to decide whether to also ask
// Crossref -- a field the arXiv parser never produced, so for an arXiv item the comparison was
// `undefined !== <doi>` and Crossref was consulted every time. With the field populated the
// condition finally does what it says.
test('Crossref is not consulted when arXiv already gave the item its own DOI', async () => {
  let crossrefCalls = 0;
  const out = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/0704.0001', DOI: '10.1103/physrevd.76.013009', extra: '' },
    {
      fetchArxiv: async () => parse({ doi: '10.1103/PhysRevD.76.013009' }),
      fetchCrossref: async () => { crossrefCalls += 1; return { title: 'From Crossref' }; },
      fetchOpenAlex: async () => null
    }
  );
  assert.equal(crossrefCalls, 0, 'the registries agree, so there is nothing to ask');
  assert.equal(out.DOI, '10.1103/physrevd.76.013009');
});

test('CONTROL: Crossref is still consulted when the two disagree', async () => {
  let crossrefCalls = 0;
  await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/0704.0001', DOI: '10.9999/something-else', extra: '' },
    {
      fetchArxiv: async () => parse({ doi: '10.1103/PhysRevD.76.013009' }),
      fetchCrossref: async () => { crossrefCalls += 1; return null; },
      fetchOpenAlex: async () => null
    }
  );
  assert.equal(crossrefCalls, 1);
});

// The capability itself: an item the library holds only as a preprint, with no DOI of its own.
test('a preprint with no DOI of its own gains the published one', async () => {
  const out = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/0704.0001', DOI: '', extra: '' },
    {
      fetchArxiv: async () => parse({ doi: '10.1103/PhysRevD.76.013009' }),
      fetchCrossref: async () => null,
      fetchOpenAlex: async () => null
    }
  );
  assert.equal(out.DOI, '10.1103/physrevd.76.013009');
  assert.equal(out.arxivId, '0704.0001');
});

test('CONTROL: a preprint arXiv has no DOI for keeps the blank it had', async () => {
  const out = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
    {
      fetchArxiv: async () => parse({ comment: 'Tech report' }),
      fetchCrossref: async () => null,
      fetchOpenAlex: async () => null
    }
  );
  assert.equal(out.DOI, '', 'and nothing may read this as "no published version exists"');
});

// ------------------------------------------------- what the three changes add up to, end to end

const { findDuplicateGroups, buildMergePlans } = require('../plugin/modules/duplicates');

// This is the pair the published-DOI wiring exists for, and the reason it was held back until the merge planner was
// fixed. Wiring an arXiv-declared published DOI into the comparison lets a preprint group with
// its published article -- the first time this plugin could propose that pair -- and until the
// previous change the survivor was whichever record came first in the selection, with the venue
// unable to travel to it. Proposing to trash the published record was the likely outcome.
const live = (key, fields) => ({
  key,
  libraryID: 1,
  deleted: false,
  itemType: fields.itemType || 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => `${fields[field] ?? ''}`,
  getTags: () => [],
  getCollections: () => []
});

const PUBLISHED_DOI = '10.1103/physrevd.76.013009';

const pair = () => [
  live('PREPRINT', {
    itemType: 'preprint',
    title: 'Calculation of prompt diphoton production cross sections',
    date: '2007',
    url: 'https://arxiv.org/abs/0704.0001',
    abstractNote: 'A fully differential calculation in perturbative quantum chromodynamics.'
  }),
  live('PUBLISHED', {
    title: 'Calculation of prompt diphoton production cross sections',
    date: '2007',
    DOI: PUBLISHED_DOI,
    publicationTitle: 'Physical Review D',
    volume: '76',
    pages: '013009'
  })
];

test('CONTROL: without the registry the preprint and the article do not group', () => {
  assert.equal(findDuplicateGroups(pair()).length, 0, 'title and year alone are under the threshold');
});

test('the DOI arXiv declared groups a preprint with its published article', () => {
  const enrichment = new Map([['1:PREPRINT', { DOI: PUBLISHED_DOI }]]);
  const groups = findDuplicateGroups(pair(), { enrichment });
  assert.equal(groups.length, 1, 'the registry DOI is what makes them comparable');
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['PREPRINT', 'PUBLISHED']);
});

test('and the published record is the one kept, with its venue intact', () => {
  const enrichment = new Map([['1:PREPRINT', { DOI: PUBLISHED_DOI }]]);
  const [plan] = buildMergePlans(findDuplicateGroups(pair(), { enrichment }));
  assert.equal(plan.survivor.key, 'PUBLISHED', 'the citable record survives');
  assert.deepEqual(plan.mergeFrom.map((ref) => ref.key), ['PREPRINT']);
  assert.equal(plan.updates.publicationTitle, undefined, 'the survivor already has its venue');
  assert.equal(plan.updates.abstractNote, 'A fully differential calculation in perturbative quantum chromodynamics.');
  // The registry DOI informed the grouping; what a merge WRITES still comes from the library.
  assert.equal(plan.updates.DOI, undefined, 'the survivor already carries the identifier');
});
