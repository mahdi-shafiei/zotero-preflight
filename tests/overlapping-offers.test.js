const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, findDuplicateCandidateGroups, joinOverlappingOffers } = require('../plugin/core/health');
const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { EVIDENCE_TIERS, DUPLICATE_CLASS_WORDING, MERGE_OFFER_KINDS, mergeOfferKindOf } = require('../plugin/core/duplicate-classes');

// The scan scores each bucket (a shared title, a shared DOI) on its own, so a record that sits in two
// buckets lands in two groups. Two merge offers over one record cannot both apply: measured on a
// library copy, accepting both trashed the record in the first and failed the second with
// "duplicate is already deleted", leaving the third record unmerged though it was ticked.
//
// The offers that share a record are joined into their connected component, as the scan already
// groups inside a bucket (core/duplicates.js groupDuplicates), as Reconcile Duplicates groups a
// selection, and as Zotero itself groups duplicates (one DisjointSetForest over its ISBN, DOI and
// title passes, xpcom/duplicates.js, 10.0.6). The component is then judged like any group.

// Three preprint records of one paper, the shape that failed: two share the title, two share the
// DOI (one of them with a version suffix), and the third pair shares neither.
const TITLE = 'BioToken and BioFM - Biologically-Informed Tokenization Enables Accurate and Efficient Genomic Foundation Models';
const DOI = '10.1101/2025.03.27.645711';
const AUTHORS = [
  { creatorType: 'author', firstName: 'Ana', lastName: 'Medina' },
  { creatorType: 'author', firstName: 'Bo', lastName: 'Lindqvist' }
];
const record = (key, fields) => ({
  key, id: key, libraryID: 1, deleted: false, itemType: 'preprint', url: '', extra: '', date: '', year: '', DOI: '',
  abstractNote: '', publicationTitle: '', creators: [], tags: [], collections: [], attachments: [], ...fields
});
const THREE_VERSIONS = () => [
  record('CRJFAKE2', { title: TITLE, DOI, url: `https://doi.org/${DOI}`, date: '2025', year: '2025', creators: AUTHORS,
    abstractNote: 'Genomic variation underlies human phenotypic diversity and disease risk, and tokenization shapes what a model can learn from it.', dateAdded: '2025-04-01 12:00:00' }),
  record('N2VFAKE2', { title: TITLE.replace(' - ', '-'), url: `https://www.biorxiv.org/content/${DOI}.abstract`, date: '2025', year: '2025', creators: AUTHORS, dateAdded: '2025-09-01 12:00:00' }),
  record('G5IFAKE2', { title: 'BioFM (paper)', DOI: `${DOI}v2`, url: `https://www.biorxiv.org/content/${DOI}v2`, dateAdded: '2026-08-01 12:00:00' })
];

const shapes = (groups) => groups.map((group) => group.map((item) => item.key).sort().join(',')).sort();
const offers = (plan) => plan.actions.filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));
const offeredKeys = (action) => action.itemRefs.map((ref) => ref.key).sort();

test('CONTROL: the three versions form two groups that share one record', () => {
  assert.deepEqual(shapes(findDuplicateCandidateGroups(THREE_VERSIONS())), ['CRJFAKE2,G5IFAKE2', 'CRJFAKE2,N2VFAKE2']);
});

test('two offers sharing a record become one offer over all three records', async () => {
  const plan = await createHealthScan({ items: THREE_VERSIONS(), scope: { kind: 'collection', libraryID: 1 } });
  const merges = offers(plan);
  assert.equal(merges.length, 1, JSON.stringify(merges.map(offeredKeys)));
  assert.deepEqual(offeredKeys(merges[0]), ['CRJFAKE2', 'G5IFAKE2', 'N2VFAKE2']);
  assert.equal(merges[0].category, 'duplicates');
  assert.equal(merges[0].risk, 'review', 'no registrar was asked, so nothing can be safe');
});

test('the scan and Reconcile Duplicates offer the same records as one merge', async () => {
  const live = (item) => ({ ...item, getField: (field) => `${item[field] ?? ''}`, getCreators: () => item.creators, isRegularItem: () => true, isTopLevelItem: () => true });
  const reconcile = await createDuplicateRepairPlan(THREE_VERSIONS().map(live), { scope: { kind: 'selection', libraryID: 1 } });
  const scan = await createHealthScan({ items: THREE_VERSIONS(), scope: { kind: 'collection', libraryID: 1 } });
  assert.deepEqual(offers(scan).map(offeredKeys), offers(reconcile).map(offeredKeys));
});

// ------------------------------------------------------------------ the join itself

const ref = (key) => ({ key, libraryID: 1 });
const verdict = (kind, mergeable) => ({ kind, tier: EVIDENCE_TIERS.INFERRED, mergeable, members: [], typeChanges: [] });
const SAME = verdict('sameType', true);
const join = (groups, classifications, classify, alreadyOffered = new Set()) => joinOverlappingOffers(groups.map((keys) => keys.map(ref)), classifications, alreadyOffered, classify);
const keysOf = (group) => group.map((item) => item.key);

test('a chain of three groups joins into one, records in first-seen order', () => {
  const joined = join([['A', 'B'], ['B', 'C'], ['C', 'D']], [SAME, SAME, SAME], () => SAME);
  assert.equal(joined.groups.length, 4);
  assert.deepEqual(keysOf(joined.groups[3]), ['A', 'B', 'C', 'D']);
  assert.deepEqual([...joined.superseded].sort(), [0, 1, 2]);
  assert.equal(mergeOfferKindOf(joined.classifications[3]), MERGE_OFFER_KINDS.duplicates);
});

test('groups that share nothing, and a group already inside another offer, are left alone', () => {
  const joined = join([['A', 'B'], ['C', 'D'], ['A', 'B', 'E']], [SAME, SAME, SAME], () => SAME, new Set([0]));
  assert.equal(joined.groups.length, 3);
  assert.deepEqual([...joined.superseded], []);
});

test('a group the classifier refuses is not joined to an offer', () => {
  const joined = join([['A', 'B'], ['B', 'S']], [SAME, verdict('distinctArtifact', false)], () => assert.fail('nothing to judge'));
  assert.equal(joined.groups.length, 2);
  assert.deepEqual([...joined.superseded], []);
});

test('a preprint beside its published version is an offer and joins like one', () => {
  const joined = join([['J1', 'J2'], ['J1', 'P1']], [SAME, verdict('preprintAndPublished', false)], () => verdict('preprintAndPublished', false));
  assert.deepEqual(keysOf(joined.groups[2]), ['J1', 'J2', 'P1']);
  assert.equal(joined.classifications[2].kind, 'preprintAndPublished');
  assert.deepEqual([...joined.superseded].sort(), [0, 1]);
});

test('a union the classifier refuses replaces its groups and is not offered', () => {
  const joined = join([['A', 'B'], ['B', 'C']], [SAME, SAME], () => verdict('distinctArtifact', false));
  assert.equal(joined.classifications[2].kind, 'distinctArtifact');
  assert.deepEqual([...joined.superseded].sort(), [0, 1]);
  assert.equal(mergeOfferKindOf(joined.classifications[2]), null);
});

// The scan may already hold a group of exactly the union's records, which no offer joined because
// the classifier refused it. The union stands for that group too, or the same records are reported twice.
test('a group holding exactly the union\'s records is replaced by the union', () => {
  const refused = verdict('wrongType', false);
  const joined = join([['A', 'B'], ['B', 'C'], ['C', 'B', 'A'], ['A', 'B', 'D']], [SAME, SAME, refused, refused], () => refused);
  assert.deepEqual(keysOf(joined.groups[4]), ['A', 'B', 'C']);
  assert.deepEqual([...joined.superseded].sort(), [0, 1, 2]);
  assert.deepEqual([...joined.members.get(4)], [0, 1]);
});

// A library holds a handful of copies of one work (MAX_DUPLICATE_SET_SIZE). The classifier
// refuses a larger group only when ONE value holds it together; a union chained through different
// keys has none, so the cap is applied here.
test('a union of more than ten records is never offered', () => {
  const groups = Array.from({ length: 10 }, (_, i) => [`R${i}`, `R${i + 1}`]);
  const joined = join(groups, groups.map(() => SAME), () => SAME);
  const union = joined.classifications.at(-1);
  assert.equal(keysOf(joined.groups.at(-1)).length, 11);
  assert.equal(union.mergeable, false);
  assert.equal(union.kind, 'oversizedUnion');
  assert.equal(mergeOfferKindOf(union), null);
  assert.ok(Object.hasOwn(DUPLICATE_CLASS_WORDING, 'oversizedUnion'));
});

test('CONTROL: ten records chained together are still judged', () => {
  const groups = Array.from({ length: 9 }, (_, i) => [`R${i}`, `R${i + 1}`]);
  const joined = join(groups, groups.map(() => SAME), () => SAME);
  assert.equal(joined.classifications.at(-1).mergeable, true);
});

// ------------------------------------------------------------------ safe first (decided 2026-12-01)

// Joining can cost a safe merge: two copies the registrar confirms are a safe offer on their own,
// but beside a version with no DOI their union can only be reviewed. Measured over a 5,891-record
// collection, joining turned 11 safe offers into parts of review offers. So a safe part is offered
// as it is, and the rest is reported until that merge is applied and the library is scanned again;
// only a union with no safe part, or a safe union, is offered whole.
const { safePartsFirst } = require('../plugin/core/health');
const { SAFE_PART_FIRST_REASON, SAFE_PART_OFFERED_NOTE, JOINED_GROUP_NOTE } = require('../plugin/core/duplicate-classes');
const { snapshot, resolver } = require('./helpers/registry-records');

test('the report sentences a joined group can carry are defined', () => {
  for (const sentence of [SAFE_PART_FIRST_REASON, SAFE_PART_OFFERED_NOTE, JOINED_GROUP_NOTE]) {
    assert.equal(typeof sentence, 'string');
    assert.ok(sentence.length > 20, sentence);
  }
});

const offer = (id, risk, keys) => ({ action: { id, risk }, keys });

test('a safe union is offered whole', () => {
  const chosen = safePartsFirst(offer('u', 'safe', ['A', 'B', 'C']), [offer('p', 'safe', ['A', 'B'])]);
  assert.deepEqual(chosen.offers.map((o) => o.action.id), ['u']);
  assert.equal(chosen.report, null);
});

test('a union left for review gives way to its safe part, and is reported', () => {
  const chosen = safePartsFirst(offer('u', 'review', ['A', 'B', 'C']), [offer('p', 'safe', ['A', 'B']), offer('q', 'review', ['A', 'C'])]);
  assert.deepEqual(chosen.offers.map((o) => o.action.id), ['p']);
  assert.equal(chosen.report.action.id, 'u');
});

test('two safe parts that share a record: only the first is offered', () => {
  const chosen = safePartsFirst(offer('u', 'review', ['A', 'B', 'C']), [offer('p', 'safe', ['A', 'B']), offer('q', 'safe', ['B', 'C'])]);
  assert.deepEqual(chosen.offers.map((o) => o.action.id), ['p']);
});

test('CONTROL: a union with no safe part is offered whole, for review', () => {
  const chosen = safePartsFirst(offer('u', 'review', ['A', 'B', 'C']), [offer('p', 'review', ['A', 'B'])]);
  assert.deepEqual(chosen.offers.map((o) => o.action.id), ['u']);
  assert.equal(chosen.report, null);
});

// A union the classifier refuses -- here because one record's type contradicts its own DOI -- is not
// a reason to lose the safe part inside it: joining exists only so that no record is in two offers,
// and a safe part alone is in one. Measured over the collection, this was the one safe offer the
// first version of safe-first still lost (two copies of a conference paper beside its preprint).
test('a refused union still gives way to its safe part, and is reported', () => {
  const chosen = safePartsFirst(null, [offer('p', 'safe', ['A', 'B']), offer('q', 'review', ['B', 'C'])]);
  assert.deepEqual(chosen.offers.map((o) => o.action.id), ['p']);
  assert.equal(chosen.report, null, 'the refused union is reported by its own class, not by this');
});

test('CONTROL: a refused union with no safe part offers nothing', () => {
  const chosen = safePartsFirst(null, [offer('p', 'review', ['A', 'B'])]);
  assert.deepEqual(chosen.offers, []);
});

// The shape that crashed the scan on a real collection: a preprint, a conference copy holding the
// preprint's arXiv DOI, and a conference copy holding none. Its groups join into a union the
// classifier refuses as wrongType (a conference paper holds a preprint's DOI), and building the offers
// of that union's own groups found no merge entries for them: "buildMergePlan requires at least one item".
const SURF = 'SurfDesign: Effective Protein Design on Molecular Surfaces';
const SURF_DOI = '10.48550/arXiv.2606.07567';
const SURF_AUTHORS = ['Wu', 'Jin', 'Tang', 'Gerstein', 'Zeng', 'Choi', 'Leskovec', 'Xu'].map((lastName) => ({ creatorType: 'author', firstName: 'A.', lastName }));
const SURF_ABSTRACT = 'Protein function is largely determined by molecular surface geometry and physicochemical properties of the surface.';
const SURF_RECORDS = () => [
  record('PFMFAKE2', { title: SURF, DOI: SURF_DOI, url: 'https://arxiv.org/abs/2606.07567', arxivId: '2606.07567', date: '2026', year: '2026', creators: SURF_AUTHORS,
    abstractNote: 'SurfDesign represents molecular surfaces as geometric manifolds and combines surface and sequence generation.' }),
  record('R7EFAKE2', { itemType: 'conferencePaper', venueField: 'proceedingsTitle', title: SURF, DOI: SURF_DOI, url: 'https://openreview.net/forum?id=Ca2SP32QEo', date: '2026', year: '2026', creators: SURF_AUTHORS, abstractNote: SURF_ABSTRACT }),
  record('X3GFAKE2', { itemType: 'conferencePaper', venueField: 'proceedingsTitle', arxivId: '2606.07567', title: SURF, url: 'https://openreview.net/forum?id=Ca2SP32QEo', date: '2026', year: '2026', creators: SURF_AUTHORS, abstractNote: SURF_ABSTRACT,
    publicationTitle: 'GenBio 2026: ICML Workshop on Generative and Agentic AI for Biology', extra: 'arXiv:2606.07567 [q-bio.BM]' })
];

test('a scan whose joined groups the classifier refuses completes, with no record in two offers', async () => {
  const plan = await createHealthScan({ items: SURF_RECORDS(), scope: { kind: 'collection', libraryID: 1 } });
  const union = plan.actions.filter((action) => offeredKeys(action).join(',') === 'PFMFAKE2,R7EFAKE2,X3GFAKE2');
  assert.equal(union.length, 1);
  assert.deepEqual(union[0].changes.map((change) => change.kind), ['reportOnly']);
  const detail = plan.issues.find((issue) => issue.actionIDs.includes(union[0].id)).detail;
  assert.match(detail, /wrong item type|identifier contradicts its item type/);
  assert.ok(detail.includes(JOINED_GROUP_NOTE), detail);
  assert.doesNotMatch(detail, /another offer|offered first|is offered as a merge/, 'nothing else is offered here');
});

// The same records where a registrar confirms the two conference copies: that pair is a safe offer on
// its own (the shape measured on the collection), and the refused union says so -- not that a record
// "is also in another offer", the reason the old cross-type guard gave.
// A registrar's record holds its DOI lowercased, as both registrars' records are built
// (core/registry.js crossrefWorkToRecord, dataciteToRecord).
const SURF_REGISTERED = Object.freeze({
  source: 'DataCite', type: 'preprint', kind: 'preprint', DOI: SURF_DOI.toLowerCase(), title: SURF, date: '2026-06-05', versionLinks: [],
  creators: SURF_AUTHORS.map(({ firstName, lastName }) => ({ creatorType: 'author', firstName, lastName }))
});

test('a refused union whose safe part is offered says that part is offered', async () => {
  const plan = await createHealthScan({ items: SURF_RECORDS(), scope: { kind: 'collection', libraryID: 1 }, options: { resolveRegistryRecords: resolver([SURF_REGISTERED]).resolve } });
  assert.deepEqual(offers(plan).map((action) => [action.risk, offeredKeys(action).join(',')]), [['safe', 'R7EFAKE2,X3GFAKE2']]);
  const union = plan.actions.find((action) => offeredKeys(action).join(',') === 'PFMFAKE2,R7EFAKE2,X3GFAKE2');
  const detail = plan.issues.find((issue) => issue.actionIDs.includes(union.id)).detail;
  assert.ok(detail.includes(SAFE_PART_OFFERED_NOTE), detail);
  assert.ok(detail.includes(JOINED_GROUP_NOTE), detail);
  assert.doesNotMatch(detail, /another offer/);
});

// Measured over the collection (safe merges applied, then scanned again): 10 of 11 joined groups had
// the rest offered, and one did not -- its preprint and conference paper meet only in a group with
// their software, which is reported. So the report says the rest is checked again, never that it is
// offered.
test('the safe-first report promises no outcome for the records left', () => {
  assert.doesNotMatch(SAFE_PART_FIRST_REASON, /offered for review|(rest|records left) (is|are) offered/);
  assert.match(SAFE_PART_FIRST_REASON, /checked again/);
});

// Two copies of a paper the registrar confirms, and a preprint of it with no DOI.
const SAFE_PAIR_AND_PREPRINT = () => [
  snapshot('AA', { dateAdded: '2024-05-01 10:00:00' }),
  snapshot('BB', { dateAdded: '2024-06-01 10:00:00' }),
  snapshot('WW', { itemType: 'preprint', DOI: '', venueField: '', url: 'https://www.biorxiv.org/content/early/2021/07/15/x', dateAdded: '2024-07-01 10:00:00' })
];

test('the scan offers the safe pair, and reports the union until it is merged', async () => {
  const plan = await createHealthScan({ items: SAFE_PAIR_AND_PREPRINT(), scope: { kind: 'collection', libraryID: 1 }, options: { resolveRegistryRecords: resolver().resolve } });
  const merges = offers(plan);
  assert.deepEqual(merges.map((action) => [action.category, action.risk, offeredKeys(action).join(',')]), [['duplicates', 'safe', 'AA,BB']]);
  const report = plan.issues.find((issue) => (issue.detail || '').includes(SAFE_PART_FIRST_REASON));
  assert.ok(report, JSON.stringify(plan.issues.map((issue) => issue.title)));
  assert.deepEqual(report.itemRefs.map((ref) => ref.key).sort(), ['AA', 'BB', 'WW']);
  const reportAction = plan.actions.find((action) => report.actionIDs.includes(action.id));
  assert.equal(reportAction.changes.every((change) => change.kind === 'reportOnly'), true, 'the report writes nothing');
});

// ------------------------------------------------------------------ over every scan fixture

// No record is in two merge offers, and no report claims one is: the join keeps offers disjoint by
// construction, as Zotero's own duplicate sets are (xpcom/duplicates.js, one DisjointSetForest), so
// there is no other offer for a report to point at.
const SCANS = [
  ['three versions', THREE_VERSIONS, {}],
  ['SurfDesign', SURF_RECORDS, {}],
  ['SurfDesign, conference pair confirmed', SURF_RECORDS, { resolveRegistryRecords: resolver([SURF_REGISTERED]).resolve }],
  ['a safe pair beside a preprint', SAFE_PAIR_AND_PREPRINT, { resolveRegistryRecords: resolver().resolve }]
];

for (const [name, fixture, options] of SCANS) {
  test(`${name}: no record in two merge offers, and no report claims another offer`, async () => {
    const plan = await createHealthScan({ items: fixture(), scope: { kind: 'collection', libraryID: 1 }, options });
    const seen = new Map();
    for (const action of offers(plan)) {
      for (const key of offeredKeys(action)) {
        assert.equal(seen.has(key), false, `${key} is in ${seen.get(key)} and ${action.id}`);
        seen.set(key, action.id);
      }
    }
    assert.ok(seen.size > 0 || plan.issues.some((issue) => issue.category === 'duplicates'), 'CONTROL: the fixture reached the duplicate rule');
    for (const issue of plan.issues) assert.doesNotMatch(issue.detail || '', /another offer/, issue.id);
  });
}
