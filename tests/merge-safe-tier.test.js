const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');
const { buildMergePlan, mergeOfferRisk, isMergeOffer, MERGE_OFFER_LABEL, describeMergeCarry, mergeNoteHtml } = require('../plugin/core/duplicates');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
const { DOI, TITLE, CLEAN_AUTHORS, GARBLED_AUTHORS, REGISTERED, snapshot, resolver } = require('./helpers/registry-records');

// A merge offer is safe -- ticked when the preview opens, and by Select Safe -- only where the DOI's
// registrar shows the
// records are one paper and nothing identifying disagrees. Measured 2026-12-01 over the 269 merge
// offers of a 5,891-record collection: 126 pass. Any one failing condition leaves the offer for
// review, and the offer says which.

const kept = (fields = {}) => snapshot('KEPTREC1', { publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589', ...fields });
const other = (fields = {}) => snapshot('OTHERREC', { dateAdded: '2024-06-01 10:00:00', ...fields });

async function offerOf(items, resolve = resolver().resolve, keptRecord) {
  const plan = await createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 }, options: { resolveRegistryRecords: resolve, keptRecord } });
  const action = plan.actions.find(isMergeOffer);
  assert.ok(action, 'the pair is offered as a merge');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(action.id));
  return { plan, action, issue, merge: action.changes.find((change) => change.kind === 'mergeDuplicateItems') };
}

// ------------------------------------------------------------------ safe

// One label for every merge offer: the recorded decision that the safe tier needs no UI change
// (2026-11-30). Safe and review differ in risk only.
test('two records the registrar confirms as one paper make a safe offer, under the merge offer\'s one label', async () => {
  const { action, issue } = await offerOf([kept(), other()]);
  assert.equal(action.risk, 'safe');
  assert.equal(action.label, MERGE_OFFER_LABEL);
  assert.match(issue.detail, /Safe: Crossref confirms every record is this paper/, issue.detail);
});

// ------------------------------------------------------------------ review, one condition at a time

for (const [what, items, resolve, reason] of [
  ['a record holds no DOI', () => [kept(), other({ DOI: '' })], null, /not every record holds the DOI/],
  ['the registrar could not be reached', () => [kept(), other()], () => resolver([], { unchecked: [DOI] }).resolve, /registrar could not be reached/],
  ['the registrar holds no record of the DOI', () => [kept(), other()], () => resolver([]).resolve, /registrar holds no record of the DOI/],
  ['a record is the paper only through another record\'s DOI', () => [kept(), other({ title: 'AlphaFold (paper)', creators: [] })], null, /a record is not shown to be this paper by its own title or authors/],
  ['a record\'s authors disagree with the registrar\'s', () => [kept(), other({ creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' }, { creatorType: 'author', firstName: 'Alan', lastName: 'Turing' }] })], null, /authors disagree with the registrar's/],
  ['a record\'s authors could not be read', () => { const unread = other(); delete unread.creators; return [kept(), unread]; }, null, /authors could not be read/],
  // Both records agree with each other: a pair whose own years are two apart is refused as a merge
  // before this rule (core/duplicate-classes.js), so only the registrar's year can disagree here.
  ['a record\'s year is more than one from the registrar\'s', () => [kept({ date: '2019' }), other({ date: '2019' })], null, /year differs from the registrar's by more than one/],
  ['the merge would drop a citation key', () => [kept({ citationKey: 'jumper2021' }), other({ citationKey: 'jumperHighly2021' })], null, /would drop a citation key/],
  ['no record matches the registrar field by field', () => [kept({ volume: '597' }), other({ volume: '597' })], null, /no record matches the registrar's record field by field/]
]) {
  test(`the offer is left for review when ${what}`, async () => {
    const { action, issue } = await offerOf(items(), resolve ? resolve() : undefined);
    assert.equal(action.risk, 'review');
    assert.equal(action.label, MERGE_OFFER_LABEL);
    assert.match(issue.detail, reason, issue.detail);
  });
}

// Shown on entries, because the scan masks a stamped identifier before it plans: the merge entry
// says so in carriesImpossibleIdentifier (core/health.js mergeGroupEntry).
test('the offer is left for review when a record carries an identifier more records share than one work can', () => {
  const registry = { records: new Map([[DOI, REGISTERED]]), unchecked: new Set() };
  const entries = [{ ...kept(), carriesImpossibleIdentifier: true }, other()];
  const plan = buildMergePlan(entries, { registry });
  assert.deepEqual(mergeOfferRisk(entries, plan, registry), { risk: 'review', reason: 'Review: a record carries an identifier shared by more records than one work can have.' });
});

// A PDF merge trashes one copy of a file whose extracted text matches the kept copy's
// (core/health.js attachmentFingerprint): a different scan of the same text passes that check, so
// it is not offered by default until it has been measured on a real library.
test('the offer is left for review when it also merges two copies of a PDF', () => {
  const registry = { records: new Map([[DOI, REGISTERED]]), unchecked: new Set() };
  const entries = [kept(), other()];
  const plan = buildMergePlan(entries, { registry });
  assert.equal(mergeOfferRisk(entries, plan, registry).risk, 'safe', 'CONTROL: the same pair without a PDF merge is safe');
  assert.match(mergeOfferRisk(entries, plan, registry, { pdfChange: { kind: 'mergeAttachmentMetadata' } }).reason, /merges two copies of a PDF/);
});

// ------------------------------------------------------------------ the preview

test('the preview ticks a safe merge when it opens, and a merge for review is left unticked', async () => {
  const safe = await offerOf([kept(), other()]);
  const review = await offerOf([kept({ date: '2019' }), other({ date: '2019' })]);
  const viewOf = (plan) => createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions).find((view) => view.category === 'duplicates');
  assert.equal(viewOf(safe.plan).selectedByDefault, true);
  assert.equal(viewOf(review.plan).selectedByDefault, false);
});

test('a merge offer is told by its change, and nothing else is one', () => {
  assert.ok(isMergeOffer({ label: MERGE_OFFER_LABEL, changes: [{ kind: 'mergeDuplicateItems' }] }));
  assert.ok(!isMergeOffer({ label: MERGE_OFFER_LABEL, changes: [{ kind: 'reportOnly' }] }));
});

test('Reconcile Duplicates marks the same confirmed pair safe', async () => {
  const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
  const fields = { title: TITLE, DOI, date: '2021', url: '', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589', abstractNote: '', extra: '' };
  const creators = CLEAN_AUTHORS.map(({ firstName, lastName }) => ({ firstName, lastName, fieldMode: 0, creatorTypeID: 8 }));
  const live = (key, dateAdded) => ({
    key, id: key.charCodeAt(0), libraryID: 1, itemType: 'journalArticle', deleted: false, dateAdded,
    getField: (name) => fields[name] || '', getCreators: () => creators, getTags: () => [], getCollections: () => [],
    isRegularItem: () => true, isTopLevelItem: () => true
  });
  const plan = await createDuplicateRepairPlan([live('KEPTREC1', '2024-05-01 10:00:00'), live('OTHERREC', '2024-06-01 10:00:00')], {
    scope: { kind: 'selection', libraryID: 1 }, resolveRegistryRecords: resolver().resolve
  });
  const action = plan.actions.find(isMergeOffer);
  assert.equal(action.risk, 'safe');
  assert.equal(action.label, MERGE_OFFER_LABEL);
});

// ------------------------------------------------------------------ what a correction replaces

// A registrar's correction that replaces a value of the kept record keeps the old value in the note
// too. Measured 2026-12-01: two records' own titles, "crisprSFM (paper)" and "Vermeer (paper)", were
// replaced by the registrar's and kept nowhere.
test('a title the registrar replaces on the kept record is kept in the note', async () => {
  const { merge } = await offerOf([kept({ title: 'AlphaFold (paper)' }), other({ dateAdded: '2024-04-01 10:00:00' })], resolver().resolve, 'latestAdded');
  assert.equal(merge.survivor.key, 'KEPTREC1');
  const replaced = merge.plan.carry.droppedValues.filter((value) => value.replaced);
  assert.deepEqual(replaced.map(({ field, value, from }) => [field, value, from.key]), [['title', 'AlphaFold (paper)', 'KEPTREC1']]);
  assert.ok(describeMergeCarry(merge.plan.carry).includes('keep what the registrar\'s correction replaces in a note: title "AlphaFold (paper)"'), describeMergeCarry(merge.plan.carry).join(' | '));
});

test('an author the registrar\'s list replaces is kept in the note', async () => {
  const extra = { creatorType: 'author', firstName: 'Q.', lastName: 'Zed' };
  const { merge } = await offerOf([kept({ creators: [...GARBLED_AUTHORS, extra] }), other({ dateAdded: '2024-04-01 10:00:00' })], resolver().resolve, 'latestAdded');
  const replaced = merge.plan.carry.droppedValues.filter((value) => value.replaced);
  assert.deepEqual(replaced.map(({ field, kind, value }) => [field, kind, value]), [['author', 'creator', 'Zed, Q.']]);
});

test('CONTROL: a garbled list whose every surname the registrar keeps loses nothing to note', async () => {
  const { merge } = await offerOf([kept({ creators: GARBLED_AUTHORS }), other({ dateAdded: '2024-04-01 10:00:00' })], resolver().resolve, 'latestAdded');
  assert.deepEqual(merge.plan.carry.droppedValues.filter((value) => value.replaced), []);
});

test('the note names a replaced value as the kept record\'s, before the registrar\'s correction', () => {
  const html = mergeNoteHtml([{ field: 'title', value: 'AlphaFold (paper)', from: { key: 'KEPTREC1', libraryID: 1 }, replaced: true }], { label: () => 'Title', escape: (text) => text });
  assert.match(html, /<li><strong>Title<\/strong>: AlphaFold \(paper\) <em>\(KEPTREC1, before the registrar's correction\)<\/em><\/li>/);
});

test('without a registrar the offer is left for review and says nothing about one', () => {
  const entries = [kept(), other()];
  assert.deepEqual(mergeOfferRisk(entries, buildMergePlan(entries), null), { risk: 'review', reason: '' });
});
