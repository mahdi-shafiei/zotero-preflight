const test = require('node:test');
const assert = require('node:assert/strict');

const health = require('../plugin/core/health');
const openAlexUpdate = require('../plugin/modules/openalex-update');
const healthRuntime = require('../plugin/modules/health-runtime');
const duplicates = require('../plugin/modules/duplicates');
const duplicatesRuntimeModule = require('../plugin/modules/duplicates-runtime');
const {
  assertDisposableE2EPaths,
  runDisposableE2E,
  readConversionOutcome,
  conversionLegOk,
  startDisposableE2E,
  seedDisposableCitationKeyRecords,
  readCitationKeyOutcome,
  supersededLinesOk,
  CITATION_KEY_SEED,
  CITATION_KEY_CONFLICT,
  CITATION_KEY_SUPERSEDED,
  waitForExtraMigration,
  EXTRA_MIGRATION_FLAG_SQL,
  legsNotRun,
  E2E_LEG_NAMES
} = require('../plugin/modules/e2e-driver');
const { hostResult } = require('./helpers/e2e-host-result');
const { runningIn } = require('./helpers/disposable-host');
// Zotero stores creators internally and `getCreators()` returns copies of THOSE objects, not the
// API JSON that went in: `Zotero.Creators.fields` is `['firstName', 'lastName', 'fieldMode']`
// (xpcom/data/creators.js:28) and the internal form carries `creatorTypeID`, not `creatorType`
// (`getCreatorsJSON` is the JSON view). These fakes echoed the JSON straight back, so no fake item
// in this file ever carried a `fieldMode` -- and the title-and-creator leg, which reads one off a
// live item, found that out the moment it was added.
function toInternalCreators(creators = []) {
  return (creators || []).map((creator) => (creator?.name !== undefined
    ? { firstName: '', lastName: creator.name, fieldMode: 1, creatorTypeID: 1 }
    : { firstName: creator?.firstName ?? '', lastName: creator?.lastName ?? '', fieldMode: 0, creatorTypeID: 1 }));
}


test('assertDisposableE2EPaths requires an explicitly disposable profile and nested data dir', () => {
  assert.throws(
    () => assertDisposableE2EPaths({ profileDir: '/home/user/.zotero/zotero/abc.default', dataDir: '/home/user/Zotero' }),
    /disposable Paper Reconciler profile/
  );
  assert.throws(
    () => assertDisposableE2EPaths({ profileDir: '/tmp/paper-reconciler-e2e.abc', dataDir: '/tmp/zotero-data' }),
    /inside the disposable profile/
  );
  const disposable = { profileDir: '/tmp/paper-reconciler-e2e.abc', dataDir: '/tmp/paper-reconciler-e2e.abc/zotero-data' };
  assert.throws(
    () => assertDisposableE2EPaths(disposable, { profileDir: '/home/user/.zotero/zotero/abc.default', dataDir: '/home/user/Zotero' }),
    /E2E refuses: Zotero is running in profile \/home\/user\/\.zotero\/zotero\/abc\.default/
  );
  assert.throws(
    () => assertDisposableE2EPaths(disposable, { profileDir: disposable.profileDir, dataDir: '/home/user/Zotero' }),
    /E2E refuses: Zotero is running in data directory \/home\/user\/Zotero/
  );
  assert.equal(assertDisposableE2EPaths(disposable, { ...disposable }), true);
});

test('runDisposableE2E seeds a disposable Zotero item and applies a preview repair plan', async () => {
  let idCounter = 0;
  const store = new Map();
  const saves = [];
  const writes = [];

  class FakeZoteroItem {
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `E2E${idCounter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }

    getField(field) {
      return this.fields[field] || '';
    }

    setField(field, value) {
      this.fields[field] = value;
    }

    getCreators() {
      return this.creators;
    }

    setCreators(creators) {
      this.creators = toInternalCreators(creators);
    }

    isRegularItem() {
      return true;
    }

    isTopLevelItem() {
      return true;
    }

    getTags() {
      return [];
    }

    addTag() {}

    async saveTx() {
      idCounter += 1;
      this.id = idCounter;
      store.set(this.key, this);
    }

    async save() {
      saves.push({ key: this.key, fields: { ...this.fields }, creators: [...this.creators] });
    }
  }

  // The driver now runs a duplicate-merge scenario as well, so it needs those collaborators.
  // This is the driver's contract widening, not an assertion being relaxed: the metadata
  // expectations below are unchanged apart from naming the item they are about.
  const result = await runDisposableE2E({
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
    createDuplicateRepairPlan: duplicates.createDuplicateRepairPlan,
    // The three legs added for the identifier veto, the openRxiv prefix and the DOI-set cap need the supplier and a bounded runner. The
    // driver's contract widening again, as with the duplicate-merge collaborators above -- no
    // assertion below is relaxed for it.
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
    moveRelations: async () => {},
    replaceNoteItemKey: () => {},
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES,
    Zotero: {
      Item: FakeZoteroItem,
      ...runningIn('/tmp/paper-reconciler-e2e.abc'),
      Libraries: { userLibraryID: 1 },
      Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
      DB: { executeTransaction: async (fn) => fn() },
      debug() {}
    }
  }, {
    env: {
      PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
      PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
      PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
    },
    writeTextFile: async (filePath, text) => writes.push([filePath, JSON.parse(text)])
  });

  // Names the leg that failed rather than reporting false !== true: the driver runs nine legs now,
  // and a bare boolean sends the next reader hunting through all of them.
  assert.equal(result.ok, true, failingLegs(result));
  assert.equal(result.seededItems, 1);
  assert.equal(result.plannedActions, 1);
  assert.equal(result.summary.applied, 1);
  const metadataSaves = saves.filter((save) => save.fields.DOI === '10.5555/paper-reconciler-e2e');
  assert.equal(metadataSaves.length, 1);
  assert.equal(metadataSaves[0].fields.DOI, '10.5555/paper-reconciler-e2e');
  assert.equal(result.duplicates.summary.applied, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], '/tmp/paper-reconciler-e2e.abc/result.json');
  assert.equal(writes[0][1].ok, true);
  // `ok` is true only because these fakes cannot run most legs, and each one that cannot passes.
  // Every such leg must be named, so run-zotero-e2e.sh can refuse the same result from a host;
  // these four once passed there unrefused, because the script kept its own list of legs.
  const notRun = legsNotRun(result);
  for (const leg of ['venue', 'citationKey', 'preprintConversion', 'undo', 'previewDialog', 'preferencesPane']) {
    assert.ok(notRun.some((line) => line.startsWith(`${leg}: `)), `${leg} is not named in:\n${notRun.join('\n')}`);
  }
  // Each says why, in the leg's own words.
  assert.ok(result.venue.outcome.reason, 'the venue leg gives no reason here, so this checks nothing');
  assert.ok(notRun.includes(`venue: ${result.venue.outcome.reason}`), notRun.join('\n'));
  // And a leg that did run here is not named as one that did not: the legs that report running in
  // their own outcome. (One may still be named for a reading only a host can make.)
  const ranHere = E2E_LEG_NAMES.filter((leg) => result[leg]?.outcome?.ran === true);
  assert.ok(ranHere.length > 0, 'no leg ran in these fakes, so this checks nothing');
  for (const leg of ranHere) {
    assert.ok(!notRun.includes(`${leg}: it did not run`), `${leg} ran and is named as not run in:\n${notRun.join('\n')}`);
  }
  // Every section reports whether it ran in one place, its own `ran`: the shape the shared
  // fixture (tests/helpers/e2e-host-result.js) is written in, so the tests below read what the
  // driver writes. A real result once had it on the section for 4 legs and in the outcome for 18,
  // and fixtures that set both could not tell which one legsNotRun read.
  for (const leg of E2E_LEG_NAMES) {
    assert.equal(typeof result[leg]?.ran, 'boolean', `${leg} reports no \`ran\` of its own`);
  }
});

test('CONTROL: a result in which every leg ran in the host names no leg', () => {
  assert.ok(E2E_LEG_NAMES.length >= 22, `only ${E2E_LEG_NAMES.length} legs are listed`);
  assert.deepEqual(legsNotRun(hostResult()), []);
});

test('a leg missing from the result, or reporting that it did not run, is named with its reason', () => {
  for (const leg of E2E_LEG_NAMES) {
    const missing = hostResult();
    delete missing[leg];
    assert.deepEqual(legsNotRun(missing), [`${leg}: no result`]);
    const declined = hostResult({ [leg]: { ran: false, reason: 'the host offers nothing to run it on' } });
    assert.deepEqual(legsNotRun(declined), [`${leg}: the host offers nothing to run it on`]);
  }
});

// Each reading as the leg would report it missing; `undo.ran` is nested in the review leg's outcome.
const WITHOUT_HOST_READING = [
  ['titleCreator', (outcome) => { outcome.scanRan = false; }],
  ['reviewCollection', (outcome) => { outcome.datesReadable = false; }],
  ['publishedLinkage', (outcome) => { outcome.schemaAvailable = false; }],
  ['reviewCollection', (outcome) => { outcome.undo.ran = false; }],
  ['reviewCollection', (outcome) => { delete outcome.undo; }]
];

test('a leg that ran without a reading only a host can make is named', () => {
  for (const [leg, withoutReading] of WITHOUT_HOST_READING) {
    const result = hostResult();
    withoutReading(result[leg].outcome);
    const notRun = legsNotRun(result);
    assert.equal(notRun.length, 1, `${withoutReading}: ${notRun.join('\n')}`);
    assert.match(notRun[0], new RegExp(`^${leg}: `));
  }
});

test('startDisposableE2E reads Zotero Services.env when loaded on the plugin object', () => {
  const previousServices = global.Services;
  let scheduled = false;
  global.Services = {
    env: {
      get(key) {
        return {
          PAPER_RECONCILER_E2E: '1',
          PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
          PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
          PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
        }[key] || '';
      }
    }
  };

  try {
    assert.equal(startDisposableE2E({ Zotero: { debug() {} } }, {
      setTimeout() {
        scheduled = true;
      }
    }), true);
    assert.equal(scheduled, true);
  } finally {
    global.Services = previousServices;
  }
});

test('runDisposableE2E uses global Zotero when the driver is loaded on the plugin object', async () => {
  const previousZotero = global.Zotero;
  let idCounter = 0;
  const store = new Map();

  class FakeZoteroItem {
    // Zotero.Item takes the item type; dropping it made these fakes report no type, and a
    // merge then refuses to carry any field that only some types have.
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `GLOBAL${idCounter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }

    getField(field) {
      return this.fields[field] || '';
    }

    setField(field, value) {
      this.fields[field] = value;
    }

    getCreators() {
      return this.creators;
    }

    setCreators(creators) {
      this.creators = toInternalCreators(creators);
    }

    isRegularItem() {
      return true;
    }

    isTopLevelItem() {
      return true;
    }

    getTags() {
      return [];
    }

    addTag() {}

    async saveTx() {
      idCounter += 1;
      this.id = idCounter;
      store.set(this.key, this);
    }

    async save() {}
  }

  global.Zotero = {
    Item: FakeZoteroItem,
    ...runningIn('/tmp/paper-reconciler-e2e.abc'),
    Libraries: { userLibraryID: 1 },
    Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
    DB: { executeTransaction: async (fn) => fn() },
    debug() {}
  };

  try {
    const result = await runDisposableE2E({
      createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
      applyRepairPlan: healthRuntime.applyRepairPlan,
      createDuplicateRepairPlan: duplicates.createDuplicateRepairPlan,
      collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
      runBoundedTasks: serialBoundedRunner,
      applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
      moveRelations: async () => {},
      replaceNoteItemKey: () => {},
      UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES
    }, {
      env: {
        PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
        PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
        PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
      },
      writeTextFile: async () => {}
    });

    assert.equal(result.ok, true);
    assert.equal(store.get('GLOBAL1').fields.DOI, '10.5555/paper-reconciler-e2e');
  } finally {
    global.Zotero = previousZotero;
  }
});

// The driver was the only module reaching for `globalThis.Services`; every other one is handed
// `Services` by bootstrap. Reading it off the global is what made the env check fail inside a
// real Zotero sub-script scope, and no test caught it because they all pass `options.env` and
// bypass the Services path. This one exercises that path with no global to fall back on.
test('startDisposableE2E reads the environment through an injected services object', () => {
  const driver = require('../plugin/modules/e2e-driver');
  const reads = [];
  const env = {
    PAPER_RECONCILER_E2E: '1',
    PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
    PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
    PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
  };
  const services = {
    env: {
      get: (key) => {
        reads.push(key);
        return env[key] ?? '';
      }
    }
  };

  assert.equal(typeof globalThis.Services, 'undefined', 'this test is only meaningful with no global Services');

  const started = driver.startDisposableE2E({}, {
    services,
    setTimeout: () => {},
    writeTextFile: async () => {}
  });

  assert.equal(started, true);
  assert.ok(reads.includes('PAPER_RECONCILER_E2E'), 'the gate variable was never read');
});

test('startDisposableE2E stays off when the injected environment does not request it', () => {
  const driver = require('../plugin/modules/e2e-driver');
  const services = { env: { get: () => '' } };

  const started = driver.startDisposableE2E({}, { services, setTimeout: () => {} });

  assert.equal(started, false);
});

// The e2e leg only ever exercised the OpenAlex metadata path, so the duplicate-merge path --
// the one whose undo label depends on stageAction ordering inside a transaction shared with
// applyMergePlans -- had never run against a real Zotero at all. This covers the driver half.
test('runDisposableE2E merges a seeded duplicate pair and records the merge undo entry', async () => {
  const duplicatesModule = require('../plugin/modules/duplicates');
  const duplicatesRuntime = require('../plugin/modules/duplicates-runtime');
  let idCounter = 0;
  const store = new Map();
  const staged = [];
  const writes = [];
  const movedRelations = [];
  let inTransaction = false;

  class FakeZoteroItem {
    // Zotero.Item takes the item type; dropping it made these fakes report no type, and a
    // merge then refuses to carry any field that only some types have.
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `DUP${idCounter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }

    getField(field) { return this.fields[field] || ''; }
    setField(field, value) { this.fields[field] = value; }
    getCreators() { return this.creators; }
    setCreators(creators) { this.creators = toInternalCreators(creators); }
    getTags() { return []; }
    addTag() {}
    isRegularItem() { return true; }
    isTopLevelItem() { return true; }
    async saveTx() { idCounter += 1; this.id = idCounter; store.set(this.key, this); }
    async save() {}
  }

  const Zotero = {
    Item: FakeZoteroItem,
    ...runningIn('/tmp/paper-reconciler-e2e.abc'),
    Libraries: { userLibraryID: 1 },
    Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
    DB: {
      inTransaction: () => inTransaction,
      async executeTransaction(fn) {
        inTransaction = true;
        try { return await fn(); } finally { inTransaction = false; }
      }
    },
    // Mirrors Zotero 10: last stageAction in a transaction wins, and the entry is what the
    // Edit menu reads back.
    UndoHistory: {
      stageAction(action, actionArgs) {
        if (!inTransaction) throw new Error('Not in transaction');
        staged.push([action, actionArgs]);
      },
      getUndoAction() {
        const last = staged[staged.length - 1];
        return last ? { action: last[0], actionArgs: last[1] } : null;
      }
    },
    ftl: {
      formatValueSync: (id, args) => `[${id}|${JSON.stringify(args)}]`
    },
    debug() {}
  };

  const result = await runDisposableE2E({
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
    createDuplicateRepairPlan: duplicatesModule.createDuplicateRepairPlan,
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    applyMergePlans: duplicatesRuntime.applyMergePlans,
    // Bootstrap's relation move, recorded so the test sees the driver route the merge through it.
    moveRelations: async (from, to) => movedRelations.push([from.key, to.key]),
    replaceNoteItemKey: () => {},
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntime.UNDO_ACTION_MERGE_DUPLICATES,
    // Both action ids are required now that the leg gates both entries, not just the merge.
    UNDO_ACTION_REPAIR_METADATA: healthRuntime.UNDO_ACTION_REPAIR_METADATA,
    stageUndoAction: (action, actionArgs) => {
      if (!Zotero.DB.inTransaction()) return false;
      Zotero.UndoHistory.stageAction(action, actionArgs);
      return true;
    },
    Zotero
  }, {
    env: {
      PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
      PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
      PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
    },
    writeTextFile: async (filePath, text) => writes.push([filePath, JSON.parse(text)])
  });

  assert.equal(result.ok, true, JSON.stringify(result, null, 2));

  // The duplicates scenario ran and merged the pair.
  assert.equal(result.duplicates.seededItems, 2);
  assert.equal(result.duplicates.plannedActions, 1);
  assert.equal(result.duplicates.summary.applied, 1);
  assert.equal(result.duplicates.summary.failed, 0);
  assert.equal(movedRelations.length, 1, 'the merge gives the trashed record\'s relations to the kept one');

  // The entry the Edit menu would read is the merge label, not a metadata repair, and its count
  // covers both merged records.
  assert.equal(result.undo.duplicates.action, duplicatesRuntime.UNDO_ACTION_MERGE_DUPLICATES);
  assert.equal(result.undo.duplicates.actionArgs.count, 2);
  // Fluent formats lazily, so a resolved label is the only evidence the message exists.
  assert.equal(
    result.undo.duplicates.label,
    `[${duplicatesRuntime.UNDO_ACTION_MERGE_DUPLICATES}|{"count":2}]`
  );

  // The metadata scenario still stages its own, separate entry.
  assert.equal(result.undo.metadata.action, 'paper-reconciler-undo-repair-metadata');

  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].ok, true);
});

test('runDisposableE2E still succeeds on a Zotero without UndoHistory or ftl', async () => {
  const duplicatesModule = require('../plugin/modules/duplicates');
  const duplicatesRuntime = require('../plugin/modules/duplicates-runtime');
  let idCounter = 0;
  const store = new Map();

  class FakeZoteroItem {
    // Zotero.Item takes the item type; dropping it made these fakes report no type, and a
    // merge then refuses to carry any field that only some types have.
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `NOUNDO${idCounter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }
    getField(field) { return this.fields[field] || ''; }
    setField(field, value) { this.fields[field] = value; }
    getCreators() { return this.creators; }
    setCreators(creators) { this.creators = toInternalCreators(creators); }
    getTags() { return []; }
    addTag() {}
    isRegularItem() { return true; }
    isTopLevelItem() { return true; }
    async saveTx() { idCounter += 1; this.id = idCounter; store.set(this.key, this); }
    async save() {}
  }

  const result = await runDisposableE2E({
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
    createDuplicateRepairPlan: duplicatesModule.createDuplicateRepairPlan,
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    applyMergePlans: duplicatesRuntime.applyMergePlans,
    moveRelations: async () => {},
    replaceNoteItemKey: () => {},
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntime.UNDO_ACTION_MERGE_DUPLICATES,
    Zotero: {
      Item: FakeZoteroItem,
      ...runningIn('/tmp/paper-reconciler-e2e.abc'),
      Libraries: { userLibraryID: 1 },
      Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
      DB: { executeTransaction: async (fn) => fn() },
      debug() {}
    }
  }, {
    env: {
      PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
      PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
      PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
    },
    writeTextFile: async () => {}
  });

  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.equal(result.duplicates.summary.applied, 1);
  assert.equal(result.undo.duplicates, null);
  assert.equal(result.undo.metadata, null);
});

// Recording a value and asserting it are different things, and the gap between them is what let
// the undo path look exercised while stageAction was never called. The labels were recorded but
// unasserted, so a Fluent regression -- a renamed FTL key, a locale left out of the XPI,
// addResourceIds never called -- would leave `label: null` and still exit 0.
function makeUndoDriverContext({ formatValueSync, store, staged, idPrefix }) {
  let inTransaction = false;
  let counter = 0;

  class FakeZoteroItem {
    // Zotero.Item takes the item type; dropping it made these fakes report no type, and a
    // merge then refuses to carry any field that only some types have.
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `${idPrefix}${counter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }
    getField(field) { return this.fields[field] || ''; }
    setField(field, value) { this.fields[field] = value; }
    getCreators() { return this.creators; }
    setCreators(creators) { this.creators = toInternalCreators(creators); }
    getTags() { return []; }
    addTag() {}
    isRegularItem() { return true; }
    isTopLevelItem() { return true; }
    async saveTx() { counter += 1; this.id = counter; store.set(this.key, this); }
    async save() {}
  }

  const Zotero = {
    Item: FakeZoteroItem,
    ...runningIn('/tmp/paper-reconciler-e2e.abc'),
    Libraries: { userLibraryID: 1 },
    Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
    DB: {
      inTransaction: () => inTransaction,
      async executeTransaction(fn) {
        inTransaction = true;
        try { return await fn(); } finally { inTransaction = false; }
      }
    },
    UndoHistory: {
      stageAction(action, actionArgs) {
        if (!inTransaction) throw new Error('Not in transaction');
        staged.push([action, actionArgs]);
      },
      getUndoAction() {
        const last = staged[staged.length - 1];
        return last ? { action: last[0], actionArgs: last[1] } : null;
      }
    },
    ftl: { formatValueSync },
    debug() {}
  };

  return {
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
    createDuplicateRepairPlan: duplicates.createDuplicateRepairPlan,
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
    moveRelations: async () => {},
    replaceNoteItemKey: () => {},
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES,
    UNDO_ACTION_REPAIR_METADATA: healthRuntime.UNDO_ACTION_REPAIR_METADATA,
    stageUndoAction: (action, actionArgs) => {
      if (!Zotero.DB.inTransaction()) return false;
      Zotero.UndoHistory.stageAction(action, actionArgs);
      return true;
    },
    Zotero
  };
}

const E2E_ENV = {
  PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
  PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
  PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
};

// A Zotero that records every item it is asked to create, running in the directories given.
function guardedHost(running) {
  const seeded = [];
  const Zotero = {
    Profile: { dir: running.profileDir },
    DataDirectory: { dir: running.dataDir },
    Libraries: { userLibraryID: 1 },
    debug() {},
    Item: class {
      constructor(type) { seeded.push(type); }
      setField() {}
      async saveTx() { throw new Error('stopped at the first seed'); }
    }
  };
  return { seeded, context: { Zotero } };
}

// A person's own Zotero launched from a shell that carries the e2e variables: the strings name a
// disposable profile, and Zotero is running in their real one. The guard must read where Zotero
// IS running, from Zotero, not where the environment says it is.
test('runDisposableE2E seeds nothing when Zotero runs outside the named disposable profile', async () => {
  const own = { profileDir: '/home/someone/.zotero/zotero/abcd1234.default', dataDir: '/home/someone/Zotero' };
  const named = { profileDir: E2E_ENV.PAPER_RECONCILER_E2E_PROFILE, dataDir: E2E_ENV.PAPER_RECONCILER_E2E_DATA_DIR };
  for (const running of [
    own,
    { profileDir: named.profileDir, dataDir: own.dataDir },
    { profileDir: own.profileDir, dataDir: named.dataDir },
    { profileDir: undefined, dataDir: undefined }
  ]) {
    const host = guardedHost(running);
    await assert.rejects(
      runDisposableE2E(host.context, { env: E2E_ENV, writeTextFile: async () => {} }),
      /E2E refuses: Zotero is running in /,
      JSON.stringify(running)
    );
    assert.deepEqual(host.seeded, [], `nothing seeded when Zotero runs in ${JSON.stringify(running)}`);
  }
});

test('CONTROL: runDisposableE2E reaches its first seed when Zotero runs in the named disposable profile', async () => {
  const host = guardedHost({ profileDir: `${E2E_ENV.PAPER_RECONCILER_E2E_PROFILE}/`, dataDir: E2E_ENV.PAPER_RECONCILER_E2E_DATA_DIR });
  await assert.rejects(runDisposableE2E(host.context, { env: E2E_ENV, writeTextFile: async () => {} }), /stopped at the first seed/);
  assert.deepEqual(host.seeded, ['journalArticle']);
});

test('runDisposableE2E fails the leg when an undo label does not resolve', async () => {
  const result = await runDisposableE2E(
    makeUndoDriverContext({
      store: new Map(),
      staged: [],
      idPrefix: 'NOLABEL',
      // What Fluent returns for a message it cannot find.
      formatValueSync: () => null
    }),
    { env: E2E_ENV, writeTextFile: async () => {} }
  );

  assert.equal(result.ok, false, 'an unresolved label must fail the leg, not be recorded silently');
  assert.match(failingLegs(result), /^legs that failed: none\n/, 'and no other leg failed, so the undo gate is what said no');
  assert.equal(result.duplicates.summary.applied, 1, 'the merge itself still succeeded');
  assert.equal(result.undo.duplicates.action, duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES);
  assert.equal(result.undo.duplicates.label, null);
});

test('runDisposableE2E fails the leg when an undo label resolves to an empty string', async () => {
  const result = await runDisposableE2E(
    makeUndoDriverContext({
      store: new Map(),
      staged: [],
      idPrefix: 'EMPTY',
      formatValueSync: () => ''
    }),
    { env: E2E_ENV, writeTextFile: async () => {} }
  );

  assert.equal(result.ok, false);
  assert.match(failingLegs(result), /^legs that failed: none\n/, 'and no other leg failed, so the undo gate is what said no');
});

test('runDisposableE2E gates the metadata undo entry as well as the merge one', async () => {
  const staged = [];
  const context = makeUndoDriverContext({
    store: new Map(),
    staged,
    idPrefix: 'METAGATE',
    formatValueSync: (id, args) => `[${id}|${JSON.stringify(args)}]`
  });
  // Drop the metadata action id, so the metadata entry can no longer be recognised. The merge
  // half stays intact, which is what makes this test about the metadata gate specifically.
  context.UNDO_ACTION_REPAIR_METADATA = undefined;

  const result = await runDisposableE2E(context, { env: E2E_ENV, writeTextFile: async () => {} });

  assert.equal(result.ok, false, 'the metadata entry must be gated, not merely reported');
  assert.match(failingLegs(result), /^legs that failed: none\n/, 'and no other leg failed, so the undo gate is what said no');
  assert.equal(result.undo.duplicates.action, duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES);
});

// Section AD. The venue leg fails OPEN when the driver was loaded without bootstrap's snapshot
// builder, so the branch that actually asserts something needs its own cover: without this, every
// driver test above passes on the skip and the leg could be broken in the real run unnoticed.
test('runDisposableE2E checks the venue a type holds under its own name', async () => {
  const health = require('../plugin/core/health');
  const openAlexUpdate = require('../plugin/modules/openalex-update');
  const healthRuntime = require('../plugin/modules/health-runtime');
  const duplicatesModule = require('../plugin/modules/duplicates');
  const duplicatesRuntime = require('../plugin/modules/duplicates-runtime');
  let idCounter = 0;
  const store = new Map();
  const writes = [];
  let inTransaction = false;

  // Models the one behaviour that matters: a venue held under another name answers only when the
  // base mapping is requested, which is Zotero's getField(field, unformatted, includeBaseMapped).
  const VENUE_FIELD_BY_TYPE = { conferencePaper: 'proceedingsTitle', journalArticle: 'publicationTitle' };

  class FakeZoteroItem {
    constructor(itemType) {
      this.itemType = itemType;
      this.key = `V${idCounter + 1}`;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
    }

    get venueField() { return VENUE_FIELD_BY_TYPE[this.itemType] || ''; }

    getField(field, _unformatted, includeBaseMapped) {
      if (field === 'publicationTitle' && this.venueField && this.venueField !== 'publicationTitle') {
        return includeBaseMapped ? (this.fields[this.venueField] || '') : '';
      }
      return this.fields[field] || '';
    }

    setField(field, value) { this.fields[field] = value; }
    getCreators() { return this.creators; }
    setCreators(creators) { this.creators = toInternalCreators(creators); }
    getTags() { return []; }
    getCollections() { return []; }
    addTag() {}
    isRegularItem() { return true; }
    isTopLevelItem() { return true; }
    getAttachments() { return []; }
    async saveTx() { idCounter += 1; this.id = idCounter; store.set(this.key, this); }
    async save() {}
  }

  const Zotero = {
    Item: FakeZoteroItem,
    ...runningIn('/tmp/paper-reconciler-e2e.venue'),
    Libraries: { userLibraryID: 1 },
    Items: { get: (idOrKey) => store.get(idOrKey) || [...store.values()].find((item) => item.id === idOrKey) },
    DB: {
      inTransaction: () => inTransaction,
      async executeTransaction(fn) {
        inTransaction = true;
        try { return await fn(); } finally { inTransaction = false; }
      }
    },
    debug() {}
  };

  const result = await runDisposableE2E({
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
    createDuplicateRepairPlan: duplicatesModule.createDuplicateRepairPlan,
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    applyMergePlans: duplicatesRuntime.applyMergePlans,
    moveRelations: async () => {},
    replaceNoteItemKey: () => {},
    // What bootstrap supplies in the product: the venue read with the mapping, and the name of
    // the field the type holds it in.
    zoteroItemToHealthSnapshot: async (item) => ({
      key: item.key,
      libraryID: item.libraryID,
      itemType: item.itemType,
      deleted: false,
      title: item.getField('title'),
      url: item.getField('url'),
      DOI: item.getField('DOI'),
      date: item.getField('date'),
      publicationTitle: item.getField('publicationTitle', false, true),
      venueField: item.venueField,
      extra: '',
      tags: [],
      collections: [],
      attachments: [],
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getField: (field) => item.getField(field, false, true),
      getCreators: () => [],
      getTags: () => [],
      getCollections: () => []
    }),
    Zotero
  }, {
    env: {
      PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.venue',
      PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.venue/zotero-data',
      PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.venue/result.json'
    },
    writeTextFile: async (filePath, text) => writes.push([filePath, JSON.parse(text)])
  });

  assert.equal(result.venue.outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(result.venue.outcome.venue, 'Paper Reconciler E2E Proceedings');
  assert.equal(result.venue.outcome.venueField, 'proceedingsTitle');
  assert.equal(result.venue.outcome.reportedMissingVenue, false, 'the venue is there, under its own name');
  assert.equal(result.venue.outcome.provenanceReported, true);
  assert.equal(result.venue.outcome.markerFound, 'url');
  assert.equal(result.venue.venueOk, true);
});

// The leg exists because a review measured that neither host leg reaches the title route:
// the duplicates leg seeds two items with the SAME DOI, so the group forms on the DOI route and the
// titles and creators are never load-bearing. These tests cover the leg's own helpers; what only
// the host can establish is the setCreators -> getCreators round trip, which is the leg's point.

const { seedDisposableTitleCreatorPair, readTitleCreatorOutcome } = require('../plugin/modules/e2e-driver');

// Shaped like a LIVE item: the internal creator form, with fieldMode and creatorTypeID rather than
// creatorType. Getting this wrong is what the six fakes above did until this leg was added.
const liveLike = (key, fields, creators) => ({
  key,
  libraryID: 1,
  itemType: 'journalArticle',
  getField: (f) => ({ title: 'Paper Reconciler Disposable E2E Title And Creator Pair', date: '2026', year: '2026', ...fields }[f] ?? ''),
  getCreators: () => creators,
  getAttachments: () => [],
  isRegularItem: () => true,
  isTopLevelItem: () => true
});

const ADA = [{ firstName: 'Ada', lastName: 'Lovelace', fieldMode: 0, creatorTypeID: 1 }];

test('the title-and-creator leg reports the creator shape a live item returns', async () => {
  const outcome = await readTitleCreatorOutcome({}, [
    liveLike('A', { volume: '3' }, ADA),
    liveLike('B', { url: 'https://example.org/x' }, ADA)
  ], duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.mergeProposed, true, 'the pair must group on title and creator alone');
  assert.equal(outcome.lastName, 'Lovelace');
  assert.equal(outcome.firstInitial, 'A');
  assert.equal(outcome.fieldMode, 0, 'a two-part personal name, which is where the initial comes from');
  for (const key of ['lastName', 'firstName', 'fieldMode']) {
    assert.ok(outcome.creatorKeys.includes(key), `getCreators() must expose ${key}: ${JSON.stringify(outcome.creatorKeys)}`);
  }
});

// The control that proves the route: the SAME pair with no creator in common does not group, so the
// merge above cannot have come from the title alone or from some other signal.
test('CONTROL: the same pair with no creator in common does not group at all', async () => {
  const outcome = await readTitleCreatorOutcome({}, [
    liveLike('A', { volume: '3' }, ADA),
    liveLike('B', { url: 'https://example.org/x' }, [{ firstName: 'Ngozi', lastName: 'Okafor', fieldMode: 0, creatorTypeID: 1 }])
  ], duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.mergeProposed, false);
  assert.equal(outcome.plannedActions, 0);
});

// The scan reads snapshots, not live items, so the leg reads the pair through the plugin's own
// snapshot as well: the pair must group there too, and the snapshot must NAME the creator type,
// which only the host's Zotero.CreatorTypes can show. Here the snapshot is a stand-in for
// bootstrap's; tests/snapshot-creators.test.js tests bootstrap's own.
const namedSnapshot = (item) => ({
  key: item.key, libraryID: 1, itemType: 'journalArticle', title: item.getField('title'), date: item.getField('date'),
  DOI: '', url: item.getField('url'), abstractNote: '', extra: '', arxivId: '', attachments: [],
  creators: item.getCreators().map((creator) => ({ creatorType: 'author', firstName: creator.firstName, lastName: creator.lastName, fieldMode: creator.fieldMode }))
});

test('the title-and-creator leg reads the pair through the scan\'s snapshot too', async () => {
  const outcome = await readTitleCreatorOutcome({ zoteroItemToHealthSnapshot: async (item) => namedSnapshot(item) }, [
    liveLike('A', { volume: '3' }, ADA),
    liveLike('B', { url: 'https://example.org/x' }, ADA)
  ], duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.scanRan, true);
  assert.equal(outcome.snapshotCreatorType, 'author');
  assert.equal(outcome.scanGrouped, true, 'the scan must group the pair the command groups');
});

test('CONTROL: a snapshot without creators does not group in the scan', async () => {
  const withoutCreators = async (item) => ({ ...namedSnapshot(item), creators: undefined });
  const outcome = await readTitleCreatorOutcome({ zoteroItemToHealthSnapshot: withoutCreators }, [
    liveLike('A', { volume: '3' }, ADA),
    liveLike('B', { url: 'https://example.org/x' }, ADA)
  ], duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.scanGrouped, false);
  assert.equal(outcome.snapshotCreatorType, '');
});

test('the leg fails when the scan read the pair and did not group it, and skips the scan half only where it cannot run', async () => {
  const { titleCreatorLegOk } = require('../plugin/modules/e2e-driver');
  const host = await readTitleCreatorOutcome({}, [
    liveLike('A', { volume: '3' }, ADA),
    liveLike('B', { url: 'https://example.org/x' }, ADA)
  ], duplicates.createDuplicateRepairPlan);
  assert.equal(host.scanRan, false, 'no snapshot builder here, so the scan half cannot run');
  assert.equal(titleCreatorLegOk(host), true);
  assert.equal(titleCreatorLegOk({ ...host, scanRan: true, snapshotCreatorType: 'author', scanGrouped: false }), false);
  assert.equal(titleCreatorLegOk({ ...host, scanRan: true, snapshotCreatorType: '', scanGrouped: true }), false);
  assert.equal(titleCreatorLegOk({ ...host, scanRan: true, snapshotCreatorType: 'author', scanGrouped: true }), true);
});

// And that the pair carries no identifier, so the DOI route cannot be what grouped them -- the
// defect a review found in the existing leg.
test('the seeded pair carries no identifier, so only the title route can group it', async () => {
  const saved = [];
  class FakeItem {
    constructor(itemType) { this.itemType = itemType; this.fields = {}; this.creators = []; }
    setField(field, value) { this.fields[field] = value; }
    getField(field) { return this.fields[field] || ''; }
    setCreators(creators) { this.creators = toInternalCreators(creators); }
    getCreators() { return this.creators; }
    async saveTx() { saved.push(this); }
  }
  const seeded = await seedDisposableTitleCreatorPair({
    Zotero: { Item: FakeItem, Libraries: { userLibraryID: 1 }, debug() {} }
  });

  assert.equal(seeded.length, 2);
  for (const item of seeded) {
    assert.equal(item.getField('DOI'), '', 'a DOI would group the pair on the DOI route instead');
    assert.equal(item.getField('ISBN'), '');
    assert.equal(item.getField('abstractNote'), '', 'a shared abstract would group it on the abstract route');
    assert.equal(item.getCreators()[0].fieldMode, 0, 'setCreators was given API JSON and stored the internal form');
  }
  assert.equal(seeded[0].getField('title'), seeded[1].getField('title'), 'the titles must be equal');
  assert.notEqual(seeded[0].getField('volume'), seeded[1].getField('volume'), 'and asymmetric otherwise, so a merge has something to carry');
});

// Four changes, (1) to (4) below, that the earlier host leg did not reach. Each one's host-only content
// is different, and only the first three are shapes a seed can establish:
//
//   (1)  eleven real records sharing one DOI. A unit test fakes the grouping; the host has to
//        actually union eleven items into one group and come back with a REPORT, because the same
//        group one record smaller comes back mergeable. Measured here: at 11 the class is
//        dataDefect with 0 merges, at 10 it is sameType with 1.
//   (2)  a pair whose only route above the threshold is a shared abstract, contradicting on title
//        and identifier. The host has to withhold it -- and a leg that only asserts "nothing was
//        proposed" would pass on a dead pipeline, so the seed carries a third record that MUST
//        group, as the control.
//   (3)  openRxiv's 10.64898 prefix. Measured: without the prefix the preprint-beside-published
//        pair does not group AT ALL -- both sides read as published, their DOIs conflict, and
//        neither is a preprint DOI, so the title route is vetoed. The prefix is what makes the
//        pair visible, not merely what labels it.
//   (4)  the published-DOI supplier. Its loop was inline in bootstrap's command handler, where no
//        test of any kind could reach it; modules/arxiv.js owns it now, so this leg runs the real
//        collector over live items with a stubbed registry answer.

const {
  seedDisposableSharedValueGroup,
  readSharedValueOutcome,
  seedDisposableContradictingGroup,
  readContradictionOutcome,
  seedDisposablePreprintBesidePublished,
  readPublishedLinkageOutcome,
  linkageLegOk,
  SHARED_VALUE_RECORDS
} = require('../plugin/modules/e2e-driver');

const arxivModuleForLegs = require('../plugin/modules/arxiv');

// Which legs of a run said no, with what they measured. A result.ok of false is otherwise an
// assertion failure with nothing in it.
function failingLegs(result) {
  const legs = {
    metadata: result.summary?.failed === 0,
    duplicates: result.duplicates?.mergeCarriedOk,
    conversion: result.preprintConversion?.conversionOk,
    venue: result.venue?.venueOk,
    titleCreator: result.titleCreator?.titleCreatorOk,
    sharedValue: result.sharedValue?.sharedValueOk,
    contradiction: result.contradiction?.contradictionOk,
    publishedLinkage: result.publishedLinkage?.linkageOk
  };
  const failed = Object.keys(legs).filter((name) => !legs[name]);
  return `legs that failed: ${failed.join(', ') || 'none'}\n${JSON.stringify({
    sharedValue: result.sharedValue,
    contradiction: result.contradiction,
    publishedLinkage: result.publishedLinkage
  }, null, 2)}`;
}
const { makeBootstrapContext, withItemTypeSchema, runScript } = require('./helpers/bootstrap-context');
// The shape runBoundedTasks has. The host hands the driver the real one; this stands in for it so
// the collector is still exercised through its own contract rather than bypassed.
const serialBoundedRunner = async (tasks, worker) => { for (const task of tasks) await worker(task); };

// The host answers itemTypeSchema() from Zotero's own ItemTypes/ItemFields, and without it a type
// correction is REPORTED rather than proposed -- the fail-closed type-change rule, not a defect. So the leg
// is given the same schema the rest of the suite uses, through bootstrap's real adapter, or it
// would measure the absent schema instead of the absent linkage.
async function linkageHost() {
  const context = withItemTypeSchema(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const schema = context.PaperReconciler.itemTypeSchema();
  assert.ok(schema, 'the schema is the leg\'s input, so a host that cannot answer is a broken fixture');
  return {
    collectDuplicateEnrichment: arxivModuleForLegs.collectDuplicateEnrichment,
    runBoundedTasks: serialBoundedRunner,
    itemTypeSchema: () => schema
  };
}

// A fake that answers getField the way a live item does, including the derived `year`.
class SeedableItem {
  constructor(itemType) { this.itemType = itemType; this.fields = {}; this.creators = []; this.key = `K${SeedableItem.next += 1}`; }
  setField(field, value) { this.fields[field] = value; }
  getField(field) { return field === 'year' ? `${this.fields.date || ''}`.slice(0, 4) : (this.fields[field] || ''); }
  setCreators(creators) { this.creators = toInternalCreators(creators); }
  getCreators() { return this.creators; }
  getAttachments() { return []; }
  isRegularItem() { return true; }
  isTopLevelItem() { return true; }
  async saveTx() { return this; }
  // The apply path saves inside its own transaction with save(), as a live item does; the legs
  // before the citation-key one were read-only and never reached it.
  async save() { return this; }
}
SeedableItem.next = 0;

const seedHost = () => ({ Zotero: { Item: SeedableItem, Libraries: { userLibraryID: 1 }, debug() {} } });

test('the shared-value leg seeds one more record than a duplicate set may hold', async () => {
  const seeded = await seedDisposableSharedValueGroup(seedHost());

  assert.equal(seeded.length, SHARED_VALUE_RECORDS);
  assert.equal(SHARED_VALUE_RECORDS, 11, 'MAX_DUPLICATE_SET_SIZE is 10, so 11 is the first size over it');
  const dois = new Set(seeded.map((item) => item.getField('DOI')));
  assert.equal(dois.size, 1, 'one shared value is the whole point; two would group as two sets');
  const titles = new Set(seeded.map((item) => item.getField('title')));
  assert.equal(titles.size, SHARED_VALUE_RECORDS, 'and nothing else may be shared, or the title route explains the group');
});

test('eleven records sharing one DOI are reported as a data defect, and nothing is proposed', async () => {
  const seeded = await seedDisposableSharedValueGroup(seedHost());
  const outcome = await readSharedValueOutcome({}, seeded, duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.duplicateClass, 'dataDefect');
  assert.equal(outcome.mergeProposed, false, 'the one outcome that must never happen here');
  assert.equal(outcome.proposedActions, 0, 'a report is all there is: no merge, no type correction');
  assert.equal(outcome.sharedKeyField, 'DOI');
  assert.equal(outcome.sharedKeyCount, SHARED_VALUE_RECORDS, 'the row has to say how many carry it');
  assert.match(outcome.detail, /is carried by 11 records/, 'and name the count in the words the user reads');
});

// The control that makes the assertion above mean something: one record fewer is the same seed,
// the same route and the same classifier -- and it comes back MERGEABLE. So the report is the size
// rule firing, not the pipeline failing to find anything.
test('CONTROL: ten of the same records are a mergeable duplicate set', async () => {
  const seeded = await seedDisposableSharedValueGroup(seedHost());
  const outcome = await readSharedValueOutcome({}, seeded.slice(0, 10), duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.duplicateClass, 'sameType');
  assert.equal(outcome.mergeProposed, true);
});

test('the contradiction leg seeds a withheld pair and a control that must group', async () => {
  const seeded = await seedDisposableContradictingGroup(seedHost());

  assert.equal(seeded.length, 3);
  const [left, right, control] = seeded;
  assert.equal(left.getField('abstractNote'), right.getField('abstractNote'), 'the abstract is the pair\'s only route above the threshold');
  assert.ok(left.getField('abstractNote').length >= 80, 'and it must clear the discriminating floor, or the route is not taken at all');
  assert.notEqual(left.getField('title'), right.getField('title'), 'contradiction one: the titles');
  assert.notEqual(left.getField('DOI'), right.getField('DOI'), 'contradiction two: the identifiers');
  assert.equal(control.getField('title'), left.getField('title'), 'the control groups with the left record');
  assert.equal(control.getField('DOI'), left.getField('DOI'));
  assert.notEqual(control.getField('abstractNote'), left.getField('abstractNote'), 'and not via the abstract, which is the route under test');
});

test('a pair contradicting on title and identifier is withheld while the control still groups', async () => {
  const seeded = await seedDisposableContradictingGroup(seedHost());
  const outcome = await readContradictionOutcome({}, seeded, duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.mergesProposed, 1, 'exactly one: the control pair, and not the contradicting one');
  assert.deepEqual(
    outcome.mergedKeys.slice().sort(),
    [seeded[0].key, seeded[2].key].sort(),
    'the left record and the control, never the right one'
  );
  assert.equal(outcome.withheldKeyAppears, false, 'the withheld record must not appear in any action at all');
});

test('the published-linkage leg seeds a preprint on openRxiv\'s prefix beside its published version', async () => {
  const seeded = await seedDisposablePreprintBesidePublished(seedHost());

  assert.equal(seeded.length, 2);
  const [preprint, published] = seeded;
  assert.equal(preprint.itemType, 'preprint');
  assert.match(preprint.getField('DOI'), /^10\.64898\//, 'openRxiv\'s prefix, now a recognised preprint prefix');
  for (const field of ['publicationTitle', 'proceedingsTitle', 'conferenceName', 'volume', 'issue', 'pages']) {
    assert.equal(preprint.getField(field), '', `a ${field} would make the preprint read as published instead`);
  }
  assert.equal(published.itemType, 'journalArticle');
  assert.ok(published.getField('publicationTitle'), 'the published side needs a venue to read as published');
  assert.equal(preprint.getField('title'), published.getField('title'), 'they group on title and a creator, not on an identifier');
  assert.deepEqual(preprint.getCreators(), published.getCreators());
});

test('the pair is merged into its published version, and the supplier\'s answer raises the tier', async () => {
  const seeded = await seedDisposablePreprintBesidePublished(seedHost());
  const outcome = await readPublishedLinkageOutcome(await linkageHost(), seeded, duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.duplicateClass, 'preprintAndPublished');
  assert.equal(outcome.confirmedCount, 1, 'the collector read the published DOI off the registry answer');
  assert.equal(outcome.evidenceTier, 2, 'LINKAGE: a registry tied the preprint to the published record');
  assert.equal(outcome.schemaAvailable, true, 'the fixture supplies one, so a type correction would be proposed, not reported');
  assert.equal(outcome.mergesOffered, 1);
  assert.equal(outcome.keptKey, seeded[1].key, 'the published record is kept');
  assert.equal(outcome.typeCorrectionProposed, false, 'no type is changed');
  // And the control, in the same leg: the identical group with nothing supplied.
  assert.equal(outcome.unsuppliedTier, 3, 'INFERRED without the supplier');
  assert.equal(outcome.unsuppliedMergesOffered, 1, 'offered the same merge');
  assert.equal(outcome.unsuppliedTypeCorrectionProposed, false);
  assert.equal(linkageLegOk(outcome), true);
});

// The prefix change's control, held here rather than in the host so the e2e run stays short: an unrecognised
// prefix does not merely lose the label, it loses the GROUP.
test('CONTROL: without a recognised preprint prefix the same pair does not group at all', async () => {
  const seeded = await seedDisposablePreprintBesidePublished(seedHost());
  seeded[0].setField('DOI', '10.99999/not-a-registrars-prefix');
  const outcome = await readPublishedLinkageOutcome(await linkageHost(), seeded, duplicates.createDuplicateRepairPlan);

  assert.equal(outcome.plannedActions, 0, 'the two published-looking records conflict on DOI, so the title route is vetoed');
  assert.equal(outcome.duplicateClass, null);
});

// The native citation key leg, driven through bootstrap's real snapshot builder, the real scan and
// the real apply. The fake item stores whatever setField is given, so what this proves is the
// plugin's side; whether Zotero accepts `citationKey` is what the host run settles.
async function citationKeyHost({ dropNativeField = false } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return {
    Zotero: seedHost().Zotero,
    PaperReconcilerCore: health,
    zoteroItemToHealthSnapshot: async (item, itemByRef, options) => {
      const snapshot = await context.PaperReconciler.zoteroItemToHealthSnapshot(item, itemByRef, options);
      if (dropNativeField) delete snapshot.citationKey;
      return snapshot;
    }
  };
}

test('the citation-key leg seeds keyed, keyless, conflicting, redundant, malformed and 0.2.0-rewritten records', async () => {
  const [keyed, keyless, conflicting, redundant, malformed, rewritten] = await seedDisposableCitationKeyRecords(seedHost());
  assert.equal(keyed.getField('citationKey'), CITATION_KEY_SEED);
  assert.equal(keyed.getField('extra'), '', 'the seeded key lives only in the field, so Extra cannot explain a pass');
  assert.equal(keyless.getField('citationKey'), '');
  assert.equal(keyless.getField('extra'), '');
  assert.equal(conflicting.getField('citationKey'), CITATION_KEY_CONFLICT.fieldKey);
  assert.equal(conflicting.getField('extra'), `Citation Key: ${CITATION_KEY_CONFLICT.extraKey}`);
  assert.notEqual(CITATION_KEY_CONFLICT.fieldKey, CITATION_KEY_CONFLICT.extraKey);
  const { redundantKey, malformedKey, keptLine } = CITATION_KEY_SUPERSEDED;
  assert.equal(redundant.getField('citationKey'), redundantKey);
  assert.equal(redundant.getField('extra'), `${keptLine}\nCitation Key: ${redundantKey}`);
  assert.equal(malformed.getField('citationKey'), '', 'the malformed key lives only in Extra');
  assert.equal(malformed.getField('extra'), `Citation Key: ${malformedKey}\n${keptLine}`);
  assert.doesNotMatch(malformedKey, /^[A-Za-z0-9:_-]+$/, 'the seed must be one the rule calls malformed');
  const { rewrittenFieldKey, rewrittenExtraKey } = CITATION_KEY_SUPERSEDED;
  assert.equal(rewritten.getField('citationKey'), rewrittenFieldKey);
  assert.match(rewrittenFieldKey, /^[A-Za-z0-9:_-]+$/);
  assert.equal(rewritten.getField('extra'), `Citation Key: ${rewrittenExtraKey}\n${keptLine}`);
  assert.doesNotMatch(rewrittenExtraKey, /^[A-Za-z0-9:_-]+$/);
});

test('the native key is respected, and the proposed key is written to the field and read back', async () => {
  const seeded = await seedDisposableCitationKeyRecords(seedHost());
  const outcome = await readCitationKeyOutcome(await citationKeyHost(), seeded, healthRuntime.applyRepairPlan);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(outcome.snapshotKey, CITATION_KEY_SEED);
  assert.equal(outcome.offeredToKeyed, 0, 'a natively keyed record is offered nothing');
  assert.equal(outcome.offeredToKeyless, 1);
  assert.deepEqual(outcome.proposedKinds, ['setFields']);
  assert.equal(outcome.applied, 4, 'the keyless, redundant, malformed and rewritten records each take one action');
  assert.equal(outcome.failed, 0);
  assert.equal(outcome.writtenKey, outcome.proposedKey);
  assert.equal(outcome.extraAfter, '', 'Extra is no longer where the key goes');
  assert.equal(outcome.secondScanWrites, 0, 'a key the plugin wrote is not proposed again');
  assert.deepEqual(outcome.conflict, {
    reported: 1,
    fieldKey: CITATION_KEY_CONFLICT.fieldKey,
    extraKey: CITATION_KEY_CONFLICT.extraKey,
    writesOffered: 0
  });
});

test('a superseded Extra line is removed, and only that line, on the redundant and malformed records', async () => {
  const seeded = await seedDisposableCitationKeyRecords(seedHost());
  const outcome = await readCitationKeyOutcome(await citationKeyHost(), seeded, healthRuntime.applyRepairPlan);
  const { redundantKey, keptLine } = CITATION_KEY_SUPERSEDED;

  assert.equal(outcome.failed, 0);
  assert.deepEqual(outcome.superseded.redundantKinds, ['removeExtraLines']);
  assert.deepEqual(outcome.superseded.malformedKinds, ['setFields', 'removeExtraLines']);
  assert.equal(outcome.superseded.redundantKeyAfter, redundantKey, 'removing the line leaves the field alone');
  assert.equal(outcome.superseded.redundantExtraAfter, keptLine);
  assert.match(outcome.superseded.malformedProposedKey, /^[A-Za-z0-9:_-]+$/);
  assert.equal(outcome.superseded.malformedKeyAfter, outcome.superseded.malformedProposedKey);
  assert.equal(outcome.superseded.malformedExtraAfter, keptLine);
  assert.deepEqual(outcome.superseded.rewrittenKinds, ['removeExtraLines']);
  assert.equal(outcome.superseded.rewrittenConflicts, 0, 'a malformed Extra key beside a field key is not a conflict');
  assert.equal(outcome.superseded.rewrittenKeyAfter, CITATION_KEY_SUPERSEDED.rewrittenFieldKey);
  assert.equal(outcome.superseded.rewrittenExtraAfter, keptLine);
  assert.equal(outcome.secondScanWrites, 0, 'nothing is left to remove or rewrite');
  assert.equal(supersededLinesOk(outcome.superseded), true, 'the host run\'s verdict agrees');
});

test('CONTROL: the superseded-line verdict fails when a removal left the kept line behind wrongly', async () => {
  const seeded = await seedDisposableCitationKeyRecords(seedHost());
  const outcome = await readCitationKeyOutcome(await citationKeyHost(), seeded, healthRuntime.applyRepairPlan);
  assert.equal(supersededLinesOk({ ...outcome.superseded, redundantExtraAfter: seeded[3].getField('extra') + '\nx' }), false);
  assert.equal(supersededLinesOk({ ...outcome.superseded, malformedKinds: ['setFields'] }), false,
    'a replacement that leaves the malformed line is the defect this leg exists to catch');
  assert.equal(supersededLinesOk({ ...outcome.superseded, rewrittenConflicts: 1 }), false,
    'a 0.2.0-rewritten record still read as a conflict is the defect it exists to catch next');
  assert.equal(supersededLinesOk(undefined), false);
});

// The defect the leg exists to catch: a snapshot without the field reads every natively keyed
// record as keyless. If this ever reports 0, the leg has stopped measuring the read.
test('CONTROL: without the native field in the snapshot the keyed record is offered a key', async () => {
  const seeded = await seedDisposableCitationKeyRecords(seedHost());
  const outcome = await readCitationKeyOutcome(await citationKeyHost({ dropNativeField: true }), seeded, healthRuntime.applyRepairPlan);

  assert.equal(outcome.offeredToKeyed, 1);
  assert.equal(outcome.snapshotKey, '');
  assert.equal(outcome.conflict.reported, 0, 'and a conflict cannot be seen without the field');
  assert.deepEqual(outcome.superseded.redundantKinds, [], 'nor a redundant line, which then reads as the only key');
});

// The review-collection leg, driven through bootstrap's real snapshot builder, scan, apply runtime
// lookup and collection lookup, against the shared model of Zotero's collections. Whether Zotero
// commits a collection created inside the action's transaction is what the host run settles.
const {
  seedDisposableUnfiledRecords,
  readReviewCollectionOutcome,
  reviewCollectionLegOk,
  reviewCollectionAcrossUndo,
  filedCount,
  REVIEW_COLLECTION_RECORDS
} = require('../plugin/modules/e2e-driver');
const { makeCollectionStore, withCollectionMembership } = require('./helpers/zotero-collections');
const { fakeUndoHistory } = require('./helpers/fake-undo-history');

// Dates a save as Zotero does (item.js:1643-1651, 10.0.6): the seeding save at one time, any later
// save at the apply's transaction time unless it asks to skip the date. The stored value is what
// the leg's SQL reads back.
const FILEABLE_SEEDED_AT = '2026-01-01 09:00:00';
const FILEABLE_APPLIED_AT = '2026-11-13 20:00:00';
const fileableDates = new Map();
let fileableNextID = 500;

class FileableItem extends SeedableItem {
  constructor(itemType) {
    super(itemType);
    this.id = (fileableNextID += 1);
    withCollectionMembership(this);
  }

  // A Date Modified the seed gives is kept; without one the save is dated (item.js:1647-1656).
  async saveTx() {
    fileableDates.set(this.id, this.dateModified || FILEABLE_SEEDED_AT);
    return this;
  }

  async save(options = {}) {
    if (!options.skipDateModifiedUpdate) fileableDates.set(this.id, FILEABLE_APPLIED_AT);
    return this;
  }

  // Zotero's own put-back after a failed save. This fake keeps no stored copy apart from the loaded
  // one, so there is nothing to reload from; the rollback leg's fake is the one that models it.
  async reload() {}

  _clearChanged() {}
}

async function reviewCollectionHost({ withLookup = true } = {}) {
  const context = makeBootstrapContext();
  const collections = makeCollectionStore();
  context.Zotero.Collections = collections.Collections;
  context.Zotero.Collection = collections.Collection;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const DB = {
    async valueQueryAsync(sql, [itemID]) {
      assert.match(sql, /^SELECT dateModified FROM items WHERE itemID=\?$/);
      return fileableDates.get(itemID) ?? false;
    }
  };
  const host = {
    Zotero: { ...seedHost().Zotero, Item: FileableItem, Collections: collections.Collections, DB },
    PaperReconcilerCore: health,
    zoteroItemToHealthSnapshot: (item, itemByRef, options) => context.PaperReconciler.zoteroItemToHealthSnapshot(item, itemByRef, options),
    // The plugin object always carries it; without it a failure stops the apply.
    discardUnsavedChanges: (items) => context.PaperReconciler.discardUnsavedChanges(items)
  };
  if (withLookup) host.findOrCreateCollection = (libraryID, name) => context.PaperReconciler.findOrCreateCollection(libraryID, name);
  return { host, collections };
}

test('the review-collection leg seeds records that are in no collection', async () => {
  const { host } = await reviewCollectionHost();
  const seeded = await seedDisposableUnfiledRecords(host);
  assert.equal(seeded.length, REVIEW_COLLECTION_RECORDS);
  for (const item of seeded) assert.deepEqual(item.getCollections(), []);
});

test('the unfiled records are filed into one created collection, and a second scan offers nothing', async () => {
  const { host, collections } = await reviewCollectionHost();
  const seeded = await seedDisposableUnfiledRecords(host);
  const outcome = await readReviewCollectionOutcome(host, seeded, healthRuntime.applyRepairPlan);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(outcome.offered, REVIEW_COLLECTION_RECORDS);
  assert.deepEqual(outcome.collectionNames, ['Paper Reconciler Review']);
  assert.equal(outcome.failed, 0, outcome.errors.join('; '));
  assert.equal(outcome.applied, REVIEW_COLLECTION_RECORDS);
  assert.equal(collections.created.length, 1, 'created once, then found');
  assert.equal(outcome.collectionsNamed, 1);
  assert.equal(outcome.filed, REVIEW_COLLECTION_RECORDS);
  assert.equal(outcome.secondScanOffers, 0, 'a filed item is not offered again');
  assert.equal(outcome.datesReadable, true);
  // Zotero dates a save to the whole second (db.js, _transactionDate), so a seed and a filing in the
  // same second would look "kept" either way: the seed carries a Date Modified years in the past.
  assert.equal(outcome.datesSeededInPast, REVIEW_COLLECTION_RECORDS, 'the seed set the past date');
  assert.equal(outcome.datesKept, REVIEW_COLLECTION_RECORDS, 'filing left every Date Modified as stored');
  // The fakes have no Undo; run-zotero-e2e.sh insists on this reading from the host.
  assert.equal(outcome.undo.ran, false);
  assert.equal(reviewCollectionLegOk(outcome), true);
});

// Zotero's Item.getCollections leaves out a trashed collection unless asked to include it
// (item.js:4909-4921, 10.0.10). Undo of the creating filing trashes the collection, so a count that
// did not ask would read 0 there whether or not Undo took the filings back.
function itemFiledIn(collectionIDs, trashedIDs) {
  return {
    getCollections(includeTrashed) {
      return includeTrashed ? [...collectionIDs] : collectionIDs.filter((id) => !trashedIDs.includes(id));
    }
  };
}

test('a filing in a trashed collection is still counted as filed', () => {
  const items = [itemFiledIn([7], [7]), itemFiledIn([], [7])];
  assert.equal(filedCount(items, 7), 1);
});

test('no record is counted as filed without a collection', () => {
  assert.equal(filedCount([itemFiledIn([7], [])], null), 0);
});

// What the host reads across Zotero's Undo and Redo of the two filings, when the lookup staged the
// collection's creation: each undo step was one of the plugin's repairs and was taken back, the
// collection went to the Trash with both filings, and Redo brought both back.
function heldReviewUndo(overrides = {}) {
  return {
    ran: true,
    expectedAction: 'paper-reconciler-undo-repair-metadata',
    actions: ['paper-reconciler-undo-repair-metadata', 'paper-reconciler-undo-repair-metadata'],
    undone: [true, true],
    trashedAfterUndo: true,
    filedAfterUndo: 0,
    redone: [true, true],
    trashedAfterRedo: false,
    filedAfterRedo: REVIEW_COLLECTION_RECORDS,
    ...overrides
  };
}

function filedReviewOutcome(undo) {
  return {
    ran: true,
    offered: REVIEW_COLLECTION_RECORDS,
    collectionNames: ['Paper Reconciler Review'],
    failed: 0,
    applied: REVIEW_COLLECTION_RECORDS,
    collectionsNamed: 1,
    filed: REVIEW_COLLECTION_RECORDS,
    secondScanOffers: 0,
    datesReadable: false,
    undo
  };
}

test('the review-collection leg passes when Undo trashed the created collection and Redo restored it', () => {
  assert.equal(reviewCollectionLegOk(filedReviewOutcome(heldReviewUndo())), true);
});

// Each is a way the collection's creation could fail to come back through Undo: the defect this
// reading exists for (the collection survived Undo), an Undo Zotero declined as stale, which clears
// its history (undoHistory.js:264-267, 10.0.10), and an undo step that was not the plugin's.
for (const [name, undo] of [
  ['the created collection survived Undo', heldReviewUndo({ trashedAfterUndo: false })],
  ['Zotero declined the second undo', heldReviewUndo({ undone: [true, false] })],
  ['a filing survived Undo', heldReviewUndo({ filedAfterUndo: 1 })],
  ['Redo left the collection in the Trash', heldReviewUndo({ trashedAfterRedo: true })],
  ['Redo did not refile the records', heldReviewUndo({ filedAfterRedo: 0 })],
  ['Zotero declined a redo', heldReviewUndo({ redone: [true, false] })],
  ['an undo step was not one of the repairs', heldReviewUndo({ actions: ['undo-action-trash', 'paper-reconciler-undo-repair-metadata'] })],
  ['the repair action was not known', heldReviewUndo({ expectedAction: null, actions: [null, null] })],
  ['fewer undo steps than filings', heldReviewUndo({ actions: ['paper-reconciler-undo-repair-metadata'], undone: [true], redone: [true] })]
]) {
  test(`the review-collection leg fails when ${name}`, () => {
    assert.equal(reviewCollectionLegOk(filedReviewOutcome(undo)), false);
  });
}

// The created collection and two filed records under a fake Undo with one entry per filing, the
// first filing's (which created the collection) oldest. `undoTrashes` and `undoUnfiles` break one
// half of what Undo of the filings does, so a reading taken at the wrong moment reads a host that
// failed as one that held.
function reviewUndoHost({ undoTrashes = true, undoUnfiles = true } = {}) {
  const action = 'paper-reconciler-undo-repair-metadata';
  const collection = { id: 7, deleted: false };
  const filed = [true, true];
  const items = filed.map((_, index) => ({ getCollections: (includeTrashed) => (filed[index] && (includeTrashed || !collection.deleted) ? [collection.id] : []) }));
  const filing = (index, extra = () => {}) => ({
    action,
    undo: () => { filed[index] = !undoUnfiles; extra(true); },
    redo: () => { filed[index] = true; extra(false); }
  });
  const UndoHistory = fakeUndoHistory([
    filing(0, (undoing) => { collection.deleted = undoing && undoTrashes; }),
    filing(1)
  ]);
  const Zotero = { UndoHistory, Collections: { get: (id) => (id === collection.id ? collection : null) } };
  return { rootContext: { Zotero, UNDO_ACTION_REPAIR_METADATA: action }, items, collectionID: collection.id };
}

test('the review-collection Undo reading reads the collection and the filings between Undo and Redo', async () => {
  const { rootContext, items, collectionID } = reviewUndoHost();
  const undo = await reviewCollectionAcrossUndo(rootContext, items, collectionID, REVIEW_COLLECTION_RECORDS);
  assert.deepEqual(undo, heldReviewUndo());
  assert.equal(reviewCollectionLegOk(filedReviewOutcome(undo)), true);
});

// Redo puts back what Undo took, so a reading taken after Redo cannot tell these hosts from one that
// held. Each must fail the leg.
for (const [name, broken] of [
  ['Undo leaves the created collection out of the Trash', { undoTrashes: false }],
  ['Undo leaves the records filed', { undoUnfiles: false }]
]) {
  test(`CONTROL: the review-collection Undo reading fails the leg when ${name}`, async () => {
    const { rootContext, items, collectionID } = reviewUndoHost(broken);
    const undo = await reviewCollectionAcrossUndo(rootContext, items, collectionID, REVIEW_COLLECTION_RECORDS);
    assert.equal(undo.trashedAfterRedo, false, 'Redo put the collection back either way');
    assert.equal(undo.filedAfterRedo, REVIEW_COLLECTION_RECORDS, 'and refiled both records');
    assert.equal(reviewCollectionLegOk(filedReviewOutcome(undo)), false);
  });
}

// The defect the leg exists to catch: without the lookup, the actions must fail and nothing be
// filed. Before the fix they reported applied. If this ever passes with applied > 0, the leg has
// stopped measuring the write.
test('CONTROL: without the collection lookup the leg reports failures and files nothing', async () => {
  const { host, collections } = await reviewCollectionHost({ withLookup: false });
  const seeded = await seedDisposableUnfiledRecords(host);
  const outcome = await readReviewCollectionOutcome(host, seeded, healthRuntime.applyRepairPlan);

  assert.equal(outcome.offered, REVIEW_COLLECTION_RECORDS);
  assert.equal(outcome.applied, 0);
  assert.equal(outcome.failed, REVIEW_COLLECTION_RECORDS);
  assert.equal(outcome.filed, 0);
  assert.equal(collections.created.length, 0);
  assert.equal(outcome.secondScanOffers, REVIEW_COLLECTION_RECORDS);
});

// The rollback leg. A Zotero-shaped host whose transactions roll back the database but leave
// loaded items as the failed change left them -- what real Zotero does (xpcom/undoHistory.js:394,
// 10.0.6). Saves write every changed field, so a dirty item left behind is written by the next save
// of it. `reload(null, true)` and `_clearChanged()` restore an item from the stored rows, and the
// stored rows are read back through the SQL the leg itself uses. Bootstrap's own
// discardUnsavedChanges is handed in, as the plugin object carries it in the host.
const {
  seedDisposableRollbackRecord,
  readRollbackOutcome,
  ROLLBACK_SEED
} = require('../plugin/modules/e2e-driver');

function rollbackZotero() {
  const FIELD_IDS = { title: 1, DOI: 2 };
  const stored = new Map();
  const loaded = new Map();
  let pending = null;
  let nextID = 0;
  class Item {
    constructor(itemType) {
      this.itemType = itemType;
      this.libraryID = 1;
      this.fields = {};
      this.changed = new Set();
      this.id = null;
    }
    setField(field, value) {
      if (this.fields[field] === value) return;
      this.fields[field] = value;
      this.changed.add(field);
    }
    getField(field) { return this.fields[field] ?? ''; }
    hasChanged() { return this.changed.size > 0; }
    async save() {
      if (!pending) throw new Error('save() called without a wrapping transaction');
      if (this.id === null) {
        this.id = (nextID += 1);
        this.key = `ROLLBK${this.id}`;
        stored.set(this.id, {});
        loaded.set(this.id, this);
      }
      const written = pending.get(this.id) || {};
      for (const field of this.changed) written[field] = this.fields[field];
      pending.set(this.id, written);
      this.changed.clear();
      return this.id;
    }
    async saveTx() { return Zotero.DB.executeTransaction(() => this.save()); }
    async reload(dataTypes, reloadUnchanged) {
      if (dataTypes !== null || reloadUnchanged !== true) throw new Error('only a full reload restores the item');
      this.fields = { ...stored.get(this.id) };
    }
    _clearChanged() { this.changed.clear(); }
  }
  const Zotero = {
    Item,
    Libraries: { userLibraryID: 1 },
    Items: { get: (id) => loaded.get(id) || null },
    ItemFields: { getID: (field) => FIELD_IDS[field] || null },
    debug() {},
    DB: {
      async executeTransaction(fn) {
        pending = new Map();
        try {
          const result = await fn();
          for (const [id, written] of pending) Object.assign(stored.get(id), written);
          return result;
        } finally {
          pending = null;
        }
      },
      async valueQueryAsync(sql, [itemID, fieldID]) {
        assert.match(sql, /FROM itemData JOIN itemDataValues USING \(valueID\) WHERE itemID=\? AND fieldID=\?/);
        const field = Object.keys(FIELD_IDS).find((name) => FIELD_IDS[name] === fieldID);
        return stored.get(itemID)?.[field] ?? false;
      }
    }
  };
  return Zotero;
}

async function rollbackHost({ discard = 'bootstrap' } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const host = { Zotero: rollbackZotero() };
  if (discard === 'bootstrap') host.discardUnsavedChanges = (items) => context.PaperReconciler.discardUnsavedChanges(items);
  if (discard === 'nothing') host.discardUnsavedChanges = async () => {};
  return host;
}

test('the rollback leg seeds one saved record carrying the DOI it must keep', async () => {
  const host = await rollbackHost();
  const item = await seedDisposableRollbackRecord(host);
  assert.equal(item.getField('DOI'), ROLLBACK_SEED.doi);
  assert.equal(item.hasChanged(), false, 'saved, so only the probe can dirty it');
});

test('a failed change leaves the record as stored, and a later save of it writes only its own change', async () => {
  const host = await rollbackHost();
  const item = await seedDisposableRollbackRecord(host);
  const outcome = await readRollbackOutcome(host, item, healthRuntime.applyRepairPlan);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.deepEqual(outcome.statuses, ['failed', 'applied'], outcome.errors.join('; '));
  assert.equal(outcome.storedDOI, ROLLBACK_SEED.doi, 'the failed change never reached the database');
  assert.equal(outcome.loadedDOI, ROLLBACK_SEED.doi, 'nor does the loaded record still show it');
  assert.equal(outcome.storedTitle, ROLLBACK_SEED.retitle, 'the change after it was written');
});

// The defect the leg exists to catch: a host that "puts back" nothing lets the next save write the
// failed DOI. If this ever reports the stored DOI unchanged, the leg has stopped measuring it.
test('CONTROL: a put-back that does nothing lets the retitle write the failed DOI', async () => {
  const host = await rollbackHost({ discard: 'nothing' });
  const item = await seedDisposableRollbackRecord(host);
  const outcome = await readRollbackOutcome(host, item, healthRuntime.applyRepairPlan);

  assert.deepEqual(outcome.statuses, ['failed', 'applied']);
  assert.equal(outcome.storedDOI, ROLLBACK_SEED.failedDOI, 'the change reported as failed is in the database');
});

test('a host without a way to put items back does not run the leg', async () => {
  const host = await rollbackHost({ discard: 'none' });
  const item = await seedDisposableRollbackRecord(host);
  const outcome = await readRollbackOutcome(host, item, healthRuntime.applyRepairPlan);
  assert.equal(outcome.ran, false);
  assert.match(outcome.reason, /discardUnsavedChanges/);
});

// The notice leg. A Zotero-shaped host: a save queues its item's `modify` notice into the queue it
// is handed (item.js:1679, 10.0.6), or else into its transaction's own queue, which is committed at
// the transaction's end (zotero.js:543-545). Delivery is bootstrap's own, over the shared notifier
// model; what the leg checks in a real Zotero is whether the queue looks as that model says and
// whether the UI hears each record once, alone, and never while a transaction of the apply is open.
const {
  seedDisposableNoticeRecords,
  readNoticeBatchingOutcome,
  NOTICE_RECORDS
} = require('../plugin/modules/e2e-driver');
const { zoteroNotifier, idleScheduler } = require('./helpers/zotero-notifier');

async function noticeHost({ delivery = 'bootstrap' } = {}) {
  const context = makeBootstrapContext();
  const Notifier = zoteroNotifier();
  context.Zotero.Notifier = Notifier;
  context.requestIdleCallback = idleScheduler(Notifier).requestIdleCallback;
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  let nextID = 0;
  let transactionQueue = null;
  const loaded = new Map();
  class Item {
    constructor(itemType) { this.itemType = itemType; this.fields = {}; this.libraryID = 1; this.id = null; }
    setField(field, value) { this.fields[field] = value; }
    getField(field) { return this.fields[field] || ''; }
    getAttachments() { return []; }
    isRegularItem() { return true; }
    isTopLevelItem() { return true; }
    async save(options = {}) {
      if (!transactionQueue) throw new Error('save() outside a transaction');
      if (this.id === null) { this.id = (nextID += 1); this.key = `NOTICE${this.id}`; loaded.set(this.id, this); }
      Notifier.queue('modify', 'item', [this.id], null, options.notifierQueue || transactionQueue);
    }
    async saveTx() { return Zotero.DB.executeTransaction(() => this.save()); }
  }
  const Zotero = {
    ...context.Zotero,
    Item,
    Notifier,
    Libraries: { userLibraryID: 1 },
    Items: { get: (id) => loaded.get(id) || null },
    DB: {
      inTransaction: () => transactionQueue !== null,
      async executeTransaction(fn) {
        transactionQueue = new Notifier.Queue();
        let committed;
        try {
          const result = await fn();
          committed = transactionQueue;
          return result;
        } finally {
          transactionQueue = null;
          if (committed) await Notifier.commit(committed);
        }
      }
    }
  };
  const host = { Zotero };
  if (delivery === 'bootstrap') host.noticeDeliveryRuntime = () => context.PaperReconciler.noticeDeliveryRuntime();
  // CONTROL host: commits each held queue separately, which is the per-item split this design
  // replaced -- one full re-sort of the items list per record. It must fail the leg.
  if (delivery === 'per-change') {
    host.noticeDeliveryRuntime = () => ({
      createNotifierQueue: () => new Notifier.Queue(),
      deliverNotices: async (queues) => {
        for (const queue of queues) await Notifier.commit([queue]);
        return { mergedMs: 0, commits: queues.length };
      },
      now: () => Date.now()
    });
  }
  return host;
}

test('the notice leg seeds records it can retitle', async () => {
  const host = await noticeHost();
  const seeded = await seedDisposableNoticeRecords(host);
  assert.equal(seeded.length, NOTICE_RECORDS);
  assert.ok(seeded.every((item) => Number.isInteger(item.id)), 'saved, so each has an id to be heard by');
});

test('the whole apply is heard as one notice naming every record, in change order, outside its transactions', async () => {
  const host = await noticeHost();
  const seeded = await seedDisposableNoticeRecords(host);
  const outcome = await readNoticeBatchingOutcome(host, seeded, healthRuntime.applyRepairPlan);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(outcome.applied, NOTICE_RECORDS, outcome.errors.join('; '));
  assert.deepEqual(outcome.batchSizes, [NOTICE_RECORDS], 'one delivery, carrying every change');
  assert.deepEqual(outcome.commitCounts, [1], 'and it committed them once');
  assert.equal(outcome.noticesHeard, 1, 'the UI heard one notice for the apply');
  assert.deepEqual(outcome.itemsPerNotice, [NOTICE_RECORDS], 'naming every record');
  assert.deepEqual(outcome.heardOrder, Array.from({ length: NOTICE_RECORDS }, (_, index) => index));
  assert.equal(outcome.heardInsideApplyTransaction, 0);
});

// What this design exists to prevent: one notice per record, each costing a full re-sort of the
// items list. A host that commits each held queue separately must fail the leg, or the leg does not
// measure the merge.
test('CONTROL: a host that commits each change separately fails the one-notice check', async () => {
  const host = await noticeHost({ delivery: 'per-change' });
  const seeded = await seedDisposableNoticeRecords(host);
  const outcome = await readNoticeBatchingOutcome(host, seeded, healthRuntime.applyRepairPlan);
  assert.equal(outcome.ran, true);
  assert.equal(outcome.noticesHeard, NOTICE_RECORDS, 'one notice per record, which is the defect');
  assert.deepEqual(outcome.itemsPerNotice, Array.from({ length: NOTICE_RECORDS }, () => 1));
  assert.deepEqual(outcome.commitCounts, [NOTICE_RECORDS]);
});

test('a host that holds no notices does not run the notice leg', async () => {
  const host = await noticeHost({ delivery: 'none' });
  const seeded = await seedDisposableNoticeRecords(host);
  const outcome = await readNoticeBatchingOutcome(host, seeded, healthRuntime.applyRepairPlan);
  assert.equal(outcome.ran, false);
  assert.match(outcome.reason, /holds no notices/);
});

// The apply-progress leg. The host is the real plugin object: its applyWithProgress opens the
// progress window through the main window's openDialog, which here runs the window's real script
// (tests/helpers/run-progress-window.js) and tells the window watcher it opened, as Zotero does.
// What only a real Zotero settles is whether the window opens, draws and closes as a window.
const {
  seedDisposableProgressRecords,
  readApplyProgressOutcome,
  PROGRESS_RECORDS
} = require('../plugin/modules/e2e-driver');
const { openRunProgressWindow: openFakeRunProgressWindow } = require('./helpers/run-progress-window');

async function progressHost({ withWatcher = true } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  const observers = new Set();
  const watcher = { registerNotification: (observer) => observers.add(observer), unregisterNotification: (observer) => observers.delete(observer) };
  context.Zotero.getMainWindow = () => ({
    openDialog(url, name, features, io) {
      const opened = openFakeRunProgressWindow(io);
      for (const observer of observers) observer.observe(opened.win, 'domwindowopened');
      return opened.win;
    }
  });
  let nextID = 0;
  class Item {
    constructor(itemType) { this.itemType = itemType; this.fields = {}; this.libraryID = 1; }
    setField(field, value) { this.fields[field] = value; }
    getField(field) { return this.fields[field] || ''; }
    getDisplayTitle() { return this.fields.title || ''; }
    async save() { return this; }
    async saveTx() { this.id = (nextID += 1); this.key = `PROGRESS${this.id}`; return this; }
  }
  context.Zotero.Item = Item;
  context.Zotero.Libraries = { userLibraryID: 1 };
  const host = {
    Zotero: context.Zotero,
    applyWithProgress: (options) => context.PaperReconciler.applyWithProgress(options),
    discardUnsavedChanges: (items) => context.PaperReconciler.discardUnsavedChanges(items)
  };
  if (withWatcher) host.Services = { ww: watcher };
  host.context = context;
  return host;
}

test('the apply-progress leg seeds records it can retitle', async () => {
  const host = await progressHost();
  const seeded = await seedDisposableProgressRecords(host);
  assert.equal(seeded.length, PROGRESS_RECORDS);
});

test('the progress window opens, counts every change, and its Stop ends the apply after the change under way', async () => {
  const host = await progressHost();
  const seeded = await seedDisposableProgressRecords(host);
  const outcome = await readApplyProgressOutcome(host, {}, seeded);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(outcome.opened, true);
  assert.equal(outcome.stopPressed, true);
  assert.deepEqual(outcome.statuses, ['applied', 'applied', 'skipped', 'skipped'], 'Stop pressed during the second change');
  assert.deepEqual([outcome.barValue, outcome.barMax], [`${PROGRESS_RECORDS}`, `${PROGRESS_RECORDS}`]);
  assert.equal(outcome.ruleRows, 1);
  assert.match(outcome.messageText, /^Stopped\./);
  assert.equal(outcome.stopHidden, true);
  assert.equal(outcome.closeShown, true);
  assert.equal(outcome.alerts, 0, 'the window says how the apply ended; no alert repeats it');
});

test('a host that cannot watch for windows does not run the apply-progress leg', async () => {
  const host = await progressHost({ withWatcher: false });
  const seeded = await seedDisposableProgressRecords(host);
  const outcome = await readApplyProgressOutcome(host, {}, seeded);
  assert.equal(outcome.ran, false);
});

// The scan-progress leg. The host is the real plugin object, with the scan's record loading and its
// phases stubbed to yield as the real ones do (bootstrap's hydrateHealthItems reports 'load',
// createHealthScan each phase). What a real Zotero settles: the window opens over it, shows the
// phases, and its Stop ends the scan before any preview opens.
const {
  seedDisposableScanRecords,
  readScanProgressOutcome,
  SCAN_RECORDS
} = require('../plugin/modules/e2e-driver');

async function scanProgressHost() {
  const host = await progressHost();
  const context = host.context;
  context.PaperReconciler.hydrateHealthItems = async (items, options) => {
    for (let index = 10; index < items.length; index += 10) await options.onYield(index, 'load');
    return { snapshots: items.map((item) => ({ key: item.key })), itemByRef: new Map() };
  };
  context.PaperReconciler.PaperReconcilerCore.createHealthScan = async ({ options }) => {
    for (const phase of ['metadata', 'duplicate-buckets', 'attachments', 'tags', 'citation-keys', 'organization']) await options.onYield(10, phase);
    return { id: 'scan', scope: { kind: 'selection', libraryID: 1, itemCount: SCAN_RECORDS }, summary: { issueCount: 0, actionCount: 0, byCategory: {} }, issues: [], actions: [] };
  };
  host.previewOpened = false;
  context.PaperReconciler.selectRepairActions = async () => { host.previewOpened = true; return { selected: [], dismissed: [] }; };
  host.scanWithProgress = (...args) => context.PaperReconciler.scanWithProgress(...args);
  host.hydrateHealthItems = (...args) => context.PaperReconciler.hydrateHealthItems(...args);
  return host;
}

test('Stop pressed in a scan\'s window ends the scan at its next phase, with no preview, and the window says so', async () => {
  const host = await scanProgressHost();
  const seeded = await seedDisposableScanRecords(host);
  const outcome = await readScanProgressOutcome(host, {}, seeded);

  assert.equal(outcome.ran, true, 'the leg must actually run, not skip');
  assert.equal(seeded.length, SCAN_RECORDS);
  assert.equal(outcome.opened, true);
  assert.equal(outcome.stopPressed, true);
  assert.equal(outcome.result, null);
  assert.equal(host.previewOpened, false);
  assert.deepEqual(outcome.rows.slice(0, 3), ['Loading records:Done', 'Checking metadata:10 / 25:active', 'Checking for duplicates:']);
  assert.match(outcome.messageText, /^Stopped\. The scan ended before it finished; nothing was written\.$/);
  assert.equal(outcome.stopHidden, true);
  assert.equal(outcome.closeShown, true);
});

// --- Zotero's own Extra-field migration -----------------------------------------------------
//
// A fresh profile's schema setup flags a one-time migration of Extra lines into real fields, and
// Zotero runs it in the background once its startup sync has resolved (zotero.js:807, 10.0.9),
// deleting the flag when it is done. Measured 2026-11-24 in a GitHub e2e: it landed after the
// seeding and moved three seeded `Citation Key:` lines into the native field between the plugin's
// preview and its apply, so the citation-key leg failed on timing alone. The fakes model the flag
// as the settings row the host reads and deletes.

function migrationHost(flagReads) {
  const reads = [];
  const events = [];
  const Zotero = {
    Schema: {},
    DB: {
      valueQueryAsync: async (sql) => {
        reads.push(sql);
        events.push('flag');
        return flagReads.length > 1 ? flagReads.shift() : flagReads[0];
      }
    },
    Promise: { delay: async () => {} }
  };
  return { context: { Zotero }, reads, events };
}

test('the wait reads the host flag until Zotero clears it, and reports that it waited', async () => {
  const host = migrationHost([1, 1, 0]);
  const outcome = await waitForExtraMigration(host.context, { pollMs: 1, timeoutMs: 1000 });
  assert.equal(outcome.ran, true);
  assert.equal(outcome.pendingAtStart, true);
  assert.equal(host.reads.length, 3);
  assert.ok(host.reads.every((sql) => sql === EXTRA_MIGRATION_FLAG_SQL));
  assert.match(EXTRA_MIGRATION_FLAG_SQL, /setting='globalSchema' AND key='migrateExtra'/);
});

test('with no migration pending the wait reads once and goes on', async () => {
  const host = migrationHost([0]);
  const outcome = await waitForExtraMigration(host.context, { pollMs: 1, timeoutMs: 1000 });
  assert.equal(outcome.ran, true);
  assert.equal(outcome.pendingAtStart, false);
  assert.equal(host.reads.length, 1);
});

test('CONTROL: a migration that never finishes fails the run rather than racing it', async () => {
  const host = migrationHost([1]);
  await assert.rejects(waitForExtraMigration(host.context, { pollMs: 1, timeoutMs: 20 }), /Extra-field migration/);
});

test('a host without Zotero.Schema reports the wait as not run, and why', async () => {
  const outcome = await waitForExtraMigration({ Zotero: { DB: { valueQueryAsync: async () => { throw new Error('must not be asked'); } } } });
  assert.equal(outcome.ran, false);
  assert.match(outcome.reason, /Zotero\.Schema/);
});

test('the e2e run waits for the migration before it seeds anything', async () => {
  const host = migrationHost([1, 0]);
  host.context.Zotero.Libraries = { userLibraryID: 1 };
  host.context.Zotero.Item = class {
    constructor() { host.events.push('item'); this.fields = {}; }
    setField(field, value) { this.fields[field] = value; }
    setCreators() {}
    getField(field) { return this.fields[field] || ''; }
    async saveTx() { this.id = 1; this.key = 'SEEDED01'; }
  };
  host.context.Zotero.debug = () => {};
  Object.assign(host.context.Zotero, runningIn('/tmp/paper-reconciler-e2e.abc'));
  // No plan builders: the run stops right after its first seed, which is all this test needs.
  await assert.rejects(runDisposableE2E(host.context, {
    env: {
      PAPER_RECONCILER_E2E_PROFILE: '/tmp/paper-reconciler-e2e.abc',
      PAPER_RECONCILER_E2E_DATA_DIR: '/tmp/paper-reconciler-e2e.abc/zotero-data',
      PAPER_RECONCILER_E2E_RESULT: '/tmp/paper-reconciler-e2e.abc/result.json'
    },
    writeTextFile: async () => {}
  }), /unavailable/);
  assert.deepEqual(host.events.slice(0, 3), ['flag', 'flag', 'item'], 'both flag reads come before the first seeded item');
});

// ------------------------------------------------------------------ the Settings leg

// A Settings window as Zotero binds it (preferences/preferences.js:446-475 at 10.0.9): the
// radiogroup shows the stored preference, and the Restore button clears it. `restoreClears` and
// `rightEdge` let a control break exactly one of those.
// Zotero puts a pane's markup in the window, still hidden, before it finishes loading the pane and
// shows it (preferences.js _loadPane and _showPane, 10.0.6 and 10.0.10); a hidden pane's controls
// measure 0 wide. The fake shows the pane after `showAfterPolls` polls, never with Infinity.
function fakeSettingsHost({ restoreClears = true, rightEdge = 600, paneIDs = ['pane-1'], showAfterPolls = 2, userValueSeen = true } = {}) {
  const PREF = 'extensions.paperReconciler.keptRecord';
  const store = new Map();
  const Prefs = {
    get: (name) => (store.has(name) ? store.get(name) : (name === PREF ? 'latestCorrect' : undefined)),
    set: (name, value) => { store.set(name, value); },
    clear: (name) => { store.delete(name); },
    prefHasUserValue: (name) => userValueSeen && store.has(name)
  };
  const pane = { loaded: false, container: { hidden: true } };
  let polls = 0;
  const poll = async () => {
    polls += 1;
    if (polls >= showAfterPolls) Object.assign(pane, { loaded: true, container: { hidden: false } });
  };
  const radio = { getBoundingClientRect: () => (pane.container.hidden ? { width: 0, right: 0 } : { width: 300, right: rightEdge }) };
  const group = { get value() { return Prefs.get(PREF); }, querySelectorAll: () => [radio, radio, radio, radio, radio] };
  const restore = { click: () => { if (restoreClears) Prefs.clear(PREF); } };
  const win = {
    innerWidth: 800, closed: false, close() { this.closed = true; },
    Zotero_Preferences: { panes: new Map(paneIDs.map((id) => [id, pane])) },
    document: { getElementById: (id) => (id === 'paper-reconciler-kept-record' ? group : null), querySelector: () => restore }
  };
  const Zotero = { Prefs, Promise: { delay: poll }, Utilities: { Internal: { openPreferences: () => win } } };
  return { rootContext: { Zotero, preferencePaneIDs: paneIDs }, win, Prefs, PREF };
}

test('the Settings leg passes a Merging section bound to its preference, and leaves it cleared', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const { rootContext, win, Prefs, PREF } = fakeSettingsHost();
  const outcome = await readPreferencesPaneOutcome(rootContext);
  assert.equal(outcome.ran, true);
  assert.equal(outcome.afterSet.shown, 'earliestAdded');
  assert.equal(outcome.afterRestore.shown, 'latestCorrect');
  assert.equal(preferencesPaneLegOk(outcome), true);
  assert.equal(Prefs.prefHasUserValue(PREF), false, 'the leg leaves no value behind');
  assert.equal(win.closed, true, 'and closes Settings');
});

// "Restore defaults left no user value" is read by prefHasUserValue, which a host that never reports
// one would pass whatever Restore did. The same reading after the change must say there is one.
test('CONTROL: the Settings leg fails when the preference never reads as changed, even after it was set', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ userValueSeen: false }).rootContext);
  assert.equal(outcome.afterSet.shown, 'earliestAdded');
  assert.equal(outcome.afterRestore.hasUserValue, false);
  assert.equal(preferencesPaneLegOk(outcome), false);
});

test('CONTROL: the Settings leg fails when Restore defaults does not clear the choice', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ restoreClears: false }).rootContext);
  assert.equal(outcome.afterRestore.shown, 'earliestAdded');
  assert.equal(preferencesPaneLegOk(outcome), false);
});

test('CONTROL: the Settings leg fails when a choice runs past the window\'s edge', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ rightEdge: 900 }).rootContext);
  assert.equal(outcome.opened.allInside, false);
  assert.equal(preferencesPaneLegOk(outcome), false);
  // The widths behind the verdict, so a failure in a real Zotero says by how much and where.
  assert.equal(outcome.opened.windowWidth, 800);
  assert.deepEqual(outcome.opened.radioBoxes, Array(5).fill({ width: 300, right: 900 }));
});

test('the Settings leg reads the Merging section only once Zotero has shown its pane', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ showAfterPolls: 5 }).rootContext);
  assert.equal(outcome.paneShown, true);
  assert.deepEqual(outcome.opened.radioBoxes, Array(5).fill({ width: 300, right: 600 }));
  assert.equal(preferencesPaneLegOk(outcome), true);
});

test('CONTROL: the Settings leg fails, saying so, when Zotero never shows the pane', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ showAfterPolls: Infinity }).rootContext);
  assert.equal(outcome.found, true, 'the markup was there');
  assert.equal(outcome.paneShown, false);
  assert.equal(preferencesPaneLegOk(outcome), false);
});

test('the Settings leg records that it did not run where there is no pane to open', async () => {
  const { readPreferencesPaneOutcome, preferencesPaneLegOk } = require('../plugin/modules/e2e-driver');
  const outcome = await readPreferencesPaneOutcome(fakeSettingsHost({ paneIDs: [] }).rootContext);
  assert.equal(outcome.ran, false);
  assert.equal(preferencesPaneLegOk(outcome), true, 'fails open; run-zotero-e2e.sh refuses it in the host');
});

// ------------------------------------------------------------------ the preprint conversion leg

// The seeded preprint as a real Zotero leaves it after setType to journalArticle: Zotero 10.0.6's
// schema gives a journal article no slot for genre (base `type`), archiveID (base `number`) or
// seriesNumber, so those are cleared, and repository (base `publisher`) moves to publisher.
function convertedPreprint() {
  const fields = {
    title: 'Paper Reconciler Disposable E2E Preprint',
    date: '2026',
    DOI: '10.5555/paper-reconciler-e2e-published',
    url: 'https://example.org/paper-reconciler-e2e-preprint',
    publisher: 'Paper Reconciler E2E Server',
    publicationTitle: 'Paper Reconciler E2E Journal',
    volume: '9',
    issue: '4',
    pages: '201-209'
  };
  return { itemType: 'journalArticle', getField: (field) => fields[field] || '' };
}

function conversionVerdict(dropped, remapped, item = convertedPreprint()) {
  const plan = { actions: [{ changes: [{ kind: 'setItemType', dropped, remapped, unlocking: ['publicationTitle', 'volume', 'issue', 'pages'] }] }] };
  return conversionLegOk({ schema: true }, readConversionOutcome(plan, item), { failed: 0, applied: 1 }, ['a']);
}

const AS_BUILT_DROPS = ['genre', 'archiveID', 'seriesNumber'];
const AS_BUILT_MOVES = [{ from: 'repository', to: 'publisher' }];

test('CONTROL: the conversion leg passes the plan that lists what Zotero dropped and moved', () => {
  assert.equal(conversionVerdict(AS_BUILT_DROPS, AS_BUILT_MOVES), true);
  assert.equal(conversionVerdict(['seriesNumber', 'genre', 'archiveID'], AS_BUILT_MOVES), true, 'in any order');
});

// An empty list made every check over it vacuous: a plan that predicted nothing passed.
test('the conversion leg fails a plan that lists no dropped fields', () => {
  assert.equal(conversionVerdict([], AS_BUILT_MOVES), false);
});

test('the conversion leg fails a plan that under-lists the dropped fields', () => {
  assert.equal(conversionVerdict(['genre', 'archiveID'], AS_BUILT_MOVES), false);
});

test('the conversion leg fails a plan that lists no moved field', () => {
  assert.equal(conversionVerdict(AS_BUILT_DROPS, []), false);
});

test('the conversion leg fails a plan that lists a field Zotero kept as dropped', () => {
  assert.equal(conversionVerdict([...AS_BUILT_DROPS, 'title'], AS_BUILT_MOVES), false);
});

test('the conversion leg fails a host that kept a field the seed says must be dropped', () => {
  const item = convertedPreprint();
  const kept = { ...item, getField: (field) => (field === 'seriesNumber' ? '17' : item.getField(field)) };
  assert.equal(conversionVerdict(AS_BUILT_DROPS, AS_BUILT_MOVES, kept), false);
});
