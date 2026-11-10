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
  startDisposableE2E
} = require('../plugin/modules/e2e-driver');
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
  assert.equal(
    assertDisposableE2EPaths({
      profileDir: '/tmp/paper-reconciler-e2e.abc',
      dataDir: '/tmp/paper-reconciler-e2e.abc/zotero-data'
    }),
    true
  );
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
    applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntimeModule.UNDO_ACTION_MERGE_DUPLICATES,
    Zotero: {
      Item: FakeZoteroItem,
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

  assert.equal(result.ok, true);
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
      applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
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
    applyMergePlans: duplicatesRuntime.applyMergePlans,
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
    applyMergePlans: duplicatesRuntime.applyMergePlans,
    UNDO_ACTION_MERGE_DUPLICATES: duplicatesRuntime.UNDO_ACTION_MERGE_DUPLICATES,
    Zotero: {
      Item: FakeZoteroItem,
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
    applyMergePlans: duplicatesRuntimeModule.applyMergePlans,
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
    applyMergePlans: duplicatesRuntime.applyMergePlans,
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
