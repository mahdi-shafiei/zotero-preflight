const test = require('node:test');
const assert = require('node:assert/strict');

const { crossrefWorkToRecord, dataciteToRecord } = require('../plugin/core/registry');

// The "Merges" category: a preprint merged into its published version, the published record kept
// and no record changing type. A merge offer is safe only where a registrar states the link
// between the two DOIs. Measured 2026-12-01 over 1,488 preprint-beside-published groups of a
// 5,891-record collection: 360 hold two DOIs a registrar links.

// ------------------------------------------------------------------ what a registrar says

// Asked of each registrar 2026-12-01: Crossref types a bioRxiv deposit `posted-content`, subtype
// `preprint`, and links it `is-preprint-of` the journal article, which says `has-preprint` back
// (10.1101/2023.03.15.532863, 10.1093/nar/gkad1031). arXiv's DataCite record is typed `Text` /
// `Article`, not `Preprint`, and links the journal DOI as `IsVersionOf` (10.48550/arxiv.2306.17396).
test('a Crossref deposit is a preprint, and keeps the published version it names', () => {
  const record = crossrefWorkToRecord({
    DOI: '10.1101/2023.03.15.532863', type: 'posted-content', subtype: 'preprint',
    relation: { 'is-preprint-of': [{ 'id-type': 'doi', id: '10.1093/NAR/GKAD1031', 'asserted-by': 'subject' }] }
  });
  assert.equal(record.kind, 'preprint');
  assert.deepEqual(record.versionLinks, ['10.1093/nar/gkad1031']);
});

test('a Crossref journal article is published, and keeps the preprint it names', () => {
  const record = crossrefWorkToRecord({
    DOI: '10.1093/nar/gkad1031', type: 'journal-article',
    relation: { 'has-preprint': [{ 'id-type': 'doi', id: '10.1101/2023.03.15.532863' }], 'is-referenced-by': [{ 'id-type': 'doi', id: '10.1/other' }] }
  });
  assert.equal(record.kind, 'published');
  assert.deepEqual(record.versionLinks, ['10.1101/2023.03.15.532863'], 'a citation is not a version');
});

test('an arXiv record is a preprint by its DOI, though DataCite types it an article', () => {
  const record = dataciteToRecord({
    id: '10.48550/arxiv.2306.17396',
    attributes: {
      doi: '10.48550/arXiv.2306.17396', types: { resourceTypeGeneral: 'Text', resourceType: 'Article' },
      relatedIdentifiers: [
        { relationType: 'IsVersionOf', relatedIdentifierType: 'DOI', relatedIdentifier: '10.1016/J.JCP.2024.112795' },
        { relationType: 'IsVersionOf', relatedIdentifierType: 'URL', relatedIdentifier: 'https://example.org/x' },
        { relationType: 'References', relatedIdentifierType: 'DOI', relatedIdentifier: '10.1/cited' }
      ]
    }
  });
  assert.equal(record.kind, 'preprint');
  assert.deepEqual(record.versionLinks, ['10.1016/j.jcp.2024.112795']);
});

test('CONTROL: a DataCite dataset is published and names no version', () => {
  const record = dataciteToRecord({ id: '10.5061/dryad.x', attributes: { doi: '10.5061/dryad.x', types: { resourceTypeGeneral: 'Dataset' } } });
  assert.equal(record.kind, 'published');
  assert.deepEqual(record.versionLinks, []);
});

// ------------------------------------------------------------------ what a merge across types writes and keeps

const { buildMergePlan } = require('../plugin/core/duplicates');

// A DOI names one version. Filled across types it put the arXiv DOI on a conference paper (measured
// 2026-12-01 against the planner: updates {DOI: 10.48550/arXiv.1901.02860}), which a citation then
// prints and the registrar check then verifies the published record against. 413 groups of the
// measured collection are a conference paper without a DOI beside its arXiv preprint.
const PAPER = {
  libraryID: 1, title: 'Transformer-XL: Attentive Language Models Beyond a Fixed-Length Context', date: '2019',
  url: '', abstractNote: '', extra: '', publicationTitle: '', volume: '', issue: '', pages: '', citationKey: '',
  tags: [], collections: [], creators: [{ creatorType: 'author', firstName: 'Zihang', lastName: 'Dai' }], citedFields: {}
};
const conferencePaper = (fields = {}) => ({ ...PAPER, key: 'CONFPAPR', itemType: 'conferencePaper', DOI: '', dateAdded: '2025-01-01 00:00:00', ...fields });
const arxivPreprint = (fields = {}) => ({
  ...PAPER, key: 'PREPRINT', itemType: 'preprint', isPreprint: true, DOI: '10.48550/arXiv.1901.02860', dateAdded: '2024-01-01 00:00:00',
  url: 'http://arxiv.org/abs/1901.02860', date: '2019-01-09', extra: 'arXiv:1901.02860 [cs]', ...fields
});
const dropped = (plan) => plan.carry.droppedValues.map(({ field, value }) => [field, value]);

test('a merge across types writes no DOI onto the published record, and keeps the preprint\'s in the note', () => {
  const plan = buildMergePlan([conferencePaper(), arxivPreprint()]);
  assert.equal(plan.survivor.key, 'CONFPAPR');
  assert.equal(plan.updates.DOI, undefined);
  assert.deepEqual(dropped(plan).find(([field]) => field === 'DOI'), ['DOI', '10.48550/arXiv.1901.02860']);
});

// Across types only the title, DOI and abstract were compared, and a field blank on the kept record
// was skipped, so the preprint's link, date and Extra went to the Trash unnoted.
test('a merge across types keeps the preprint\'s link, date and Extra in the note', () => {
  const kept = dropped(buildMergePlan([conferencePaper(), arxivPreprint()]));
  assert.ok(kept.some(([field, value]) => field === 'url' && value === 'http://arxiv.org/abs/1901.02860'), JSON.stringify(kept));
  assert.ok(kept.some(([field, value]) => field === 'date' && value === '2019-01-09'), JSON.stringify(kept));
  assert.ok(kept.some(([field, value]) => field === 'extra' && value === 'arXiv:1901.02860 [cs]'), JSON.stringify(kept));
});

test('CONTROL: between records of one type a blank DOI is still filled, and nothing is noted for it', () => {
  const kept = { ...PAPER, key: 'KEPTREC1', itemType: 'journalArticle', DOI: '', dateAdded: '2025-01-01 00:00:00' };
  const other = { ...PAPER, key: 'TRSHREC1', itemType: 'journalArticle', DOI: '10.1/x', dateAdded: '2024-01-01 00:00:00' };
  const plan = buildMergePlan([kept, other]);
  assert.equal(plan.updates.DOI, '10.1/x');
  assert.deepEqual(dropped(plan).filter(([field]) => field === 'DOI'), []);
});

test('a DOI that differs only in case is the same DOI, and is not noted', () => {
  const kept = { ...PAPER, key: 'KEPTREC1', itemType: 'preprint', DOI: '10.48550/arXiv.1901.02860', dateAdded: '2025-01-01 00:00:00' };
  const other = { ...PAPER, key: 'TRSHREC1', itemType: 'preprint', DOI: '10.48550/arxiv.1901.02860', dateAdded: '2024-01-01 00:00:00' };
  assert.deepEqual(dropped(buildMergePlan([kept, other])).filter(([field]) => field === 'DOI'), []);
});

// ------------------------------------------------------------------ which record a Merges offer keeps

const { crossTypeMergeRisk, MERGES_LABEL, mergeCorrectionChanges } = require('../plugin/core/duplicates');

// The version of record, whatever the user's preference: the preference orders the published
// records among themselves. Told by the declared type, not by a preprint marker, which a journal
// record often carries in Extra.
test('a Merges offer keeps the published record, whatever the kept-record preference', () => {
  const plan = buildMergePlan([arxivPreprint({ dateAdded: '2026-01-01 00:00:00' }), conferencePaper({ dateAdded: '2020-01-01 00:00:00', isPreprint: true })], { keptRecord: 'latestAdded', versionOfRecordFirst: true });
  assert.equal(plan.survivor.key, 'CONFPAPR');
  assert.equal(plan.keptBecause, 'The kept record is the published version; the other is its preprint.');
});

// Two records typed alike can still be a preprint beside its published version: the classifier
// reads that off their DOIs (a Nature Communications DOI on a record typed preprint beside an arXiv
// one). The declared type ties there, and the record holding the published DOI is the one kept.
test('a Merges offer over two records typed preprint keeps the one holding the published DOI', () => {
  const nature = arxivPreprint({ key: 'NATURE01', DOI: '10.1038/s41467-025-60872-5', isPreprint: false, url: '', extra: '', dateAdded: '2020-01-01 00:00:00' });
  const plan = buildMergePlan([arxivPreprint({ dateAdded: '2026-01-01 00:00:00' }), nature], { keptRecord: 'latestAdded', versionOfRecordFirst: true });
  assert.equal(plan.survivor.key, 'NATURE01');
  assert.equal(plan.keptBecause, "The kept record holds the published DOI; the other holds its preprint's.");
});

test('CONTROL: without the Merges order the preference decides', () => {
  const plan = buildMergePlan([arxivPreprint({ dateAdded: '2026-01-01 00:00:00' }), conferencePaper({ dateAdded: '2020-01-01 00:00:00', isPreprint: true })], { keptRecord: 'latestAdded' });
  assert.equal(plan.survivor.key, 'PREPRINT');
});

// ------------------------------------------------------------------ when a Merges offer is safe

const PUB_DOI = '10.1016/j.jcp.2024.112795';
const PRE_DOI = '10.48550/arxiv.2306.17396';
const TITLE = 'Physics-informed invertible neural network for the Koopman operator learning';
const AUTHORS = [{ creatorType: 'author', firstName: 'Yuhuang', lastName: 'Meng' }, { creatorType: 'author', firstName: 'Jianguo', lastName: 'Huang' }];
const published = crossrefWorkToRecord({
  DOI: PUB_DOI, type: 'journal-article', title: [TITLE], 'container-title': ['Journal of Computational Physics'],
  author: [{ given: 'Yuhuang', family: 'Meng' }, { given: 'Jianguo', family: 'Huang' }], issued: { 'date-parts': [[2024, 3, 1]] }, volume: '503'
});
const preprintRecord = dataciteToRecord({
  id: PRE_DOI,
  attributes: {
    doi: PRE_DOI, types: { resourceTypeGeneral: 'Text', resourceType: 'Article' }, titles: [{ title: TITLE }], publicationYear: 2023,
    creators: [{ nameType: 'Personal', givenName: 'Yuhuang', familyName: 'Meng' }, { nameType: 'Personal', givenName: 'Jianguo', familyName: 'Huang' }],
    relatedIdentifiers: [{ relationType: 'IsVersionOf', relatedIdentifierType: 'DOI', relatedIdentifier: PUB_DOI }]
  }
});
const registryOf = (records = [published, preprintRecord], unchecked = []) => ({ records: new Map(records.map((r) => [r.DOI, r])), unchecked: new Set(unchecked) });
const ENTRY = { libraryID: 1, title: TITLE, url: '', abstractNote: '', extra: '', issue: '', pages: '', citationKey: '', tags: [], collections: [], creators: AUTHORS, citedFields: {} };
const pubEntry = (fields = {}) => ({ ...ENTRY, key: 'PUBLISHD', itemType: 'journalArticle', DOI: PUB_DOI, date: '2024', publicationTitle: 'Journal of Computational Physics', volume: '503', dateAdded: '2025-01-01 00:00:00', ...fields });
const preEntry = (fields = {}) => ({ ...ENTRY, key: 'PREPRINT', itemType: 'preprint', isPreprint: true, DOI: '10.48550/arXiv.2306.17396', date: '2023', publicationTitle: '', volume: '', dateAdded: '2024-01-01 00:00:00', ...fields });
const riskOf = (entries, registry = registryOf(), extra = {}) => crossTypeMergeRisk(entries, buildMergePlan(entries, { registry, versionOfRecordFirst: true }), registry, extra);

// A record is corrected only from its own version's registration. A published record holding no DOI
// of its own, only an arXiv id in Extra, resolves to the preprint's DataCite record: its date is the
// posting year and it has no venue, so taking it would write the preprint's metadata onto the version
// of record. Seen in a real Zotero on the guide's ten-record library, where the kept conference
// paper's author list was replaced from the arXiv registration.
const ONE_AUTHOR = [AUTHORS[0]];
const correctionKinds = (plan) => mergeCorrectionChanges(plan).map((change) => change.kind);

test('a published record holding only an arXiv id takes no correction from the preprint\'s registration', () => {
  const kept = pubEntry({ itemType: 'conferencePaper', DOI: '', arxivId: '2306.17396', date: '', publicationTitle: '', volume: '', creators: ONE_AUTHOR });
  const plan = buildMergePlan([kept, preEntry()], { registry: registryOf(), versionOfRecordFirst: true });
  assert.equal(plan.survivor.key, 'PUBLISHD');
  assert.equal(plan.corrections, null);
  assert.deepEqual(correctionKinds(plan), []);
});

// And the preview says why nothing was corrected, rather than that the record matched: "nothing to
// correct" read as agreement with a registration of the other version.
test('the preview says the registration was another version\'s, not that nothing needed correcting', () => {
  const { describeVerification } = require('../plugin/core/registry');
  const kept = pubEntry({ itemType: 'conferencePaper', DOI: '', arxivId: '2306.17396', date: '', publicationTitle: '', volume: '', creators: ONE_AUTHOR });
  const plan = buildMergePlan([kept, preEntry()], { registry: registryOf(), versionOfRecordFirst: true });
  assert.equal(describeVerification(plan.verification, plan.corrections), 'The registered record at DataCite for its identifier is another version\'s, so nothing is corrected from it.');
});

test('CONTROL: the same record holding its own published DOI is corrected from its registrar', () => {
  const kept = pubEntry({ creators: ONE_AUTHOR });
  const plan = buildMergePlan([kept, preEntry()], { registry: registryOf(), versionOfRecordFirst: true });
  assert.equal(plan.corrections?.creators?.length, 2, JSON.stringify(plan.corrections));
  assert.ok(correctionKinds(plan).includes('setCreators'), JSON.stringify(correctionKinds(plan)));
});

// The other direction: a record typed preprint that holds a journal's DOI is not given the journal's
// venue, volume or authors, whatever the merge.
test('a record typed preprint takes no correction from a published registration', () => {
  const group = [preEntry({ DOI: PUB_DOI, date: '', creators: ONE_AUTHOR }), preEntry({ key: 'PREPRNT2', DOI: PUB_DOI, date: '', creators: ONE_AUTHOR })];
  const plan = buildMergePlan(group, { registry: registryOf() });
  assert.equal(plan.corrections, null);
});

test('a preprint and its published version a registrar links are a safe Merges offer', () => {
  assert.deepEqual(riskOf([pubEntry(), preEntry()]), { risk: 'safe', reason: 'Safe: DataCite states that the preprint is a version of the published record, and each record is its own DOI\'s paper.' });
});

for (const [what, entries, registry, extra, reason] of [
  ['a record carries an impossible identifier', () => [pubEntry({ carriesImpossibleIdentifier: true }), preEntry()], null, {}, /identifier shared by more records/],
  ['the offer also merges two copies of a PDF', () => [pubEntry(), preEntry()], null, { pdfChange: { kind: 'mergeAttachmentMetadata' } }, /two copies of a PDF/],
  ['a record holds no DOI', () => [pubEntry(), preEntry({ DOI: '' })], null, {}, /not every record holds a DOI/],
  ['the registrar could not be reached', () => [pubEntry(), preEntry()], () => registryOf([published], [PRE_DOI]), {}, /registrar could not be reached/],
  ['the registrar holds no record of a DOI', () => [pubEntry(), preEntry()], () => registryOf([published]), {}, /holds no record of one of the DOIs/],
  ['no registrar states the link', () => [pubEntry(), preEntry()], () => registryOf([published, { ...preprintRecord, versionLinks: [] }]), {}, /no registrar states that the preprint is a version of the published record/],
  ['a record\'s type disagrees with its DOI', () => [pubEntry({ itemType: 'preprint' }), preEntry()], null, {}, /a record's type disagrees with its DOI/],
  // Two published copies of one paper under different types: which to keep is the user's choice
  // (measured 2026-12-01: a conference paper and a journal article holding one PNAS DOI, where the
  // order kept the conference paper).
  ['the published records are of different item types', () => [pubEntry(), pubEntry({ key: 'CONFPAPR', itemType: 'conferencePaper' }), preEntry()], null, {}, /published records are of different item types/],
  ['a record is not its DOI\'s paper by its own title', () => [pubEntry(), preEntry({ title: 'Koopman (paper)', creators: [] })], null, {}, /not shown to be its DOI's paper/],
  ['a record\'s authors disagree with its registrar', () => [pubEntry(), preEntry({ creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }] })], null, {}, /authors disagree with its registrar's/],
  ['a record\'s year is more than one from its registrar\'s', () => [pubEntry(), preEntry({ date: '2020' })], null, {}, /year differs from its registrar's by more than one/],
  ['the published record does not match its registrar field by field', () => [pubEntry({ volume: '999' }), preEntry()], null, {}, /published record does not match its registrar's record field by field/],
  ['the merge would drop a citation key', () => [pubEntry({ citationKey: 'meng2024' }), preEntry({ citationKey: 'meng2023' })], null, {}, /would drop a citation key/],
  ['the records hold three DOIs', () => [pubEntry(), preEntry(), preEntry({ key: 'PREPRNT2', DOI: '10.48550/arxiv.9999.99999' })], null, {}, /do not hold exactly two DOIs/],
  ['the registrar names both DOIs published', () => [pubEntry(), preEntry()], () => registryOf([published, { ...preprintRecord, kind: 'published' }]), {}, /does not name one DOI a preprint and the other published/],
  ['a record\'s authors could not be read', () => [pubEntry(), preEntry({ creatorsRead: false })], null, {}, /authors could not be read/],
  ['the registrars\' author lists disagree', () => [pubEntry(), preEntry({ creators: [] })], () => registryOf([published, { ...preprintRecord, creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }] }]), {}, /registrars' author lists disagree/]
]) {
  test(`a Merges offer is left for review when ${what}`, () => {
    const result = riskOf(entries(), registry ? registry() : undefined, extra);
    assert.equal(result.risk, 'review');
    assert.match(result.reason, reason);
  });
}

test('without a registrar a Merges offer is left for review and says nothing about one', () => {
  assert.deepEqual(crossTypeMergeRisk([pubEntry(), preEntry()], buildMergePlan([pubEntry(), preEntry()], { versionOfRecordFirst: true }), null), { risk: 'review', reason: '' });
});

test('a Merges offer has one label', () => {
  assert.equal(MERGES_LABEL, 'Merge the preprint into its published version');
});

// ------------------------------------------------------------------ the scan, and Reconcile Duplicates

const { createHealthScan } = require('../plugin/core/health');

const SNAPSHOT = {
  libraryID: 1, deleted: false, url: '', abstractNote: '', citationKey: '', tags: [], collections: [], attachments: [], title: TITLE, creators: AUTHORS
};
const pubSnapshot = { ...SNAPSHOT, key: 'PUBLISHD', id: 1, itemType: 'journalArticle', DOI: PUB_DOI, date: '2024', publicationTitle: 'Journal of Computational Physics', venueField: 'publicationTitle', volume: '503', extra: 'arXiv: 2306.17396', arxivId: '2306.17396', dateAdded: '2025-01-01 00:00:00' };
const preSnapshot = { ...SNAPSHOT, key: 'PREPRINT', id: 2, itemType: 'preprint', DOI: '10.48550/arXiv.2306.17396', date: '2023', publicationTitle: '', venueField: '', extra: '', arxivId: '2306.17396', dateAdded: '2024-01-01 00:00:00' };
const resolve = async () => registryOf();

async function scanOf(items, options = { resolveRegistryRecords: resolve }) {
  const plan = await createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options });
  const merges = plan.actions.filter((action) => action.category === 'merges');
  return { plan, merges, issue: plan.issues.find((issue) => issue.actionIDs.includes(merges[0]?.id)) };
}

test('the scan offers a preprint and its linked published version as a safe Merges offer, not a report', async () => {
  const { plan, merges, issue } = await scanOf([pubSnapshot, preSnapshot]);
  assert.equal(merges.length, 1);
  assert.equal(merges[0].label, MERGES_LABEL);
  assert.equal(merges[0].risk, 'safe');
  const merge = merges[0].changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.equal(merge.survivor.key, 'PUBLISHD');
  assert.equal(merge.updates.DOI, undefined);
  assert.match(issue.detail, /Safe: DataCite states that the preprint is a version of the published record/);
  assert.equal(plan.actions.filter((action) => action.category === 'duplicates').length, 0, 'the group is no longer only reported');
});

test('without a registrar the scan offers the Merges offer for review', async () => {
  const { merges } = await scanOf([pubSnapshot, preSnapshot], {});
  assert.equal(merges.length, 1);
  assert.equal(merges[0].risk, 'review');
});

// Which offer a group is decides both commands: the library scan and Reconcile Duplicates ask the
// same function, so they cannot answer opposite ways about one group.
test('a group is a Duplicates offer, a Merges offer or none, by its class alone', () => {
  const { mergeOfferKindOf, MERGE_OFFER_KINDS } = require('../plugin/core/duplicate-classes');
  assert.equal(mergeOfferKindOf({ kind: 'sameType', mergeable: true }), MERGE_OFFER_KINDS.duplicates);
  assert.equal(mergeOfferKindOf({ kind: 'preprintAndPublished', mergeable: false }), MERGE_OFFER_KINDS.merges);
  assert.equal(mergeOfferKindOf({ kind: 'distinctArtifact', mergeable: false }), null);
  assert.equal(mergeOfferKindOf({ kind: 'oversizedUnion', mergeable: false }), null);
});

const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
// A snapshot as Reconcile Duplicates reads a live item: through getField and getCreators.
const liveItem = (snapshot) => ({
  ...snapshot, isRegularItem: () => true, isTopLevelItem: () => true, getTags: () => [], getCollections: () => [],
  getField: (name) => snapshot[name] || '',
  getCreators: () => (snapshot.creators || AUTHORS).map(({ firstName, lastName }) => ({ firstName, lastName, fieldMode: 0, creatorTypeID: 8 }))
});

test('Reconcile Duplicates offers a linked preprint pair as a Merges offer, not a type correction', async () => {
  const plan = await createDuplicateRepairPlan([liveItem(pubSnapshot), liveItem(preSnapshot)], {
    scope: { kind: 'selection', libraryID: 1 }, resolveRegistryRecords: resolve, confirmedPublishedDois: new Set([PUB_DOI])
  });
  const merges = plan.actions.filter((action) => action.category === 'merges');
  assert.equal(merges.length, 1, JSON.stringify(plan.actions.map((action) => action.label)));
  assert.equal(merges[0].risk, 'safe');
  assert.equal(plan.actions.filter((action) => action.label === 'Correct the item type').length, 0);
});

test('the preview names the category Merges', () => {
  const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
  const action = { id: 'm-1', category: 'merges', risk: 'review', label: MERGES_LABEL, itemRefs: [{ key: 'A', libraryID: 1 }], changes: [{ kind: 'mergeDuplicateItems', survivor: { key: 'A', libraryID: 1 }, mergeFrom: [], updates: {} }] };
  const model = createRepairPlanDialogModel({ actions: [action], issues: [], summary: {} });
  assert.equal(model.sections.find((section) => section.id === 'apply').rules[0].categoryLabel, 'Merges');
});

// ------------------------------------------------------------------ a pair inside another offer

// A preprint pair that shares a record with another merge offer is joined to it: two offers over one
// record cannot both apply, so the scan offers their connected component once, as Reconcile
// Duplicates does (core/health.js joinOverlappingOffers). The journal record J1 is in a duplicate
// pair with its copy J2 (one DOI) and beside its preprint P (one title and abstract). Before the join
// the scan reported the preprint pair and offered only J1+J2.
const OVERLAP_ABSTRACT = 'We study the Koopman operator with a physics-informed invertible neural network and show that it learns the dynamics of nonlinear systems from data.';
const overlapRecord = (key, fields) => ({
  key, id: key, libraryID: 1, deleted: false, url: '', extra: '', date: '2024', year: '2024',
  creators: [{ creatorType: 'author', firstName: 'Yuhuang', lastName: 'Meng' }], tags: [], collections: [], attachments: [], ...fields
});
const OVERLAPPING = () => [
  overlapRecord('J1', { itemType: 'journalArticle', title: TITLE, DOI: PUB_DOI, publicationTitle: 'Journal of Computational Physics', abstractNote: OVERLAP_ABSTRACT }),
  overlapRecord('J2', { itemType: 'journalArticle', title: 'Koopman operator learning (accepted manuscript)', DOI: PUB_DOI, publicationTitle: 'Journal of Computational Physics' }),
  overlapRecord('P1', { itemType: 'preprint', title: TITLE, DOI: '10.48550/arXiv.2306.17396', date: '2023', year: '2023', abstractNote: OVERLAP_ABSTRACT })
];
const { findDuplicateCandidateGroups } = require('../plugin/core/health');

test('CONTROL: the overlap fixture forms a duplicate pair and a preprint pair sharing a record', () => {
  const shapes = findDuplicateCandidateGroups(OVERLAPPING()).map((group) => group.map((item) => item.key).sort().join(',')).sort();
  assert.deepEqual(shapes, ['J1,J2', 'J1,P1']);
});

test('the scan offers a preprint pair and the duplicate beside it as one Merges offer', async () => {
  const plan = await createHealthScan({ items: OVERLAPPING(), scope: { kind: 'collection', libraryID: 1 } });
  const merges = plan.actions.filter((a) => a.category === 'merges');
  assert.equal(merges.length, 1, JSON.stringify(plan.actions.map((a) => a.label)));
  const merge = merges[0].changes.find((c) => c.kind === 'mergeDuplicateItems');
  assert.equal(merge.survivor.key.startsWith('J'), true, merge.survivor.key);
  assert.deepEqual([merge.survivor, ...merge.mergeFrom].map((ref) => ref.key).sort(), ['J1', 'J2', 'P1']);
  assert.equal(plan.actions.some((a) => a.category === 'duplicates' && a.changes.some((c) => c.kind === 'mergeDuplicateItems')), false, 'J1+J2 is inside the Merges offer');
  assert.equal(plan.issues.some((i) => /another offer/.test(i.detail)), false);
});

// Reconcile Duplicates groups by connected component (groupDuplicates), so its groups never share a
// record: the records the scan holds in two overlapping groups are one group here, offered whole.
test('Reconcile Duplicates offers the same records as one Merges offer, keeping the published record', async () => {
  const plan = await createDuplicateRepairPlan(OVERLAPPING().map(liveItem), { scope: { kind: 'selection', libraryID: 1 } });
  const merges = plan.actions.filter((a) => a.category === 'merges');
  assert.equal(merges.length, 1, JSON.stringify(plan.actions.map((a) => a.label)));
  const merge = merges[0].changes.find((c) => c.kind === 'mergeDuplicateItems');
  assert.equal(merge.survivor.key.startsWith('J'), true, merge.survivor.key);
  assert.deepEqual([merge.survivor, ...merge.mergeFrom].map((ref) => ref.key).sort(), ['J1', 'J2', 'P1']);
  assert.equal(plan.issues.some((i) => /another offer/.test(i.detail)), false);
});

// ------------------------------------------------------------------ the preprint's stage in the note

// A Merges merge keeps what the trashed preprint holds in the merge's one note, grouped under
// "Preprint version" rather than listed among the other values, so the note reads as the paper's
// earlier stage (decided 2026-12-01: a section of the existing note, not a second note).
const { mergeNoteHtml, describeMergeCarry, PREPRINT_STAGE_HEADING } = require('../plugin/core/duplicates');

test('a Merges merge tags what it keeps from the preprint with its stage', () => {
  const plan = buildMergePlan([conferencePaper(), arxivPreprint()], { versionOfRecordFirst: true });
  const values = plan.carry.droppedValues;
  assert.ok(values.length > 0);
  assert.ok(values.every((value) => value.from.key !== 'PREPRINT' || value.stage === 'preprint'), JSON.stringify(values));
  assert.ok(values.some((value) => value.stage === 'preprint'));
});

test('CONTROL: a merge of records of one type tags no stage', () => {
  const plan = buildMergePlan([pubEntry({ url: 'https://example.org/kept' }), pubEntry({ key: 'PUBLISH2', url: 'https://example.org/other' })]);
  assert.ok(plan.carry.droppedValues.length > 0, 'the fixture must drop something, or this proves nothing');
  assert.equal(plan.carry.droppedValues.some((value) => value.stage), false);
});

test('the note groups the preprint\'s values under its own heading, after the others', () => {
  const host = { label: (entry) => entry.field, escape: (text) => text };
  const html = mergeNoteHtml([
    { field: 'url', value: 'https://example.org/copy', from: { key: 'COPY', libraryID: 1 } },
    { field: 'DOI', value: '10.48550/arXiv.1901.02860', from: { key: 'PREPRINT', libraryID: 1 }, stage: 'preprint' }
  ], host);
  const [main, section] = html.split(`<h3>${PREPRINT_STAGE_HEADING}</h3>`);
  assert.ok(section, html);
  assert.ok(main.includes('https://example.org/copy') && !main.includes('10.48550'), html);
  assert.ok(section.includes('10.48550/arXiv.1901.02860'), html);
});

test('CONTROL: a note with no preprint values has no preprint heading', () => {
  const html = mergeNoteHtml([{ field: 'url', value: 'https://example.org/copy', from: { key: 'COPY', libraryID: 1 } }], { label: (entry) => entry.field, escape: (text) => text });
  assert.equal(html.includes(PREPRINT_STAGE_HEADING), false);
});

test('the preview says the preprint\'s values go under its heading', () => {
  const plan = buildMergePlan([conferencePaper(), arxivPreprint()], { versionOfRecordFirst: true });
  const said = describeMergeCarry(plan.carry).join('; ');
  assert.match(said, new RegExp(`under "${PREPRINT_STAGE_HEADING}"`), said);
});

// ------------------------------------------------------------------ Zotero's arXiv line on the kept record

// The kept published record gains Zotero's own `arXiv:` line, as Zotero's arXiv translator writes it
// on a journal article (decided 2026-12-01: follow Zotero's convention). The preprint's own line is
// copied as it stands, so the note, which compares against the kept record as merged, no longer
// keeps it; with no line, it is built from the preprint's arXiv id. Never a second line.
const arxivLineOf = (plan) => `${plan.updates.extra || ''}`.split('\n').find((line) => /^arxiv:/i.test(line)) || '';

test('a Merges merge copies the preprint\'s arXiv line into the kept record\'s Extra', () => {
  const plan = buildMergePlan([conferencePaper(), arxivPreprint()], { versionOfRecordFirst: true });
  assert.equal(plan.updates.extra, 'arXiv:1901.02860 [cs]');
  assert.equal(plan.carry.droppedValues.some((value) => value.field === 'extra'), false, 'the line is held now, so not kept in the note');
});

test('it appends to the kept record\'s own Extra', () => {
  const plan = buildMergePlan([conferencePaper({ extra: 'Citation Key: dai2019' }), arxivPreprint()], { versionOfRecordFirst: true });
  assert.equal(plan.updates.extra, 'Citation Key: dai2019\narXiv:1901.02860 [cs]');
});

test('with no line on the preprint, it is built from the preprint\'s arXiv id or arXiv DOI', () => {
  const fromId = buildMergePlan([conferencePaper(), arxivPreprint({ extra: '', arxivId: '1901.02860' })], { versionOfRecordFirst: true });
  assert.equal(arxivLineOf(fromId), 'arXiv:1901.02860');
  const fromDoi = buildMergePlan([conferencePaper(), arxivPreprint({ extra: '', url: '', arxivId: '' })], { versionOfRecordFirst: true });
  assert.equal(arxivLineOf(fromDoi), 'arXiv:1901.02860');
});

test('CONTROL: no line is added when the kept record already has one, or the preprint is not on arXiv', () => {
  const held = buildMergePlan([conferencePaper({ extra: 'arXiv:1901.02860v2 [cs.CL]' }), arxivPreprint()], { versionOfRecordFirst: true });
  assert.equal(held.updates.extra, undefined);
  const biorxiv = buildMergePlan([conferencePaper(), arxivPreprint({ DOI: '10.1101/2023.11.09.566187', url: '', extra: '', arxivId: '' })], { versionOfRecordFirst: true });
  assert.equal(biorxiv.updates.extra, undefined);
});

test('CONTROL: a merge of records of one type writes no arXiv line', () => {
  // The copy is dated earlier, so the record kept is PUBLISHD, whose blank Extra the copy fills.
  const plan = buildMergePlan([pubEntry({ url: 'https://example.org/kept' }), pubEntry({ key: 'PUBLISH2', extra: 'arXiv:2306.17396', dateAdded: '2024-06-01 00:00:00' })]);
  assert.equal(plan.survivor.key, 'PUBLISHD');
  assert.equal(plan.updates.extra, 'arXiv:2306.17396', 'one type fills a blank Extra from the copy as it always did');
  const cross = buildMergePlan([pubEntry(), preEntry({ extra: '' })]);
  assert.equal(cross.updates.extra, undefined, 'without the Merges order nothing is written');
});

// ------------------------------------------------------------------ the preprint's PDF keeps its stage

// When a Merges merge moves the preprint's PDF onto a published record that has its own, the two
// would read alike -- Zotero titles a record's only PDF "PDF" (item.js:4427-4462, 10.0.6). A moved
// PDF whose title is generic takes Zotero's own "Submitted Version" (decided 2026-12-01). The host
// supplies its strings, localised; core has no Zotero. Only the library scan sees attachments.
const STAGE_TITLES = { generic: ['PDF', 'Full Text', 'Full Text PDF'], submitted: 'Submitted Version' };
const pdfOf = (key, title, text) => ({ key, id: key, libraryID: 1, itemType: 'attachment', contentType: 'application/pdf', fileExists: true, size: 1000, text, fields: { title } });
const PUB_TEXT = 'The published article body, with its final figures and the referees\' requested analyses, set in the journal\'s house style for print.';
const PRE_TEXT = 'The preprint body as first posted, before review, with the earlier figures and the analysis the referees later asked the authors to extend.';
const withPdfs = (pubTitle, preTitle) => [
  { ...pubSnapshot, attachments: pubTitle === null ? [] : [pdfOf('PUBPDF01', pubTitle, PUB_TEXT)] },
  { ...preSnapshot, attachments: [pdfOf('PREPDF01', preTitle, PRE_TEXT)] }
];
const retitleOf = async (items, titles = STAGE_TITLES) => {
  const { merges } = await scanOf(items, { resolveRegistryRecords: resolve, attachmentStageTitles: titles });
  assert.equal(merges.length, 1, 'the fixture must form the Merges offer');
  return merges[0].changes.find((change) => change.kind === 'mergeDuplicateItems').plan.carry.retitle || [];
};

test('a generic-titled preprint PDF moved beside the published one is titled "Submitted Version"', async () => {
  assert.deepEqual(await retitleOf(withPdfs('PDF', 'PDF')), [{ key: 'PREPDF01', libraryID: 1, title: 'Submitted Version' }]);
  assert.deepEqual(await retitleOf(withPdfs('PDF', 'Full Text PDF')), [{ key: 'PREPDF01', libraryID: 1, title: 'Submitted Version' }]);
});

test('the preview says the preprint\'s PDF is retitled', async () => {
  const { merges } = await scanOf(withPdfs('PDF', 'PDF'), { resolveRegistryRecords: resolve, attachmentStageTitles: STAGE_TITLES });
  const merge = merges[0].changes.find((change) => change.kind === 'mergeDuplicateItems');
  assert.match(describeMergeCarry(merge.plan.carry).join('; '), /title the preprint's PDF "Submitted Version"/);
});

test('CONTROL: no retitle for a telling title, a kept record with no PDF, or without the host\'s strings', async () => {
  assert.deepEqual(await retitleOf(withPdfs('PDF', 'Preprint PDF')), [], 'the arXiv translator\'s own title already tells it apart');
  assert.deepEqual(await retitleOf(withPdfs(null, 'PDF')), [], 'alone on the kept record, a PDF is not confused with another');
  assert.deepEqual(await retitleOf(withPdfs('PDF', 'PDF'), null), [], 'no strings, no guess');
});

// ------------------------------------------------------------------ over every scan fixture

// No record is in two merge offers, and no report claims one is (tests/helpers/merge-offers.js).
const { assertOffersDisjoint } = require('./helpers/merge-offers');

// The check is an instrument, so it is shown to fail before its passes are believed.
test('CONTROL: the disjoint-offers check fails on two offers over one record, and on a report claiming one', () => {
  const offerOf = (id, keys) => ({ id, itemRefs: keys.map((key) => ({ key, libraryID: 1 })), changes: [{ kind: 'mergeDuplicateItems' }] });
  assert.throws(() => assertOffersDisjoint({ actions: [offerOf('a', ['A', 'B']), offerOf('b', ['B', 'C'])], issues: [] }), /B is in a and b/);
  assert.throws(() => assertOffersDisjoint({ actions: [], issues: [{ id: 'i', detail: 'a record in it is also in another offer' }] }), /another offer/);
  assert.equal(assertOffersDisjoint({ actions: [offerOf('a', ['A', 'B'])], issues: [] }), 2);
});

const SCANS = [
  ['a linked preprint pair', () => [pubSnapshot, preSnapshot], { resolveRegistryRecords: resolve }],
  ['a linked preprint pair, no registrar', () => [pubSnapshot, preSnapshot], {}],
  ['a preprint pair beside a duplicate', OVERLAPPING, {}],
  ['a preprint pair with a PDF each', () => withPdfs('PDF', 'PDF'), { resolveRegistryRecords: resolve, attachmentStageTitles: STAGE_TITLES }],
  ['a preprint pair, the kept record with no PDF', () => withPdfs(null, 'PDF'), { resolveRegistryRecords: resolve, attachmentStageTitles: STAGE_TITLES }]
];

for (const [name, fixture, options] of SCANS) {
  test(`${name}: the scan puts no record in two merge offers, and no report claims another offer`, async () => {
    const { plan } = await scanOf(fixture(), options);
    assert.ok(assertOffersDisjoint(plan) > 0, 'CONTROL: the scan made an offer to check');
  });
}

for (const [name, fixture] of [['a linked preprint pair', () => [pubSnapshot, preSnapshot]], ['a preprint pair beside a duplicate', OVERLAPPING]]) {
  test(`${name}: Reconcile Duplicates puts no record in two merge offers either`, async () => {
    const plan = await createDuplicateRepairPlan(fixture().map(liveItem), { scope: { kind: 'selection', libraryID: 1 } });
    assert.ok(assertOffersDisjoint(plan) > 0, 'CONTROL: the command made an offer to check');
  });
}
