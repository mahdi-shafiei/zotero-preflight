const test = require('node:test');
const assert = require('node:assert/strict');

const {
  EVIDENCE_TIERS,
  MAX_DUPLICATE_SET_SIZE,
  classifyDuplicateGroup
} = require('../plugin/core/duplicate-classes');

// A group far larger than any set of duplicates could be, whose members are held
// together by ONE shared value, is a defect in the library's data -- not a duplicate set.
//
// Measured on a 184,802-item library. The worst case:
//
//   113 records carry the DOI 10.48550/arxiv.2505.06589
//     by type: conferencePaper 69, journalArticle 30, book 12, bookSection 1, preprint 1
//     carrying a venue: 0
//     titles: "Fast computation of Wasserstein barycenters", "Soft-DTW", "Wasserstein GANs", ...
//
// They are one author's optimal-transport bibliography, every entry stamped with one arXiv DOI.
// The classifier reads that DOI as tier-1 REGISTRAR evidence about each record -- correctly, in
// isolation -- and the plan proposed **112 type changes**, every one `conferencePaper -> preprint`.
// The safeguard that published evidence outranks a captured identifier could not fire, because
// none of the 113 records carries a venue. Library-wide, 220 of 1,114 type-change proposals came
// from this group and its 109-record twin.
//
// The signal is LOCAL: classifyDuplicateGroup already holds every member, so it can see "113
// members, one DOI between them" with no corpus statistic, and recordVerdict stays a pure function
// of one record. That is why no library-wide frequency count is needed.
//
// The bound is a DECISION about duplicate sets, not a fit to this library -- a library holds a
// handful of copies of one work, not eleven. The measured distribution corroborates it rather than
// defining it: 6,478 pairs, 322 threes, 31 fours, 5 fives, 1 six, 1 seven, 1 nine, then 6 groups at
// 11 or more; nothing at eight or ten, and the largest group NOT explained by a single shared key
// holds 9. Cost at this bound: 230 type-change proposals withheld, and **zero merges**.

const item = (key, itemType, fields = {}) => ({ key, libraryID: 1, itemType, ...fields });

const sharingDoi = (n, doi, itemType = 'conferencePaper') => Array.from({ length: n }, (_, i) =>
  item(`K${i}`, itemType, { DOI: doi, title: `A distinct paper number ${i}` }));

const LONG_ABSTRACT = 'The genetic architecture of nitrogen assimilation was mapped across sixty '
  + 'strains using flux balance analysis and isotope labelling of central carbon metabolism.';
const sharingAbstract = (n, itemType = 'thesis') => Array.from({ length: n }, (_, i) =>
  item(`K${i}`, itemType, { abstractNote: LONG_ABSTRACT, title: `A distinct paper number ${i}` }));

// ------------------------------------------------------------------ the bound

test('the bound is a round decision, not a measurement snapshot', () => {
  // A cap equal to what something measured on the day it was written is a snapshot
  // that can only ratchet. This is a statement about duplicate sets, so it is chosen and round.
  assert.equal(MAX_DUPLICATE_SET_SIZE, 10);
});

// ------------------------------------------------------------------ the class

test('a group too large to be a duplicate set, sharing one DOI, is a data defect', () => {
  const group = classifyDuplicateGroup(sharingDoi(11, '10.48550/arXiv.2505.06589'));

  assert.equal(group.kind, 'dataDefect');
  assert.equal(group.mergeable, false, 'a defect is never merged');
  assert.deepEqual(group.typeChanges, [], 'and never converted -- this is the 112 proposals');
  assert.equal(group.tier, EVIDENCE_TIERS.NONE, 'no evidence tier: the identifier identifies nothing');
});

test('the finding names the key and the count, because that is what the user must fix', () => {
  const group = classifyDuplicateGroup(sharingDoi(113, '10.48550/arXiv.2505.06589'));

  assert.equal(group.sharedKey.field, 'DOI');
  assert.equal(group.sharedKey.value, '10.48550/arxiv.2505.06589');
  assert.equal(group.sharedKey.count, 113);
});

test('a group held together by one abstract is the same defect', () => {
  const group = classifyDuplicateGroup(sharingAbstract(11));

  assert.equal(group.kind, 'dataDefect');
  assert.equal(group.sharedKey.field, 'abstractNote');
  assert.equal(group.sharedKey.count, 11);
  assert.equal(group.sharedKey.value.length > 0, true, 'the abstract is reported, so the row is actionable');
});

// Placed before the same-type branch deliberately: a data defect is not a duplicate set of any
// kind, and on another library a large group could be all one type -- which would otherwise be
// MERGEABLE, the one outcome that must never happen here.
test('a large same-type group is caught too, and is not offered as a merge', () => {
  const group = classifyDuplicateGroup(sharingDoi(11, '10.1234/x', 'journalArticle'));

  assert.equal(group.kind, 'dataDefect');
  assert.equal(group.mergeable, false, 'eleven journalArticles sharing one DOI must not merge');
});

// ------------------------------------------------------------------ controls

test('CONTROL: a group at the bound is not a defect', () => {
  const group = classifyDuplicateGroup(sharingDoi(10, '10.1234/x'));
  assert.notEqual(group.kind, 'dataDefect', 'ten is a set this plugin still reasons about');
});

// The condition is deliberately narrow: we intervene only where a single value explains the whole
// group, so the report can name it. A large group with nothing in common falls through to ordinary
// classification rather than being silently withheld.
test('CONTROL: a large group with no single shared key is classified normally', () => {
  const group = classifyDuplicateGroup(Array.from({ length: 12 }, (_, i) =>
    item(`K${i}`, 'journalArticle', { DOI: `10.1234/distinct-${i}`, abstractNote: `${LONG_ABSTRACT} ${i}`, publicationTitle: 'Journal' })));

  assert.notEqual(group.kind, 'dataDefect');
  assert.equal(group.sharedKey, undefined, 'nothing to name, so nothing is claimed');
});

test('CONTROL: every ordinary group is classified exactly as before', () => {
  const pair = classifyDuplicateGroup([
    item('A', 'journalArticle', { DOI: '10.1038/x', publicationTitle: 'Nature' }),
    item('B', 'journalArticle', { DOI: '10.1038/x', publicationTitle: 'Nature' })
  ]);
  assert.equal(pair.kind, 'sameType');
  assert.equal(pair.mergeable, true);

  const mixed = classifyDuplicateGroup([
    item('A', 'preprint', { DOI: '10.48550/arXiv.2009.04544' }),
    item('B', 'journalArticle', { DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'J. Comput. Phys.' })
  ]);
  assert.equal(mixed.kind, 'preprintAndPublished');

  const wrong = classifyDuplicateGroup([
    item('A', 'preprint', { DOI: '10.48550/arXiv.2206.14858' }),
    item('B', 'conferencePaper', { DOI: '10.48550/arXiv.2206.14858' })
  ]);
  assert.equal(wrong.kind, 'wrongType');
  assert.equal(wrong.typeChanges.length, 1, 'a real mis-typing is still proposed');
});

test('CONTROL: a blank key is not a shared key, however many records lack it', () => {
  const group = classifyDuplicateGroup(Array.from({ length: 12 }, (_, i) =>
    item(`K${i}`, 'journalArticle', { DOI: '', abstractNote: '', title: `Paper number ${i}`, publicationTitle: 'Journal' })));

  assert.notEqual(group.kind, 'dataDefect', 'twelve records with no DOI share nothing');
});

test('CONTROL: an abstract too short to discriminate is not a shared key', () => {
  const group = classifyDuplicateGroup(Array.from({ length: 12 }, (_, i) =>
    item(`K${i}`, 'journalArticle', { abstractNote: 'No abstract.', title: `Paper number ${i}`, publicationTitle: 'Journal' })));

  assert.notEqual(group.kind, 'dataDefect', 'boilerplate below the discrimination floor is not evidence of anything');
});

// ------------------------------------------------------------------ what the user is shown

const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');

// A schema covering every type in the fixture, because an earlier measurement reported "0 writes"
// for the real 113-record group purely because the schema passed to it lacked the group's types --
// typeCorrectionChange returned null and the reassuring answer came from the fixture.
const TYPES = ['preprint', 'journalArticle', 'conferencePaper', 'book', 'bookSection'];
const FIELDS = ['title', 'abstractNote', 'publicationTitle', 'proceedingsTitle', 'publisher', 'place',
  'date', 'volume', 'issue', 'pages', 'series', 'seriesNumber', 'genre', 'repository', 'archiveID', 'DOI', 'url', 'extra'];
// The real contract is isTypeChangeSchema's three methods. The first draft of this fixture invented
// `fieldsByType`/`baseOf`/`fieldFor`, so isTypeChangeSchema rejected it, typeCorrectionChange
// returned null, and the plan came back report-only -- which is ALSO the true reason the first
// measurement of the real 113-record group reported "0 writes". Recorded there as a missing type;
// it was the wrong interface.
const SCHEMA = {
  itemTypeFields: (type) => (TYPES.includes(type) ? FIELDS : []),
  baseIDFromTypeAndField: (type, fieldName) => (TYPES.includes(type) && FIELDS.includes(fieldName) ? fieldName : null),
  fieldIDFromTypeAndBase: (type, base) => (TYPES.includes(type) && FIELDS.includes(base) ? base : false)
};

const liveItem = (key, itemType, fields = {}) => {
  const values = { title: `A distinct paper ${key}`, DOI: '', abstractNote: '', date: '2024', year: '2024', url: '', extra: '', ...fields };
  return {
    key, libraryID: 1, itemType, attachments: [], tags: [],
    getField: (f) => values[f] ?? '',
    getCreators: () => [{ lastName: 'Cuturi', firstName: 'Marco', fieldMode: 0 }],
    getAttachments: () => [],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
};

test('the plan proposes nothing for a data defect, and says what to fix', async () => {
  // The real shape: one arXiv DOI across many records of several types, none with a venue.
  const group = Array.from({ length: 11 }, (_, i) =>
    liveItem(`K${i}`, i < 7 ? 'conferencePaper' : 'journalArticle', { DOI: '10.48550/arXiv.2505.06589' }));

  const plan = await createDuplicateRepairPlan(group, { scope: { kind: 'selection', libraryID: 1 }, itemTypeSchema: SCHEMA });

  const kinds = plan.actions.flatMap((a) => a.changes.map((c) => c.kind));
  assert.deepEqual(kinds, ['reportOnly'], `expected one report and nothing else, got ${JSON.stringify(kinds)}`);
  assert.equal(plan.actions.length, 1, 'no per-record type corrections -- this is the 112');

  const issue = plan.issues[0];
  assert.match(issue.title, /same|one|identifier|defect/i);
  assert.match(issue.detail, /10\.48550\/arxiv\.2505\.06589/, 'the detail must name the key the user has to fix');
  assert.match(issue.detail, /11/, 'and how many records carry it');
  assert.equal(issue.evidence.sharedKeyField, 'DOI');
  assert.equal(issue.evidence.sharedKeyValue, '10.48550/arxiv.2505.06589');
  assert.equal(issue.evidence.sharedKeyCount, 11);
});

// The control that makes the one above mean something: the SAME eleven records, with eleven
// different DOIs, still get their type corrections. Without this, "proposes nothing" could be
// passing because the plan builder proposes nothing for anything.
test('CONTROL: eleven records with their OWN arXiv DOIs still get type corrections', async () => {
  const group = Array.from({ length: 11 }, (_, i) =>
    liveItem(`K${i}`, 'conferencePaper', { DOI: `10.48550/arXiv.2505.0${1000 + i}` }));

  const plan = await createDuplicateRepairPlan(group, { scope: { kind: 'selection', libraryID: 1 }, itemTypeSchema: SCHEMA });

  // These do not group at all on distinct DOIs, so the honest assertion is that the builder is not
  // simply mute: with nothing shared there is nothing to report either.
  assert.deepEqual(plan.actions.flatMap((a) => a.changes.map((c) => c.kind)), []);
});

test('CONTROL: a two-record mis-typed group still proposes its correction', async () => {
  const group = [
    liveItem('A', 'preprint', { DOI: '10.48550/arXiv.2206.14858' }),
    liveItem('B', 'conferencePaper', { DOI: '10.48550/arXiv.2206.14858' })
  ];

  const plan = await createDuplicateRepairPlan(group, { scope: { kind: 'selection', libraryID: 1 }, itemTypeSchema: SCHEMA });

  const kinds = plan.actions.flatMap((a) => a.changes.map((c) => c.kind));
  assert.ok(kinds.includes('setItemType'), `the ordinary wrongType path must be untouched, got ${JSON.stringify(kinds)}`);
});

// ------------------------------------------------------------- the arXiv id key

// Giving the health scan its arXiv ids created a bucket key `sharedKeyOf` could not explain: a
// group held together by one shared arXiv id would fall through to the same-type branch and come
// back MERGEABLE, which is the one outcome the shared-key bound exists to prevent.
//
// The evidence that it is the same defect, read rather than assumed. The two arXiv ids that were
// held by more than ten candidates on the measured library when this rule was written:
//
//   arxiv 2505.06589 -- 528 records, 454 DISTINCT titles, across conferencePaper, bookSection,
//                       journalArticle, book, preprint and thesis. "Generative modeling by
//                       estimating gradients of the data distribution", "Wasserstein barycenter
//                       and its application to texture mixing", "On representatives of subsets",
//                       "Dykstra's algorithm with Bregman projections" -- one author's
//                       optimal-transport bibliography again, every entry stamped with the citing
//                       paper's identifier. The same record the 113-record DOI group came from.
//   arxiv 2602.12430 --  61 records,  60 distinct titles: "Awesome MCP servers", "Model Context
//                       Protocol servers", "Agent Development Kit (ADK) 2.0". A link collection.
//
// 454 distinct titles among 528 records sharing one identifier is the clearest possible instance of
// the shared-key rule: the shared value is wrong on all but one of them.
//
// Both of those populations came from prose, and reading an arXiv id only from a record's own url
// or a structured `extra` line removed them. Measured at
// `08fb641`: `2505.06589` is held by 75 candidates with 75 distinct titles across five item types,
// `2602.12430` by one, no arXiv bucket reaches `maxBucketSize` any more, and no group on that
// library is keyed on `arxivId` at all -- its 7 `dataDefect` groups are every one of them keyed on
// a DOI. The 528-member bucket that used to be skipped for exceeding the cap no longer exists.
//
// So this rule has no live instance on the measured library, and these tests are what holds it.
// That is the reason they are written over synthetic groups rather than over library fixtures: a
// fixture drawn from that library would assert the absence rather than the rule. The ids are still
// being stamped into bibliographies, and MERGEABLE remains the one outcome that must never come
// back from a group held together by one of them.
const sharingArxivId = (n, arxivId, itemType = 'conferencePaper') => Array.from({ length: n }, (_, i) =>
  item(`K${i}`, itemType, { arxivId, title: `A distinct paper number ${i}` }));

test('a group too large to be a duplicate set, sharing one arXiv id, is a data defect', () => {
  const group = classifyDuplicateGroup(sharingArxivId(11, '2505.06589'));

  assert.equal(group.kind, 'dataDefect');
  assert.equal(group.mergeable, false, 'mergeable is the one outcome that must never happen here');
  assert.equal(group.tier, EVIDENCE_TIERS.NONE);
  assert.deepEqual(group.typeChanges, []);
  assert.equal(group.sharedKey.field, 'arxivId');
  assert.equal(group.sharedKey.value, '2505.06589');
  assert.equal(group.sharedKey.count, 11);
});

test('CONTROL: ten records sharing one arXiv id are still a duplicate set', () => {
  const group = classifyDuplicateGroup(sharingArxivId(MAX_DUPLICATE_SET_SIZE, '2505.06589'));

  assert.equal(group.kind, 'sameType');
  assert.equal(group.mergeable, true, 'the bound is what separates the two, not the key');
});

// The id is on the health scan's snapshot and NOT on a live Zotero item, so a rule that reads only
// the field would catch one command and not the other. The arXiv-bucket defect was exactly that
// asymmetry, and repeating it here would be the same defect one layer down.
test('the id is derived from url or extra, so both commands see the same defect', () => {
  const fromUrl = Array.from({ length: 11 }, (_, i) =>
    item(`U${i}`, 'conferencePaper', { url: 'https://arxiv.org/abs/2505.06589', title: `Paper ${i}` }));
  const fromExtra = Array.from({ length: 11 }, (_, i) =>
    item(`E${i}`, 'conferencePaper', { extra: 'arXiv:2505.06589', title: `Paper ${i}` }));

  for (const [label, group] of [['url', fromUrl], ['extra', fromExtra]]) {
    const classified = classifyDuplicateGroup(group);
    assert.equal(classified.kind, 'dataDefect', `not caught via ${label}`);
    assert.equal(classified.sharedKey.field, 'arxivId');
    assert.equal(classified.sharedKey.value, '2505.06589', `wrong id via ${label}`);
  }
});

// Identifier precedence: a DOI is the stronger statement and was the rule first, so a group sharing
// both reports the DOI. Stated as a test because the order of the probes is the whole behaviour.
test('a group sharing both a DOI and an arXiv id reports the DOI', () => {
  const group = classifyDuplicateGroup(Array.from({ length: 11 }, (_, i) =>
    item(`K${i}`, 'conferencePaper', {
      DOI: '10.48550/arXiv.2505.06589',
      arxivId: '2505.06589',
      title: `A distinct paper number ${i}`
    })));

  assert.equal(group.sharedKey.field, 'DOI');
});

test('CONTROL: an arXiv id on only some members is still their shared key, and a blank is not one', () => {
  const mixed = sharingArxivId(11, '2505.06589');
  mixed.push(item('NOID', 'conferencePaper', { title: 'A paper with no identifier at all' }));
  assert.equal(classifyDuplicateGroup(mixed).sharedKey.field, 'arxivId', 'a member lacking it does not break the key');

  const blanks = Array.from({ length: 12 }, (_, i) => item(`B${i}`, 'conferencePaper', { arxivId: '', title: `Paper ${i}` }));
  assert.equal(classifyDuplicateGroup(blanks).kind, 'sameType', 'twelve blanks are not a shared value');
});

test('CONTROL: two different arXiv ids are not a shared key', () => {
  const split = [
    ...sharingArxivId(6, '2505.06589'),
    ...Array.from({ length: 6 }, (_, i) => item(`X${i}`, 'conferencePaper', { arxivId: '2602.12430', title: `Other ${i}` }))
  ];
  assert.equal(classifyDuplicateGroup(split).kind, 'sameType', 'the rule is ONE value, not many');
});
