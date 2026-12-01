const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');
const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { KEPT_RECORD_PREFERENCES, DEFAULT_KEPT_RECORD, keptRecordPreference } = require('../plugin/core/duplicates');
const { isMergeOffer } = require('./helpers/merge-offers');

// Which record of a duplicate group is kept is a preference (decided 2026-11-30), as zoplicate offers
// it: zoplicate 19f8b85, `bulk.master.item` (addon/prefs.js:3), compared in `compareItemsByPref`
// (src/shared/duplicates/typeLossOptimizer.ts:160-175). Its four values are offered here under its
// own labels, and one more is the default: the latest correct version -- the record whose fields its
// registrar confirms, holding the registrar's (latest) title, published over preprint, and the most
// recently added of those (decided 2026-12-01: "most recently added while accuracy of all fields are
// verified").

const DOI = '10.1038/s41586-021-03819-2';
const TITLE = 'Highly accurate protein structure prediction with AlphaFold';
const AUTHORS = [
  { creatorType: 'author', firstName: 'John', lastName: 'Jumper' },
  { creatorType: 'author', firstName: 'Richard', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'Alexander', lastName: 'Pritzel' }
];
const GARBLED = [
  { creatorType: 'author', name: 'Jumper' },
  { creatorType: 'author', firstName: 'R.', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'A.', lastName: 'Pritzel' },
  { creatorType: 'author', name: 'J.' }
];
const REGISTERED = Object.freeze({
  source: 'Crossref', type: 'journal-article', DOI, title: TITLE, creators: AUTHORS,
  date: '2021-07-15', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589'
});

function snapshot(key, fields) {
  return {
    key, id: key.charCodeAt(0) * 100 + key.charCodeAt(1), libraryID: 1, itemType: 'journalArticle', deleted: false,
    title: TITLE, url: '', DOI, date: '2021', publicationTitle: 'Nature', venueField: 'publicationTitle',
    volume: '596', issue: '7873', pages: '583-589', abstractNote: '', extra: '', citationKey: '', tags: [],
    collections: [], attachments: [], arxivId: '', creators: AUTHORS, dateAdded: '2024-05-01 10:00:00',
    dateModified: '2024-05-01 10:00:00', usedFieldCount: 8, ...fields
  };
}

const resolver = (records = [REGISTERED]) => async () => ({
  records: new Map(records.map((record) => [record.DOI, record])), unchecked: new Set()
});

async function keptBy(items, options = {}) {
  const plan = await createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options });
  const action = plan.actions.find(isMergeOffer);
  assert.ok(action, 'the group is offered as a merge');
  const merge = action.changes.find((change) => change.kind === 'mergeDuplicateItems');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(action.id));
  return { kept: merge.survivor.key, detail: issue.detail };
}

const withRegistrar = (keptRecord) => ({ resolveRegistryRecords: resolver(), ...(keptRecord ? { keptRecord } : {}) });

// ------------------------------------------------------------------ the preference itself

test('the preference offers the default and zoplicate\'s four, and reads anything else as the default', () => {
  assert.deepEqual([...KEPT_RECORD_PREFERENCES], ['latestCorrect', 'earliestAdded', 'latestAdded', 'latestModified', 'mostDetailed']);
  assert.equal(DEFAULT_KEPT_RECORD, 'latestCorrect');
  for (const value of KEPT_RECORD_PREFERENCES) assert.equal(keptRecordPreference(value), value);
  for (const value of [undefined, '', 'oldest', 'LATESTCORRECT', 3]) assert.equal(keptRecordPreference(value), 'latestCorrect');
});

// ------------------------------------------------------------------ the default: the latest correct version

test('the record its registrar confirms is kept over a garbled one, though older and no fuller', async () => {
  const correct = snapshot('CORRECT1', { dateAdded: '2023-01-01 10:00:00', usedFieldCount: 6 });
  const garbled = snapshot('GARBLED1', { creators: GARBLED, dateAdded: '2025-01-01 10:00:00', usedFieldCount: 9 });
  const { kept, detail } = await keptBy([garbled, correct], withRegistrar());
  assert.equal(kept, 'CORRECT1');
  assert.match(detail, /The kept record is confirmed by its registrar field by field; the other is not\./, detail);
});

test('a record whose volume disagrees with the registrar\'s is not confirmed', async () => {
  // Keyed so that neither the date nor the key would pick the right record by itself.
  const wrongVolume = snapshot('AWRONGVL', { volume: '595', dateAdded: '2025-01-01 10:00:00' });
  const right = snapshot('ZRIGHTVL', { dateAdded: '2023-01-01 10:00:00' });
  assert.equal((await keptBy([wrongVolume, right], withRegistrar())).kept, 'ZRIGHTVL');
});

test('a record whose year is more than one off the registrar\'s is not confirmed', async () => {
  // Within a year of each other, or detection would not group them (yearsTooFarApart); the later
  // one is two years off the registrar's 2021, the other one year off.
  const wrongYear = snapshot('AWRONGYR', { date: '2023', dateAdded: '2025-01-01 10:00:00' });
  const right = snapshot('ZRIGHTYR', { date: '2022', dateAdded: '2023-01-01 10:00:00' });
  assert.equal((await keptBy([wrongYear, right], withRegistrar())).kept, 'ZRIGHTYR');
});

// Measured 2026-12-01: the one confirmed record in 166 whose journal read differently held PubMed's
// form, the journal's name with its abbreviation after it. That is the same journal.
test('a journal name with its abbreviation appended still agrees with the registrar\'s', async () => {
  const jove = { ...REGISTERED, publicationTitle: 'Journal of Visualized Experiments' };
  const pubmedForm = snapshot('PUBMEDJV', { publicationTitle: 'Journal of visualized experiments : JoVE', dateAdded: '2025-01-01 10:00:00' });
  const other = snapshot('OTHERJV1', { publicationTitle: 'Journal of Visualized Experiments', dateAdded: '2023-01-01 10:00:00' });
  const { kept } = await keptBy([pubmedForm, other], { resolveRegistryRecords: resolver([jove]) });
  assert.equal(kept, 'PUBMEDJV', 'both are confirmed, so the more recently added is kept');
});

test('a blank field does not make a record unconfirmed', async () => {
  const sparse = snapshot('SPARSE01', { volume: '', issue: '', pages: '', dateAdded: '2025-01-01 10:00:00' });
  const full = snapshot('FULLREC1', { dateAdded: '2023-01-01 10:00:00' });
  assert.equal((await keptBy([sparse, full], withRegistrar())).kept, 'SPARSE01');
});

// The registrar holds the latest version's title: arXiv's DataCite record is "updated ... to reflect
// the changes from the new version" (info.arxiv.org/help/doi.html), and Crossref held v3's title for
// 10.1101/2024.08.12.607533, the version its DOI lands on (measured 2026-12-01).
test('of two confirmed records, the one holding the registrar\'s title -- the latest version -- is kept', async () => {
  const earlierVersion = snapshot('EARLYVER', { title: 'Highly accurate protein structure prediction', dateAdded: '2025-01-01 10:00:00' });
  const latestVersion = snapshot('LATESTVR', { dateAdded: '2023-01-01 10:00:00' });
  const { kept, detail } = await keptBy([earlierVersion, latestVersion], withRegistrar());
  assert.equal(kept, 'LATESTVR');
  assert.match(detail, /holds the registrar's title, the latest version's\./, detail);
});

test('of two records confirmed alike, the more recently added is kept', async () => {
  const older = snapshot('OLDERREC', { dateAdded: '2023-01-01 10:00:00', usedFieldCount: 12 });
  const newer = snapshot('NEWERREC', { dateAdded: '2025-01-01 10:00:00', usedFieldCount: 4 });
  const { kept, detail } = await keptBy([older, newer], withRegistrar());
  assert.equal(kept, 'NEWERREC');
  assert.match(detail, /Both are confirmed by the registrar alike, so the more recently added is kept\./, detail);
});

test('without a registrar, the published record is kept over a preprint, then the more recently added', async () => {
  const preprint = snapshot('PREPRINT', { itemType: 'preprint', dateAdded: '2025-01-01 10:00:00' });
  const published = snapshot('PUBLISHD', { dateAdded: '2023-01-01 10:00:00' });
  // Two records of one type share a DOI here, so the stage comes from the preprint marker.
  const marked = { ...preprint, itemType: 'journalArticle', url: 'https://arxiv.org/abs/2101.00001' };
  assert.equal((await keptBy([marked, published])).kept, 'PUBLISHD');
  const older = snapshot('AOLDNORG', { dateAdded: '2023-01-01 10:00:00' });
  const newer = snapshot('ZNEWNORG', { dateAdded: '2025-01-01 10:00:00' });
  assert.equal((await keptBy([older, newer])).kept, 'ZNEWNORG');
});

// ------------------------------------------------------------------ the other four, ported from zoplicate

const PAIR = () => [
  snapshot('ZOLDFULL', { dateAdded: '2023-01-01 10:00:00', dateModified: '2026-01-01 10:00:00', usedFieldCount: 12 }),
  snapshot('ANEWSPAR', { dateAdded: '2025-01-01 10:00:00', dateModified: '2025-06-01 10:00:00', usedFieldCount: 4 })
];

test('Earliest Added keeps the oldest record', async () => {
  const { kept, detail } = await keptBy(PAIR(), withRegistrar('earliestAdded'));
  assert.equal(kept, 'ZOLDFULL');
  assert.match(detail, /Kept by your setting, Earliest Added: the kept record was added first\./, detail);
});

test('Latest Added keeps the newest record', async () => {
  const pair = [
    snapshot('AOLDREC1', { dateAdded: '2023-01-01 10:00:00' }),
    snapshot('ZNEWREC1', { dateAdded: '2025-01-01 10:00:00' })
  ];
  assert.equal((await keptBy(pair, withRegistrar('latestAdded'))).kept, 'ZNEWREC1');
});

test('Latest Modified keeps the record modified last', async () => {
  assert.equal((await keptBy(PAIR(), withRegistrar('latestModified'))).kept, 'ZOLDFULL');
});

test('Most Detailed keeps the record with the most fields, and on a tie the oldest, as zoplicate does', async () => {
  assert.equal((await keptBy(PAIR(), withRegistrar('mostDetailed'))).kept, 'ZOLDFULL');
  const tied = PAIR().map((record) => ({ ...record, usedFieldCount: 7 }));
  assert.equal((await keptBy(tied, withRegistrar('mostDetailed'))).kept, 'ZOLDFULL');
});

test('a preference decides before the default: Earliest Added keeps a garbled record if it is the oldest', async () => {
  const garbledOld = snapshot('GARBOLD1', { creators: GARBLED, dateAdded: '2023-01-01 10:00:00' });
  const correctNew = snapshot('CORRNEW1', { dateAdded: '2025-01-01 10:00:00' });
  assert.equal((await keptBy([garbledOld, correctNew], withRegistrar('earliestAdded'))).kept, 'GARBOLD1');
});

// ------------------------------------------------------------------ under every preference

// Measured 2026-11-30: a DOI stamped onto 113 unrelated records made each one the record kept,
// because any DOI outranked none. The scan masks such an identifier and marks its carrier; that
// record is never kept, whatever the setting.
test('a record carrying an impossible identifier is never kept, under any preference', async () => {
  // More holders than one work can have (MAX_DUPLICATE_SET_SIZE, core/duplicate-classes.js: 10).
  const stamped = Array.from({ length: 12 }, (_, index) => snapshot(`STAMP${String(index).padStart(3, '0')}`, {
    DOI: '10.48550/arXiv.2505.06589', title: `Unrelated reference number ${index} of a stamped bibliography`
  }));
  for (const keptRecord of KEPT_RECORD_PREFERENCES) {
    const carrier = snapshot('CARRIER1', { DOI: '10.48550/arXiv.2505.06589', title: 'A paper on optimal transport for machine learners', dateAdded: '2010-01-01 10:00:00', dateModified: '2026-12-01 10:00:00', usedFieldCount: 30 });
    const clean = snapshot('CLEANTWN', { DOI: '', title: 'A paper on optimal transport for machine learners', dateAdded: '2025-01-01 10:00:00' });
    const plan = await createHealthScan({ items: [...stamped, carrier, clean], scope: { kind: 'collection', libraryID: 1 }, options: { keptRecord } });
    const merge = plan.actions.flatMap((action) => action.changes).find((change) => change.kind === 'mergeDuplicateItems'
      && [change.survivor, ...change.mergeFrom].some((ref) => ref.key === 'CARRIER1'));
    assert.ok(merge, `the carrier and its clean twin are offered as a merge under ${keptRecord}`);
    assert.notEqual(merge.survivor.key, 'CARRIER1', `kept under ${keptRecord}`);
  }
});

test('Reconcile Duplicates keeps by the same preference', async () => {
  const live = (record) => ({ ...record, getField: (name) => record[name] || '', getCreators: () => [], isRegularItem: () => true, isTopLevelItem: () => true });
  const keptUnder = async (keptRecord) => {
    const plan = await createDuplicateRepairPlan(PAIR().map(live), { scope: { kind: 'selection', libraryID: 1 }, keptRecord });
    return plan.actions.flatMap((action) => action.changes).find((change) => change.kind === 'mergeDuplicateItems').survivor.key;
  };
  assert.equal(await keptUnder('earliestAdded'), 'ZOLDFULL');
  assert.equal(await keptUnder('latestAdded'), 'ANEWSPAR');
});

// Bootstrap passes the stored value through as it is (readHealthOptions), so the planner is where an
// unknown one is caught: a value from an older version, or typed into about:config.
test('a stored value the planner does not offer plans as the default', async () => {
  const older = snapshot('AOLDBOGS', { dateAdded: '2023-01-01 10:00:00' });
  const newer = snapshot('ZNEWBOGS', { dateAdded: '2025-01-01 10:00:00' });
  assert.equal((await keptBy([older, newer], { keptRecord: 'oldest' })).kept, 'ZNEWBOGS');
});
