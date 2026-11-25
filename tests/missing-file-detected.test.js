const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// The "Missing file" rule (core/health.js) fires on `attachment.fileExists === false`, and until
// this change nothing in the plugin set that field: only test fixtures did, so the rule passed
// every test and never fired on a real library. Measured 2026-11-24 on a 200-PDF sample of a real
// library copied to a case-sensitive filesystem: 13 attachments had no file under the name the
// database gives -- 7 empty storage folders, 1 PDF absent, and 5 names differing from the
// database's, mostly only in letter case -- and none could have been reported. A case-only
// difference is missing or not by the filesystem's answer: Zotero's check is a plain exists()
// (data/item.js:3052-3055), so on a case-insensitive drive such a file is present.
//
// The fakes below model Zotero 10.0.6's own method (data/item.js:3183): an ASYNC fileExists() that
// resolves to a boolean, and that THROWS for a linked-URL attachment.

const LINK_MODE_LINKED_URL = 3;
const LONG = 'text of a paper that is long enough to fingerprint '.repeat(5);

function pdf(id, key, { exists, linkMode = 0, throws = false } = {}) {
  const calls = { fileExists: 0 };
  const attachment = {
    id,
    key,
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentLinkMode: linkMode,
    attachmentText: Promise.resolve(LONG),
    attachmentSize: 4096,
    getField: () => '',
    getTags: () => [],
    calls
  };
  if (exists !== undefined || throws || linkMode === LINK_MODE_LINKED_URL) {
    attachment.fileExists = async () => {
      calls.fileExists += 1;
      if (linkMode === LINK_MODE_LINKED_URL) throw new Error('Zotero.Item.fileExists() cannot be called on link attachments');
      if (throws) throw new Error('could not stat');
      return exists;
    };
  }
  return attachment;
}

function parent(attachmentIDs) {
  return {
    id: 10,
    key: 'A',
    libraryID: 1,
    itemType: 'journalArticle',
    title: 'A paper',
    getAttachments: () => attachmentIDs,
    getField: (f) => (f === 'title' ? 'A paper' : ''),
    getTags: () => [],
    getCollections: () => [1]
  };
}

async function hydrateAndScan(attachments) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.Attachments = { ...(context.Zotero.Attachments || {}), LINK_MODE_LINKED_URL };
  const byID = new Map(attachments.map((a) => [a.id, a]));
  context.Zotero.Items = { get: (id) => byID.get(id) || null };
  const options = context.PaperReconciler.readHealthOptions();
  const { snapshots } = await context.PaperReconciler.hydrateHealthItems([parent(attachments.map((a) => a.id))], options);
  const plan = await context.PaperReconciler.PaperReconcilerCore.createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: snapshots
  });
  // Built in this realm: an array made by .map()/.flat() on the plugin sandbox's arrays carries
  // the sandbox's Array.prototype, and deepStrictEqual compares prototypes.
  const missing = [];
  for (const issue of plan.issues) {
    if (issue.title !== 'Missing file') continue;
    for (const ref of issue.itemRefs) missing.push(String(ref.key));
  }
  return { snapshot: (key) => snapshots[0].attachments.find((a) => a.key === key), missing };
}

test('a PDF whose file is absent is reported as missing', async () => {
  const gone = pdf(20, 'GONE', { exists: false });
  const { snapshot, missing } = await hydrateAndScan([gone]);

  assert.equal(gone.calls.fileExists, 1, 'Zotero was asked');
  assert.equal(snapshot('GONE').fileExists, false);
  assert.deepEqual(missing, ['GONE']);
});

test('a PDF whose file is present is not reported', async () => {
  const here = pdf(21, 'HERE', { exists: true });
  const { snapshot, missing } = await hydrateAndScan([here]);

  assert.equal(snapshot('HERE').fileExists, true);
  assert.deepEqual(missing, []);
});

test('a linked-URL attachment is never asked, because Zotero throws for it', async () => {
  const link = pdf(22, 'LINK', { linkMode: LINK_MODE_LINKED_URL });
  const { snapshot, missing } = await hydrateAndScan([link]);

  assert.equal(link.calls.fileExists, 0, 'fileExists() must not be called on a linked URL');
  assert.equal(snapshot('LINK').fileExists, undefined, 'unknown, never false');
  assert.deepEqual(missing, []);
});

test('a check that throws leaves the state unknown and reports nothing', async () => {
  const flaky = pdf(23, 'FLAKY', { throws: true });
  const { snapshot, missing } = await hydrateAndScan([flaky]);

  assert.equal(flaky.calls.fileExists, 1);
  assert.equal(snapshot('FLAKY').fileExists, undefined, 'a failed check is not evidence of absence');
  assert.deepEqual(missing, []);
});

test('an attachment that offers no check is left unknown', async () => {
  const bare = pdf(24, 'BARE');
  assert.equal(typeof bare.fileExists, 'undefined', 'the fixture must lack the method');
  const { snapshot, missing } = await hydrateAndScan([bare]);

  assert.equal(snapshot('BARE').fileExists, undefined);
  assert.deepEqual(missing, []);
});

test('the missing file is reported alongside a present one in the same item', async () => {
  const here = pdf(25, 'KEEP', { exists: true });
  const gone = pdf(26, 'LOST', { exists: false });
  const { missing } = await hydrateAndScan([here, gone]);

  assert.deepEqual(missing, ['LOST']);
});
