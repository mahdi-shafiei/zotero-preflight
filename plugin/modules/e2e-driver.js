((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/duplicates'), ...require('../core/health'), ...require('../core/cited-fields'), ...require('../core/file-renames') }
  : root.PaperReconcilerCore;
const { itemRef, itemRefKey, findDuplicateCandidateGroups, FILE_RENAME_SKIP } = core;

const shared = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./disposable-run')
  : root;
const {
  assertDisposablePaths,
  disposableRunningPaths: runningPaths,
  disposableGetEnv: getEnv,
  disposableGetServices: getServices,
  disposableGetZotero: getZotero,
  disposableWriteTextFile: defaultWriteTextFile,
  disposableDelay: delay,
  disposableWaitForMainWindow: waitForMainWindow,
  disposableWaitForItemsView: waitForItemsView
} = shared;

/**
 * Refuse to run unless Zotero is running in a disposable e2e profile: named
 * `paper-reconciler-e2e[._-]...`, with the Zotero data directory inside it, and both the
 * directories Zotero itself reports. See assertDisposablePaths in disposable-run.js.
 *
 * @param {object} [paths] profileDir, dataDir: the directories the environment names
 * @param {object} [running] profileDir, dataDir: the directories Zotero is running in
 * @returns {boolean} true, or it throws
 * @throws {Error} when any condition fails
 */
function assertDisposableE2EPaths(paths = {}, running = {}) {
  return assertDisposablePaths(paths, running, { prefix: 'paper-reconciler-e2e', label: 'E2E' });
}

function debug(rootContext, message) {
  try {
    getZotero(rootContext)?.debug?.(`Paper Reconciler E2E: ${message}`);
  } catch (_error) {
    // Debug logging must never make the e2e harness fail.
  }
}

async function seedDisposableItem(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const item = new Zotero.Item('journalArticle');
  item.libraryID = Zotero.Libraries?.userLibraryID || 1;
  item.setField('title', 'Paper Reconciler Disposable E2E Seed');
  item.setField('date', '2026');
  await item.saveTx();
  return item;
}



function nonReportActionIDs(plan = {}) {
  return (plan.actions || [])
    .filter((action) => !(action.changes || []).every((change) => change.kind === 'reportOnly'))
    .map((action) => action.id);
}

// A date added before any seeded record's own, for a record a merge must send to the Trash: the
// kept-record default keeps the more recently added (core/duplicates.js), and records seeded in one
// second otherwise tie on the date, leaving the item key to decide. Zotero saves a date set on a new
// item (setField('dateAdded'), xpcom/data/item.js:694-707 and :1639-1641 at 10.0.6).
const SEEDED_EARLIER = '2020-01-01 00:00:00';

async function seedDisposableDuplicatePair(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const libraryID = Zotero.Libraries?.userLibraryID || 1;
  // Same title, year and DOI, so duplicate scoring groups them without depending on a particular
  // threshold. ASYMMETRIC in everything else, which the pair was not: two identical items made the
  // merge plan's `updates` empty, so this leg applied a merge that wrote nothing and the host never
  // exercised a single carried field. The venue fields are the ones that matter here -- they are
  // the first a merge can write that not every item type has, and a setField Zotero refuses would
  // throw inside the merge transaction, which no unit test can catch.
  //
  // The record kept follows the kept-record order, whose default keeps the more recently added, so
  // the donor is dated earlier: saved in the same second, the two would tie on the date and the item
  // key would decide. The venue sits on the survivor-to-be and the fields it lacks on the donor.
  const SURVIVOR_FIELDS = {
    title: 'Paper Reconciler Disposable E2E Duplicate',
    date: '2026',
    DOI: '10.5555/paper-reconciler-e2e-duplicate',
    publicationTitle: 'Paper Reconciler E2E Journal',
    volume: '7',
    issue: '2',
    pages: '101-109'
  };
  const DONOR_FIELDS = {
    title: 'Paper Reconciler Disposable E2E Duplicate',
    date: '2026',
    DOI: '10.5555/paper-reconciler-e2e-duplicate',
    abstractNote: 'First line.\n\nSecond line, after a blank one.',
    url: 'https://example.org/paper-reconciler-e2e',
    extra: 'Citation Key: e2e2026duplicate\nPMID: 99999999'
  };
  const seeded = [];
  for (const fields of [SURVIVOR_FIELDS, DONOR_FIELDS]) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = libraryID;
    for (const [field, value] of Object.entries(fields)) item.setField(field, value);
    if (fields === DONOR_FIELDS) item.setField('dateAdded', SEEDED_EARLIER);
    await item.saveTx();
    seeded.push(item);
  }
  return seeded;
}

// A pair that groups ONLY on title and an agreeing creator, with no identifier anywhere -- the
// one shape no unit test can establish.
//
// Neither of the other host legs reaches that route: the duplicates leg seeds two items carrying
// the same DOI, so the group forms on the DOI route and the titles and creators are never
// load-bearing. Every creator in every unit test is a hand-written fake.
//
// What only the host can answer is the ROUND TRIP. `setCreators` is given API JSON here --
// `{firstName, lastName, creatorType}` -- and Zotero stores it internally, where
// `Zotero.Creators.fields` is `['firstName', 'lastName', 'fieldMode']` and `getCreators()` returns
// copies of those internal objects rather than the JSON form (`getCreatorsJSON` is that).
// `creatorMatchKeys` reads `lastName`, `firstName` and `fieldMode` off whatever comes back. That
// chain was verified by reading Zotero's source and never by running it.
//
// No DOI, no arXiv id, no shared abstract, and the same year -- so the score reaches 8 against a
// threshold of 10 and the ONLY way these group is the title route. If creators stop reaching it,
// this leg reports no group and the e2e fails, which is the whole point of adding it.
const TITLE_CREATOR_TITLE = 'Paper Reconciler Disposable E2E Title And Creator Pair';
const TITLE_CREATOR_AUTHOR = { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' };

/**
 * Seed the pair that can only group on title and a creator.
 *
 * @param {object} rootContext the plugin object, for its Zotero
 * @returns {Promise<object[]>} the two saved items
 * @throws {Error} when the host has no Zotero.Item or no setCreators
 */
async function seedDisposableTitleCreatorPair(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const libraryID = Zotero.Libraries?.userLibraryID || 1;
  // Asymmetric in everything the pair does NOT group on, so a merge would have something to carry
  // and so neither record is a copy of the other.
  const SIDES = [
    { title: TITLE_CREATOR_TITLE, date: '2026', publicationTitle: 'Paper Reconciler E2E Journal', volume: '3' },
    { title: TITLE_CREATOR_TITLE, date: '2026', url: 'https://example.org/paper-reconciler-e2e-title-creator' }
  ];
  const seeded = [];
  for (const fields of SIDES) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = libraryID;
    for (const [field, value] of Object.entries(fields)) item.setField(field, value);
    if (typeof item.setCreators !== 'function') throw new Error('Zotero.Item#setCreators is unavailable');
    item.setCreators([TITLE_CREATOR_AUTHOR]);
    await item.saveTx();
    seeded.push(item);
  }
  return seeded;
}

/**
 * Did the pair group, and in the shape the title route needs?
 *
 * Reads what a LIVE item's getCreators() returns, so the result file records the field names rather
 * than this leg asserting them from memory. Writes nothing: the seed and the plan are the test, as
 * in the venue leg.
 *
 * @param {object} rootContext the plugin object
 * @param {object[]} items the seeded pair
 * @param {Function} createDuplicatePlan the plan builder
 * @returns {Promise<object>}
 */
async function readTitleCreatorOutcome(rootContext, items, createDuplicatePlan) {
  const creatorKeys = creatorFieldNames(items);
  const firstCreator = typeof items[0]?.getCreators === 'function' ? items[0].getCreators()[0] : null;
  const plan = await createDuplicatePlan(items, { scope: selectionScopeOf(items) });
  const merges = plan.actions.filter((action) => action.changes.some((change) => change.kind === 'mergeDuplicateItems'));
  return {
    ran: true,
    seededItems: items.length,
    creatorKeys,
    lastName: `${firstCreator?.lastName ?? ''}`,
    firstInitial: `${firstCreator?.firstName ?? ''}`.charAt(0),
    fieldMode: firstCreator?.fieldMode ?? null,
    plannedActions: plan.actions.length,
    mergeProposed: merges.length > 0,
    ...await readTitleCreatorScan(rootContext, items)
  };
}

/**
 * The same pair as the library scan reads it: through the plugin's own snapshot.
 *
 * The scan groups snapshots, not live items, and a snapshot names each creator's type, which only
 * the host's Zotero.CreatorTypes can answer -- a unit test fakes it. So this is the round trip from
 * a saved item to what the scan's title route reads.
 *
 * @param {object} rootContext the plugin object, whose zoteroItemToHealthSnapshot builds a snapshot
 * @param {object[]} items the seeded pair
 * @returns {Promise<object>} scanRan, snapshotCreatorType, scanGrouped
 */
async function readTitleCreatorScan(rootContext, items) {
  if (typeof rootContext?.zoteroItemToHealthSnapshot !== 'function') return { scanRan: false, snapshotCreatorType: '', scanGrouped: false };
  const snapshots = [];
  for (const item of items) snapshots.push(await rootContext.zoteroItemToHealthSnapshot(item, new Map(), {}));
  const groups = findDuplicateCandidateGroups(snapshots);
  return {
    scanRan: true,
    snapshotCreatorType: `${snapshots[0]?.creators?.[0]?.creatorType ?? ''}`,
    scanGrouped: groups.length === 1 && groups[0].length === items.length
  };
}

// A value shared by implausibly many records is not a duplicate key, checked in the host.
// MAX_DUPLICATE_SET_SIZE is 10, so eleven is the first size a shared value cannot explain -- and
// the group one record smaller comes back MERGEABLE from the same seed, through the same route,
// which is what makes this leg's report meaningful rather than merely empty.
//
// Measured: 113 of this library's records carry one arXiv DOI and produced 112 tier-1 proposals
// before the rule existed. Nothing in the host had ever grouped more than two seeded items.
const SHARED_VALUE_RECORDS = 11;
const SHARED_VALUE_DOI = '10.5555/paper-reconciler-e2e-shared-value';

/**
 * Seed one more record than a set of duplicates may hold, sharing a single DOI.
 *
 * Titles are distinct on purpose: if they matched, the title route would explain the group and the
 * leg would no longer be about the shared value.
 *
 * @param {object} rootContext the plugin object, for its Zotero
 * @returns {Promise<object[]>} the saved records
 * @throws {Error} when the host has no Zotero.Item
 */
async function seedDisposableSharedValueGroup(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const libraryID = Zotero.Libraries?.userLibraryID || 1;
  const seeded = [];
  for (let n = 1; n <= SHARED_VALUE_RECORDS; n += 1) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = libraryID;
    item.setField('title', `Paper Reconciler Disposable E2E Shared Value Record ${n}`);
    item.setField('date', '2026');
    item.setField('DOI', SHARED_VALUE_DOI);
    await item.saveTx();
    seeded.push(item);
  }
  return seeded;
}

/**
 * Did the oversized group come back as a report, naming the value, with nothing proposed?
 *
 * Read-only, like the venue leg. `proposedActions` counts every action that is not report-only,
 * because the rule's claim is that NOTHING is offered here -- not that no merge is.
 *
 * @param {object} rootContext the plugin object
 * @param {object[]} items the seeded records
 * @param {Function} createDuplicatePlan the plan builder
 * @returns {Promise<object>}
 */
async function readSharedValueOutcome(rootContext, items, createDuplicatePlan) {
  const plan = await createDuplicatePlan(items, { scope: selectionScopeOf(items) });
  const issue = (plan.issues || [])[0] || {};
  const merges = actionsWithChange(plan, 'mergeDuplicateItems');
  return {
    ran: true,
    seededItems: items.length,
    plannedActions: (plan.actions || []).length,
    proposedActions: nonReportActionIDs(plan).length,
    mergeProposed: merges.length > 0,
    ...sharedKeyEvidenceOf(issue),
    detail: `${issue.detail ?? ''}`
  };
}

function sharedKeyEvidenceOf(issue) {
  return {
    duplicateClass: `${issue.evidence?.duplicateClass ?? ''}`,
    sharedKeyField: `${issue.evidence?.sharedKeyField ?? ''}`,
    sharedKeyCount: issue.evidence?.sharedKeyCount ?? null
  };
}

// An abstract match contradicted by title and identifier is withheld, checked in the host. The
// pair reaches the threshold on an identical abstract alone while contradicting on BOTH title and
// identifier -- the shape measured 27 times on the library, 24 of them false merges. The abstract
// must clear the 80-character discriminating floor: below it the route is not taken at all and
// the leg would be measuring nothing. Measured normalized length: 120.
const CONTRADICTION_ABSTRACT = 'A boilerplate abstract, long enough to be discriminating, reused '
  + 'verbatim on two records that are not the same work at all.';
const CONTRADICTION_TITLES = Object.freeze([
  'Paper Reconciler Disposable E2E Shared Abstract Left Record',
  'Paper Reconciler Disposable E2E Shared Abstract Right Record'
]);
const CONTRADICTION_DOIS = Object.freeze([
  '10.5555/paper-reconciler-e2e-abstract-left',
  '10.5555/paper-reconciler-e2e-abstract-right'
]);

/**
 * Seed the pair that must be withheld, plus the control that must still group.
 *
 * The third record is the positive control and it is not optional: a leg asserting only that
 * nothing was proposed would pass just as happily on a pipeline that had stopped finding anything.
 * It shares the left record's title and DOI -- so it groups by the DOI route, never by the abstract
 * the pair is being judged on.
 *
 * @param {object} rootContext the plugin object, for its Zotero
 * @returns {Promise<object[]>} the left record, the right record, then the control
 * @throws {Error} when the host has no Zotero.Item
 */
async function seedDisposableContradictingGroup(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const libraryID = Zotero.Libraries?.userLibraryID || 1;
  const SIDES = [
    { title: CONTRADICTION_TITLES[0], date: '2026', DOI: CONTRADICTION_DOIS[0], abstractNote: CONTRADICTION_ABSTRACT },
    { title: CONTRADICTION_TITLES[1], date: '2026', DOI: CONTRADICTION_DOIS[1], abstractNote: CONTRADICTION_ABSTRACT },
    { title: CONTRADICTION_TITLES[0], date: '2026', DOI: CONTRADICTION_DOIS[0], volume: '4' }
  ];
  const seeded = [];
  for (const fields of SIDES) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = libraryID;
    for (const [field, value] of Object.entries(fields)) item.setField(field, value);
    await item.saveTx();
    seeded.push(item);
  }
  return seeded;
}

/**
 * Was the contradicting record withheld while the control pair still merged?
 *
 * Reports which keys the merge covers rather than a count, so a leg that merged the wrong two
 * records cannot pass on the right total.
 *
 * @param {object} rootContext the plugin object
 * @param {object[]} items the three seeded records
 * @param {Function} createDuplicatePlan the plan builder
 * @returns {Promise<object>}
 */
async function readContradictionOutcome(rootContext, items, createDuplicatePlan) {
  const withheldKey = items[1]?.key;
  const plan = await createDuplicatePlan(items, {
    scope: { kind: 'selection', libraryID: items[0]?.libraryID ?? null, itemCount: items.length }
  });
  const merges = (plan.actions || []).filter((action) => (action.changes || []).some((change) => change.kind === 'mergeDuplicateItems'));
  const mergedKeys = [...new Set(merges.flatMap((action) => (action.itemRefs || []).map((ref) => ref.key)))];
  const everyActionKey = new Set((plan.actions || []).flatMap((action) => (action.itemRefs || []).map((ref) => ref.key)));
  return {
    ran: true,
    seededItems: items.length,
    plannedActions: (plan.actions || []).length,
    mergesProposed: merges.length,
    mergedKeys,
    withheldKey: `${withheldKey ?? ''}`,
    withheldKeyAppears: everyActionKey.has(withheldKey)
  };
}

// Preprint-to-published linkage and openRxiv's prefix, both in the host, in one seed. The preprint
// carries openRxiv's 10.64898 prefix and NO venue and no locator, so its own DOI is the only thing
// that can make it read as a preprint; measured, an unrecognised prefix means the pair does not
// group at all, because both sides then read as published and their conflicting DOIs veto the
// title route.
//
// They group on title and an agreeing creator, since their DOIs necessarily differ: a preprint
// and its published version are SUPPOSED to carry different identifiers.
const LINKAGE_TITLE = 'Paper Reconciler Disposable E2E Preprint Beside Its Published Version';
const LINKAGE_AUTHOR = { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' };
const LINKAGE_PREPRINT_DOI = '10.64898/paper-reconciler-e2e-openrxiv';
const LINKAGE_PUBLISHED_DOI = '10.5555/paper-reconciler-e2e-published-version';

/**
 * Seed a preprint on openRxiv's prefix beside the journal article it became.
 *
 * @param {object} rootContext the plugin object, for its Zotero
 * @returns {Promise<object[]>} the preprint, then the published record
 * @throws {Error} when the host has no Zotero.Item or no setCreators
 */
async function seedDisposablePreprintBesidePublished(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const libraryID = Zotero.Libraries?.userLibraryID || 1;
  const SIDES = [
    ['preprint', { title: LINKAGE_TITLE, date: '2026', DOI: LINKAGE_PREPRINT_DOI, url: 'https://example.org/paper-reconciler-e2e-openrxiv' }],
    ['journalArticle', { title: LINKAGE_TITLE, date: '2026', DOI: LINKAGE_PUBLISHED_DOI, publicationTitle: 'Paper Reconciler E2E Journal', volume: '9' }]
  ];
  const seeded = [];
  for (const [itemType, fields] of SIDES) {
    const item = new Zotero.Item(itemType);
    item.libraryID = libraryID;
    for (const [field, value] of Object.entries(fields)) item.setField(field, value);
    if (typeof item.setCreators !== 'function') throw new Error('Zotero.Item#setCreators is unavailable');
    item.setCreators([LINKAGE_AUTHOR]);
    await item.saveTx();
    seeded.push(item);
  }
  return seeded;
}

/**
 * Run the real supplier over the live pair, and plan the group with and without its answer.
 *
 * The registry itself is stubbed -- the e2e must not reach the network -- but everything between
 * the answer and the classifier's verdict is the shipped path: the collector keys the set and the
 * classifier re-keys it into the tier. Either way the pair is offered as the preprint merged into
 * its published version, keeping the published record and changing no type; the answer raises
 * only the tier. Both plans are built here so the control travels with the result rather than in
 * a separate run.
 *
 * @param {object} rootContext the plugin object, for collectDuplicateEnrichment and runBoundedTasks
 * @param {object[]} items the seeded pair
 * @param {Function} createDuplicatePlan the plan builder
 * @returns {Promise<object>}
 * @throws {Error} when the host cannot supply the collector or the bounded runner
 */
async function readPublishedLinkageOutcome(rootContext, items, createDuplicatePlan) {
  const collect = rootContext.collectDuplicateEnrichment;
  const runTasks = rootContext.runBoundedTasks;
  // Not fail-open. Both names are in bootstrap's requiredModuleMethods, so a host that can run
  // this file has them -- and a leg that forgives a missing supplier cannot report one missing.
  if (typeof collect !== 'function') throw new Error('collectDuplicateEnrichment is unavailable');
  if (typeof runTasks !== 'function') throw new Error('runBoundedTasks is unavailable');

  const { confirmedPublishedDois } = await collect.call(rootContext, items, {
    // What arXiv's `arxiv:doi` or OpenAlex would answer for the preprint, handed over in the
    // awkward form a registry really uses -- a doi.org URL, mixed case -- so the keying on both
    // sides of the handover is exercised rather than assumed.
    enrich: async (item) => (`${item.getField('DOI') || ''}`.startsWith('10.64898/')
      ? { publishedDoi: `https://doi.org/${LINKAGE_PUBLISHED_DOI.toUpperCase()}` }
      : null),
    runTasks: (tasks, worker, options) => runTasks.call(rootContext, tasks, worker, options),
    concurrency: 1
  });

  const scope = selectionScopeOf(items);
  const read = async (options) => {
    const plan = await createDuplicatePlan(items, { scope, ...options });
    const issue = (plan.issues || [])[0] || null;
    const merges = (plan.actions || []).filter((action) => action.category === 'merges');
    const merge = merges[0]?.changes.find((change) => change.kind === 'mergeDuplicateItems');
    return {
      plannedActions: (plan.actions || []).length,
      ...classEvidenceOf(issue),
      typeCorrectionProposed: actionsWithChange(plan, 'setItemType').length > 0,
      mergesOffered: merges.length,
      keptKey: merge?.survivor?.key ?? null
    };
  };

  // The schema is passed as Reconcile Duplicates passes it, so a type correction, were one still
  // built for this class, would be proposed rather than reported, and the leg would see it.
  const itemTypeSchema = typeof rootContext.itemTypeSchema === 'function' ? rootContext.itemTypeSchema() : null;
  const supplied = await read({ confirmedPublishedDois, itemTypeSchema });
  const unsupplied = await read({ itemTypeSchema });
  return {
    ran: true,
    seededItems: items.length,
    schemaAvailable: Boolean(itemTypeSchema),
    confirmedCount: confirmedPublishedDois.size,
    ...supplied,
    publishedKey: items[1]?.key ?? null,
    unsuppliedTier: unsupplied.evidenceTier,
    unsuppliedTypeCorrectionProposed: unsupplied.typeCorrectionProposed,
    unsuppliedMergesOffered: unsupplied.mergesOffered
  };
}

// A preprint that has since appeared in a journal. Every field here is one a Zotero `preprint`
// actually has -- which is the point of seeding it in the host: a fake item can be given a
// publicationTitle, and a real preprint cannot hold one, so only this leg can tell the difference.
const PREPRINT_SEED_FIELDS = Object.freeze({
  title: 'Paper Reconciler Disposable E2E Preprint',
  date: '2026',
  DOI: '10.5555/paper-reconciler-e2e-published',
  genre: 'Preprint',
  repository: 'Paper Reconciler E2E Server',
  archiveID: 'arXiv:2601.00001',
  seriesNumber: '17',
  url: 'https://example.org/paper-reconciler-e2e-preprint'
});

// What converting that seed to a journalArticle must do, by Zotero 10.0.6's schema
// (resource/schema/global/schema.json): a journal article has no slot for genre (based on `type`),
// archiveID (based on `number`) or seriesNumber, so setType clears them; repository is based on
// `publisher`, which a journal article has, so setType moves its value there. The leg checks the
// plan against these, not only against itself: a plan that predicted nothing would otherwise pass.
const PREPRINT_CONVERSION_DROPS = Object.freeze(['archiveID', 'genre', 'seriesNumber']);
const PREPRINT_CONVERSION_MOVES = Object.freeze(['repository->publisher']);

// The journal metadata OpenAlex would return. Every field is one a preprint has NO slot for, so
// applying this to an unconverted preprint throws 'is not a valid field for type' inside the
// transaction (xpcom/data/item.js:811) -- which is the defect the conversion exists to fix.
const PREPRINT_INCOMING = Object.freeze({
  matchSource: 'e2e-seed',
  publicationTitle: 'Paper Reconciler E2E Journal',
  volume: '9',
  issue: '4',
  pages: '201-209'
});

async function seedDisposablePreprint(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const item = new Zotero.Item('preprint');
  item.libraryID = Zotero.Libraries?.userLibraryID || 1;
  for (const [field, value] of Object.entries(PREPRINT_SEED_FIELDS)) item.setField(field, value);
  await item.saveTx();
  return item;
}

/**
 * Read the conversion's outcome off the HOST, and -- the part no unit test can do -- check the
 * plan's computed consequences against what Zotero actually did. If the reimplementation of
 * setType's base-field rule is wrong, `droppedMatches` is what says so.
 *
 * @param {object} plan the repair plan built for the seeded preprint
 * @param {object} item the seeded preprint, after the plan was applied
 * @returns {object} `{planned: false}` without a type change, else what was planned and read
 */
function readConversionOutcome(plan, item) {
  const change = (plan.actions || [])
    .flatMap((action) => action.changes || [])
    .find((entry) => entry.kind === 'setItemType');
  if (!change) return { planned: false };
  const read = (field) => `${item?.getField?.(field) ?? ''}`;
  const dropped = change.dropped || [];
  const remapped = change.remapped || [];
  const unlocking = change.unlocking || [];
  const moves = [...remapped].map((move) => `${move.from}->${move.to}`);
  const stillSet = PREPRINT_CONVERSION_DROPS.filter((field) => read(field));
  return {
    planned: true,
    itemType: `${item?.itemType ?? ''}`,
    dropped: [...dropped],
    remapped: moves,
    unlocking: [...unlocking],
    stillSet,
    // The plan named exactly the fields the seed loses, and the host cleared every one of them.
    droppedMatches: sameMembers(dropped, PREPRINT_CONVERSION_DROPS) && stillSet.length === 0,
    remappedMatches: sameMembers(moves, PREPRINT_CONVERSION_MOVES),
    // The reason the conversion was offered: these must now be readable.
    unlocked: Object.fromEntries([...unlocking].map((field) => [field, read(field)])),
    // repository is based on publisher, so Zotero moves the value rather than dropping it.
    moved: Object.fromEntries([...remapped].map((move) => [move.to, read(move.to)]))
  };
}

// A published conference paper that still points at its arXiv deposit. The venue sits in
// `proceedingsTitle`, which is the point: `publicationTitle` is base-mapped to it, so an unmapped
// read returns '' and the scan used to report this record as having no venue while also being
// unable to see it as published. Only the host can say whether the mapped read works.
const CONFERENCE_SEED_FIELDS = Object.freeze({
  title: 'Paper Reconciler Disposable E2E Conference Paper',
  date: '2026',
  DOI: '10.5555/paper-reconciler-e2e-conference',
  proceedingsTitle: 'Paper Reconciler E2E Proceedings',
  url: 'https://arxiv.org/abs/2601.00002'
});

async function seedDisposableConferencePaper(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const item = new Zotero.Item('conferencePaper');
  item.libraryID = Zotero.Libraries?.userLibraryID || 1;
  for (const [field, value] of Object.entries(CONFERENCE_SEED_FIELDS)) item.setField(field, value);
  await item.saveTx();
  return item;
}

// Runs the real snapshot builder and the real scan over that item, then reads what each decided.
// Three claims are checked here and nowhere else: that the base-mapped read reaches the venue,
// that the host names the field `proceedingsTitle`, and that the two reworked findings behave on
// an item whose type Zotero -- not a fixture -- describes.
async function readVenueOutcome(rootContext, item) {
  const snapshotFor = rootContext.zoteroItemToHealthSnapshot;
  const createScan = rootContext.PaperReconcilerCore?.createHealthScan;
  if (typeof snapshotFor !== 'function' || typeof createScan !== 'function') {
    return { ran: false, reason: 'snapshot builder or health scan unavailable' };
  }
  const snapshot = await snapshotFor.call(rootContext, item, new Map(), {});
  const scanned = await createScan({
    items: [snapshot],
    scope: { kind: 'selection', libraryID: snapshot.libraryID, itemCount: 1 }
  });
  const titles = (scanned.issues || []).map((issue) => `${issue.title}`);
  const provenance = (scanned.issues || []).find((issue) => issue.title === 'Published record with preprint provenance');
  return {
    ran: true,
    venue: `${snapshot.publicationTitle ?? ''}`,
    venueField: `${snapshot.venueField ?? ''}`,
    reportedMissingVenue: titles.includes('Missing venue'),
    provenanceReported: Boolean(provenance),
    ...provenanceEvidenceOf(provenance)
  };
}

function provenanceEvidenceOf(provenance) {
  return {
    markerFound: provenance ? `${provenance.evidence?.markerFound ?? ''}` : '',
    provenanceVenueField: provenance ? `${provenance.evidence?.venueField ?? ''}` : ''
  };
}

// The native citation key. Zotero 10's schema has a `citationKey` field on every regular item
// type, and the citation-key rule now reads it before Extra and writes new keys into it. Three
// claims only a real host can settle: that a key set through setField reaches the snapshot, that
// the setFields write the rule proposes is accepted by Zotero and read back from the field rather
// than from Extra, and that a saved record keeps a field key beside a different Extra line, which
// is the state the conflicting-keys finding reports. And two about a superseded Extra line: that
// Zotero accepts Extra written back without it, keeping the other lines, and that a malformed key
// held only in Extra stays there on save rather than being moved into the field. The sixth record
// is one 0.2.0 left behind: its replacement filled the field and kept the malformed line.
const CITATION_KEY_SEED = 'paperReconcilerE2ENativeKey2026';
const CITATION_KEY_CONFLICT = Object.freeze({
  fieldKey: 'paperReconcilerE2EConflict2026a',
  extraKey: 'paperReconcilerE2EConflict2026'
});
const CITATION_KEY_SUPERSEDED = Object.freeze({
  redundantKey: 'paperReconcilerE2ERedundant2026',
  malformedKey: 'paper reconciler e2e malformed!',
  rewrittenFieldKey: 'paperReconcilerE2ERewritten2026',
  // The shape of one of the two malformed Extra-only keys on the maintainer's library copy.
  rewrittenExtraKey: 'doi:10.0000/paper-reconciler.e2e',
  keptLine: 'Paper Reconciler E2E note: kept'
});

/**
 * Seed six journal articles: keyed only through the native field; keyless; conflicting -- a
 * field key beside a different `Citation Key:` line in Extra; redundant -- a field key repeated
 * in Extra; malformed -- a key with unsupported characters held only in Extra; and rewritten -- a
 * well-formed field key beside a malformed Extra key, as 0.2.0's replacement left one. The last
 * three carry a second Extra line that must survive the removal.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object[]>} keyed, keyless, conflicting, redundant, malformed, rewritten
 */
async function seedDisposableCitationKeyRecords(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const seed = async (title, citationKey, extra = '') => {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = Zotero.Libraries?.userLibraryID || 1;
    item.setField('title', title);
    item.setField('date', '2026');
    if (citationKey) item.setField('citationKey', citationKey);
    if (extra) item.setField('extra', extra);
    await item.saveTx();
    return item;
  };
  return [
    await seed('Paper Reconciler E2E Natively Keyed Record', CITATION_KEY_SEED),
    await seed('Paper Reconciler E2E Keyless Record', ''),
    await seed('Paper Reconciler E2E Conflicting Keys Record', CITATION_KEY_CONFLICT.fieldKey,
      `Citation Key: ${CITATION_KEY_CONFLICT.extraKey}`),
    await seed('Paper Reconciler E2E Redundant Key Line Record', CITATION_KEY_SUPERSEDED.redundantKey,
      `${CITATION_KEY_SUPERSEDED.keptLine}\nCitation Key: ${CITATION_KEY_SUPERSEDED.redundantKey}`),
    await seed('Paper Reconciler E2E Malformed Extra Key Record', '',
      `Citation Key: ${CITATION_KEY_SUPERSEDED.malformedKey}\n${CITATION_KEY_SUPERSEDED.keptLine}`),
    await seed('Paper Reconciler E2E Rewritten By 0.2.0 Record', CITATION_KEY_SUPERSEDED.rewrittenFieldKey,
      `Citation Key: ${CITATION_KEY_SUPERSEDED.rewrittenExtraKey}\n${CITATION_KEY_SUPERSEDED.keptLine}`)
  ];
}

async function scanCitationKeys(rootContext, items) {
  const snapshots = [];
  for (const item of items) {
    snapshots.push(await rootContext.zoteroItemToHealthSnapshot.call(rootContext, item, new Map(), {}));
  }
  const plan = await rootContext.PaperReconcilerCore.createHealthScan({
    items: snapshots,
    scope: { kind: 'selection', libraryID: snapshots[0]?.libraryID ?? null, itemCount: snapshots.length }
  });
  const actions = (plan.actions || []).filter((action) => action.category === 'citationKeys'
    && !(action.changes || []).every((change) => change.kind === 'reportOnly'));
  return { plan, snapshots, actions };
}

// Whether a plan entry -- an action or an issue -- names the item.
const namesItem = (item) => (entry) => (entry.itemRefs || []).some((ref) => ref.key === item?.key);

// The writing actions a citation-key scan offered one item.
const offeredTo = (scan, item) => scan.actions.filter(namesItem(item));

const changeKinds = (actions) => actions.flatMap((action) => (action.changes || []).map((change) => change.kind));

// The conflicting record's finding: how many were reported for it, with what keys, and how many
// writes were offered to it, which must be none.
function readCitationKeyConflict(scan, item) {
  const reported = (scan.plan.issues || [])
    .filter((issue) => issue.title === 'Conflicting citation keys' && namesItem(item)(issue));
  return {
    reported: reported.length,
    fieldKey: `${reported[0]?.evidence?.fieldKey ?? ''}`,
    extraKey: `${reported[0]?.evidence?.extraKey ?? ''}`,
    writesOffered: offeredTo(scan, item).length
  };
}

/**
 * Whether the superseded-line half of the citation-key leg passed: each record offered exactly
 * its removal, the removed line gone, the other line and the field as they should be.
 *
 * @param {object} superseded readSupersededLines' result after the apply
 * @returns {boolean}
 */
function supersededLinesOk(superseded = {}) {
  const { redundantKey, rewrittenFieldKey, keptLine } = CITATION_KEY_SUPERSEDED;
  return allHold([
    () => JSON.stringify(superseded.redundantKinds) === JSON.stringify(['removeExtraLines']),
    () => JSON.stringify(superseded.malformedKinds) === JSON.stringify(['setFields', 'removeExtraLines']),
    () => superseded.redundantKeyAfter === redundantKey,
    () => superseded.redundantExtraAfter === keptLine,
    () => superseded.malformedProposedKey !== '',
    () => superseded.malformedKeyAfter === superseded.malformedProposedKey,
    () => superseded.malformedExtraAfter === keptLine,
    () => JSON.stringify(superseded.rewrittenKinds) === JSON.stringify(['removeExtraLines']),
    () => superseded.rewrittenConflicts === 0,
    () => superseded.rewrittenKeyAfter === rewrittenFieldKey,
    () => superseded.rewrittenExtraAfter === keptLine
  ]);
}

// The citation key one item is offered, or "".
function proposedCitationKey(actions) {
  const write = actions.flatMap((action) => action.changes || [])
    .find((change) => change.kind === 'setFields' && change.fields?.citationKey);
  return write ? `${write.fields.citationKey}` : '';
}

// The three records carrying a superseded Extra line, as the first scan saw them and, once
// `after` is set, as the host holds them after the apply.
function readSupersededLines(scan, { redundant, malformed, rewritten }, after = false) {
  const offered = {
    redundantKinds: changeKinds(offeredTo(scan, redundant)),
    malformedKinds: changeKinds(offeredTo(scan, malformed)),
    malformedProposedKey: proposedCitationKey(offeredTo(scan, malformed)),
    rewrittenKinds: changeKinds(offeredTo(scan, rewritten)),
    rewrittenConflicts: readCitationKeyConflict(scan, rewritten).reported
  };
  if (!after) return offered;
  const read = (item, field) => `${item.getField(field) || ''}`;
  return {
    ...offered,
    redundantKeyAfter: read(redundant, 'citationKey'),
    redundantExtraAfter: read(redundant, 'extra'),
    malformedKeyAfter: read(malformed, 'citationKey'),
    malformedExtraAfter: read(malformed, 'extra'),
    rewrittenKeyAfter: read(rewritten, 'citationKey'),
    rewrittenExtraAfter: read(rewritten, 'extra')
  };
}

/**
 * Scan the seeded records, apply what it offers, read the results back, rescan.
 *
 * Runs the real snapshot builder, the real scan and the real apply: the keyed record must be left
 * alone, the keyless one offered a setFields write, that write applied and read back off the
 * field, Extra untouched, and a second scan quiet; the conflicting record must be reported and
 * offered nothing; the redundant, malformed and rewritten records must lose their superseded Extra
 * line and keep the other one, and the rewritten one must not read as a conflict.
 *
 * @param {object} rootContext the plugin object: snapshot builder, core scan and `Zotero`
 * @param {object[]} items the records seedDisposableCitationKeyRecords returned
 * @param {Function} applyPlan applyRepairPlan
 * @returns {Promise<object>} what each step measured, with `ran` false when the host cannot scan
 */
async function readCitationKeyOutcome(rootContext, items, applyPlan) {
  if (typeof rootContext.zoteroItemToHealthSnapshot !== 'function'
    || typeof rootContext.PaperReconcilerCore?.createHealthScan !== 'function') {
    return { ran: false, reason: 'snapshot builder or health scan unavailable' };
  }
  const [keyed, keyless, conflicting, redundant, malformed, rewritten] = items;
  const supersededRecords = { redundant, malformed, rewritten };
  const first = await scanCitationKeys(rootContext, items);
  const offeredToKeyless = offeredTo(first, keyless);
  const outcome = {
    ran: true,
    snapshotKey: `${first.snapshots[0]?.citationKey ?? ''}`,
    offeredToKeyed: offeredTo(first, keyed).length,
    offeredToKeyless: offeredToKeyless.length,
    proposedKey: proposedCitationKey(offeredToKeyless),
    proposedKinds: changeKinds(offeredToKeyless),
    conflict: readCitationKeyConflict(first, conflicting),
    superseded: readSupersededLines(first, supersededRecords)
  };
  if (!outcome.proposedKey) return outcome;
  const byRef = new Map(items.map((item) => [itemRefKey(itemRef(item)), item]));
  const selected = [keyless, redundant, malformed, rewritten].flatMap((item) => offeredTo(first, item));
  const summary = await applyPlan({
    plan: first.plan,
    selectedActionIDs: selected.map((action) => action.id),
    runtime: makeApplyRuntime(rootContext, byRef)
  });
  const second = await scanCitationKeys(rootContext, items);
  return {
    ...outcome,
    applied: summary.applied,
    failed: summary.failed,
    writtenKey: `${keyless.getField('citationKey') || ''}`,
    extraAfter: `${keyless.getField('extra') || ''}`,
    superseded: readSupersededLines(first, supersededRecords, true),
    secondScanWrites: second.actions.length
  };
}

// The review collection. "Add to review collection" used to be reported applied while nothing was
// written, because the applier skipped the write when the runtime had no hook and none did. What
// only a host can settle: that a collection created inside the action's transaction is committed
// with it, that Zotero accepts the item's membership change on save(), that the membership reads
// back through the snapshot builder so a second scan offers nothing, and that Zotero's Undo of the
// filings puts the collection the first one created in the Trash.
const REVIEW_COLLECTION_RECORDS = 2;
// Zotero dates a save to the whole second (db.js, _transactionDate), so a seed and a filing in the
// same second would read as "kept" whatever the filing did. The seed gives each record a Date
// Modified years in the past, which only a filing that leaves it alone can still show. Zotero
// keeps a Date Modified a save is given (item.js:1652-1656, 10.0.6).
const REVIEW_COLLECTION_SEEDED_AT = '2020-01-01 00:00:00';

/**
 * Seed unfiled journal articles for the review-collection leg.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object[]>} REVIEW_COLLECTION_RECORDS saved items in no collection
 */
async function seedDisposableUnfiledRecords(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const items = [];
  for (let index = 0; index < REVIEW_COLLECTION_RECORDS; index += 1) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = Zotero.Libraries?.userLibraryID || 1;
    item.setField('title', `Paper Reconciler E2E Unfiled Record ${index + 1}`);
    item.setField('date', '2026');
    item.dateModified = REVIEW_COLLECTION_SEEDED_AT;
    await item.saveTx();
    items.push(item);
  }
  return items;
}

async function scanReviewCollection(rootContext, items) {
  const snapshots = [];
  for (const item of items) {
    snapshots.push(await rootContext.zoteroItemToHealthSnapshot.call(rootContext, item, new Map(), {}));
  }
  const plan = await rootContext.PaperReconcilerCore.createHealthScan({
    items: snapshots,
    scope: { kind: 'selection', libraryID: snapshots[0]?.libraryID ?? null, itemCount: snapshots.length }
  });
  const actions = (plan.actions || []).filter((action) => (action.changes || [])
    .some((change) => change.kind === 'addToReviewCollection'));
  return { plan, actions };
}

/**
 * Scan the unfiled records, apply the review-collection actions, read the collections back.
 *
 * @param {object} rootContext the plugin object: snapshot builder, core scan and `Zotero`
 * @param {object[]} items the records seedDisposableUnfiledRecords returned
 * @param {Function} applyPlan applyRepairPlan
 * @returns {Promise<object>} what each step measured, with `ran` false when the host cannot scan
 */
async function readReviewCollectionOutcome(rootContext, items, applyPlan) {
  if (!canScanForReview(rootContext)) return { ran: false, reason: 'snapshot builder or health scan unavailable' };
  const first = await scanReviewCollection(rootContext, items);
  const names = reviewCollectionNames(first.actions);
  const byRef = new Map(items.map((item) => [itemRefKey(itemRef(item)), item]));
  const Zotero = getZotero(rootContext);
  // Filing an item leaves its stored Date Modified alone, as Zotero's own add-to-collection does
  // (collection.js:414, 10.0.6). Read from the database, not the loaded item, before and after.
  const datesReadable = typeof Zotero?.DB?.valueQueryAsync === 'function';
  const storedDates = () => Promise.all(items.map((item) => (datesReadable
    ? Zotero.DB.valueQueryAsync('SELECT dateModified FROM items WHERE itemID=?', [item.id])
    : null)));
  const datesBefore = await storedDates();
  const summary = await applyPlan({
    plan: first.plan,
    selectedActionIDs: first.actions.map((action) => action.id),
    runtime: makeApplyRuntime(rootContext, byRef)
  });
  const datesAfter = await storedDates();
  const named = collectionsNamed(Zotero, names, items[0]?.libraryID ?? null);
  const collectionID = named.length === 1 ? named[0].id : null;
  const second = await scanReviewCollection(rootContext, items);
  return {
    ran: true,
    offered: first.actions.length,
    collectionNames: names,
    applied: summary.applied,
    failed: summary.failed,
    errors: (summary.results || []).filter((result) => result.status === 'failed').map((result) => `${result.error}`),
    collectionsNamed: named.length,
    filed: filedCount(items, collectionID),
    secondScanOffers: second.actions.length,
    ...reviewDateCounts(datesReadable, datesBefore, datesAfter),
    undo: await reviewCollectionAcrossUndo(rootContext, items, collectionID, summary.applied)
  };
}

/**
 * How many of the records are in the collection, by Zotero's own reading of each, counting a
 * collection in the Trash: getCollections leaves one out unless asked (item.js:4909-4921, 10.0.10),
 * and Undo of the filing that created the collection trashes it.
 *
 * @param {object[]} items Zotero items
 * @param {number|null} collectionID the collection, or null where none was found
 * @returns {number}
 */
function filedCount(items, collectionID) {
  return items.filter((item) => collectionID !== null && (item.getCollections?.(true) || []).includes(collectionID)).length;
}

/**
 * The created collection across Zotero's Undo and Redo of the filings. Undo records only changes to
 * objects that existed before (undoHistory.js:26-43, 10.0.10), so the collection the first filing
 * created survived its Undo; the lookup stages the creation (bootstrap.js stageUndoOfCreation), and
 * this is the host saying whether that worked. One undo step per applied action, the last first,
 * each step's action read before it is taken back; the collection and the filings are read between
 * the last Undo and the first Redo, because Redo puts both back. Redo runs last, so the filed
 * records are what stays. Not run where the host has no Redo; legsNotRun names a host result
 * without it.
 *
 * @param {object} rootContext the e2e host
 * @param {object[]} items the filed Zotero items
 * @param {number|null} collectionID the created collection, or null where none was found
 * @param {number} steps how many filings were applied, one undo step each
 * @returns {Promise<object>} `ran`, and where it ran each step's action, Undo's and Redo's results,
 *   and the collection's place in the Trash and the records' filing after each
 */
async function reviewCollectionAcrossUndo(rootContext, items, collectionID, steps) {
  const Zotero = getZotero(rootContext);
  if (collectionID === null || typeof Zotero?.UndoHistory?.redo !== 'function') return { ran: false };
  const trashed = () => Zotero.Collections.get(collectionID)?.deleted ?? null;
  const { actions, undone } = await undoSteps(rootContext, steps);
  const trashedAfterUndo = trashed();
  const filedAfterUndo = filedCount(items, collectionID);
  const redone = [];
  for (let step = 0; step < steps; step += 1) redone.push(await Zotero.UndoHistory.redo());
  return {
    ran: true,
    expectedAction: repairUndoAction(rootContext) || null,
    actions,
    undone,
    trashedAfterUndo,
    filedAfterUndo,
    redone,
    trashedAfterRedo: trashed(),
    filedAfterRedo: filedCount(items, collectionID)
  };
}

// `steps` of Zotero's Undo, each step's action read before it is taken back.
async function undoSteps(rootContext, steps) {
  const actions = [];
  const undone = [];
  for (let step = 0; step < steps; step += 1) {
    actions.push(readUndoEntry(rootContext)?.action ?? null);
    undone.push(await getZotero(rootContext).UndoHistory.undo());
  }
  return { actions, undone };
}

// The undo action a repair stages, as the plugin object or the test host carries it.
function repairUndoAction(rootContext) {
  return rootContext.UNDO_ACTION_REPAIR_METADATA || rootContext.PaperReconciler?.UNDO_ACTION_REPAIR_METADATA;
}

function canScanForReview(rootContext) {
  return typeof rootContext.zoteroItemToHealthSnapshot === 'function'
    && typeof rootContext.PaperReconcilerCore?.createHealthScan === 'function';
}

function reviewCollectionNames(actions) {
  return [...new Set(actions.flatMap((action) => (action.changes || [])
    .filter((change) => change.kind === 'addToReviewCollection')
    .map((change) => `${change.collectionName}`)))];
}

// The library's collections carrying the one name the scan offered, or none when it offered more.
function collectionsNamed(Zotero, names, libraryID) {
  return names.length === 1 && typeof Zotero?.Collections?.getByLibrary === 'function'
    ? Zotero.Collections.getByLibrary(libraryID).filter((collection) => collection.name === names[0])
    : [];
}

function reviewDateCounts(datesReadable, datesBefore, datesAfter) {
  return {
    datesReadable,
    datesSeededInPast: datesReadable
      ? datesBefore.filter((date) => `${date}` === REVIEW_COLLECTION_SEEDED_AT).length
      : null,
    datesKept: datesReadable
      ? datesBefore.filter((date, index) => date !== false && date !== null && `${date}` === `${datesAfter[index]}`).length
      : null
  };
}

// The rollback. A repair action that throws rolls its transaction back, but Zotero leaves loaded
// items as the action left them (xpcom/undoHistory.js:394, 10.0.6), and the next save of one
// writes whatever it still has changed. The probe modifies a record's DOI, then fails on a ref
// that resolves to nothing; a second action retitles the same record. What only a host can settle:
// that bootstrap's discardUnsavedChanges -- Zotero's own reload and flag clearing -- really puts a
// live item back, so the retitle writes the title alone. The stored rows are read with SQL rather
// than off the loaded item, which is the thing under test.
const ROLLBACK_SEED = Object.freeze({
  title: 'Paper Reconciler E2E Rollback Record',
  retitle: 'Paper Reconciler E2E Rollback Record (retitled)',
  doi: '10.5555/paper-reconciler-rollback-kept',
  failedDOI: '10.5555/paper-reconciler-rollback-failed'
});
// A key no item can have: Zotero keys are eight characters from an alphabet without these letters.
const ROLLBACK_MISSING_KEY = 'NOSUCHITEM';

/**
 * Seed the record the rollback leg probes.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object>} one saved journal article
 */
async function seedDisposableRollbackRecord(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const item = new Zotero.Item('journalArticle');
  item.libraryID = Zotero.Libraries?.userLibraryID || 1;
  item.setField('title', ROLLBACK_SEED.title);
  item.setField('DOI', ROLLBACK_SEED.doi);
  await item.saveTx();
  return item;
}

function rollbackProbePlan(item) {
  const ref = itemRef(item);
  const action = (id, label, changes) => ({ id, category: 'metadata', risk: 'safe', label, itemRefs: [ref], changes });
  return {
    id: 'e2e-rollback-probe',
    scope: { kind: 'selection', libraryID: ref.libraryID, itemCount: 1 },
    summary: { issueCount: 0, actionCount: 2, byCategory: { metadata: 2 } },
    issues: [],
    actions: [
      action('rollback-fails', 'Modifies the record, then fails', [
        { kind: 'setFields', itemRef: ref, fields: { DOI: ROLLBACK_SEED.failedDOI } },
        { kind: 'setFields', itemRef: { key: ROLLBACK_MISSING_KEY, libraryID: ref.libraryID }, fields: { DOI: ROLLBACK_SEED.failedDOI } }
      ]),
      action('rollback-retitles', 'Retitles the same record', [
        { kind: 'setFields', itemRef: ref, fields: { title: ROLLBACK_SEED.retitle } }
      ])
    ]
  };
}

async function storedField(Zotero, item, field) {
  const value = await Zotero.DB.valueQueryAsync(
    'SELECT value FROM itemData JOIN itemDataValues USING (valueID) WHERE itemID=? AND fieldID=?',
    [item.id, Zotero.ItemFields.getID(field)]
  );
  return value === false || value === null || value === undefined ? '' : `${value}`;
}

/**
 * Apply the rollback probe and read the record back, from the database and as loaded.
 *
 * @param {object} rootContext the plugin object: `Zotero` and discardUnsavedChanges
 * @param {object} item the record seedDisposableRollbackRecord returned
 * @param {Function} applyPlan applyRepairPlan
 * @returns {Promise<object>} what was measured, with `ran` false when the host cannot put items back
 */
async function readRollbackOutcome(rootContext, item, applyPlan) {
  const Zotero = getZotero(rootContext);
  const unavailable = rollbackUnavailable(rootContext, Zotero);
  if (unavailable) return { ran: false, reason: unavailable };
  const plan = rollbackProbePlan(item);
  const summary = await applyPlan({
    plan,
    selectedActionIDs: plan.actions.map((action) => action.id),
    runtime: makeApplyRuntime(rootContext, new Map([[itemRefKey(itemRef(item)), item]]))
  });
  const results = summary.results || [];
  return {
    ran: true,
    statuses: results.map((result) => result.status),
    errors: results.filter((result) => result.status !== 'applied').map((result) => `${result.error || result.reason}`),
    storedDOI: await storedField(Zotero, item, 'DOI'),
    storedTitle: await storedField(Zotero, item, 'title'),
    loadedDOI: `${item.getField('DOI') || ''}`
  };
}

// Why this host cannot run the rollback leg, or null when it can.
function rollbackUnavailable(rootContext, Zotero) {
  if (typeof rootContext.discardUnsavedChanges !== 'function') return 'the host offers no discardUnsavedChanges';
  if (typeof Zotero?.DB?.valueQueryAsync !== 'function' || typeof Zotero?.ItemFields?.getID !== 'function') {
    return 'the stored fields cannot be read back';
  }
  return null;
}

// Notice batching. An apply holds each change's notices in a Zotero.Notifier.Queue and
// delivers them in batches, item changes one record per notice. What only a host can settle: that
// a real Queue keeps the `_queue[type][event] = {ids, data}` the delivery reads and rewrites, and
// that the UI then hears each changed record exactly once, alone, in change order -- never while
// one of the apply's transactions is open, when a listener's queries would read an uncommitted
// change.
const NOTICE_RECORDS = 4;

/**
 * Seed the records the notice leg retitles.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object[]>} NOTICE_RECORDS saved journal articles
 */
async function seedDisposableNoticeRecords(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const items = [];
  for (let index = 0; index < NOTICE_RECORDS; index += 1) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = Zotero.Libraries?.userLibraryID || 1;
    item.setField('title', `Paper Reconciler E2E Notice Record ${index + 1}`);
    await item.saveTx();
    items.push(item);
  }
  return items;
}

function noticeProbePlan(items) {
  const actions = items.map((item, index) => {
    const ref = itemRef(item);
    return {
      id: `notice-retitle-${index}`,
      category: 'metadata',
      risk: 'safe',
      label: `Retitle notice record ${index + 1}`,
      itemRefs: [ref],
      changes: [{ kind: 'setFields', itemRef: ref, fields: { title: `Paper Reconciler E2E Notice Record ${index + 1} (retitled)` } }]
    };
  });
  return {
    id: 'e2e-notice-probe',
    scope: selectionScopeOf(items),
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

/**
 * Retitle the seeded records through an apply that batches its notices, and listen to what the UI
 * is told.
 *
 * @param {object} rootContext the plugin object: `Zotero` and noticeDeliveryRuntime
 * @param {object[]} items the records seedDisposableNoticeRecords returned
 * @param {Function} applyPlan applyRepairPlan
 * @returns {Promise<object>} what was heard, with `ran` false when the host holds no notices
 */
async function readNoticeBatchingOutcome(rootContext, items, applyPlan) {
  const Zotero = getZotero(rootContext);
  const runtime = makeApplyRuntime(rootContext, new Map(items.map((item) => [itemRefKey(itemRef(item)), item])));
  if (typeof runtime.createNotifierQueue !== 'function' || typeof runtime.deliverNotices !== 'function') {
    return { ran: false, reason: 'this host holds no notices' };
  }
  if (typeof Zotero?.Notifier?.registerObserver !== 'function') {
    return { ran: false, reason: 'this host cannot be listened to' };
  }
  const deliveries = recordNoticeDeliveries(runtime);
  const isApplyTransactionOpen = trackApplyTransactions(runtime);
  const indexByID = new Map(items.map((item, index) => [item.id, index]));
  const heard = [];
  const observerID = Zotero.Notifier.registerObserver({
    notify(event, type, ids) {
      if (event !== 'modify' || type !== 'item') return;
      const ours = ids.filter((id) => indexByID.has(id));
      if (ours.length) heard.push({ ours, total: ids.length, insideApplyTransaction: isApplyTransactionOpen() });
    }
  }, ['item'], 'paper-reconciler-e2e-notices');
  let summary;
  try {
    const plan = noticeProbePlan(items);
    summary = await applyPlan({ plan, selectedActionIDs: plan.actions.map((action) => action.id), runtime });
  } finally {
    Zotero.Notifier.unregisterObserver(observerID);
  }
  return noticeBatchingOutcome(summary, deliveries, heard, indexByID);
}

// What each delivery carried and committed, as the runtime reports it.
function recordNoticeDeliveries(runtime) {
  // The leg is about how a batch is delivered. There is no schedule left to defeat -- every
  // change is held until the apply ends -- so the clock is here only because the runtime reports a
  // delivery's cost from it.
  let clock = 0;
  runtime.now = () => clock;
  const batchSizes = [];
  const commitCounts = [];
  runtime.onNoticeDelivery = ({ changes, commits }) => {
    batchSizes.push(changes);
    commitCounts.push(commits ?? null);
  };
  const deliverNotices = runtime.deliverNotices;
  runtime.deliverNotices = async (queues, trigger) => {
    const reported = await deliverNotices(queues, trigger);
    clock += 1000;
    return reported;
  };
  return { batchSizes, commitCounts };
}

// Whether one of the apply's transactions is open, as the runtime runs them.
function trackApplyTransactions(runtime) {
  // The apply's own transactions only: Zotero.DB.inTransaction() is true for Zotero's background
  // transactions too, which say nothing about this apply.
  let applyTransactionOpen = false;
  const runTx = runtime.runTx;
  runtime.runTx = async (fn) => {
    applyTransactionOpen = true;
    try { return await runTx(fn); } finally { applyTransactionOpen = false; }
  };
  return () => applyTransactionOpen;
}

function noticeBatchingOutcome(summary, { batchSizes, commitCounts }, heard, indexByID) {
  const results = summary.results || [];
  return {
    ran: true,
    applied: summary.applied,
    failed: summary.failed,
    errors: results.filter((result) => result.status === 'failed').map((result) => `${result.error}`),
    // The corpus: how many changes each delivery carried, and how many commits it made of them.
    batchSizes,
    commitCounts,
    heardOrder: heard.flatMap((notice) => notice.ours.map((id) => indexByID.get(id))),
    // What the design buys: the whole apply arrives as ONE `modify`/`item` notice naming every
    // record. `noticesHeard` is the count of those notices, so a host that went back to one per
    // item reads as the number of records rather than as 1.
    noticesHeard: heard.length,
    itemsPerNotice: heard.map((notice) => notice.total),
    heardInsideApplyTransaction: heard.filter((notice) => notice.insideApplyTransaction).length
  };
}

// What the merge was supposed to carry, read back off the survivor in the host rather than from
// the plan. The plan saying it would write a field and Zotero accepting that write are two
// different claims, and only the second one matters here.
const CARRIED_FIELDS = Object.freeze(['abstractNote', 'url', 'extra']);
const KEPT_FIELDS = Object.freeze(['publicationTitle', 'volume', 'issue', 'pages']);

function readMergeOutcome(plan, duplicatesByRef) {
  const change = (plan.actions || [])
    .flatMap((action) => action.changes || [])
    .find((entry) => entry.kind === 'mergeDuplicateItems');
  if (!change) return { planned: false };
  const survivor = duplicatesByRef.get(itemRefKey(change.survivor));
  const read = (field) => `${survivor?.getField?.(field) ?? ''}`;
  return {
    planned: true,
    survivorKey: change.survivor?.key || null,
    plannedUpdates: Object.keys(change.updates || {}).sort(),
    carried: Object.fromEntries(CARRIED_FIELDS.map((field) => [field, read(field)])),
    kept: Object.fromEntries(KEPT_FIELDS.map((field) => [field, read(field)]))
  };
}

// Reads back what the Edit menu would show. Fluent formats lazily, so resolving the message is
// the only evidence it exists; a headless run never builds the menu that would do it otherwise.
function readUndoEntry(rootContext) {
  const Zotero = getZotero(rootContext);
  try {
    const entry = Zotero?.UndoHistory?.getUndoAction?.();
    if (!entry?.action) return null;
    return { action: entry.action, actionArgs: entry.actionArgs ?? null, label: undoLabelOf(Zotero, entry) };
  } catch (_error) {
    return null;
  }
}

// The entry's label as Fluent formats it, or null when it cannot.
function undoLabelOf(Zotero, entry) {
  try {
    return Zotero?.ftl?.formatValueSync?.(entry.action, entry.actionArgs || {}) ?? null;
  } catch (_error) {
    return null;
  }
}

// An entry counts only if it is the action we expect and its label resolved. Fluent returns null
// for a message it cannot find, so a renamed FTL key, a locale left out of the XPI, or
// addResourceIds never being called all show up here rather than passing unnoticed.
function undoEntryMatches(entry, expectedAction) {
  if (!expectedAction) return false;
  if (entry?.action !== expectedAction) return false;
  return typeof entry.label === 'string' && entry.label.length > 0;
}

// One of bootstrap's own functions, called as a user's apply calls it. Throwing where it is missing
// makes applyRepairPlan stop at a failure rather than carry on without it.
function bootstrapOwn(rootContext, name) {
  return (...args) => {
    if (typeof rootContext[name] !== 'function') throw new Error(`${name} is unavailable`);
    return rootContext[name](...args);
  };
}

function makeApplyRuntime(rootContext, itemsByRef) {
  const itemByID = (id) => getZotero(rootContext)?.Items?.get?.(id) || null;
  return {
    getItemByRef: (ref) => itemsByRef.get(itemRefKey(ref)) || null,
    getItemByID: itemByID,
    // Zotero's setType takes an itemTypeID, not a name (xpcom/data/item.js:442).
    resolveItemTypeID: (typeName) => getZotero(rootContext)?.ItemTypes?.getID?.(typeName) || null,
    runTx: async (fn) => {
      const Zotero = getZotero(rootContext);
      if (typeof Zotero?.DB?.executeTransaction !== 'function') return fn();
      // Never joins on Zotero.DB.inTransaction(): that is true for Zotero's own transactions too.
      // A merge nested in a repair action is joined by applyRepairPlan; see runZoteroTransaction.
      return Zotero.DB.executeTransaction(fn);
    },
    // Without this the driver applies repairs and stages nothing, so undo reads as exercised
    // when it is not: measured against Zotero 10.0.1, stageAction was never called at all and
    // the undo stack stayed empty while the plan applied cleanly.
    stageUndoAction: (action, actionArgs) => rootContext.stageUndoAction?.(action, actionArgs),
    // Bootstrap's own lookup, not a copy, so the leg measures the code a user's scan runs.
    findOrCreateCollection: bootstrapOwn(rootContext, 'findOrCreateCollection'),
    // Bootstrap's own, as findOrCreateCollection is. Throwing where it is missing makes
    // applyRepairPlan stop at a failure rather than carry on over dirty items.
    discardUnsavedChanges: bootstrapOwn(rootContext, 'discardUnsavedChanges'),
    // The runtime it is handed already carries a getItemByID -- applyRepairPlan's, which records
    // what the merge fetches -- so it is passed through as it is.
    applyMergePlans: (plans, runtime) => {
      const apply = rootContext.applyMergePlans || rootContext.PaperReconciler?.applyMergePlans;
      if (typeof apply !== 'function') throw new Error('applyMergePlans is unavailable');
      return apply(plans, runtime);
    },
    // Bootstrap's own, so a previewed PDF merge is re-verified and its trashed copy's children
    // re-homed exactly as a user's apply does it. Missing, the PDF change is refused.
    attachmentFingerprint: bootstrapOwn(rootContext, 'attachmentFingerprintNow'),
    moveAttachmentChildren: bootstrapOwn(rootContext, 'moveAttachmentChildren'),
    // Bootstrap's own, as above: a record merge gives the trashed record's relations to the kept
    // one and rewrites the links in the notes it moves, exactly as a user's apply does.
    moveRelations: bootstrapOwn(rootContext, 'moveRelations'),
    replaceNoteItemKey: bootstrapOwn(rootContext, 'replaceNoteItemKey'),
    // Bootstrap's own, so a merge that would drop a value keeps it in the note a user's would.
    buildMergeNote: bootstrapOwn(rootContext, 'buildMergeNote'),
    // Bootstrap's own, so the note is staged for Undo as a user's merge stages it.
    stageUndoOfCreation: bootstrapOwn(rootContext, 'stageUndoOfCreation'),
    // Bootstrap's own notice batching, so every leg's apply is heard as a user's would be.
    ...(typeof rootContext.noticeDeliveryRuntime === 'function' ? rootContext.noticeDeliveryRuntime() : {})
  };
}

// ---------------------------------------------------------------------------------------------
// The PDF-merge leg. A duplicate group whose records each hold the same PDF is the one shape where
// a merge trashes an attachment, and the only one no other leg reaches: the duplicate pair above
// has no attachments, so its apply never carries a mergeAttachmentMetadata change at all. The
// change is built by the library scan (core/health.js duplicatePdfChange) from bootstrap's own
// snapshots, so the leg runs the user's route end to end: hydrateHealthItems, createHealthScan,
// and bootstrap's repairApplyRuntime. Three things are asserted against what Zotero stored:
//
// - exactly the previewed copy survives, and every other copy is trashed -- the merge once chose a
//   copy of its own as well, and when the two choices differed both copies went to the trash;
// - every annotation ends on the kept copy -- a trashed copy used to take its annotations with it,
//   where Zotero's own merge moves them (mergeItems.mjs doMerge, through Items.moveChildItems);
// - the kept copy records each trashed one as replaced (dc:replaces), as Zotero's merge does.
//
// Each PDF carries an annotation, so the leg does not depend on which copy the preview keeps.

// Text long enough to clear PDF_TEXT_FINGERPRINT_MIN_LENGTH (100 normalized characters), so the two
// copies are matched by their text, which is how the scan matches them in a real library.
const PDF_MERGE_TEXT = 'Paper Reconciler disposable end to end test. This is the extracted text of one '
  + 'paper stored twice, once under each of two duplicate records, so that a merge has two copies '
  + 'of the same file to choose between and must keep exactly one of them.';
const PDF_MERGE_FILENAME = 'paper-reconciler-e2e.pdf';
const PDF_MERGE_RECORDS = 2;
const PDF_MERGE_FULLER_FIELDS = Object.freeze({
  publicationTitle: 'Paper Reconciler E2E Journal',
  volume: '9',
  issue: '1',
  pages: '11-19'
});

function joinPath(dir, name) {
  return typeof PathUtils !== 'undefined' && typeof PathUtils.join === 'function' ? PathUtils.join(dir, name) : `${dir}/${name}`;
}

/**
 * An indexed PDF on a record, written as Zotero itself leaves one: the route bench-driver.js
 * seedSyntheticAttachments uses. The attachment item, a zero-byte file written before any text
 * (createDirectoryForItem empties the directory it makes), then the text through setItemContent
 * (fulltext.js:1079 in 10.0.6); processSyncedContentNow, which indexes it, is the caller's, once.
 *
 * @param {object} Zotero the host
 * @param {object} record the parent, saved
 * @param {{title: string, filename: string, text: string}} pdfFields
 * @returns {Promise<object>} the saved attachment
 */
async function seedIndexedPdf(Zotero, record, { title, filename, text }) {
  const pdf = new Zotero.Item('attachment');
  pdf.libraryID = record.libraryID;
  pdf.parentID = record.id;
  pdf.attachmentLinkMode = Zotero.Attachments.LINK_MODE_IMPORTED_FILE;
  pdf.attachmentContentType = 'application/pdf';
  pdf.attachmentPath = `storage:${filename}`;
  pdf.setField('title', title);
  await pdf.saveTx();
  const dir = await Zotero.Attachments.createDirectoryForItem(pdf);
  await Zotero.File.putContentsAsync(joinPath(dir, filename), '');
  await Zotero.Fulltext.setItemContent(record.libraryID, pdf.key, { content: text, indexedPages: 1, totalPages: 1 }, 0);
  return pdf;
}

/**
 * Seed two duplicate records, each with the same indexed PDF and one highlight on it.
 *
 * The PDF is written as Zotero itself leaves an indexed attachment, the route bench-driver.js
 * seedSyntheticAttachments uses: the attachment item, a zero-byte file written before any text
 * (createDirectoryForItem empties the directory it makes), then the text through setItemContent and
 * processSyncedContentNow (fulltext.js:1079, :1254 in 10.0.6). A fully indexed attachment's text
 * getter reads that cache rather than the file (item.js:4183), so the empty file is never parsed.
 * The annotation follows Zotero's own test helper createAnnotation (test/content/support.js:1184).
 *
 * @param {object} rootContext the plugin object, with `Zotero`
 * @returns {Promise<{records: object[], pdfs: object[], annotations: object[]}>} in seed order
 */
async function seedDisposablePdfDuplicatePair(rootContext) {
  const Zotero = getZotero(rootContext);
  const libraryID = Zotero.Libraries.userLibraryID;
  const records = [];
  const pdfs = [];
  const annotations = [];
  for (let index = 0; index < PDF_MERGE_RECORDS; index += 1) {
    const record = new Zotero.Item('journalArticle');
    record.libraryID = libraryID;
    record.setField('title', 'Paper Reconciler Disposable E2E PDF Duplicate');
    record.setField('date', '2026');
    record.setField('DOI', '10.5555/paper-reconciler-e2e-pdf-duplicate');
    // The second record is the one the merge keeps, and the first goes to the Trash, while the
    // preview, with the two copies tied, keeps the copy it meets first: the FIRST record's. That
    // is the shape that lost both copies, when the merge kept the survivor's own copy on the same
    // tie and the preview's change then trashed it. Which record is kept follows the kept-record
    // order (core/duplicates.js), whose default keeps the more recently added, so the first record
    // is dated earlier: seeded in the same second, the two would tie, and the item key would decide.
    if (index === PDF_MERGE_RECORDS - 1) {
      for (const [field, value] of Object.entries(PDF_MERGE_FULLER_FIELDS)) record.setField(field, value);
    } else {
      record.setField('dateAdded', SEEDED_EARLIER);
    }
    await record.saveTx();

    // The survivor's copy sorts first by title. Zotero lists a record's attachments by title by
    // default (item.js:4280, 10.0.6), so the merge before the fix, choosing on a size tie by that
    // order, kept the survivor's own copy while the preview kept the other -- and between them
    // they trashed both. With equal titles the two happened to agree and the defect stayed hidden.
    const title = index === PDF_MERGE_RECORDS - 1 ? 'Accepted Manuscript PDF' : 'Full Text PDF';
    const pdf = await seedIndexedPdf(Zotero, record, { title, filename: PDF_MERGE_FILENAME, text: PDF_MERGE_TEXT });

    const annotation = new Zotero.Item('annotation');
    annotation.libraryID = libraryID;
    annotation.parentID = pdf.id;
    annotation.annotationType = 'highlight';
    annotation.annotationText = `Highlight made on copy ${index + 1}`;
    annotation.annotationComment = `A note on copy ${index + 1}`;
    annotation.annotationColor = '#ffd400';
    annotation.annotationPageLabel = '1';
    annotation.annotationSortIndex = `00000|00010${index}|00000`;
    annotation.annotationPosition = JSON.stringify({ pageIndex: 0, rects: [[314.4, 412.8, 556.2, 609.6]] });
    await annotation.saveTx();

    records.push(record);
    pdfs.push(pdf);
    annotations.push(annotation);
  }
  await Zotero.Fulltext.processSyncedContentNow();
  return { records, pdfs, annotations };
}

async function storedRows(Zotero, sql, ids) {
  if (!ids.length) return [];
  return (await Zotero.DB.queryAsync(`${sql} (${ids.map(() => '?').join(', ')})`, ids)) || [];
}

function canSeedPdfMerge(rootContext) {
  const Zotero = getZotero(rootContext);
  return typeof Zotero?.Fulltext?.setItemContent === 'function'
    && typeof Zotero?.Attachments?.createDirectoryForItem === 'function'
    && typeof rootContext.hydrateHealthItems === 'function'
    && typeof rootContext.repairApplyRuntime === 'function';
}

// Seeded records, scanned as Scan Selection scans them, and the first action carrying a change of
// the kind a leg is for. The PDF-merge and record-merge legs both take the user's route through it.
async function scanSeededRecords(rootContext, records, changeKind) {
  const options = rootContext.readHealthOptions();
  const { snapshots, itemByRef } = await rootContext.hydrateHealthItems(records, options);
  const scanned = await rootContext.PaperReconcilerCore.createHealthScan({
    items: snapshots,
    scope: { kind: 'selection', libraryID: records[0].libraryID, itemCount: records.length },
    options
  });
  // The commands' own step between scan and preview, which also lists the plan's file renames.
  const { plan } = await rootContext.partitionForPreview(scanned, (ref) => rootContext.getMappedItem(itemByRef, ref));
  const carries = (candidate) => (candidate.changes || []).some((change) => change.kind === changeKind);
  return { plan, itemByRef, action: (plan.actions || []).find(carries) || null };
}

// The seeded records, scanned as Scan Selection scans them, and the action carrying the PDF merge.
function scanPdfPair(rootContext, seeded) {
  return scanSeededRecords(rootContext, seeded.records, 'mergeAttachmentMetadata');
}

// What the database holds for the seeded items now, by key: which are trashed, which record each
// PDF sits under, and which PDF each annotation sits on.
async function readStoredPdfPair(Zotero, seeded) {
  const pdfIDs = seeded.pdfs.map((item) => item.id);
  const keyOfID = new Map([...seeded.records, ...seeded.pdfs].map((item) => [Number(item.id), item.key]));
  const keyOf = (id) => keyOfID.get(Number(id)) ?? null;
  const trashed = await storedRows(Zotero, 'SELECT itemID FROM deletedItems WHERE itemID IN', [...pdfIDs, ...seeded.records.map((item) => item.id)]);
  const parents = await storedRows(Zotero, 'SELECT itemID, parentItemID FROM itemAttachments WHERE itemID IN', pdfIDs);
  const annotations = await storedRows(Zotero, 'SELECT itemID, parentItemID FROM itemAnnotations WHERE itemID IN', seeded.annotations.map((item) => item.id));
  return {
    deleted: trashed.map((row) => keyOf(row.itemID)).sort(),
    pdfParent: Object.fromEntries(parents.map((row) => [keyOf(row.itemID), keyOf(row.parentItemID)])),
    annotationParents: annotations.map((row) => keyOf(row.parentItemID))
  };
}

// Whether the kept copy records every trashed copy as replaced, as Zotero's merge does.
function replacedRecorded(Zotero, seeded, pdfChange) {
  const byKey = (key) => seeded.pdfs.find((item) => item.key === key);
  const keep = byKey(pdfChange.keep.key);
  if (!keep) return false;
  const replaced = keep.getRelationsByPredicate(Zotero.Relations.replacedItemPredicate);
  return (pdfChange.trash || []).every((ref) => replaced.includes(Zotero.URI.getItemURI(byKey(ref.key))));
}

function seededKeysOf(seeded) {
  const keys = (items) => items.map((item) => item.key);
  return { records: keys(seeded.records), pdfs: keys(seeded.pdfs), annotations: keys(seeded.annotations) };
}

// The planned merge, named by key. Record i was seeded with PDF i, so the kept copy's own record is
// known: the shape that used to lose both copies is a kept copy on a record the merge trashes.
function plannedPdfMerge(action, seededKeys) {
  const pdfChange = action.changes.find((change) => change.kind === 'mergeAttachmentMetadata');
  const recordChange = action.changes.find((change) => change.kind === 'mergeDuplicateItems') || {};
  const survivor = recordChange.survivor?.key ?? null;
  return {
    survivor,
    mergeFrom: (recordChange.mergeFrom || []).map((ref) => ref.key),
    keep: pdfChange.keep.key,
    trash: (pdfChange.trash || []).map((ref) => ref.key),
    keptFromTrashedRecord: seededKeys.records[seededKeys.pdfs.indexOf(pdfChange.keep.key)] !== survivor
  };
}

/**
 * Scan the seeded records as Scan Selection does, apply the duplicate merge, and read back from
 * the database what became of each copy and each annotation.
 *
 * @param {object} rootContext the plugin object
 * @param {Function} applyPlan applyRepairPlan
 * @returns {Promise<object>} what was stored, with `ran` false where the host cannot seed a PDF
 */
async function readPdfMergeOutcome(rootContext, applyPlan) {
  if (!canSeedPdfMerge(rootContext)) {
    return { ran: false, reason: 'no full-text store, attachment storage, hydration or apply runtime' };
  }
  const Zotero = getZotero(rootContext);
  const seeded = await seedDisposablePdfDuplicatePair(rootContext);
  const seededKeys = seededKeysOf(seeded);
  const { plan, itemByRef, action } = await scanPdfPair(rootContext, seeded);
  if (!action) {
    return { ran: true, planned: false, seededKeys, actions: (plan.actions || []).map((entry) => entry.changes.map((change) => change.kind).join('+')) };
  }
  const summary = await applyPlan({
    plan,
    selectedActionIDs: [action.id],
    runtime: rootContext.repairApplyRuntime((ref) => rootContext.getMappedItem(itemByRef, ref))
  });
  const pdfChange = action.changes.find((change) => change.kind === 'mergeAttachmentMetadata');
  return {
    ran: true,
    planned: true,
    seededKeys,
    summary: { applied: summary.applied, failed: summary.failed, results: summary.results },
    ...plannedPdfMerge(action, seededKeys),
    ...(await readStoredPdfPair(Zotero, seeded)),
    replacedRecorded: replacedRecorded(Zotero, seeded, pdfChange)
  };
}

/**
 * Did the merge keep exactly the previewed copy, with every annotation on it?
 *
 * A seed whose preview keeps the survivor's own copy fails too: it no longer reaches the shape
 * this leg is for.
 *
 * @param {object} outcome readPdfMergeOutcome's result
 * @returns {boolean} whether the leg passed; true where it could not run (the node fakes), which
 *   run-zotero-e2e.sh refuses in a real host
 */
function assessPdfMerge(outcome = {}) {
  if (outcome.ran !== true) return true;
  const deleted = (key) => outcome.deleted.includes(key);
  const surviving = () => (outcome.seededKeys?.pdfs || []).filter((key) => !deleted(key));
  return allHold([
    () => outcome.planned === true,
    () => outcome.keptFromTrashedRecord === true,
    () => outcome.summary?.failed === 0,
    () => outcome.summary?.applied === 1,
    () => surviving().length === 1 && surviving()[0] === outcome.keep,
    () => outcome.trash.length === PDF_MERGE_RECORDS - 1 && outcome.trash.every(deleted),
    () => !deleted(outcome.survivor) && outcome.mergeFrom.every(deleted),
    () => outcome.pdfParent[outcome.keep] === outcome.survivor,
    () => outcome.annotationParents.length === PDF_MERGE_RECORDS,
    () => outcome.annotationParents.every((key) => key === outcome.keep),
    () => outcome.replacedRecorded === true
  ]);
}

// ---------------------------------------------------------------------------------------------
// The preview leg. Every leg above builds a plan and applies it straight through applyRepairPlan,
// so nothing here had ever opened the repair-plan preview -- and everything that went wrong with
// the preview itself passed: no stylesheet (serif text, no checkbox glyph), and a list that never
// scrolled, which put every button, Apply Selected included, at y=2408 in a 620px window
// (measured on Zotero 10.0.1, with duplicates.mergeCarriedOk true throughout). This opens the
// preview through selectRepairActions, the route a user's scan takes, measures the live window,
// and presses its Cancel. The plan is a probe: it is cancelled, so nothing it proposes is written.

// Enough rows that the list must overflow any window it opens in; a layout check over a list that
// fits would pass a dialog whose buttons are pushed out by its content.
const PREVIEW_PROBE_ROWS = 60;
// Long enough after `load` for the stylesheets to apply and the first layout to settle.
const PREVIEW_SETTLE_MS = 750;
const PREVIEW_WINDOW_TYPE = 'paper-reconciler:repair-plan';
// Gecko lays out in app units of 1/60 px, and a box flush with the window edge can measure a hair
// past it: an Apply button ending at the right edge of a 900px window read 900.0000152 live. One
// app unit of slack tells that apart from a button actually pushed out, which is pixels away.
const LAYOUT_SLACK_PX = 1 / 60;

/**
 * A plan for the preview to render: one safe rule of PREVIEW_PROBE_ROWS rows on one seeded item.
 *
 * @param {object} item a seeded item
 * @returns {object} a repair plan
 */
function buildPreviewProbePlan(item) {
  const ref = itemRef(item);
  const actions = Array.from({ length: PREVIEW_PROBE_ROWS }, (_, index) => ({
    id: `e2e-preview-probe-${index + 1}`,
    category: 'metadata',
    risk: 'safe',
    label: 'Preview layout probe',
    itemRefs: [ref],
    changes: [{ kind: 'setFields', itemRef: ref, fields: { extra: `e2e preview probe ${index + 1}` }, overwrite: true }]
  }));
  return {
    id: 'e2e-preview-probe',
    scope: { kind: 'selection', libraryID: ref.libraryID ?? null, itemCount: 1 },
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

function boxOf(element) {
  if (!element?.getBoundingClientRect) return null;
  const rect = element.getBoundingClientRect();
  return { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height };
}

/**
 * What a person would see of the preview window: its size, whether any stylesheet applied, where
 * each footer button sits, whether a tick's glyph is drawn, and whether the list scrolls.
 *
 * @param {object} win the preview's window
 * @returns {object} the measurement
 */
function measurePreviewWindow(win) {
  const document = win.document;
  const list = document.getElementById('actions');
  return {
    opened: true,
    windowType: document.documentElement?.getAttribute?.('windowtype') || '',
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    styleSheets: document.styleSheets?.length ?? 0,
    buttons: Array.from(document.querySelectorAll('.pr-footer button')).map((button) => ({
      label: button.getAttribute('label') || '',
      ...boxOf(button)
    })),
    ticks: document.querySelectorAll('checkbox[data-action-id]').length,
    tickGlyph: boxOf(document.querySelector('checkbox[data-action-id] .checkbox-check')),
    list: list ? { scrollHeight: list.scrollHeight, clientHeight: list.clientHeight } : null
  };
}

/**
 * Whether a measured preview is one a person can use, and every way it is not.
 *
 * @param {object} [measurement] from measurePreviewWindow, plus `cancelled`, `selectedAfterCancel`
 *   and `promptOpened` from the probe
 * @returns {{ok: boolean, failures: string[]}}
 */
function assessPreviewLayout(measurement = {}) {
  if (!measurement.opened) return { ok: false, failures: ['the preview dialog did not open'] };
  const failures = [
    ...drawingFailures(measurement),
    ...buttonFailures(measurement),
    ...rowListFailures(measurement.list),
    ...cancelFailures(measurement)
  ];
  return { ok: failures.length === 0, failures };
}

// A preview drawn at all: no prompt in its place, a stylesheet, and ticks whose glyph has a size.
function drawingFailures(measurement) {
  const failures = [];
  if (measurement.promptOpened) failures.push(`a ${measurement.promptOpened} opened in place of the preview`);
  if (!(measurement.styleSheets > 0)) failures.push('the preview loaded no stylesheet, so it draws unstyled');
  const glyph = measurement.tickGlyph;
  if (!(measurement.ticks > 0)) failures.push('the preview drew no tick for the probe rows');
  else if (!(glyph?.width > 0 && glyph?.height > 0)) failures.push('a tick\'s checkbox glyph has no size, so it is not drawn');
  return failures;
}

function buttonFailures(measurement) {
  const failures = [];
  const buttons = measurement.buttons || [];
  for (const wanted of ['Cancel', 'Apply']) {
    if (!buttons.some((button) => button.label.startsWith(wanted))) failures.push(`the preview has no ${wanted} button`);
  }
  for (const button of buttons) {
    if (!isInsideWindow(button, measurement)) {
      failures.push(`${button.label} lies outside the window (top ${button.top}, bottom ${button.bottom} in a ${measurement.innerWidth}x${measurement.innerHeight} window)`);
    }
  }
  return failures;
}

function isInsideWindow(button, measurement) {
  return button.width > 0 && button.height > 0
    && button.top >= -LAYOUT_SLACK_PX && button.left >= -LAYOUT_SLACK_PX
    && button.bottom <= measurement.innerHeight + LAYOUT_SLACK_PX
    && button.right <= measurement.innerWidth + LAYOUT_SLACK_PX;
}

function rowListFailures(list) {
  if (!list) return ['the preview has no row list'];
  if (!(list.scrollHeight > list.clientHeight)) {
    return [`the row list does not scroll (scrollHeight ${list.scrollHeight}, clientHeight ${list.clientHeight}), so it grows past the window instead`];
  }
  return [];
}

function cancelFailures(measurement) {
  const failures = [];
  if (!measurement.cancelled) failures.push('pressing Cancel did not cancel the preview');
  if (measurement.selectedAfterCancel !== 0) failures.push(`a cancelled preview selected ${measurement.selectedAfterCancel} actions`);
  return failures;
}

/**
 * Open a plan in the preview the way a scan does, let the window load and settle, hand it to
 * `onSettled`, and press its Cancel.
 *
 * The preview is modal, so selectRepairActions does not return until the window closes. The
 * work therefore happens in a window-watcher observer, which Zotero runs while the modal window
 * is up. Any other window that opens -- the text-prompt fallback, say -- is recorded and closed,
 * so a broken route fails the caller rather than hanging it. Shared by the e2e preview leg, which
 * measures the window's layout, and the benchmark, which times how long the window takes to load.
 *
 * @param {object} rootContext the plugin object
 * @param {object} options driver options, with `services`
 * @param {object} plan the repair plan to show
 * @param {object} [tuning] settleMs, onSettled(win), now() for the load time
 * @returns {Promise<object>} ran, cancelled, promptOpened, loadedAfterMs, selected
 */
async function openPreviewThenCancel(rootContext, options, plan, { settleMs = PREVIEW_SETTLE_MS, onSettled = null, now = Date.now } = {}) {
  const watcher = windowWatcherOf(rootContext, options);
  if (typeof rootContext.selectRepairActions !== 'function' || typeof watcher?.registerNotification !== 'function') {
    return { ran: false };
  }

  const probe = { promptOpened: '', cancelled: false, loadedAfterMs: null };
  const observer = previewCancelObserver(probe, { settleMs, onSettled, now, started: now() });
  watcher.registerNotification(observer);
  let answer;
  try {
    answer = await rootContext.selectRepairActions(plan);
  } finally {
    watcher.unregisterNotification(observer);
  }
  return { ran: true, cancelled: probe.cancelled, promptOpened: probe.promptOpened, loadedAfterMs: probe.loadedAfterMs, selected: Array.from(answer?.selected || []) };
}

// A window that is not the preview -- the text-prompt fallback, say -- is recorded and closed, so a
// broken route fails the caller rather than hanging it.
function closeStrayWindow(win, probe, type) {
  probe.promptOpened = type || win.document?.documentElement?.getAttribute?.('id') || 'window';
  win.close?.();
}

// Each window that opens: once loaded and settled, the preview is handed on and cancelled, and any
// other window is recorded and closed.
function previewCancelObserver(probe, { settleMs, onSettled, now, started }) {
  return {
    observe(subject, topic) {
      if (topic !== 'domwindowopened') return;
      const win = subject;
      win.addEventListener('load', () => {
        probe.loadedAfterMs = now() - started;
        win.setTimeout(() => settlePreviewWindow(win, probe, onSettled), settleMs);
      }, { once: true });
    }
  };
}

function settlePreviewWindow(win, probe, onSettled) {
  const type = windowTypeOf(win);
  if (type !== PREVIEW_WINDOW_TYPE) {
    closeStrayWindow(win, probe, type);
    return;
  }
  onSettled?.(win);
  // The real button, as a person would press it, so this is the shipped cancel path.
  const cancel = footerButton(win, 'Cancel');
  if (cancel?.doCommand) {
    cancel.doCommand();
    probe.cancelled = true;
  } else {
    win.close?.();
  }
}

/**
 * Open the probe plan in the preview, measure the window once it has settled, and cancel it.
 *
 * @param {object} rootContext the plugin object
 * @param {object} options driver options, with `services`
 * @param {object} item a seeded item for the probe rows
 * @param {object} [tuning] settleMs
 * @returns {Promise<object>} ran, measurement, assessment
 */
async function probePreviewDialog(rootContext, options, item, { settleMs = PREVIEW_SETTLE_MS } = {}) {
  let measurement = { opened: false };
  const opened = await openPreviewThenCancel(rootContext, options, buildPreviewProbePlan(item), {
    settleMs,
    onSettled: (win) => {
      try {
        measurement = measurePreviewWindow(win);
      } catch (error) {
        measurement = { opened: true, error: error?.message || String(error) };
      }
    }
  });
  if (!opened.ran) return { ran: false };
  const full = {
    ...measurement,
    cancelled: opened.cancelled,
    selectedAfterCancel: opened.selected.length,
    promptOpened: opened.promptOpened
  };
  const assessment = assessPreviewLayout(full);
  debug(rootContext, `preview leg: ${assessment.ok ? 'ok' : assessment.failures.join('; ')}`);
  return { ran: true, measurement: full, assessment };
}

// The apply's progress window. Seeded records are retitled through bootstrap's own
// applyWithProgress, the route a user's apply takes; just before the second change starts writing,
// the window's real Stop button is pressed. Stop is read between changes, so the second change
// completes and the two after it are not applied. What only a host can settle: that the window
// opens, draws its bars and its count from the apply, honours Stop, and offers Close at the end.
const PROGRESS_RECORDS = 4;
const RUN_PROGRESS_WINDOW_TYPE = 'paper-reconciler:run-progress';
// Two of the window's 250 ms polls, so what the apply last wrote is drawn before it is read.
const PROGRESS_REDRAW_MS = 600;

/**
 * Seed the records the apply-progress leg retitles.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object[]>} PROGRESS_RECORDS saved journal articles
 */
async function seedDisposableProgressRecords(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const items = [];
  for (let index = 0; index < PROGRESS_RECORDS; index += 1) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = Zotero.Libraries?.userLibraryID || 1;
    item.setField('title', `Paper Reconciler E2E Progress Record ${index + 1}`);
    await item.saveTx();
    items.push(item);
  }
  return items;
}

function progressProbePlan(items) {
  const actions = items.map((item, index) => {
    const ref = itemRef(item);
    return {
      id: `progress-retitle-${index}`,
      category: 'metadata',
      risk: 'safe',
      label: 'Retitle progress record',
      itemRefs: [ref],
      changes: [{ kind: 'setFields', itemRef: ref, fields: { title: `Paper Reconciler E2E Progress Record ${index + 1} (retitled)` } }]
    };
  });
  return {
    id: 'e2e-progress-probe',
    scope: selectionScopeOf(items),
    summary: { issueCount: 0, actionCount: actions.length, byCategory: { metadata: actions.length } },
    issues: [],
    actions
  };
}

async function waitUntil(rootContext, predicate, { timeoutMs = 10000, pollMs = 50 } = {}) {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    if (predicate()) return true;
    await delay(rootContext, pollMs);
  }
  return predicate();
}

/**
 * Apply the progress probe through applyWithProgress, press the window's Stop during the second
 * change, and read what the window shows at the end.
 *
 * @param {object} rootContext the plugin object: applyWithProgress and `Zotero`
 * @param {object} options driver options, with `services`
 * @param {object[]} items the records seedDisposableProgressRecords returned
 * @returns {Promise<object>} what was measured, with `ran` false when no window can be watched for
 */
async function readApplyProgressOutcome(rootContext, options, items) {
  const watcher = windowWatcherOf(rootContext, options);
  if (typeof rootContext.applyWithProgress !== 'function' || typeof watcher?.registerNotification !== 'function') {
    return { ran: false, reason: 'no applyWithProgress or no window watcher' };
  }
  const watched = { progressWindow: null };
  const observer = windowLoadObserver((win, type) => {
    if (type === RUN_PROGRESS_WINDOW_TYPE) watched.progressWindow = win;
  });
  const button = (label) => (watched.progressWindow ? footerButton(watched.progressWindow, label) : null);
  const runtime = makeApplyRuntime(rootContext, new Map(items.map((item) => [itemRefKey(itemRef(item)), item])));
  const stop = stopOnSecondTransaction(rootContext, runtime, watched, button);
  // With its window open, the apply ends on the window's last line and raises no alert. Counted
  // rather than shown: a real alert is modal and would hold the leg until someone dismissed it.
  const Zotero = getZotero(rootContext);
  const alert = Zotero.alert;
  let alerts = 0;
  Zotero.alert = () => { alerts += 1; };
  watcher.registerNotification(observer);
  let summary;
  try {
    const plan = progressProbePlan(items);
    summary = await rootContext.applyWithProgress({
      plan,
      selectedActionIDs: plan.actions.map((action) => action.id),
      runtime,
      title: 'Applying repairs',
      done: 'Progress probe complete'
    });
  } finally {
    watcher.unregisterNotification(observer);
    Zotero.alert = alert;
  }
  await delay(rootContext, PROGRESS_REDRAW_MS);
  const outcome = applyProgressOutcome(watched.progressWindow, summary, stop.pressed, alerts);
  closeProgressWindow(watched.progressWindow, button);
  return outcome;
}

// Press the window's Stop as the apply's second change begins, once the window has loaded.
function stopOnSecondTransaction(rootContext, runtime, watched, button) {
  const stop = { pressed: false };
  let transactions = 0;
  const runTx = runtime.runTx;
  runtime.runTx = async (fn) => {
    transactions += 1;
    if (transactions === 2) {
      await waitUntil(rootContext, () => watched.progressWindow?.document?.readyState === 'complete');
      if (pressButton(button('Stop after this change'), 'doCommand')) stop.pressed = true;
    }
    return runTx(fn);
  };
  return stop;
}

function applyProgressOutcome(progressWindow, summary, stopPressed, alerts) {
  const read = elementReader(progressWindow);
  return {
    ran: true,
    opened: Boolean(progressWindow),
    stopPressed,
    statuses: Array.from(summary.results || [], (result) => result.status),
    ...progressBarState(read),
    messageText: read('message')?.getAttribute('value') ?? '',
    ...stopAndCloseState(read),
    alerts
  };
}

function progressBarState(read) {
  return {
    barValue: read('bar')?.getAttribute('value') ?? null,
    barMax: read('bar')?.getAttribute('max') ?? null,
    ruleRows: read('groups')?.children?.length ?? null
  };
}

// A scan's progress window. A real scan of a few records ends in milliseconds, before its
// window has even loaded, and a scan that finishes opens the modal preview. So the leg drives
// scanWithProgress with its own loading step: it loads the seeded records through bootstrap's real
// hydrateHealthItems -- which yields and reports as a user's scan does -- then waits for the window
// and presses its real Stop button. The scan then stops at its first phase yield. What only a host
// settles: the window opens and draws the phases, and Stop ends the scan with no preview.
const SCAN_RECORDS = 25;
const REPAIR_PLAN_WINDOW_TYPE = 'paper-reconciler:repair-plan';

/**
 * Seed the records the scan-progress leg scans: enough that each phase yields at least once.
 *
 * @param {object} rootContext the plugin object, or a host carrying `Zotero`
 * @returns {Promise<object[]>} SCAN_RECORDS saved journal articles
 */
async function seedDisposableScanRecords(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Item !== 'function') throw new Error('Zotero.Item is unavailable');
  const items = [];
  for (let index = 0; index < SCAN_RECORDS; index += 1) {
    const item = new Zotero.Item('journalArticle');
    item.libraryID = Zotero.Libraries?.userLibraryID || 1;
    item.setField('title', `Paper Reconciler E2E Scan Record ${index + 1}`);
    await item.saveTx();
    items.push(item);
  }
  return items;
}

/**
 * Scan the seeded records with the progress window open, press its Stop once they are loaded, and
 * read what the window shows at the end.
 *
 * @param {object} rootContext the plugin object: scanWithProgress, hydrateHealthItems and `Zotero`
 * @param {object} options driver options, with `services`
 * @param {object[]} items the records seedDisposableScanRecords returned
 * @returns {Promise<object>} what was measured, with `ran` false when no window can be watched for
 */
async function readScanProgressOutcome(rootContext, options, items) {
  const watcher = windowWatcherOf(rootContext, options);
  if (typeof rootContext.scanWithProgress !== 'function' || typeof rootContext.hydrateHealthItems !== 'function'
    || typeof watcher?.registerNotification !== 'function') {
    return { ran: false, reason: 'no scanWithProgress or no window watcher' };
  }
  const watched = { progressWindow: null, previewOpened: false };
  const observer = windowLoadObserver((win, type) => {
    if (type === RUN_PROGRESS_WINDOW_TYPE) watched.progressWindow = win;
    // A preview means Stop did not stop the scan. Close it, so the run is not left on a modal.
    if (type === REPAIR_PLAN_WINDOW_TYPE) {
      watched.previewOpened = true;
      win.close?.();
    }
  });
  const button = (label) => (watched.progressWindow ? footerButton(watched.progressWindow, label) : null);
  let stopPressed = false;
  const hydrate = async (hydrateOptions) => {
    const loaded = await rootContext.hydrateHealthItems(items, hydrateOptions);
    await waitUntil(rootContext, () => watched.progressWindow?.document?.readyState === 'complete');
    if (pressButton(button('Stop after this change'), 'doCommand')) stopPressed = true;
    return loaded;
  };
  watcher.registerNotification(observer);
  let result;
  try {
    result = await rootContext.scanWithProgress(items.length, selectionScopeOf(items), hydrate);
  } finally {
    watcher.unregisterNotification(observer);
  }
  await delay(rootContext, PROGRESS_REDRAW_MS);
  const outcome = scanProgressOutcome(watched, stopPressed, result);
  closeProgressWindow(watched.progressWindow, button);
  return outcome;
}

function scanProgressOutcome({ progressWindow, previewOpened }, stopPressed, result) {
  const read = elementReader(progressWindow);
  const text = (node) => `${node?.getAttribute?.('value') ?? node?.textContent ?? ''}`;
  // Each phase row: its label, its count, and whether it is the phase under way.
  const rows = Array.from(read('groups')?.children || [], (row) => {
    const [label, , count] = Array.from(row.children || []);
    const active = /\brp-active\b/.test(row.getAttribute('class') || '');
    return `${text(label)}:${text(count)}${active ? ':active' : ''}`;
  });
  return {
    ran: true,
    opened: Boolean(progressWindow),
    stopPressed,
    result: result ?? null,
    previewOpened,
    rows,
    messageText: text(read('message')),
    ...stopAndCloseState(read)
  };
}

// Zotero's one-time migration of Extra lines into real fields. A fresh profile's schema setup writes
// this row (schema.js, _updateGlobalSchema) before any plugin starts; Zotero.Schema.migrateExtraFields
// runs once the main pane has opened and the startup sync resolved (zotero.js:807, zoteroPane.js:876,
// 10.0.9), and deletes the row as its last step. Nothing else marks its end: no promise is kept.
//
// This driver starts with the plugin, before the main pane opens, so without a wait every leg runs
// while that migration is still to come. Measured 2026-11-24 in two GitHub runs on Zotero 10.0.8:
// both migrated seeded records mid-run (the duplicate pair's `Citation Key:` lines in one, those and
// the malformed citation-key record in the other); the second landed between the citation-key
// leg's preview and its apply, so that leg failed on timing alone. Waiting on the row is waiting on
// the host's own completion signal.
const EXTRA_MIGRATION_FLAG_SQL = "SELECT COUNT(*) FROM settings WHERE setting='globalSchema' AND key='migrateExtra'";

/**
 * Wait until Zotero has finished migrating Extra fields, before anything is seeded.
 *
 * @param {object} rootContext the plugin object
 * @param {object} [tuning] pollMs, and timeoutMs: the bound, after which the run fails rather than
 *   race the migration. 60 s is a decision, not a measurement: the migration it waits on took
 *   67 ms for three items in the run that found it, and the e2e launch itself is bounded at 120 s.
 * @returns {Promise<object>} ran, pendingAtStart and waitedMs; or ran false and the reason
 * @throws {Error} when the migration is still pending at the bound
 */
async function waitForExtraMigration(rootContext, { pollMs = 100, timeoutMs = 60000 } = {}) {
  const Zotero = getZotero(rootContext);
  // Only the real host has Zotero.Schema, which owns the migration; the node fakes do not.
  if (!Zotero?.Schema) return { ran: false, reason: 'the host has no Zotero.Schema' };
  const started = Date.now();
  const pendingAtStart = Number(await Zotero.DB.valueQueryAsync(EXTRA_MIGRATION_FLAG_SQL)) > 0;
  let pending = pendingAtStart;
  while (pending) {
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`Zotero's Extra-field migration was still pending after ${timeoutMs} ms; seeding now would race it`);
    }
    await delay(rootContext, pollMs);
    pending = Number(await Zotero.DB.valueQueryAsync(EXTRA_MIGRATION_FLAG_SQL)) > 0;
  }
  return { ran: true, pendingAtStart, waitedMs: Date.now() - started };
}

/**
 * Drive every leg against a live Zotero and write the result file the shell script reads.
 *
 * Each leg contributes a flag to `ok`, which is what `run-zotero-e2e.sh` asserts. The legs
 * exist for what unit tests cannot reach: a real `setField` inside a merge transaction, the
 * item-type schema, the venue a type holds under its own name, the undo labels, and a live
 * item's creators.
 *
 * @param {object} [rootContext] the plugin object
 * @param {object} [options] env and writer overrides for the tests
 * @returns {Promise<object>} the result, with `ok` and one section per leg
 */
async function runDisposableE2E(rootContext = root, options = {}) {
  const profileDir = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_PROFILE');
  const dataDir = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_DATA_DIR');
  const resultPath = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_RESULT');
  assertDisposableE2EPaths({ profileDir, dataDir }, runningPaths(rootContext));
  if (!resultPath) throw new Error('PAPER_RECONCILER_E2E_RESULT is required');

  // Before the first seed: a migration that lands later rewrites the seeded citation keys.
  const extraMigration = await waitForExtraMigration(rootContext);
  const metadata = await runMetadataLeg(rootContext);
  const duplicates = await runDuplicatesLeg(rootContext, metadata.applyPlan);
  const pdfMerge = await runPdfMergeLeg(rootContext, metadata.applyPlan);
  const recordMerge = await runRecordMergeLeg(rootContext, metadata.applyPlan);
  const crossTypeMerge = await runCrossTypeMergeLeg(rootContext, metadata.applyPlan);
  const fileRename = await runFileRenameLeg(rootContext, metadata.applyPlan);
  const listedRename = await runListedRenameLeg(rootContext, metadata.applyPlan);
  const attachmentSize = await runAttachmentSizeLeg(rootContext);
  const conversion = await runConversionLeg(rootContext, metadata.createPlan, metadata.applyPlan);
  const undoAvailable = undoAvailableIn(rootContext);
  const undoOk = undoLegOk(rootContext, metadata.metadataUndo, duplicates.duplicatesUndo);
  const reads = await runReadOnlyLegs(rootContext, duplicates.createDuplicatePlan, metadata.applyPlan);
  const windows = await runWindowLegs(rootContext, options, metadata.item);
  const result = e2eResult({ ...metadata, ...duplicates, ...pdfMerge, ...recordMerge, ...crossTypeMerge, ...fileRename, ...listedRename, ...attachmentSize, ...conversion, undoAvailable, undoOk, ...reads, ...windows, extraMigration });
  const writer = options.writeTextFile || ((filePath, text) => defaultWriteTextFile(rootContext, filePath, text));
  await writer(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  debug(rootContext, `completed with ok=${result.ok}`);
  return result;
}

async function runMetadataLeg(rootContext) {
  const item = await seedDisposableItem(rootContext);
  const itemsByRef = new Map([[itemRefKey(itemRef(item)), item]]);
  const createPlan = rootContext.createOpenAlexUpdateRepairPlan || rootContext.PaperReconciler?.createOpenAlexUpdateRepairPlan;
  const applyPlan = rootContext.applyRepairPlan || rootContext.PaperReconciler?.applyRepairPlan;
  if (typeof createPlan !== 'function') throw new Error('createOpenAlexUpdateRepairPlan is unavailable');
  if (typeof applyPlan !== 'function') throw new Error('applyRepairPlan is unavailable');

  const plan = await createPlan([item], {
    showReplacements: false,
    fetchOpenAlexMetadataForItem: async () => ({
      matchSource: 'e2e-seed',
      DOI: '10.5555/paper-reconciler-e2e',
      publicationTitle: 'Paper Reconciler E2E Journal',
      creators: [{ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }]
    })
  });
  const selectedActionIDs = nonReportActionIDs(plan);
  const summary = await applyPlan({
    plan,
    selectedActionIDs,
    runtime: makeApplyRuntime(rootContext, itemsByRef)
  });
  const metadataUndo = readUndoEntry(rootContext);

  const metadataOk = summary.failed === 0 && summary.applied === selectedActionIDs.length;
  return { item, createPlan, applyPlan, plan, selectedActionIDs, summary, metadataUndo, metadataOk };
}

async function runDuplicatesLeg(rootContext, applyPlan) {
  // The duplicate-merge path is the one whose undo entry depends on stageAction ordering inside
  // a transaction shared with applyMergePlans, so it needs exercising separately.
  const createDuplicatePlan = rootContext.createDuplicateRepairPlan
    || rootContext.PaperReconciler?.createDuplicateRepairPlan;
  if (typeof createDuplicatePlan !== 'function') throw new Error('createDuplicateRepairPlan is unavailable');
  const duplicateItems = await seedDisposableDuplicatePair(rootContext);
  const duplicatesByRef = new Map(duplicateItems.map((seeded) => [itemRefKey(itemRef(seeded)), seeded]));
  const duplicatePlan = await createDuplicatePlan(duplicateItems, { scope: selectionScopeOf(duplicateItems) });
  const duplicateActionIDs = nonReportActionIDs(duplicatePlan);
  const duplicateSummary = await applyPlan({
    plan: duplicatePlan,
    selectedActionIDs: duplicateActionIDs,
    runtime: makeApplyRuntime(rootContext, duplicatesByRef)
  });
  const duplicatesUndo = readUndoEntry(rootContext);
  const mergeOutcome = readMergeOutcome(duplicatePlan, duplicatesByRef);

  // The merge must also have DONE something: every field the plan said it would carry has to be
  // readable on the survivor afterwards, and every field the survivor brought has to still be
  // there. An applied merge that wrote nothing is what this leg used to assert.
  const mergeCarriedOk = mergeCarriedLegOk(mergeOutcome);
  const duplicatesOk = duplicateActionIDs.length > 0
    && duplicateSummary.failed === 0
    && duplicateSummary.applied === duplicateActionIDs.length
    && mergeCarriedOk;
  return { createDuplicatePlan, duplicateItems, duplicatePlan, duplicateActionIDs, duplicateSummary, duplicatesUndo, mergeOutcome, mergeCarriedOk, duplicatesOk };
}

// The PDF merge, through the library scan's route. Fails open only where the host cannot seed an
// indexed PDF (the node fakes); run-zotero-e2e.sh refuses a host result in which it did not run.
async function runPdfMergeLeg(rootContext, applyPlan) {
  const pdfMergeOutcome = await readPdfMergeOutcome(rootContext, applyPlan);
  return { pdfMergeOutcome, pdfMergeOk: assessPdfMerge(pdfMergeOutcome) };
}

// ---------------------------------------------------------------------------------------------
// The record-merge leg. A merge carries the trashed record's tags, collections, earliest date
// added, relations and notes onto the kept one, as Zotero's own merge does (mergeItems.mjs,
// 10.0.9). Each is a host API -- addTag, addToCollection, setField('dateAdded'),
// Zotero.Notes.replaceItemKey, the merge-tracking relation -- so only a real Zotero shows that the
// write lands. The donor is older, so the default keeps the other; it is tagged, filed and has a note.
// It also holds the kept record's year to the day, which fills the kept date, and another link,
// which the merge keeps in a note on the kept record (core/duplicates.js droppedValues).
const RECORD_MERGE_SEED = Object.freeze({
  title: 'Paper Reconciler Disposable E2E Record Merge',
  DOI: '10.5555/paper-reconciler-e2e-record-merge',
  donorTag: 'paper-reconciler-e2e-carried-tag',
  donorDateAdded: '2020-02-03 04:05:06',
  collectionName: 'Paper Reconciler E2E Record Merge',
  keptDate: '2026',
  donorDate: '2026-05-14',
  keptUrl: 'https://example.org/paper-reconciler-e2e/kept',
  donorUrl: 'https://example.org/paper-reconciler-e2e/donor.pdf',
  // Cited fields of an article (core/cited-fields.js): the kept record has no archive, which the
  // donor's fills, and another place in it, which the merge keeps in the note.
  keptArchiveLocation: 'Paper Reconciler E2E shelf A',
  donorArchive: 'Paper Reconciler E2E Archive',
  donorArchiveLocation: 'Paper Reconciler E2E shelf B'
});

// The host APIs a record merge writes through, which the node fakes do not have.
function hostHasRecordMergeApis(Zotero) {
  return typeof Zotero?.Notes?.replaceItemKey === 'function'
    && typeof Zotero?.URI?.getItemURI === 'function'
    && Boolean(Zotero?.Relations?.replacedItemPredicate);
}

function canSeedRecordMerge(rootContext) {
  return hostHasRecordMergeApis(getZotero(rootContext))
    && typeof rootContext.findOrCreateCollection === 'function'
    && typeof rootContext.hydrateHealthItems === 'function'
    && typeof rootContext.repairApplyRuntime === 'function';
}

async function seedRecord(Zotero, fields, { tag, dateAdded, itemType = 'journalArticle', creators } = {}) {
  const item = new Zotero.Item(itemType);
  item.libraryID = Zotero.Libraries.userLibraryID;
  for (const [field, value] of Object.entries(fields)) item.setField(field, value);
  if (dateAdded) item.setField('dateAdded', dateAdded);
  if (tag) item.addTag(tag, 0);
  if (creators) item.setCreators(creators);
  await item.saveTx();
  return item;
}

async function seedRecordMergePair(rootContext) {
  const Zotero = getZotero(rootContext);
  const shared = { title: RECORD_MERGE_SEED.title, DOI: RECORD_MERGE_SEED.DOI };
  const keptFields = {
    ...shared, date: RECORD_MERGE_SEED.keptDate, url: RECORD_MERGE_SEED.keptUrl, archiveLocation: RECORD_MERGE_SEED.keptArchiveLocation,
    publicationTitle: 'Paper Reconciler E2E Journal', volume: '3', pages: '1-9'
  };
  const kept = await seedRecord(Zotero, keptFields, { tag: 'kept tag' });
  const donorFields = {
    ...shared, date: RECORD_MERGE_SEED.donorDate, url: RECORD_MERGE_SEED.donorUrl,
    archive: RECORD_MERGE_SEED.donorArchive, archiveLocation: RECORD_MERGE_SEED.donorArchiveLocation
  };
  const donor = await seedRecord(Zotero, donorFields, { tag: RECORD_MERGE_SEED.donorTag, dateAdded: RECORD_MERGE_SEED.donorDateAdded });
  const collection = await rootContext.findOrCreateCollection(donor.libraryID, RECORD_MERGE_SEED.collectionName);
  donor.addToCollection(collection.id);
  await donor.saveTx();
  const note = await seedChildNote(Zotero, donor, '<p>Paper Reconciler E2E note on the record a merge trashes.</p>');
  // Zotero opens a record's row only when it has a child (itemTree.jsx _toggleOpenState, 10.0.6),
  // so the kept record carries one for the items-list reading to expand.
  await seedChildNote(Zotero, kept, '<p>Paper Reconciler E2E note on the record a merge keeps.</p>');
  return { records: [kept, donor], kept, donor, note, collection };
}

// A child note saved under `parent`.
async function seedChildNote(Zotero, parent, html) {
  const note = new Zotero.Item('note');
  note.libraryID = parent.libraryID;
  note.parentID = parent.id;
  note.setNote(html);
  await note.saveTx();
  return note;
}

// The kept record's child notes that keep a merge's dropped values, by their heading, as HTML.
function mergeNotesOf(Zotero, survivor) {
  return survivor.getNotes()
    .map((id) => Zotero.Items.get(id)?.getNote() || '')
    .filter((html) => html.includes(core.MERGE_NOTE_HEADING));
}

// Every field and creator role the cited-field table names, asked of Zotero itself
// (ItemFields.isValidForType, itemFields.js:170; CreatorTypes.isValidForItemType,
// cachedTypes.js:288, 10.0.6): a Zotero that renames or drops one shows here first.
function citedFieldsValidity(Zotero) {
  const invalid = [];
  let checked = 0;
  for (const [itemType, { fields, roles }] of Object.entries(core.CITED_FIELDS)) {
    const typeID = Zotero.ItemTypes.getID(itemType);
    const isField = (field) => Boolean(typeID && Zotero.ItemFields.getID(field) && Zotero.ItemFields.isValidForType(Zotero.ItemFields.getID(field), typeID));
    const isRole = (role) => Boolean(typeID && Zotero.CreatorTypes.getID(role) && Zotero.CreatorTypes.isValidForItemType(Zotero.CreatorTypes.getID(role), typeID));
    for (const field of fields) invalid.push(...(isField(field) ? [] : [`${itemType}.${field}`]));
    for (const role of roles) invalid.push(...(isRole(role) ? [] : [`${itemType}.creator:${role}`]));
    checked += fields.length + roles.length;
  }
  return { citedFieldsChecked: checked, citedFieldsInvalid: invalid };
}

/**
 * How many fields and roles the cited-field table names, which the record-merge leg must check.
 *
 * @returns {number}
 */
function citedFieldTotal() {
  return Object.values(core.CITED_FIELDS).reduce((sum, entry) => sum + entry.fields.length + entry.roles.length, 0);
}

// What Zotero holds after the merge, read off the live items rather than the plan.
function readMergedRecord(Zotero, seeded, change) {
  const byKey = (key) => seeded.records.find((item) => item.key === key);
  const survivor = byKey(change.survivor.key);
  const replaced = survivor.getRelationsByPredicate(Zotero.Relations.replacedItemPredicate);
  const trashed = (change.mergeFrom || []).map((ref) => byKey(ref.key));
  return {
    survivor: survivor.key,
    trashed: trashed.map((item) => item.key),
    deleted: seeded.records.filter((item) => item.deleted).map((item) => item.key),
    survivorTags: survivor.getTags().map((entry) => entry.tag),
    survivorInCollection: survivor.getCollections().includes(seeded.collection.id),
    survivorDateAdded: survivor.dateAdded,
    replacedRecorded: trashed.every((item) => replaced.includes(Zotero.URI.getItemURI(item))),
    noteParent: seeded.records.find((item) => item.id === seeded.note.parentItemID)?.key || null,
    survivorDate: survivor.getField('date'),
    survivorArchive: survivor.getField('archive'),
    mergeNotes: mergeNotesOf(Zotero, survivor),
    ...citedFieldsValidity(Zotero)
  };
}

// The kept record's note that keeps a merge's dropped values, by its heading, or null.
function mergeNoteItemOf(Zotero, survivor) {
  return survivor.getNotes()
    .map((id) => Zotero.Items.get(id))
    .find((item) => (item?.getNote() || '').includes(core.MERGE_NOTE_HEADING)) || null;
}

/**
 * The merge's note across Zotero's Undo and Redo of the merge. Undo records only changes to objects
 * that existed before (undoHistory.js:26-43, 10.0.10), so a note the merge simply created survived
 * Undo; the merge stages the note's creation for Undo, and this is the host saying whether that
 * worked. The note is read between Undo and Redo, because Redo takes it out of the Trash either way.
 * Redo runs last, so the merged pair the rest of the leg read is what stays.
 *
 * @param {object} Zotero the host's Zotero
 * @param {object|null} note the merge's note, or null where none was found
 * @returns {Promise<object>} `noteFound`, and where Undo ran, its and Redo's results and the note's
 *   place in the Trash after each
 */
async function mergeNoteAcrossUndo(Zotero, note) {
  if (!note || typeof Zotero.UndoHistory?.undo !== 'function') return { noteFound: Boolean(note) };
  const undone = await Zotero.UndoHistory.undo();
  const trashedAfterUndo = note.deleted;
  const redone = await Zotero.UndoHistory.redo();
  return { noteFound: true, undone: undone === true, trashedAfterUndo, redone: redone === true, trashedAfterRedo: note.deleted };
}

// The kept record selected and expanded in the main window's items list, as a person looking at
// it would have it while the merge runs, so the merge's note has a row to land in. `opened` says
// the row really is open: Zotero leaves a record with no child closed, silently. A null pane
// without a main window, which the assessment fails.
async function expandInItemsList(rootContext, item) {
  const win = await waitForMainWindow(rootContext);
  if (!win?.ZoteroPane) return { pane: null, opened: false };
  await waitForItemsView(win);
  const pane = win.ZoteroPane;
  await pane.collectionsView.selectLibrary(item.libraryID);
  await pane.selectItem(item.id);
  const view = pane.itemsView;
  const row = view.getRowIndexByID(item.id);
  if (row !== false && !view.isContainerOpen(row)) await view.toggleOpenState(row);
  const after = view.getRowIndexByID(item.id);
  return { pane, opened: after !== false && view.isContainerOpen(after) };
}

// An item's row in the items list, waiting up to `timeoutMs` for the list to take the apply's
// notices; false if it never shows.
async function waitForRow(rootContext, pane, id, { timeoutMs = 5000, pollMs = 100 } = {}) {
  for (let waited = 0; ; waited += pollMs) {
    const row = pane.itemsView.getRowIndexByID(id);
    if (row !== false || waited >= timeoutMs) return row;
    await delay(rootContext, pollMs);
  }
}

// What the items list shows after the merge. A single delivery of a note created in the Trash and
// taken out again drops the note's row under an expanded record (measured in Zotero 10.0.6), and
// only a real items list shows that: Zotero's own collectionViewItemTreeTest.js asserts a child
// note's row the same way. The moved note and the trashed donor are the reading's controls.
async function readItemsList(rootContext, { pane, opened }, seeded, note) {
  if (!pane) return { viewed: false };
  const noteRow = note ? await waitForRow(rootContext, pane, note.id) : false;
  const view = pane.itemsView;
  const keptRow = view.getRowIndexByID(seeded.kept.id);
  return {
    openedBeforeApply: opened,
    keptOpen: keptRow !== false && view.isContainerOpen(keptRow),
    noteRow,
    movedNoteRow: view.getRowIndexByID(seeded.note.id),
    donorRow: view.getRowIndexByID(seeded.donor.id)
  };
}

async function readRecordMergeOutcome(rootContext, applyPlan) {
  if (!canSeedRecordMerge(rootContext)) {
    return { ran: false, reason: 'no notes, relations, hydration or apply runtime' };
  }
  const seeded = await seedRecordMergePair(rootContext);
  const { plan, itemByRef, action } = await scanSeededRecords(rootContext, seeded.records, 'mergeDuplicateItems');
  if (!action) return { ran: true, planned: false, actions: (plan.actions || []).map((entry) => entry.label) };
  const expanded = await expandInItemsList(rootContext, seeded.kept);
  const summary = await applyPlan({
    plan,
    selectedActionIDs: [action.id],
    runtime: rootContext.repairApplyRuntime((ref) => rootContext.getMappedItem(itemByRef, ref))
  });
  const change = action.changes.find((entry) => entry.kind === 'mergeDuplicateItems');
  const Zotero = getZotero(rootContext);
  const merged = readMergedRecord(Zotero, seeded, change);
  const note = mergeNoteItemOf(Zotero, seeded.kept);
  return {
    ran: true,
    planned: true,
    summary: { applied: summary.applied, failed: summary.failed },
    kept: seeded.kept.key,
    ...merged,
    itemsList: await readItemsList(rootContext, expanded, seeded, note),
    mergeNoteUndo: await mergeNoteAcrossUndo(Zotero, note)
  };
}

/**
 * Did the merge carry the donor's tag, collection, date added, relation and note onto the kept
 * record, fill its date and a blank cited field from the donor's, keep the donor's other link and
 * other cited field in one note, and trash the donor? Does that note have a row under the kept
 * record expanded in the items list? Did Zotero's Undo put it in the Trash, and Redo take it out?
 * And does Zotero hold every field and role the cited-field table
 * names, for its type?
 *
 * @param {object} outcome readRecordMergeOutcome's result
 * @returns {boolean} whether the leg passed; true where it could not run (the node fakes), which
 *   run-zotero-e2e.sh refuses in a real host
 */
function assessRecordMerge(outcome = {}) {
  if (outcome.ran !== true) return true;
  return allHold([
    () => outcome.planned === true,
    () => outcome.summary?.failed === 0 && outcome.summary?.applied === 1,
    () => Boolean(outcome.kept) && outcome.survivor === outcome.kept,
    () => (outcome.trashed || []).length > 0 && outcome.trashed.every((key) => (outcome.deleted || []).includes(key)),
    () => (outcome.survivorTags || []).includes(RECORD_MERGE_SEED.donorTag),
    () => outcome.survivorInCollection === true,
    () => outcome.survivorDateAdded === RECORD_MERGE_SEED.donorDateAdded,
    () => outcome.replacedRecorded === true,
    () => outcome.noteParent === outcome.survivor,
    () => outcome.survivorDate === RECORD_MERGE_SEED.donorDate,
    () => (outcome.mergeNotes || []).length === 1 && outcome.mergeNotes[0].includes(RECORD_MERGE_SEED.donorUrl),
    () => outcome.survivorArchive === RECORD_MERGE_SEED.donorArchive,
    () => (outcome.mergeNotes || []).some((html) => html.includes(RECORD_MERGE_SEED.donorArchiveLocation)),
    () => outcome.citedFieldsChecked === citedFieldTotal() && (outcome.citedFieldsInvalid || ['unread']).length === 0,
    () => mergeNoteUndoHeld(outcome.mergeNoteUndo),
    () => mergeNoteRowShown(outcome.itemsList)
  ]);
}

// The merge's note has a row under the expanded kept record, and the reading is live: the note
// moved from the donor has one too, and the trashed donor has none.
function mergeNoteRowShown(list = {}) {
  return list.openedBeforeApply === true && list.keptOpen === true && Number.isInteger(list.noteRow)
    && Number.isInteger(list.movedNoteRow) && list.donorRow === false;
}

// Undo put the merge's note in the Trash with the rest of the merge, and Redo took it out again.
function mergeNoteUndoHeld(undo = {}) {
  return undo.noteFound === true && undo.undone === true && undo.trashedAfterUndo === true
    && undo.redone === true && undo.trashedAfterRedo === false;
}

async function runRecordMergeLeg(rootContext, applyPlan) {
  const recordMergeOutcome = await readRecordMergeOutcome(rootContext, applyPlan);
  return { recordMergeOutcome, recordMergeOk: assessRecordMerge(recordMergeOutcome) };
}

// ---------------------------------------------------------------------------------------------
// The cross-type merge leg. A Merges offer keeps a journal article and trashes the preprint beside
// it, a record of another type, which Zotero's own merge refuses; the plugin's merge does it, and
// only a real Zotero shows the kept record keeping its type and DOI while the preprint's DOI and
// archive ID, which a journal article cannot hold, land in the note. Both DOIs are on prefixes no
// real paper resolves under: the preprint's on openRxiv's, so it reads as a preprint, as the
// published-linkage leg seeds it.
const CROSS_TYPE_MERGE_SEED = Object.freeze({
  title: 'Paper Reconciler Disposable E2E Preprint Merged Into Its Published Version',
  creator: Object.freeze({ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }),
  publishedDoi: '10.5555/paper-reconciler-e2e-cross-type-published',
  preprintDoi: '10.64898/paper-reconciler-e2e-cross-type-preprint',
  archiveID: 'Paper Reconciler E2E 42',
  preprintTag: 'paper-reconciler-e2e-preprint-tag',
  // Zotero's own arXiv line, as its arXiv translator writes it; the merge copies it to the kept record.
  arxivLine: 'arXiv:2601.00042 [cs.LG]',
  // Two different texts, so the two PDFs are not one file the merge would collapse.
  publishedPdfText: 'Paper Reconciler disposable end to end test: the published article\'s own PDF, as set by the journal.',
  preprintPdfText: 'Paper Reconciler disposable end to end test: the preprint\'s PDF, as first posted to the server.'
});

async function seedCrossTypeMergePair(rootContext) {
  const Zotero = getZotero(rootContext);
  const creators = [CROSS_TYPE_MERGE_SEED.creator];
  const published = await seedRecord(Zotero, {
    title: CROSS_TYPE_MERGE_SEED.title, date: '2026', DOI: CROSS_TYPE_MERGE_SEED.publishedDoi,
    publicationTitle: 'Paper Reconciler E2E Journal', volume: '4', pages: '10-19'
  }, { creators });
  const preprint = await seedRecord(Zotero, {
    title: CROSS_TYPE_MERGE_SEED.title, date: '2026', DOI: CROSS_TYPE_MERGE_SEED.preprintDoi,
    repository: 'Paper Reconciler E2E Server', archiveID: CROSS_TYPE_MERGE_SEED.archiveID, extra: CROSS_TYPE_MERGE_SEED.arxivLine
  }, { itemType: 'preprint', creators, tag: CROSS_TYPE_MERGE_SEED.preprintTag });
  // Each record's only PDF, titled as Zotero titles one: its own "PDF", localised.
  const generic = Zotero.getString('file-type-pdf');
  const publishedPdf = await seedIndexedPdf(Zotero, published, { title: generic, filename: 'published.pdf', text: CROSS_TYPE_MERGE_SEED.publishedPdfText });
  const preprintPdf = await seedIndexedPdf(Zotero, preprint, { title: generic, filename: 'preprint.pdf', text: CROSS_TYPE_MERGE_SEED.preprintPdfText });
  await Zotero.Fulltext.processSyncedContentNow();
  return { records: [published, preprint], published, preprint, publishedPdf, preprintPdf };
}

// What Zotero holds after the cross-type merge, read off the live items rather than the plan.
function readCrossTypeMergedRecord(Zotero, seeded, change) {
  const survivor = seeded.records.find((item) => item.key === change.survivor.key);
  const replaced = survivor.getRelationsByPredicate(Zotero.Relations.replacedItemPredicate);
  return {
    survivor: survivor.key,
    survivorType: Zotero.ItemTypes.getName(survivor.itemTypeID),
    survivorDoi: survivor.getField('DOI'),
    deleted: seeded.records.filter((item) => item.deleted).map((item) => item.key),
    replacedRecorded: replaced.includes(Zotero.URI.getItemURI(seeded.preprint)),
    survivorTags: survivor.getTags().map((entry) => entry.tag),
    survivorExtra: survivor.getField('extra'),
    mergeNotes: mergeNotesOf(Zotero, survivor),
    keptPdfTitle: seeded.publishedPdf.getField('title'),
    movedPdfTitle: seeded.preprintPdf.getField('title'),
    movedPdfParent: seeded.records.find((item) => item.id === seeded.preprintPdf.parentItemID)?.key || null
  };
}

async function readCrossTypeMergeOutcome(rootContext, applyPlan) {
  if (!canSeedRecordMerge(rootContext) || !canSeedPdfMerge(rootContext)) {
    return { ran: false, reason: 'no notes, relations, full-text index, hydration or apply runtime' };
  }
  const seeded = await seedCrossTypeMergePair(rootContext);
  const { plan, itemByRef, action } = await scanSeededRecords(rootContext, seeded.records, 'mergeDuplicateItems');
  if (!action) return { ran: true, planned: false, actions: (plan.actions || []).map((entry) => entry.label) };
  const summary = await applyPlan({
    plan,
    selectedActionIDs: [action.id],
    runtime: rootContext.repairApplyRuntime((ref) => rootContext.getMappedItem(itemByRef, ref))
  });
  const change = action.changes.find((entry) => entry.kind === 'mergeDuplicateItems');
  return {
    ran: true,
    planned: true,
    category: action.category,
    summary: { applied: summary.applied, failed: summary.failed },
    published: seeded.published.key,
    preprint: seeded.preprint.key,
    stageTitles: rootContext.attachmentStageTitles?.() ?? null,
    ...readCrossTypeMergedRecord(getZotero(rootContext), seeded, change)
  };
}

/**
 * Did the Merges offer keep the published record as a journal article with its own DOI, trash the
 * preprint, record it as replaced, carry its tag, and keep its DOI and archive ID in one note?
 *
 * @param {object} outcome readCrossTypeMergeOutcome's result
 * @returns {boolean} whether the leg passed; true where it could not run (the node fakes), which
 *   run-zotero-e2e.sh refuses in a real host
 */
function assessCrossTypeMerge(outcome = {}) {
  if (outcome.ran !== true) return true;
  const notes = outcome.mergeNotes || [];
  return allHold([
    () => outcome.planned === true && outcome.category === 'merges',
    () => outcome.summary?.failed === 0 && outcome.summary?.applied === 1,
    () => Boolean(outcome.published) && outcome.survivor === outcome.published,
    () => outcome.survivorType === 'journalArticle' && outcome.survivorDoi === CROSS_TYPE_MERGE_SEED.publishedDoi,
    () => (outcome.deleted || []).includes(outcome.preprint),
    () => outcome.replacedRecorded === true,
    () => (outcome.survivorTags || []).includes(CROSS_TYPE_MERGE_SEED.preprintTag),
    () => notes.length === 1 && notes[0].includes(CROSS_TYPE_MERGE_SEED.preprintDoi) && notes[0].includes(CROSS_TYPE_MERGE_SEED.archiveID),
    () => preprintValuesUnderTheirHeading(notes[0] || ''),
    () => `${outcome.survivorExtra || ''}`.split('\n').includes(CROSS_TYPE_MERGE_SEED.arxivLine),
    () => outcome.movedPdfParent === outcome.published,
    () => Boolean(outcome.stageTitles?.submitted) && outcome.movedPdfTitle === outcome.stageTitles.submitted,
    () => (outcome.stageTitles?.generic || []).includes(outcome.keptPdfTitle)
  ]);
}

// The preprint's DOI sits after the note's preprint heading, as the merge grouped it.
function preprintValuesUnderTheirHeading(note) {
  const at = note.indexOf(`<h3>${core.PREPRINT_STAGE_HEADING}</h3>`);
  return at >= 0 && note.indexOf(CROSS_TYPE_MERGE_SEED.preprintDoi, at) > at;
}

async function runCrossTypeMergeLeg(rootContext, applyPlan) {
  const crossTypeMergeOutcome = await readCrossTypeMergeOutcome(rootContext, applyPlan);
  return { crossTypeMergeOutcome, crossTypeMergeOk: assessCrossTypeMerge(crossTypeMergeOutcome) };
}

// ---------------------------------------------------------------------------------------------
// The file-rename leg. Zotero renames a record's PDF when the record's metadata changes
// (autoRenameFiles.onMetadataChange, on by default: defaults/preferences/zotero.js:40, 10.0.6),
// unless the change's notice says skipRenameFile (renameFiles.mjs:213-224). A plugin apply makes
// only the renames its plan lists, and this plan lists none, so a corrected title must leave the
// file's name alone; only a real Zotero runs that observer. The listed-rename leg below is the other
// half: a rename the plan does list. A control record retitled by a plain host save shows the observer is
// armed in this profile -- without it, an unchanged name would prove nothing.
const FILE_RENAME_SEED = Object.freeze({
  title: 'Paper Reconciler Disposable E2E Record Whose PDF Is Named From Its Metadata',
  correctedTitle: 'Paper Reconciler Disposable E2E Record With Its Title Corrected',
  controlTitle: 'Paper Reconciler Disposable E2E Control Record Zotero Renames',
  controlRetitle: 'Paper Reconciler Disposable E2E Control Record Retitled By A Plain Save',
  creator: Object.freeze({ firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }),
  // Far longer than the control's own rename takes; the probe is watched for the whole window.
  waitMs: 10000
});

// A record with one PDF whose file name is what Zotero would name it from the record now.
async function seedAutoNamedRecord(Zotero, title) {
  const record = await seedRecord(Zotero, { title, date: '2026' }, { creators: [FILE_RENAME_SEED.creator] });
  const pdfTitle = Zotero.getString('file-type-pdf');
  const filename = `${Zotero.Attachments.getFileBaseNameFromItem(record, { attachmentTitle: pdfTitle })}.pdf`;
  const pdf = await seedIndexedPdf(Zotero, record, { title: pdfTitle, filename, text: `Paper Reconciler e2e file-rename leg: ${title}.` });
  return { record, pdf, filename };
}

function fileRenameProbePlan(record) {
  const ref = itemRef(record);
  const change = { kind: 'setFields', itemRef: ref, fields: { title: FILE_RENAME_SEED.correctedTitle } };
  return {
    id: 'e2e-file-rename-probe',
    scope: { kind: 'selection', libraryID: ref.libraryID, itemCount: 1 },
    summary: { issueCount: 0, actionCount: 1, byCategory: { metadata: 1 } },
    issues: [],
    actions: [{ id: 'file-rename-retitles', category: 'metadata', risk: 'safe', label: 'Corrects the title', itemRefs: [ref], changes: [change] }]
  };
}

// True at the attachment's own modify notice -- a rename saves the attachment (item.js:3373-3380) --
// or false when none comes within the wait. Zotero's observer starts a rename without awaiting it
// (renameFiles.mjs:287), so a rename is heard by this notice, not by the parent's.
function attachmentModified(Zotero, attachment) {
  let observerID = null;
  const heard = new Promise((resolve) => {
    observerID = Zotero.Notifier.registerObserver({
      notify(event, type, ids) { if (event === 'modify' && ids.includes(attachment.id)) resolve(true); }
    }, ['item'], `paper-reconciler-e2e-file-rename-${attachment.key}`);
  });
  return Promise.race([heard, Zotero.Promise.delay(FILE_RENAME_SEED.waitMs).then(() => false)])
    .finally(() => Zotero.Notifier.unregisterObserver(observerID));
}

function canRunFileRename(rootContext, Zotero) {
  return canSeedPdfMerge(rootContext) && typeof Zotero?.Notifier?.registerObserver === 'function'
    && typeof Zotero?.Attachments?.getFileBaseNameFromItem === 'function' && typeof Zotero?.Promise?.delay === 'function';
}

async function readFileRenameOutcome(rootContext, applyPlan) {
  const Zotero = getZotero(rootContext);
  if (!canRunFileRename(rootContext, Zotero)) return { ran: false, reason: 'no PDF seeding, notifier, file naming or delay' };
  const probe = await seedAutoNamedRecord(Zotero, FILE_RENAME_SEED.title);
  const control = await seedAutoNamedRecord(Zotero, FILE_RENAME_SEED.controlTitle);
  const probeHeard = attachmentModified(Zotero, probe.pdf);
  const plan = fileRenameProbePlan(probe.record);
  const runtime = makeApplyRuntime(rootContext, new Map([[itemRefKey(itemRef(probe.record)), probe.record]]));
  const summary = await applyPlan({ plan, selectedActionIDs: ['file-rename-retitles'], runtime });
  const controlHeard = attachmentModified(Zotero, control.pdf);
  control.record.setField('title', FILE_RENAME_SEED.controlRetitle);
  await control.record.saveTx();
  return {
    ran: true,
    summary: { applied: summary.applied, failed: summary.failed },
    probeTitle: await storedField(Zotero, probe.record, 'title'),
    controlHeard: await controlHeard,
    probeHeard: await probeHeard,
    seededName: probe.filename,
    probeName: probe.pdf.attachmentFilename,
    controlSeededName: control.filename,
    controlName: control.pdf.attachmentFilename
  };
}

/**
 * Did a plugin title correction leave the record's metadata-named PDF as it was, while a plain host
 * save in the same profile made Zotero rename the control record's?
 *
 * @param {object} outcome readFileRenameOutcome's result
 * @returns {boolean} whether the leg passed; true where it could not run (the node fakes), which
 *   run-zotero-e2e.sh refuses in a real host
 */
function assessFileRename(outcome = {}) {
  if (outcome.ran !== true) return true;
  return allHold([
    () => outcome.summary?.applied === 1 && outcome.summary?.failed === 0,
    () => outcome.probeTitle === FILE_RENAME_SEED.correctedTitle,
    () => outcome.controlHeard === true && Boolean(outcome.controlName) && outcome.controlName !== outcome.controlSeededName,
    () => outcome.probeHeard === false && Boolean(outcome.seededName) && outcome.probeName === outcome.seededName
  ]);
}

async function runFileRenameLeg(rootContext, applyPlan) {
  const fileRenameOutcome = await readFileRenameOutcome(rootContext, applyPlan);
  return { fileRenameOutcome, fileRenameOk: assessFileRename(fileRenameOutcome) };
}

// ---------------------------------------------------------------------------------------------
// The listed-rename leg. Three records, each retitled by one change of one plan, each with a PDF:
// one named from its metadata, which the plan lists for renaming (core/file-renames.js); one named
// the same way whose new name already exists in its folder, which the plan holds back; one named by
// hand, which Zotero's rule never renames and the plan never lists. The plan goes through the
// commands' own listing step (bootstrap partitionForPreview) and their apply runtime, so a real
// Zotero's clone, file naming, file system and renameAttachmentFile are what is exercised. The
// first record's change is applied last, so Zotero's Undo of it is the top of the stack, and Undo
// renames its file back through Zotero's own observer (measured on 10.0.6 before this was built).
const LISTED_RENAME_SEED = Object.freeze({
  probeTitle: 'Paper Reconciler Disposable E2E Listed Rename',
  probeCorrected: 'Paper Reconciler Disposable E2E Listed Rename Corrected',
  takenTitle: 'Paper Reconciler Disposable E2E Rename Whose New Name Is Taken',
  takenCorrected: 'Paper Reconciler Disposable E2E Rename Whose New Name Is Taken Corrected',
  // Corrected in letter case alone, so the file's new name differs from its own only in case: the
  // one rename whose free name is read from the folder's listing (file-rename-runtime isNameTaken).
  caseOnlyTitle: 'Paper Reconciler Disposable E2E Case Only Rename',
  caseOnlyCorrected: 'PAPER RECONCILER DISPOSABLE E2E CASE ONLY RENAME',
  manualTitle: 'Paper Reconciler Disposable E2E Hand Named File',
  manualCorrected: 'Paper Reconciler Disposable E2E Hand Named File Corrected',
  manualFilename: 'my reading copy.pdf'
});

function titleFixAction(id, record, title) {
  const ref = itemRef(record);
  return { id, category: 'metadata', risk: 'safe', label: 'Corrects the title', itemRefs: [ref], changes: [{ kind: 'setFields', itemRef: ref, fields: { title } }] };
}

function listedRenamePlan(seeds) {
  const ref = itemRef(seeds.probe.record);
  return {
    id: 'e2e-listed-rename',
    scope: { kind: 'selection', libraryID: ref.libraryID, itemCount: 4 },
    summary: { issueCount: 0, actionCount: 4, byCategory: { metadata: 4 } },
    issues: [],
    actions: [
      titleFixAction('listed-rename-taken', seeds.taken.record, LISTED_RENAME_SEED.takenCorrected),
      titleFixAction('listed-rename-manual', seeds.manual.record, LISTED_RENAME_SEED.manualCorrected),
      titleFixAction('listed-rename-case-only', seeds.caseOnly.record, LISTED_RENAME_SEED.caseOnlyCorrected),
      titleFixAction('listed-rename-probe', seeds.probe.record, LISTED_RENAME_SEED.probeCorrected)
    ]
  };
}

// A metadata-named PDF whose name after the correction is already a file in its folder.
async function seedTakenRecord(Zotero) {
  const seeded = await seedAutoNamedRecord(Zotero, LISTED_RENAME_SEED.takenTitle);
  const corrected = seeded.record.clone(null, { skipTags: true, includeCollections: false });
  corrected.setField('title', LISTED_RENAME_SEED.takenCorrected);
  const takenName = `${Zotero.Attachments.getFileBaseNameFromItem(corrected, { attachmentTitle: seeded.pdf.getField('title') })}.pdf`;
  await Zotero.File.putContentsAsync(joinPath(Zotero.Attachments.getStorageDirectory(seeded.pdf).path, takenName), '');
  return seeded;
}

async function seedHandNamedRecord(Zotero) {
  const record = await seedRecord(Zotero, { title: LISTED_RENAME_SEED.manualTitle, date: '2026' }, { creators: [FILE_RENAME_SEED.creator] });
  const pdf = await seedIndexedPdf(Zotero, record, { title: Zotero.getString('file-type-pdf'), filename: LISTED_RENAME_SEED.manualFilename, text: 'Paper Reconciler e2e listed-rename leg: a hand-named file.' });
  return { record, pdf, filename: LISTED_RENAME_SEED.manualFilename };
}

function canRunListedRename(rootContext, Zotero) {
  return canRunFileRename(rootContext, Zotero) && typeof rootContext.partitionForPreview === 'function'
    && typeof rootContext.repairApplyRuntime === 'function' && typeof Zotero?.UndoHistory?.undo === 'function';
}

// Zotero's Undo of the top entry, and whether it renamed the file back.
async function undoAndHear(Zotero, pdf) {
  const heard = attachmentModified(Zotero, pdf);
  const undone = await Zotero.UndoHistory.undo();
  await heard;
  return { undone: undone === true, nameAfterUndo: pdf.attachmentFilename };
}

const renamesOf = (plan, id) => plan.actions.find((action) => action.id === id) || {};

async function readListedRenameOutcome(rootContext, applyPlan) {
  const Zotero = getZotero(rootContext);
  if (!canRunListedRename(rootContext, Zotero)) return { ran: false, reason: 'no PDF seeding, file naming, listing step or undo' };
  const seeds = {
    taken: await seedTakenRecord(Zotero),
    manual: await seedHandNamedRecord(Zotero),
    caseOnly: await seedAutoNamedRecord(Zotero, LISTED_RENAME_SEED.caseOnlyTitle),
    probe: await seedAutoNamedRecord(Zotero, LISTED_RENAME_SEED.probeTitle)
  };
  const byRef = new Map(Object.values(seeds).map((seed) => [itemRefKey(itemRef(seed.record)), seed.record]));
  const lookup = (ref) => byRef.get(itemRefKey(ref)) || null;
  const { plan } = await rootContext.partitionForPreview(listedRenamePlan(seeds), lookup);
  const summary = await applyPlan({ plan, selectedActionIDs: plan.actions.map((action) => action.id), runtime: rootContext.repairApplyRuntime(lookup) });
  const probe = renamesOf(plan, 'listed-rename-probe');
  const nameAfterApply = seeds.probe.pdf.attachmentFilename;
  return {
    ran: true,
    summary: { applied: summary.applied, failed: summary.failed, renamedFiles: summary.renamedFiles },
    probe: { seededName: seeds.probe.filename, listed: (probe.fileRenames || []).map(({ from, to }) => ({ from, to })), nameAfterApply, ...(await undoAndHear(Zotero, seeds.probe.pdf)) },
    taken: { seededName: seeds.taken.filename, held: (renamesOf(plan, 'listed-rename-taken').fileRenameSkips || []).map((skip) => skip.reason), nameAfterApply: seeds.taken.pdf.attachmentFilename },
    caseOnly: { seededName: seeds.caseOnly.filename, listed: (renamesOf(plan, 'listed-rename-case-only').fileRenames || []).map(({ from, to }) => ({ from, to })), nameAfterApply: seeds.caseOnly.pdf.attachmentFilename },
    manual: { seededName: seeds.manual.filename, listedCount: (renamesOf(plan, 'listed-rename-manual').fileRenames || []).length, nameAfterApply: seeds.manual.pdf.attachmentFilename }
  };
}

/**
 * Did the plan list exactly the rename Zotero's rule makes, did the apply make it to the listed
 * name, did Zotero's Undo rename it back -- was the case-only rename listed and made, and were the
 * held-back and hand-named files untouched?
 *
 * @param {object} outcome readListedRenameOutcome's result
 * @returns {boolean} whether the leg passed; true where it could not run (the node fakes), which
 *   run-zotero-e2e.sh refuses in a real host
 */
function assessListedRename(outcome = {}) {
  if (outcome.ran !== true) return true;
  const { summary, probe, taken, manual } = outcome;
  const listed = probe?.listed?.[0];
  return allHold([
    () => summary?.applied === 4 && summary?.failed === 0 && summary?.renamedFiles === 2,
    () => probe.listed.length === 1 && listed.from === probe.seededName && listed.to !== probe.seededName,
    () => probe.nameAfterApply === listed.to,
    () => probe.undone === true && probe.nameAfterUndo === probe.seededName,
    () => taken.held.length === 1 && taken.held[0] === FILE_RENAME_SKIP.NAME_TAKEN && taken.nameAfterApply === taken.seededName,
    () => manual.listedCount === 0 && manual.nameAfterApply === manual.seededName,
    () => caseOnlyRenameMade(outcome.caseOnly)
  ]);
}

// Listed once, to a name differing from the seeded one in letter case alone, and made.
function caseOnlyRenameMade(caseOnly) {
  const listed = caseOnly?.listed;
  if (listed?.length !== 1 || listed[0].from !== caseOnly.seededName) return false;
  const { to } = listed[0];
  return to !== caseOnly.seededName && to.toLowerCase() === caseOnly.seededName.toLowerCase() && caseOnly.nameAfterApply === to;
}

async function runListedRenameLeg(rootContext, applyPlan) {
  const listedRenameOutcome = await readListedRenameOutcome(rootContext, applyPlan);
  return { listedRenameOutcome, listedRenameOk: assessListedRename(listedRenameOutcome) };
}

// ---------------------------------------------------------------------------------------------
// The attachment-size leg. Zotero.Item has no size property, so bootstrap reads a file's size with
// IOUtils.stat, as Zotero's own getFileSize does (data/item.js:6199-6212 in 10.0.6). The node fakes
// hand bootstrap an IOUtils of their own, so only a real host shows that the global is reachable
// from the plugin's scope and that the snapshot then carries the file's real byte count. A file
// of known length is written, and a linked URL -- which has no file -- must come back with none.

// ASCII only, so its length in characters is its length in bytes.
const ATTACHMENT_SIZE_CONTENT = 'Paper Reconciler disposable end to end test: a file of known length.\n';
const ATTACHMENT_SIZE_FILENAME = 'paper-reconciler-e2e-size.txt';

async function seedSizedAttachments(rootContext) {
  const Zotero = getZotero(rootContext);
  const record = new Zotero.Item('journalArticle');
  record.libraryID = Zotero.Libraries.userLibraryID;
  record.setField('title', 'Paper Reconciler Disposable E2E Attachment Size');
  await record.saveTx();
  const stored = new Zotero.Item('attachment');
  stored.libraryID = record.libraryID;
  stored.parentID = record.id;
  stored.attachmentLinkMode = Zotero.Attachments.LINK_MODE_IMPORTED_FILE;
  stored.attachmentContentType = 'text/plain';
  stored.attachmentPath = `storage:${ATTACHMENT_SIZE_FILENAME}`;
  await stored.saveTx();
  const dir = await Zotero.Attachments.createDirectoryForItem(stored);
  await Zotero.File.putContentsAsync(joinPath(dir, ATTACHMENT_SIZE_FILENAME), ATTACHMENT_SIZE_CONTENT);
  const linked = new Zotero.Item('attachment');
  linked.libraryID = record.libraryID;
  linked.parentID = record.id;
  linked.attachmentLinkMode = Zotero.Attachments.LINK_MODE_LINKED_URL;
  linked.setField('url', 'https://example.org/paper-reconciler-e2e-size');
  await linked.saveTx();
  return { stored, linked };
}

/**
 * Snapshot a stored file of known length and a linked URL through bootstrap's own builder.
 *
 * @param {object} rootContext the plugin object
 * @returns {Promise<object>} the expected and reported sizes, with `ran` false where the host
 *   cannot store a file (the node fakes)
 */
async function readAttachmentSizeOutcome(rootContext) {
  const Zotero = getZotero(rootContext);
  if (typeof Zotero?.Attachments?.createDirectoryForItem !== 'function' || typeof rootContext.zoteroAttachmentToHealthSnapshot !== 'function') {
    return { ran: false, reason: 'no attachment storage or snapshot builder' };
  }
  const { stored, linked } = await seedSizedAttachments(rootContext);
  const options = rootContext.readHealthOptions();
  const storedSnapshot = await rootContext.zoteroAttachmentToHealthSnapshot(stored, options);
  const linkedSnapshot = await rootContext.zoteroAttachmentToHealthSnapshot(linked, options);
  return {
    ran: true,
    expectedBytes: ATTACHMENT_SIZE_CONTENT.length,
    storedSize: storedSnapshot.size ?? null,
    storedFileExists: storedSnapshot.fileExists ?? null,
    linkedSize: linkedSnapshot.size ?? null
  };
}

/**
 * Did the snapshot carry the stored file's real size, and none for the linked URL?
 *
 * @param {object} outcome readAttachmentSizeOutcome's result
 * @returns {boolean} true where the leg could not run, which run-zotero-e2e.sh refuses in a host
 */
function assessAttachmentSize(outcome = {}) {
  if (outcome.ran !== true) return true;
  return outcome.expectedBytes > 0
    && outcome.storedSize === outcome.expectedBytes
    && outcome.linkedSize === null;
}

async function runAttachmentSizeLeg(rootContext) {
  const attachmentSizeOutcome = await readAttachmentSizeOutcome(rootContext);
  return { attachmentSizeOutcome, attachmentSizeOk: assessAttachmentSize(attachmentSizeOutcome) };
}

async function runConversionLeg(rootContext, createPlan, applyPlan) {
  // The preprint -> journalArticle conversion. This leg exists because the unit tests cannot
  // reach the two things that decide whether it is correct: Zotero's real schema, which says
  // which fields a preprint has, and setType's real behaviour, which does the clearing and the
  // base-field move. The schema comes from bootstrap's own adapter, so a host that cannot answer
  // offers no conversion and this leg records that rather than failing.
  const itemTypeSchema = typeof rootContext.itemTypeSchema === 'function' ? rootContext.itemTypeSchema() : null;
  const preprint = await seedDisposablePreprint(rootContext);
  const preprintByRef = new Map([[itemRefKey(itemRef(preprint)), preprint]]);
  const preprintPlan = await createPlan([preprint], {
    showReplacements: false,
    itemTypeSchema,
    fetchOpenAlexMetadataForItem: async () => ({ ...PREPRINT_INCOMING })
  });
  const preprintActionIDs = nonReportActionIDs(preprintPlan);
  const preprintSummary = await applyPlan({
    plan: preprintPlan,
    selectedActionIDs: preprintActionIDs,
    runtime: makeApplyRuntime(rootContext, preprintByRef)
  });
  const conversion = readConversionOutcome(preprintPlan, preprint);
  const conversionOk = conversionLegOk(itemTypeSchema, conversion, preprintSummary, preprintActionIDs);

  return { itemTypeSchema, preprintPlan, preprintActionIDs, preprintSummary, conversion, conversionOk };
}

// Whether the host keeps an undo history to read the staged entries from; legsNotRun names the
// undo leg where it does not.
function undoAvailableIn(rootContext) {
  return typeof getZotero(rootContext)?.UndoHistory?.getUndoAction === 'function';
}

function undoLegOk(rootContext, metadataUndo, duplicatesUndo) {
  // Only assert where the host can produce an undo entry, so a build with undo disabled does not
  // fail the leg -- but where it can, both entries must carry the right action AND a label that
  // actually resolved. Checking the action alone would record an unresolved label and still pass,
  // which is the same recorded-but-unasserted gap that let this leg report a working undo path
  // while stageAction was never called.
  const expectedMergeAction = rootContext.UNDO_ACTION_MERGE_DUPLICATES
    || rootContext.PaperReconciler?.UNDO_ACTION_MERGE_DUPLICATES;
  const expectedRepairAction = repairUndoAction(rootContext);
  return !undoAvailableIn(rootContext)
    || (undoEntryMatches(metadataUndo, expectedRepairAction)
      && undoEntryMatches(duplicatesUndo, expectedMergeAction));

}

async function runReadOnlyLegs(rootContext, createDuplicatePlan, applyPlan) {
  // The venue leg. It writes nothing: the seed, the snapshot and the scan are the whole test,
  // because what was wrong was a READ.
  const conferencePaper = await seedDisposableConferencePaper(rootContext);
  const venueOutcome = await readVenueOutcome(rootContext, conferencePaper);
  // Fail open when the driver was loaded without bootstrap's snapshot builder or the core scan,
  // the way the undo and schema checks do for a host that cannot answer -- the real run always
  // has both, and `ran` is recorded so a run that skipped this is visible in the result rather
  // than reading as a pass.
  const venueOk = venueLegOk(venueOutcome);

  // The title-and-creator leg. Read-only, like the venue one: the seed and the plan are the test.
  // Deliberately NOT fail-open -- everything it needs (Zotero.Item, setCreators,
  // createDuplicateRepairPlan) is present in any host that can run the rest of this file, and a
  // leg that forgives a missing route cannot report the route missing.
  const titleCreatorItems = await seedDisposableTitleCreatorPair(rootContext);
  const titleCreatorOutcome = await readTitleCreatorOutcome(rootContext, titleCreatorItems, createDuplicatePlan);
  const titleCreatorOk = titleCreatorLegOk(titleCreatorOutcome);

  // Eleven real records held together by one DOI. Read-only, and not fail-open -- the whole
  // claim is that the host does NOT propose anything here, so a leg that could skip itself would
  // be indistinguishable from the rule not firing.
  const sharedValueItems = await seedDisposableSharedValueGroup(rootContext);
  const sharedValueOutcome = await readSharedValueOutcome(rootContext, sharedValueItems, createDuplicatePlan);
  const sharedValueOk = sharedValueLegOk(sharedValueOutcome);

  // The pair that must be withheld, with the control that must still group travelling in the
  // same seed. Asserting only the absence would pass on a pipeline that had stopped finding
  // anything at all.
  const contradictionItems = await seedDisposableContradictingGroup(rootContext);
  const contradictionOutcome = await readContradictionOutcome(rootContext, contradictionItems, createDuplicatePlan);
  const contradictionOk = contradictionLegOk(contradictionOutcome, contradictionItems);

  // The linkage supplier run over live items, and openRxiv's prefix carrying the group. The
  // registry answer is stubbed inside the collector call -- the e2e must not reach the network --
  // but the keying, the classifier and the tier are the shipped path.
  const linkageItems = await seedDisposablePreprintBesidePublished(rootContext);
  const linkageOutcome = await readPublishedLinkageOutcome(rootContext, linkageItems, createDuplicatePlan);
  const linkageOk = linkageLegOk(linkageOutcome);

  // The native citation key. Fail open only where the venue leg does, for a driver loaded without
  // bootstrap's snapshot builder; the real run always has it, and `ran` is recorded.
  const citationKeyItems = await seedDisposableCitationKeyRecords(rootContext);
  const citationKeyOutcome = await readCitationKeyOutcome(rootContext, citationKeyItems, applyPlan);
  const citationKeyOk = citationKeyLegOk(citationKeyOutcome);

  // The review collection. Fails open only where the citation-key leg does; run-zotero-e2e.sh
  // refuses a host result in which it did not run.
  const unfiledItems = await seedDisposableUnfiledRecords(rootContext);
  const reviewCollectionOutcome = await readReviewCollectionOutcome(rootContext, unfiledItems, applyPlan);
  const reviewCollectionOk = reviewCollectionLegOk(reviewCollectionOutcome);

  // The rollback. Fails open only where the host cannot put items back or read stored fields (the
  // node fakes); run-zotero-e2e.sh refuses a host result in which it did not run.
  const rollbackItem = await seedDisposableRollbackRecord(rootContext);
  const rollbackOutcome = await readRollbackOutcome(rootContext, rollbackItem, applyPlan);
  const rollbackOk = rollbackLegOk(rollbackOutcome);

  // Notice batching. Fails open only where the host holds no notices (the node fakes);
  // run-zotero-e2e.sh refuses a host result in which it did not run.
  const noticeItems = await seedDisposableNoticeRecords(rootContext);
  const noticeOutcome = await readNoticeBatchingOutcome(rootContext, noticeItems, applyPlan);
  const noticeOk = noticeLegOk(noticeOutcome);

  return { venueOutcome, venueOk, titleCreatorOutcome, titleCreatorOk, sharedValueOutcome, sharedValueOk, contradictionOutcome, contradictionOk, linkageOutcome, linkageOk, citationKeyOutcome, citationKeyOk, reviewCollectionOutcome, reviewCollectionOk, rollbackOutcome, rollbackOk, noticeOutcome, noticeOk };
}

async function runWindowLegs(rootContext, options, item) {
  // Last, so a failure here cannot mask any leg above. It needs the main window up: the driver
  // starts with the plugin, and a modal preview opens over the main window.
  await waitForMainWindow(rootContext);
  const previewDialog = await probePreviewDialog(rootContext, options, item);
  // Fails open only where there is no dialog route at all (the node fakes). In the host the leg
  // always runs, and run-zotero-e2e.sh refuses a result in which it did not.
  const previewOk = !previewDialog.ran || previewDialog.assessment.ok;

  // The apply's progress window, after the preview, with the main window up: it opens over it.
  // Fails open only where no window can be watched for (the node fakes); run-zotero-e2e.sh refuses
  // a host result in which it did not run.
  const progressItems = await seedDisposableProgressRecords(rootContext);
  const progressOutcome = await readApplyProgressOutcome(rootContext, options, progressItems);
  const progressOk = progressLegOk(progressOutcome);

  // A scan's progress window, and its Stop. Fails open only where no window can be watched for
  // (the node fakes); run-zotero-e2e.sh refuses a host result in which it did not run. The metadata
  // count depends on scanYieldEvery, so only its shape is required.
  const scanItems = await seedDisposableScanRecords(rootContext);
  const scanOutcome = await readScanProgressOutcome(rootContext, options, scanItems);
  const scanProgressOk = scanProgressLegOk(scanOutcome);

  // The Merging section in Settings. Fails open only where Settings cannot open (the node fakes);
  // run-zotero-e2e.sh refuses a host result in which it did not run.
  const preferencesPaneOutcome = await readPreferencesPaneOutcome(rootContext);
  const preferencesPaneOk = preferencesPaneLegOk(preferencesPaneOutcome);

  return { previewDialog, previewOk, progressOutcome, progressOk, scanOutcome, scanProgressOk, preferencesPaneOutcome, preferencesPaneOk };
}

// The result file run-zotero-e2e.sh reads: `ok` over every leg, then one section per leg.
function e2eResult(parts) {
  return {
    ok: e2eOk(parts),
    seededItems: 1,
    plannedActions: parts.plan.actions.length,
    selectedActionIDs: parts.selectedActionIDs,
    summary: parts.summary,
    duplicates: {
      seededItems: parts.duplicateItems.length,
      plannedActions: parts.duplicatePlan.actions.length,
      selectedActionIDs: parts.duplicateActionIDs,
      summary: parts.duplicateSummary,
      merge: parts.mergeOutcome,
      mergeCarriedOk: parts.mergeCarriedOk
    },
    preprintConversion: {
      ...ranWhen(parts.itemTypeSchema, 'the host offers no item-type schema, so no type change can be built'),
      schemaAvailable: Boolean(parts.itemTypeSchema),
      plannedActions: parts.preprintPlan.actions.length,
      selectedActionIDs: parts.preprintActionIDs,
      summary: parts.preprintSummary,
      outcome: parts.conversion,
      conversionOk: parts.conversionOk
    },
    ...legSections(parts),
    previewDialog: parts.previewDialog,
    extraMigration: parts.extraMigration,
    undo: {
      ...ranWhen(parts.undoAvailable, 'the host keeps no undo history'),
      metadata: parts.metadataUndo,
      duplicates: parts.duplicatesUndo
    }
  };
}

// A section's `ran`, and why not, for a leg that decides whether it can run from one condition.
function ranWhen(condition, reason) {
  return condition ? { ran: true } : { ran: false, reason };
}

// Every leg the result reports, by its section name. A leg that cannot run where it is loaded
// passes, because the node fakes cannot run most of them; legsNotRun names each one that did not,
// and run-zotero-e2e.sh refuses a host result that names any. A leg added to legSections is in this
// list without being typed here; the four e2eResult builds itself are typed here, and a leg built
// anywhere else must be added by hand, as must a reading in HOST_ONLY_READINGS.
const E2E_LEG_NAMES = Object.freeze([
  'preprintConversion', 'undo', 'previewDialog', 'extraMigration', ...Object.keys(legSections({}))
]);

// Readings a leg that ran cannot make without a host, and passes without: [leg, path in its
// outcome, why]. A path names a nested reading with dots.
const HOST_ONLY_READINGS = Object.freeze([
  ['titleCreator', 'scanRan', "it never read its pair through the scan's snapshot"],
  ['reviewCollection', 'datesReadable', "it did not read the filed items' stored Date Modified"],
  ['reviewCollection', 'undo.ran', "it did not run Undo and Redo of its filings, so the review collection's place in the Trash was never read"],
  ['publishedLinkage', 'schemaAvailable', 'the host offered no item-type schema, so no type correction could be offered']
]);

// The value at a dotted path in `outcome`, or undefined where any step of it is missing.
function readingAt(outcome, path) {
  return path.split('.').reduce((value, key) => value?.[key], outcome);
}

/**
 * Every leg of an e2e result that did not run, and every reading only a host can make that a leg
 * which ran did not make. Each passes its own verdict, so a host result in which any is named
 * measured less than it says.
 *
 * @param {object} result the e2e result runDisposableE2E writes
 * @returns {string[]} one line per gap, `leg: why`; empty when every leg ran in full
 */
function legsNotRun(result = {}) {
  const sectionOf = (leg) => result[leg];
  const declined = E2E_LEG_NAMES.flatMap((leg) => {
    const section = sectionOf(leg);
    if (!section) return [`${leg}: no result`];
    if (section.ran === true) return [];
    return [`${leg}: ${section.reason || 'it did not run'}`];
  });
  const partial = HOST_ONLY_READINGS
    .filter(([leg, path]) => sectionOf(leg)?.ran === true && readingAt(sectionOf(leg).outcome, path) !== true)
    .map(([leg, , why]) => `${leg}: ${why}`);
  return declined.concat(partial);
}

function e2eOk(parts) {
  return allHold([
    'metadataOk', 'duplicatesOk', 'pdfMergeOk', 'recordMergeOk', 'crossTypeMergeOk', 'fileRenameOk', 'listedRenameOk', 'attachmentSizeOk', 'undoOk', 'conversionOk', 'venueOk', 'titleCreatorOk',
    'sharedValueOk', 'contradictionOk', 'linkageOk', 'citationKeyOk', 'reviewCollectionOk', 'rollbackOk', 'noticeOk', 'previewOk', 'progressOk',
    'scanProgressOk', 'preferencesPaneOk'
  ].map((name) => () => parts[name]));
}

// The read-only and window legs' sections: each leg's outcome beside its verdict.
function legSections(parts) {
  return {
    pdfMerge: legSection(parts.pdfMergeOutcome, { pdfMergeOk: parts.pdfMergeOk }),
    recordMerge: legSection(parts.recordMergeOutcome, { recordMergeOk: parts.recordMergeOk }),
    crossTypeMerge: legSection(parts.crossTypeMergeOutcome, { crossTypeMergeOk: parts.crossTypeMergeOk }),
    fileRename: legSection(parts.fileRenameOutcome, { fileRenameOk: parts.fileRenameOk }),
    listedRename: legSection(parts.listedRenameOutcome, { listedRenameOk: parts.listedRenameOk }),
    attachmentSize: legSection(parts.attachmentSizeOutcome, { attachmentSizeOk: parts.attachmentSizeOk }),
    venue: legSection(parts.venueOutcome, { venueOk: parts.venueOk }),
    titleCreator: legSection(parts.titleCreatorOutcome, { titleCreatorOk: parts.titleCreatorOk }),
    sharedValue: legSection(parts.sharedValueOutcome, { sharedValueOk: parts.sharedValueOk }),
    contradiction: legSection(parts.contradictionOutcome, { contradictionOk: parts.contradictionOk }),
    publishedLinkage: legSection(parts.linkageOutcome, { linkageOk: parts.linkageOk }),
    citationKey: legSection(parts.citationKeyOutcome, { citationKeyOk: parts.citationKeyOk }),
    reviewCollection: legSection(parts.reviewCollectionOutcome, { reviewCollectionOk: parts.reviewCollectionOk }),
    rollback: legSection(parts.rollbackOutcome, { rollbackOk: parts.rollbackOk }),
    noticeBatching: legSection(parts.noticeOutcome, { noticeOk: parts.noticeOk }),
    applyProgress: legSection(parts.progressOutcome, { progressOk: parts.progressOk }),
    scanProgress: legSection(parts.scanOutcome, { scanProgressOk: parts.scanProgressOk }),
    preferencesPane: legSection(parts.preferencesPaneOutcome, { preferencesPaneOk: parts.preferencesPaneOk })
  };
}

// A leg's section: whether it ran, and why not, then its outcome and verdict. `ran` is read from the
// section alone (legsNotRun), as for the legs e2eResult builds itself, so every section says it in
// the same place and a test fixture cannot set it where the driver does not write it.
function legSection(outcome, verdict) {
  return { ...ranWhen(outcome?.ran === true, outcome?.reason || 'it did not run'), outcome, ...verdict };
}

/**
 * Did the preprint conversion leg pass? Without a schema there is nothing to assert beyond "no
 * conversion was offered", which is the documented fail-closed path rather than a failure.
 *
 * @param {object|null} itemTypeSchema bootstrap's schema adapter, or null where the host has none
 * @param {object} conversion readConversionOutcome's result
 * @param {object} preprintSummary the apply's summary
 * @param {string[]} preprintActionIDs the actions the leg selected
 * @returns {boolean} whether every check held
 */
function conversionLegOk(itemTypeSchema, conversion, preprintSummary, preprintActionIDs) {
  // Without a schema no type change can be built (openalex-update.js isTypeChangeSchema), so the
  // leg has nothing to measure: it did not run, and legsNotRun names it.
  if (!itemTypeSchema) return true;
  return allHold([
    () => conversion.planned,
    () => preprintSummary.failed === 0,
    () => preprintSummary.applied === preprintActionIDs.length,
    () => conversion.itemType === 'journalArticle',
    () => conversion.dropped.length > 0,
    () => conversion.droppedMatches,
    () => conversion.unlocking.length > 0,
    () => conversion.unlocking.every((field) => conversion.unlocked[field]),
    () => conversion.remapped.length > 0,
    () => conversion.remappedMatches,
    () => conversion.remapped.every((move) => conversion.moved[move.split('->')[1]])
  ]);
}

function mergeCarriedLegOk(mergeOutcome) {
  return allHold([
    () => mergeOutcome.planned,
    () => mergeOutcome.plannedUpdates.length > 0,
    () => CARRIED_FIELDS.every((field) => mergeOutcome.carried[field]),
    () => KEPT_FIELDS.every((field) => mergeOutcome.kept[field])
  ]);
}

function venueLegOk(venueOutcome) {
  return !venueOutcome.ran || allHold([
    () => venueOutcome.ran,
    () => venueOutcome.venue === CONFERENCE_SEED_FIELDS.proceedingsTitle,
    () => venueOutcome.venueField === 'proceedingsTitle',
    () => venueOutcome.reportedMissingVenue === false,
    () => venueOutcome.provenanceReported,
    () => venueOutcome.markerFound === 'url',
    () => venueOutcome.provenanceVenueField === 'proceedingsTitle'
  ]);
}

/**
 * Did the title-and-creator leg pass?
 *
 * The live half must group the pair on the title route with the creator shape Zotero stores, and
 * the scan half, where it ran, must name the creator type and group the pair too.
 *
 * @param {object} titleCreatorOutcome what readTitleCreatorOutcome returned
 * @returns {boolean}
 */
function titleCreatorLegOk(titleCreatorOutcome) {
  return titleCreatorScanOk(titleCreatorOutcome) && allHold([
    () => titleCreatorOutcome.mergeProposed,
    () => titleCreatorOutcome.lastName === TITLE_CREATOR_AUTHOR.lastName,
    () => titleCreatorOutcome.firstInitial === TITLE_CREATOR_AUTHOR.firstName.charAt(0),
    // fieldMode 0 is a two-part personal name, which is what creatorMatchKeys takes an initial
    // from. A host that returned the API JSON form instead would have no fieldMode at all.
    () => titleCreatorOutcome.fieldMode === 0,
    () => titleCreatorOutcome.creatorKeys.includes('lastName'),
    () => titleCreatorOutcome.creatorKeys.includes('firstName'),
    () => titleCreatorOutcome.creatorKeys.includes('fieldMode')
  ]);
}

// The scan half, which reads the pair through the plugin's snapshot rather than the live item. It
// cannot run without bootstrap's snapshot builder, as in the node fakes, and skips there like the
// venue leg; scripts/run-zotero-e2e.sh refuses a host result in which it did not run.
function titleCreatorScanOk(titleCreatorOutcome) {
  return !titleCreatorOutcome.scanRan || allHold([
    () => titleCreatorOutcome.snapshotCreatorType === TITLE_CREATOR_AUTHOR.creatorType,
    () => titleCreatorOutcome.scanGrouped
  ]);
}

function sharedValueLegOk(sharedValueOutcome) {
  return allHold([
    () => sharedValueOutcome.duplicateClass === 'dataDefect',
    () => sharedValueOutcome.mergeProposed === false,
    () => sharedValueOutcome.proposedActions === 0,
    () => sharedValueOutcome.sharedKeyField === 'DOI',
    () => sharedValueOutcome.sharedKeyCount === SHARED_VALUE_RECORDS
  ]);
}

function contradictionLegOk(contradictionOutcome, contradictionItems) {
  return allHold([
    () => contradictionOutcome.mergesProposed === 1,
    () => contradictionOutcome.withheldKeyAppears === false,
    () => contradictionOutcome.mergedKeys.length === 2,
    () => contradictionOutcome.mergedKeys.includes(contradictionItems[0]?.key),
    () => contradictionOutcome.mergedKeys.includes(contradictionItems[2]?.key)
  ]);
}

/**
 * Is the preprint beside its published version offered as a merge that keeps the published record
 * and changes no type, at tier 2 with the supplier's answer and tier 3 without it?
 *
 * @param {object} linkageOutcome readPublishedLinkageOutcome's result
 * @returns {boolean}
 */
function linkageLegOk(linkageOutcome) {
  return allHold([
    () => linkageOutcome.duplicateClass === 'preprintAndPublished',
    () => linkageOutcome.confirmedCount === 1,
    () => linkageOutcome.evidenceTier === 2,
    // The repair is the merge into the published record, with no type changed.
    () => linkageOutcome.mergesOffered === 1,
    () => linkageOutcome.keptKey === linkageOutcome.publishedKey,
    () => linkageOutcome.typeCorrectionProposed === false,
    // The control, in the same leg: without the supplier's answer the identical group is tier 3,
    // and is offered the same merge.
    () => linkageOutcome.unsuppliedTier === 3,
    () => linkageOutcome.unsuppliedMergesOffered === 1,
    () => linkageOutcome.unsuppliedTypeCorrectionProposed === false
  ]);
}

function citationKeyLegOk(citationKeyOutcome) {
  return !citationKeyOutcome.ran || allHold([
    () => citationKeyOutcome.snapshotKey === CITATION_KEY_SEED,
    () => citationKeyOutcome.offeredToKeyed === 0,
    () => citationKeyOutcome.offeredToKeyless === 1,
    () => citationKeyOutcome.proposedKinds.every((kind) => kind === 'setFields'),
    () => citationKeyOutcome.proposedKey !== '',
    () => citationKeyOutcome.failed === 0,
    () => citationKeyOutcome.applied === 4,
    () => citationKeyOutcome.writtenKey === citationKeyOutcome.proposedKey,
    () => citationKeyOutcome.extraAfter === '',
    () => citationKeyOutcome.secondScanWrites === 0,
    () => citationKeyOutcome.conflict.reported === 1,
    () => citationKeyOutcome.conflict.fieldKey === CITATION_KEY_CONFLICT.fieldKey,
    () => citationKeyOutcome.conflict.extraKey === CITATION_KEY_CONFLICT.extraKey,
    () => citationKeyOutcome.conflict.writesOffered === 0,
    () => supersededLinesOk(citationKeyOutcome.superseded)
  ]);
}

/**
 * Whether the review-collection leg held: both records filed into one created collection, their
 * Date Modified left alone, nothing offered again, and Undo of the filings putting the collection
 * in the Trash, with Redo taking it out. Passes a leg that did not run, as the node fakes cannot.
 *
 * @param {object} reviewCollectionOutcome what readReviewCollectionOutcome measured
 * @returns {boolean}
 */
function reviewCollectionLegOk(reviewCollectionOutcome) {
  return !reviewCollectionOutcome.ran || allHold([
    () => reviewCollectionOutcome.offered === REVIEW_COLLECTION_RECORDS,
    () => reviewCollectionOutcome.collectionNames.length === 1,
    () => reviewCollectionOutcome.failed === 0,
    () => reviewCollectionOutcome.applied === REVIEW_COLLECTION_RECORDS,
    () => reviewCollectionOutcome.collectionsNamed === 1,
    () => reviewCollectionOutcome.filed === REVIEW_COLLECTION_RECORDS,
    () => reviewCollectionOutcome.secondScanOffers === 0,
    // Filing leaves Date Modified alone; run-zotero-e2e.sh refuses a host result without the dates.
    () => (reviewCollectionOutcome.datesReadable !== true || (reviewCollectionOutcome.datesSeededInPast === REVIEW_COLLECTION_RECORDS && reviewCollectionOutcome.datesKept === REVIEW_COLLECTION_RECORDS)),
    // run-zotero-e2e.sh refuses a host result in which Undo did not run.
    () => reviewCollectionUndoHeld(reviewCollectionOutcome.undo)
  ]);
}

// Every filing was one of the plugin's repairs and Undo took it back, putting the collection the
// first one created in the Trash; Redo filed both records again and took the collection out.
function reviewCollectionUndoHeld(undo = {}) {
  if (undo.ran !== true) return true;
  const everyStep = (values, expected) => values.length === REVIEW_COLLECTION_RECORDS && values.every((value) => value === expected);
  return Boolean(undo.expectedAction) && everyStep(undo.actions, undo.expectedAction)
    && everyStep(undo.undone, true) && undo.trashedAfterUndo === true && undo.filedAfterUndo === 0
    && everyStep(undo.redone, true) && undo.trashedAfterRedo === false && undo.filedAfterRedo === REVIEW_COLLECTION_RECORDS;
}

function rollbackLegOk(rollbackOutcome) {
  return !rollbackOutcome.ran || allHold([
    () => rollbackOutcome.statuses.join(',') === 'failed,applied',
    () => rollbackOutcome.storedDOI === ROLLBACK_SEED.doi,
    () => rollbackOutcome.loadedDOI === ROLLBACK_SEED.doi,
    () => rollbackOutcome.storedTitle === ROLLBACK_SEED.retitle
  ]);
}

function noticeLegOk(noticeOutcome) {
  return !noticeOutcome.ran || allHold([
    () => noticeOutcome.applied === NOTICE_RECORDS,
    () => noticeOutcome.failed === 0,
    // One delivery, carrying every change, committed once: the whole apply is one notice naming
    // every record. A host that delivered per change, or split a batch per item, fails all three.
    () => noticeOutcome.batchSizes.join(',') === String(NOTICE_RECORDS),
    () => noticeOutcome.commitCounts.join(',') === '1',
    () => noticeOutcome.noticesHeard === 1,
    () => noticeOutcome.itemsPerNotice.join(',') === String(NOTICE_RECORDS),
    () => noticeOutcome.heardOrder.join(',') === Array.from({ length: NOTICE_RECORDS }, (_, index) => index).join(','),
    () => noticeOutcome.heardInsideApplyTransaction === 0
  ]);
}

function progressLegOk(progressOutcome) {
  return !progressOutcome.ran || allHold([
    () => progressOutcome.opened === true,
    () => progressOutcome.stopPressed === true,
    () => progressOutcome.statuses.join(',') === 'applied,applied,skipped,skipped',
    () => progressOutcome.barValue === `${PROGRESS_RECORDS}`,
    () => progressOutcome.barMax === `${PROGRESS_RECORDS}`,
    () => progressOutcome.ruleRows === 1,
    () => /^Stopped\./.test(progressOutcome.messageText),
    () => progressOutcome.stopHidden === true,
    () => progressOutcome.closeShown === true,
    () => progressOutcome.alerts === 0
  ]);
}

// ------------------------------------------------------------------ the Merging section in Settings

// The kept-record preference and the controls that show it. Unit tests hold the pane's markup and
// values; only a real Zotero binds them (Zotero_Preferences._syncFromPref and _syncToPrefOnModify,
// preferences/preferences.js:446-475 at 10.0.9), the way its own panes bind a radiogroup
// (preferences_general.xhtml:41-45).
const KEPT_RECORD_PREF = 'extensions.paperReconciler.keptRecord';
const KEPT_RECORD_GROUP_ID = 'paper-reconciler-kept-record';
const SETTINGS_WAIT_MS = 20000;

// What the Merging section shows right now, read off the open Settings window.
function readKeptRecordControls(win, Zotero) {
  const group = win?.document?.getElementById?.(KEPT_RECORD_GROUP_ID);
  if (!group) return { found: false };
  const width = win.innerWidth;
  const radios = [...group.querySelectorAll('radio')];
  const radioBoxes = radios.map((radio) => {
    const box = radio.getBoundingClientRect();
    return { width: box.width, right: box.right };
  });
  return {
    found: true,
    shown: `${group.value ?? ''}`,
    stored: `${Zotero.Prefs.get(KEPT_RECORD_PREF, true) ?? ''}`,
    hasUserValue: Zotero.Prefs.prefHasUserValue?.(KEPT_RECORD_PREF, true) ?? null,
    radios: radios.length,
    // Every choice inside the window: a label that runs off its edge cannot be read. The widths
    // are kept beside the verdict, so a failure says by how much and on which choice.
    allInside: radioBoxes.length > 0 && radioBoxes.every((box) => box.width > 0 && box.right <= width),
    windowWidth: width,
    radioBoxes
  };
}

// Change the preference, then press Restore defaults, reading the section after each.
async function exerciseKeptRecordControls(rootContext, win, Zotero) {
  const read = () => readKeptRecordControls(win, Zotero);
  const opened = read();
  Zotero.Prefs.set(KEPT_RECORD_PREF, 'earliestAdded', true);
  await waitUntil(rootContext, () => read().shown === 'earliestAdded', { timeoutMs: SETTINGS_WAIT_MS });
  const afterSet = read();
  win.document.querySelector('[data-pr-restore="keptRecord"]')?.click();
  await waitUntil(rootContext, () => read().shown === 'latestCorrect', { timeoutMs: SETTINGS_WAIT_MS });
  return { opened, afterSet, afterRestore: read() };
}

// Whether Zotero has finished loading this plugin's pane and shown it. Zotero puts the pane's
// markup in the window before it loads the pane's strings and shows it (preferences.js _loadPane,
// then _showPane, 10.0.6 and 10.0.10), so the controls exist, bound to their preference, while
// they are still hidden and measure 0 wide; a leg that read them then measured nothing.
function paneShownIn(win, paneID) {
  const pane = win?.Zotero_Preferences?.panes?.get?.(paneID);
  return pane?.loaded === true && pane.container?.hidden === false;
}

// Zotero and this plugin's pane, where Settings can be opened on it; null in the node fakes.
function settingsHostOf(rootContext) {
  const Zotero = getZotero(rootContext);
  const paneID = rootContext.preferencePaneIDs?.[0];
  const canOpen = typeof Zotero?.Utilities?.Internal?.openPreferences === 'function';
  return canOpen && paneID && typeof Zotero.Prefs?.set === 'function' ? { Zotero, paneID } : null;
}

/**
 * Open Settings on this plugin's pane in a real Zotero and check the Merging section: it shows the
 * stored choice, follows the preference when it changes, and Restore defaults clears it.
 *
 * @param {object} rootContext the plugin object: its registered `preferencePaneIDs`, and `Zotero`
 * @returns {Promise<object>} what was read, with `ran` false where the host cannot open Settings
 */
async function readPreferencesPaneOutcome(rootContext) {
  const host = settingsHostOf(rootContext);
  if (!host) return { ran: false, reason: 'no Settings window to open, or no registered pane' };
  const { Zotero, paneID } = host;
  const win = Zotero.Utilities.Internal.openPreferences(paneID);
  try {
    const found = await waitUntil(rootContext, () => readKeptRecordControls(win, Zotero).found, { timeoutMs: SETTINGS_WAIT_MS });
    if (!found) return { ran: true, found: false };
    const paneShown = await waitUntil(rootContext, () => paneShownIn(win, paneID), { timeoutMs: SETTINGS_WAIT_MS });
    if (!paneShown) return { ran: true, found: true, paneShown: false };
    return { ran: true, found: true, paneShown: true, ...await exerciseKeptRecordControls(rootContext, win, Zotero) };
  } finally {
    Zotero.Prefs.clear(KEPT_RECORD_PREF, true);
    win?.close?.();
  }
}

/**
 * Whether the Merging section bound its preference in the host: on a pane Zotero has shown, shown as
 * stored, followed a change, and Restore defaults returned it to the default, with every choice
 * inside the window.
 *
 * @param {object} outcome readPreferencesPaneOutcome's result
 * @returns {boolean} true where the leg did not run (the node fakes)
 */
function preferencesPaneLegOk(outcome) {
  return !outcome.ran || allHold([
    () => outcome.found === true,
    () => outcome.paneShown === true,
    () => outcome.opened.shown === 'latestCorrect' && outcome.opened.stored === 'latestCorrect',
    () => outcome.opened.radios === 5 && outcome.opened.allInside === true,
    // The live half of `hasUserValue !== true` below: the same reading after the change says yes.
    () => outcome.afterSet.shown === 'earliestAdded' && outcome.afterSet.hasUserValue === true,
    () => outcome.afterRestore.shown === 'latestCorrect' && outcome.afterRestore.stored === 'latestCorrect',
    () => outcome.afterRestore.hasUserValue !== true
  ]);
}

function scanProgressLegOk(scanOutcome) {
  return !scanOutcome.ran || allHold([
    () => scanOutcome.opened === true,
    () => scanOutcome.stopPressed === true,
    () => scanOutcome.previewOpened === false,
    () => scanOutcome.rows[0] === 'Loading records:Done',
    () => new RegExp(`^Checking metadata:[\\d,]+ / ${SCAN_RECORDS}:active$`).test(scanOutcome.rows[1] || ''),
    () => /^Stopped\. The scan ended before it finished; nothing was written\.$/.test(scanOutcome.messageText),
    () => scanOutcome.stopHidden === true,
    () => scanOutcome.closeShown === true
  ]);
}

/**
 * Start the e2e run when the environment asks for it, and never otherwise.
 *
 * Called from startup, so the gate is `PAPER_RECONCILER_E2E=1` plus the disposable-path
 * assertions. A failure writes `ok: false` with the message to the result file rather than
 * throwing into startup, because a driver that takes the plugin down with it reports nothing.
 *
 * @param {object} [rootContext] the plugin object
 * @param {object} [options] env, setTimeout and writer overrides
 * @returns {boolean} whether a run was scheduled
 */
function startDisposableE2E(rootContext = root, options = {}) {
  if (getEnv(rootContext, options, 'PAPER_RECONCILER_E2E') !== '1') return false;
  const schedule = options.setTimeout || rootContext.setTimeout || ((fn) => fn());
  schedule(async () => {
    try {
      await runDisposableE2E(rootContext, options);
    } catch (error) {
      debug(rootContext, error?.message || String(error));
      const resultPath = getEnv(rootContext, options, 'PAPER_RECONCILER_E2E_RESULT');
      if (resultPath) {
        try {
          const writer = options.writeTextFile || ((filePath, text) => defaultWriteTextFile(rootContext, filePath, text));
          await writer(resultPath, `${JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2)}\n`);
        } catch (_writeError) {
          // Keep the original failure visible in the Zotero debug log.
        }
      }
    }
  }, 0);
  return true;
}

function windowWatcherOf(rootContext, options) {
  return getServices(rootContext, options)?.ww;
}

function windowTypeOf(win) {
  return win.document?.documentElement?.getAttribute?.('windowtype') || '';
}

// Calls `onLoaded(win, windowtype)` once for each window that opens, when it has loaded.
function windowLoadObserver(onLoaded) {
  return {
    observe(subject, topic) {
      if (topic !== 'domwindowopened') return;
      subject.addEventListener('load', () => onLoaded(subject, windowTypeOf(subject)), { once: true });
    }
  };
}

function footerButton(win, label) {
  return Array.from(win.document.querySelectorAll('.pr-footer button')).find((node) => node.getAttribute('label') === label);
}

// Press a button the way a person would, if it is there to press; says whether it was.
function pressButton(button, method) {
  if (typeof button?.[method] !== 'function') return false;
  button[method]();
  return true;
}

function closeProgressWindow(progressWindow, button) {
  if (!pressButton(button('Close'), 'doCommand')) progressWindow?.close?.();
}

function elementReader(win) {
  const doc = win?.document || null;
  return (id) => doc?.getElementById(id) || null;
}

function stopAndCloseState(read) {
  return {
    stopHidden: read('stop')?.hidden === true,
    closeShown: read('close') ? read('close').hidden !== true : false
  };
}

// Whether two lists of strings hold the same members, in any order.
function sameMembers(actual, expected) {
  const sorted = (list) => [...new Set(list)].sort().join('\n');
  return actual.length === expected.length && sorted(actual) === sorted(expected);
}

// Every check in order, stopping at the first that fails: the && chain a leg's verdict was, with each
// condition its own function so a later one may rely on an earlier one having held. It returns what
// the chain returned -- the first falsy value, or the last -- because that value is the result's.
function allHold(checks) {
  let held = true;
  for (const check of checks) {
    held = check();
    if (!held) return held;
  }
  return held;
}

function selectionScopeOf(items) {
  return { kind: 'selection', libraryID: items[0]?.libraryID ?? null, itemCount: items.length };
}

function actionsWithChange(plan, kind) {
  return (plan.actions || []).filter((action) => (action.changes || []).some((change) => change.kind === kind));
}

// Every field name the items' creators carry, sorted.
function creatorFieldNames(items) {
  return [...new Set(items.flatMap((item) => (
    typeof item.getCreators === 'function' ? item.getCreators().flatMap((creator) => Object.keys(creator)) : []
  )))].sort();
}

function classEvidenceOf(issue) {
  return {
    duplicateClass: issue ? `${issue.evidence?.duplicateClass ?? ''}` : null,
    evidenceTier: issue ? issue.evidence?.evidenceTier ?? null : null
  };
}

const api = {
  assertDisposableE2EPaths,
  runDisposableE2E,
  readConversionOutcome,
  conversionLegOk,
  waitForExtraMigration,
  EXTRA_MIGRATION_FLAG_SQL,
  PREVIEW_PROBE_ROWS,
  buildPreviewProbePlan,
  measurePreviewWindow,
  assessPreviewLayout,
  probePreviewDialog,
  openPreviewThenCancel,
  seedDisposableTitleCreatorPair,
  readTitleCreatorOutcome,
  titleCreatorLegOk,
  linkageLegOk,
  preferencesPaneLegOk,
  readPreferencesPaneOutcome,
  seedDisposableSharedValueGroup,
  readSharedValueOutcome,
  seedDisposableContradictingGroup,
  readContradictionOutcome,
  seedDisposablePreprintBesidePublished,
  readPublishedLinkageOutcome,
  seedDisposableCitationKeyRecords,
  readCitationKeyOutcome,
  supersededLinesOk,
  CITATION_KEY_SEED,
  CITATION_KEY_CONFLICT,
  seedDisposableUnfiledRecords,
  readReviewCollectionOutcome,
  reviewCollectionLegOk,
  reviewCollectionAcrossUndo,
  filedCount,
  REVIEW_COLLECTION_RECORDS,
  legsNotRun,
  E2E_LEG_NAMES,
  seedDisposableRollbackRecord,
  readRollbackOutcome,
  ROLLBACK_SEED,
  seedDisposableNoticeRecords,
  readNoticeBatchingOutcome,
  seedDisposableProgressRecords,
  readApplyProgressOutcome,
  seedDisposableScanRecords,
  readAttachmentSizeOutcome,
  assessAttachmentSize,
  readScanProgressOutcome,
  seedDisposablePdfDuplicatePair,
  readPdfMergeOutcome,
  assessPdfMerge,
  assessRecordMerge,
  mergeNoteAcrossUndo,
  RECORD_MERGE_SEED,
  assessCrossTypeMerge,
  CROSS_TYPE_MERGE_SEED,
  assessFileRename,
  assessListedRename,
  FILE_RENAME_SEED,
  PDF_MERGE_RECORDS,
  SCAN_RECORDS,
  PROGRESS_RECORDS,
  NOTICE_RECORDS,
  CITATION_KEY_SUPERSEDED,
  SHARED_VALUE_RECORDS,
  startDisposableE2E
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
