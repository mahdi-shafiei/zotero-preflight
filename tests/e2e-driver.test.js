const test = require('node:test');
const assert = require('node:assert/strict');

const health = require('../plugin/core/health');
const openAlexUpdate = require('../plugin/modules/openalex-update');
const healthRuntime = require('../plugin/modules/health-runtime');
const {
  assertDisposableE2EPaths,
  runDisposableE2E,
  startDisposableE2E
} = require('../plugin/modules/e2e-driver');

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
      this.creators = creators;
    }

    isRegularItem() {
      return true;
    }

    isTopLevelItem() {
      return true;
    }

    async saveTx() {
      idCounter += 1;
      this.id = idCounter;
      store.set(this.key, this);
    }

    async save() {
      saves.push({ key: this.key, fields: { ...this.fields }, creators: [...this.creators] });
    }
  }

  const result = await runDisposableE2E({
    PaperReconcilerCore: health,
    createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
    applyRepairPlan: healthRuntime.applyRepairPlan,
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
  assert.equal(saves.length, 1);
  assert.equal(saves[0].fields.DOI, '10.5555/paper-reconciler-e2e');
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
    constructor() {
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
      this.creators = creators;
    }

    isRegularItem() {
      return true;
    }

    isTopLevelItem() {
      return true;
    }

    async saveTx() {
      idCounter += 1;
      store.set(this.key, this);
    }

    async save() {}
  }

  global.Zotero = {
    Item: FakeZoteroItem,
    Libraries: { userLibraryID: 1 },
    DB: { executeTransaction: async (fn) => fn() },
    debug() {}
  };

  try {
    const result = await runDisposableE2E({
      createOpenAlexUpdateRepairPlan: openAlexUpdate.createOpenAlexUpdateRepairPlan,
      applyRepairPlan: healthRuntime.applyRepairPlan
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
