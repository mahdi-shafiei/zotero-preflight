const test = require('node:test');
const assert = require('node:assert/strict');

const {
  typeChangeFieldPlan,
  isTypeChangeSchema
} = require('../plugin/core/item-types');
const {
  ALLOWED_ACTION_KINDS,
  validateRepairPlan
} = require('../plugin/core/health');
const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
const { changeDescription } = require('../plugin/modules/repair-plan-dialog');
const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// The type conversion deferred earlier, built on the rule Zotero's own `setType` applies
// (chrome/content/zotero/xpcom/data/item.js:442-545, Zotero 10.0.1):
//
//   a field valid in the new type is kept; otherwise its base field is looked up
//   (getBaseIDFromTypeAndField) and then the new type's field for that base
//   (getFieldIDFromTypeAndBase) -- if one exists the value moves there, and the old field is
//   cleared either way (item.js:518).
//
// So the discard set is DECIDABLE from the schema, and nothing here may hard-code it: the preview
// has to be generated, or it silently goes stale when Zotero ships schema version 45.
//
// The three functions below are the interface, named for Zotero's own, and the fixture implements
// their BEHAVIOUR rather than tabulating answers -- a lookup-table fake would bless a wrong call.
// Field lists are quoted from resource/schema/global/schema.json, version 44.

const SCHEMA_V44 = Object.freeze({
  preprint: [
    { field: 'title' }, { field: 'abstractNote' }, { field: 'genre', baseField: 'type' },
    { field: 'repository', baseField: 'publisher' }, { field: 'archiveID', baseField: 'number' },
    { field: 'place' }, { field: 'date' }, { field: 'series' }, { field: 'seriesNumber' },
    { field: 'DOI' }, { field: 'citationKey' }, { field: 'url' }, { field: 'accessDate' },
    { field: 'archive' }, { field: 'archiveLocation' }, { field: 'shortTitle' },
    { field: 'language' }, { field: 'libraryCatalog' }, { field: 'callNumber' },
    { field: 'rights' }, { field: 'extra' }
  ],
  journalArticle: [
    { field: 'title' }, { field: 'abstractNote' }, { field: 'publicationTitle' },
    { field: 'publisher' }, { field: 'place' }, { field: 'date' }, { field: 'volume' },
    { field: 'issue' }, { field: 'section' }, { field: 'partNumber' }, { field: 'partTitle' },
    { field: 'pages' }, { field: 'series' }, { field: 'seriesTitle' }, { field: 'seriesText' },
    { field: 'journalAbbreviation' }, { field: 'DOI' }, { field: 'citationKey' },
    { field: 'url' }, { field: 'accessDate' }, { field: 'PMID' }, { field: 'PMCID' },
    { field: 'ISSN' }, { field: 'archive' }, { field: 'archiveLocation' },
    { field: 'shortTitle' }, { field: 'language' }, { field: 'libraryCatalog' },
    { field: 'callNumber' }, { field: 'rights' }, { field: 'extra' }
  ],
  // Only what the two controls below need.
  book: [
    { field: 'title' }, { field: 'abstractNote' }, { field: 'series' }, { field: 'seriesNumber' },
    { field: 'volume' }, { field: 'numberOfVolumes' }, { field: 'edition' }, { field: 'place' },
    { field: 'publisher' }, { field: 'date' }, { field: 'numPages' }, { field: 'language' },
    { field: 'ISBN' }, { field: 'shortTitle' }, { field: 'url' }, { field: 'extra' }
  ],
  bookSection: [
    { field: 'title' }, { field: 'abstractNote' }, { field: 'bookTitle', baseField: 'publicationTitle' },
    { field: 'series' }, { field: 'seriesNumber' }, { field: 'volume' },
    { field: 'numberOfVolumes' }, { field: 'edition' }, { field: 'place' },
    { field: 'publisher' }, { field: 'date' }, { field: 'pages' }, { field: 'language' },
    { field: 'ISBN' }, { field: 'shortTitle' }, { field: 'url' }, { field: 'extra' }
  ],
  audioRecording: [
    { field: 'title' }, { field: 'abstractNote' }, { field: 'audioRecordingFormat', baseField: 'medium' },
    { field: 'seriesTitle' }, { field: 'volume' }, { field: 'numberOfVolumes' },
    { field: 'place' }, { field: 'label', baseField: 'publisher' }, { field: 'date' },
    { field: 'runningTime' }, { field: 'language' }, { field: 'ISBN' }, { field: 'shortTitle' },
    { field: 'url' }, { field: 'extra' }
  ]
});

function schemaFromDescriptors(descriptors) {
  const baseFields = new Set(
    Object.values(descriptors).flatMap((fields) => fields.map((f) => f.baseField).filter(Boolean))
  );
  const fieldsOf = (type) => descriptors[type] || [];
  const valid = (type, field) => fieldsOf(type).some((f) => f.field === field);
  return {
    itemTypeFields: (type) => fieldsOf(type).map((f) => f.field),
    // itemFields.js:306 -- "If typeField is already a base field, just return that"
    baseIDFromTypeAndField: (type, field) => {
      if (baseFields.has(field) && valid(type, field)) return field;
      return fieldsOf(type).find((f) => f.field === field)?.baseField || null;
    },
    // itemFields.js:273 -- the type's field declaring that base, else the base itself if valid
    fieldIDFromTypeAndBase: (type, base) => {
      const mapped = fieldsOf(type).find((f) => f.baseField === base);
      if (mapped) return mapped.field;
      return valid(type, base) ? base : null;
    }
  };
}

const schema = schemaFromDescriptors(SCHEMA_V44);

// ------------------------------------------------------------- the computation

// Zotero documents both of these against getBaseIDFromTypeAndField, so they are controls on the
// fixture as much as on the algorithm: if the fixture were a lookup table these would not hold.
test('CONTROL: Zotero\'s own documented example -- runningTime has no home in a journalArticle', () => {
  const plan = typeChangeFieldPlan('audioRecording', 'journalArticle', schema);
  assert.ok(plan.dropped.includes('runningTime'));
  // label is based on publisher, which a journalArticle defines, so it moves rather than dying.
  assert.deepEqual(plan.remapped.filter((entry) => entry.from === 'label'), [{ from: 'label', to: 'publisher' }]);
});

test('CONTROL: book -> bookSection drops only numPages', () => {
  assert.deepEqual(typeChangeFieldPlan('book', 'bookSection', schema).dropped, ['numPages']);
});

test('preprint -> journalArticle drops exactly genre, archiveID and seriesNumber', () => {
  const plan = typeChangeFieldPlan('preprint', 'journalArticle', schema);
  assert.deepEqual(plan.dropped, ['genre', 'archiveID', 'seriesNumber']);
});

test('preprint -> journalArticle carries repository into publisher', () => {
  assert.deepEqual(typeChangeFieldPlan('preprint', 'journalArticle', schema).remapped, [
    { from: 'repository', to: 'publisher' }
  ]);
});

test('a type change to itself drops and moves nothing', () => {
  const plan = typeChangeFieldPlan('preprint', 'preprint', schema);
  assert.deepEqual(plan, { dropped: [], remapped: [] });
});

test('an unknown item type yields no plan rather than a wrong one', () => {
  assert.equal(typeChangeFieldPlan('preprint', 'notAType', schema), null);
  assert.equal(typeChangeFieldPlan('notAType', 'journalArticle', schema), null);
});

test('CONTROL: a schema missing any of the three functions is not a schema', () => {
  assert.equal(isTypeChangeSchema(schema), true);
  assert.equal(isTypeChangeSchema(null), false);
  assert.equal(isTypeChangeSchema({}), false);
  for (const method of ['itemTypeFields', 'baseIDFromTypeAndField', 'fieldIDFromTypeAndBase']) {
    assert.equal(isTypeChangeSchema({ ...schema, [method]: undefined }), false, method);
  }
});

// ------------------------------------------------------------- the plan

// WHY THIS LIVES ON THE OPENALEX PATH, and not on the health scan.
//
// A Zotero `preprint` has NO publicationTitle field -- it is absent from the item type in
// resource/schema/global/schema.json -- so `getField('publicationTitle')` returns '' for every
// real preprint (xpcom/data/item.js:286) and `setField` THROWS
// `'publicationTitle' is not a valid field for type 'preprint'` (item.js:811-822).
//
// Two things follow. The health scan's "preprint-to-published" finding, which gates on a
// publicationTitle the item holds, can only ever fire on an item that is already some other
// type -- it is not this conversion's trigger. And this planner, which proposes exactly those
// venue fields from an OpenAlex match, was already building an action that fails inside its own
// transaction for any preprint that has since been published. The conversion is that defect's
// fix, which is why it rides in the same action, first.
//
// The published-venue evidence has to come from somewhere it can exist: the OpenAlex record.

const PREPRINT_FIELDS = Object.freeze({
  title: 'A method for something',
  DOI: '10.5555/published',
  genre: 'Preprint',
  archiveID: 'arXiv:2301.00001',
  repository: 'arXiv',
  seriesNumber: '',
  url: 'https://arxiv.org/abs/2301.00001'
});

const OPENALEX_PUBLISHED = Object.freeze({
  matchSource: 'doi',
  publicationTitle: 'Journal of Results',
  volume: '7',
  issue: '2',
  pages: '101-109'
});

// Faithful on the one point that matters: a field the type does not define reads as empty, the
// way Zotero's getField does, so a fixture cannot hand the planner an item Zotero cannot build.
function fakeItem(fields = {}, itemType = 'preprint') {
  const valid = new Set(schema.itemTypeFields(itemType));
  return {
    key: 'AAAAAAAA',
    libraryID: 1,
    deleted: false,
    itemType,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => (valid.has(field) ? `${fields[field] ?? ''}` : ''),
    getCreators: () => [],
    getTags: () => [],
    getCollections: () => []
  };
}

test('CONTROL: the fixture refuses a field the item type does not define', () => {
  assert.equal(fakeItem({ publicationTitle: 'Journal of Results' }).getField('publicationTitle'), '');
  assert.equal(fakeItem({ publicationTitle: 'Journal of Results' }, 'journalArticle').getField('publicationTitle'), 'Journal of Results');
});

async function plan(fields = PREPRINT_FIELDS, { itemType = 'preprint', incoming = OPENALEX_PUBLISHED, ...runtime } = {}) {
  return createOpenAlexUpdateRepairPlan([fakeItem(fields, itemType)], {
    itemTypeSchema: schema,
    fetchOpenAlexMetadataForItem: async () => incoming,
    ...runtime
  });
}

const typeChanges = (built) => (built.actions || [])
  .flatMap((action) => (action.changes || []).map((change) => ({ action, change })))
  .filter((entry) => entry.change.kind === 'setItemType');

test('a preprint OpenAlex says is published is offered the conversion', async () => {
  const found = typeChanges(await plan());
  assert.equal(found.length, 1);
  assert.equal(found[0].change.fromType, 'preprint');
  assert.equal(found[0].change.toType, 'journalArticle');
  assert.equal(found[0].action.risk, 'review', 'it clears fields, so it is never applied as safe');
});

test('the conversion comes first, so the venue writes resolve against the new type', async () => {
  const built = await plan();
  const action = typeChanges(built)[0].action;
  assert.equal(action.changes[0].kind, 'setItemType');
  assert.ok(action.changes.some((change) => change.kind === 'setFields'));
  // The plan is its own contract: this ordering is enforced, not merely produced.
  assert.equal(validateRepairPlan(built), true);
});

test('the change carries the computed schema consequences, not a hard-coded list', async () => {
  const { change } = typeChanges(await plan())[0];
  assert.deepEqual(change.dropped, ['genre', 'archiveID', 'seriesNumber']);
  assert.deepEqual(change.remapped, [{ from: 'repository', to: 'publisher' }]);
});

// The reason to convert is computed too: these are the fields a preprint has no slot for and a
// journalArticle does, taken from what this update actually writes.
test('the change names the fields the conversion unlocks', async () => {
  const { change } = typeChanges(await plan())[0];
  assert.deepEqual(change.unlocking, ['publicationTitle', 'volume', 'issue', 'pages']);
});

// The schema says three fields die; this item holds two of them. A preview naming all three would
// warn about a loss that is not going to happen.
test('only the dropped fields the item actually holds are listed as discarded', async () => {
  const { change } = typeChanges(await plan())[0];
  assert.deepEqual(change.discarding, [
    { field: 'genre', value: 'Preprint' },
    { field: 'archiveID', value: 'arXiv:2301.00001' }
  ]);
});

test('CONTROL: without a schema the conversion is not offered at all', async () => {
  const built = await createOpenAlexUpdateRepairPlan([fakeItem(PREPRINT_FIELDS)], {
    fetchOpenAlexMetadataForItem: async () => OPENALEX_PUBLISHED
  });
  assert.deepEqual(typeChanges(built), [], 'no schema means no preview wording, so no action');
});

test('CONTROL: an item that is not a preprint is never converted', async () => {
  assert.deepEqual(typeChanges(await plan(PREPRINT_FIELDS, { itemType: 'journalArticle' })), []);
});

// A match that brings only fields a preprint can already hold is not a reason to retype it.
test('CONTROL: a preprint is not converted for metadata it can already hold', async () => {
  const incoming = { matchSource: 'doi', abstractNote: 'An abstract.', language: 'en' };
  const built = await plan(PREPRINT_FIELDS, { incoming });
  assert.deepEqual(typeChanges(built), []);
  assert.ok(
    built.actions.some((action) => (action.changes || []).some((change) => change.kind === 'setFields')),
    'the ordinary update still happens'
  );
});

test('the conversion is reported as a finding a human can read', async () => {
  const built = await plan();
  const issue = built.issues.find((entry) => entry.title === 'Preprint has been published');
  assert.ok(issue, JSON.stringify(built.issues.map((entry) => entry.title)));
  assert.equal(issue.severity, 'warning');
  assert.deepEqual(issue.evidence.dropped, ['genre', 'archiveID', 'seriesNumber']);
  assert.deepEqual(issue.evidence.discarding, ['genre', 'archiveID']);
});

// ------------------------------------------------------------- the contract

test('setItemType is an allowed action kind', () => {
  assert.ok(ALLOWED_ACTION_KINDS.includes('setItemType'));
});

const planWith = (changes) => ({
  scope: { kind: 'selection' },
  actions: [{ id: 'a1', changes }]
});

const ref = { key: 'AAAAAAAA', libraryID: 1 };
const typeChange = { kind: 'setItemType', itemRef: ref, fromType: 'preprint', toType: 'journalArticle' };

test('a type change alone validates', () => {
  assert.equal(validateRepairPlan(planWith([typeChange])), true);
});

// Zotero resolves a field name against the item's CURRENT type (bootstrap resolveZoteroField reads
// item.itemTypeID), and applyChange walks an action's changes in order. A setFields change placed
// before the type change would therefore be resolved against the old type. The applier also saves
// `touched` in insertion order, and item.js:455 throws "Cannot change type in loadIn mode" if the
// new type is not persisted before a child is written -- so the parent must be touched first.
// Both hazards are the same ordering, which makes it a contract rather than a comment.
test('a type change must come first when an action carries other changes', () => {
  const setFields = { kind: 'setFields', itemRef: ref, fields: { volume: '7' } };
  assert.equal(validateRepairPlan(planWith([typeChange, setFields])), true);
  assert.throws(
    () => validateRepairPlan(planWith([setFields, typeChange])),
    /setItemType must be the first change/
  );
});

test('a type change still needs a ref with a key', () => {
  assert.throws(
    () => validateRepairPlan(planWith([{ ...typeChange, itemRef: { libraryID: 1 } }])),
    /setItemType\.itemRef/
  );
});

// ------------------------------------------------------------- the preview

test('the preview says what the conversion does, in the payload\'s own words', () => {
  const description = changeDescription({
    ...typeChange,
    dropped: ['genre', 'archiveID', 'seriesNumber'],
    remapped: [{ from: 'repository', to: 'publisher' }],
    discarding: [{ field: 'genre', value: 'Preprint' }, { field: 'archiveID', value: 'arXiv:2301.00001' }],
    unlocking: ['publicationTitle', 'volume']
  });
  assert.match(description, /so publicationTitle, volume can be written/);
  assert.match(description, /change type from "preprint" to "journalArticle"/);
  assert.match(description, /move repository to publisher/);
  assert.match(description, /discard genre \("Preprint"\), archiveID \("arXiv:2301\.00001"\)/);
});

// The wording is generated, so a different payload must produce different words rather than the
// three field names this feature happened to be built for.
test('CONTROL: the preview renders whatever the payload carries', () => {
  const description = changeDescription({
    kind: 'setItemType',
    itemRef: ref,
    fromType: 'audioRecording',
    toType: 'journalArticle',
    dropped: ['runningTime'],
    remapped: [{ from: 'label', to: 'publisher' }],
    discarding: [{ field: 'runningTime', value: '47:11' }]
  });
  assert.match(description, /change type from "audioRecording" to "journalArticle"/);
  assert.match(description, /move label to publisher/);
  assert.match(description, /discard runningTime \("47:11"\)/);
  assert.doesNotMatch(description, /genre|archiveID|seriesNumber|repository/);
});

test('a conversion that loses nothing says so rather than listing empty fields', () => {
  const description = changeDescription({
    ...typeChange,
    dropped: ['genre', 'archiveID', 'seriesNumber'],
    remapped: [],
    discarding: []
  });
  assert.match(description, /change type from "preprint" to "journalArticle"/);
  assert.match(description, /no values lost/);
  assert.doesNotMatch(description, /discard/);
});

// ------------------------------------------------------------- the applier

function applyFake({ hasSetType = true, itemType = 'preprint' } = {}) {
  const calls = [];
  const item = {
    key: 'AAAAAAAA',
    libraryID: 1,
    itemType,
    itemTypeID: 38,
    setField: (field, value) => calls.push(['setField', field, value]),
    save: async (options) => calls.push(['save', options ?? null])
  };
  if (hasSetType) item.setType = (typeID) => { calls.push(['setType', typeID]); item.itemTypeID = typeID; };
  return { item, calls };
}

const applyRuntime = (fake, overrides = {}) => ({
  getItemByRef: () => fake.item,
  resolveItemTypeID: (name) => ({ journalArticle: 11, preprint: 38 })[name],
  ...overrides
});

test('the applier changes the type through setType, with the id Zotero wants', async () => {
  const fake = applyFake();
  const summary = await applyRepairPlan({
    plan: planWith([typeChange]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake)
  });
  assert.equal(summary.failed, 0, JSON.stringify(summary.results));
  assert.deepEqual(fake.calls.filter(([name]) => name === 'setType'), [['setType', 11]]);
});

// There is no `skipRenameFile` save option. The lever is `notifierData`, which
// DataObject._saveData merges into the Notifier payload (dataObject.js:1049-1051) and the
// auto-rename observer reads as extraData[id].skipRenameFile (renameFiles.mjs:224). The pref that
// arms that observer, autoRenameFiles.onMetadataChange, defaults to TRUE, so without this a type
// change renames a file on disk that the preview never mentioned. Every plugin save sets it now
// (core/common.js saveInsideTransaction; tests/rename-skipped.test.js).
test('the type change is saved with the rename suppressed, as notifierData', async () => {
  const fake = applyFake();
  await applyRepairPlan({
    plan: planWith([typeChange]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake)
  });
  const saves = fake.calls.filter(([name]) => name === 'save');
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0][1], { notifierData: { skipRenameFile: true } });
});

// It used to be set on a type change only, and a later change of the same record in the same apply
// dropped it (each change's notices are queued apart, and the delivery keeps the later data).
test('a change that is not a type change is saved with the rename suppressed too', async () => {
  const fake = applyFake();
  await applyRepairPlan({
    plan: planWith([{ kind: 'setFields', itemRef: ref, fields: { volume: '7' } }]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake)
  });
  assert.deepEqual(fake.calls.filter(([name]) => name === 'save'), [['save', { notifierData: { skipRenameFile: true } }]]);
});

test('an item that cannot change type fails the action rather than half-applying it', async () => {
  const fake = applyFake({ hasSetType: false });
  const summary = await applyRepairPlan({
    plan: planWith([typeChange]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake)
  });
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /setType/);
});

test('an unresolvable target type fails rather than calling setType with undefined', async () => {
  const fake = applyFake();
  const summary = await applyRepairPlan({
    plan: planWith([{ ...typeChange, toType: 'notAType' }]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake)
  });
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /notAType/);
  assert.deepEqual(fake.calls.filter(([name]) => name === 'setType'), []);
});

test('without a type resolver the applier refuses rather than guessing an id', async () => {
  const fake = applyFake();
  const summary = await applyRepairPlan({
    plan: planWith([typeChange]),
    selectedActionIDs: ['a1'],
    runtime: applyRuntime(fake, { resolveItemTypeID: undefined })
  });
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0].error, /resolveItemTypeID/);
});
