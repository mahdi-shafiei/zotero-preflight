const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');
const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');

// A "Merge duplicate records" action carries two changes: `mergeDuplicateItems`, then the
// `mergeAttachmentMetadata` the preview showed, naming which copy of a shared PDF survives
// (core/health.js duplicatePdfChange). The merge used to choose a PDF to keep on its own as well,
// by file size, which reads 0 on a live Zotero item, so in practice it kept the first copy, and it
// trashed the rest. When its pick and the preview's differed, the merge trashed the preview's
// keep and the previewed change then trashed the merge's: every copy of the paper's PDF ended in
// the trash, after a preview saying one would survive.
//
// The fakes model Zotero 10's Zotero.Item where it matters here: no `size` of any spelling, and
// the PDF text behind an async getter.

const TEXT = 'A study about duplicate PDF detection that is long enough to fingerprint. '.repeat(12);

function pdf(id, key, parentItemID) {
  return {
    id,
    key,
    libraryID: 1,
    parentItemID,
    attachmentContentType: 'application/pdf',
    attachmentText: Promise.resolve(TEXT),
    fields: {},
    getField(field) { return this.fields[field] || ''; },
    setField(field, value) { this.fields[field] = value; },
    getTags: () => [],
    addTag() {},
    save: async () => {}
  };
}

function record(id, key, children) {
  return {
    id,
    key,
    libraryID: 1,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getAttachments: () => children(),
    setField() {},
    save: async () => {}
  };
}

// Survivor A holds PDFA; duplicate B holds PDFB, the same paper's PDF.
function library() {
  const pdfA = pdf(100, 'PDFA', 10);
  const pdfB = pdf(101, 'PDFB', 20);
  const byID = new Map([[100, pdfA], [101, pdfB]]);
  const childrenOf = (parentID) => () => [...byID.values()].filter((x) => x.parentItemID === parentID).map((x) => x.id);
  const items = { A: record(10, 'A', childrenOf(10)), B: record(20, 'B', childrenOf(20)), PDFA: pdfA, PDFB: pdfB };
  // What the host says each copy's content fingerprint is NOW, at apply time. The preview grouped
  // PDFA and PDFB because they matched; a test changes one to model a file replaced since.
  const fingerprints = { PDFA: 'text:same', PDFB: 'text:same' };
  // Each re-homing, with whether the losing copy was already in the trash when it happened.
  const moves = [];
  return { items, byID, pdfA, pdfB, fingerprints, moves };
}

const ref = (key) => ({ key, libraryID: 1 });

function pdfChange(keep, trash) {
  return { kind: 'mergeAttachmentMetadata', keep: ref(keep), trash: trash.map(ref) };
}

function action(changes) {
  return {
    id: 'duplicates-1',
    category: 'duplicates',
    risk: 'review',
    label: 'Merge duplicate records',
    itemRefs: [ref('A'), ref('B')],
    changes
  };
}

const mergeChange = { kind: 'mergeDuplicateItems', survivor: ref('A'), mergeFrom: [ref('B')], updates: {}, plan: { survivor: ref('A'), mergeFrom: [ref('B')], updates: {} } };

// The two host capabilities the PDF change needs, modelled on what bootstrap supplies: the content
// fingerprint of a live attachment, and Zotero.Items.moveChildItems plus relations
// (mergeItems.mjs doMerge, Zotero 10.0.9 :94-122).
function hostCapabilities(lib) {
  return {
    attachmentFingerprint: async (item) => lib.fingerprints[item.key],
    moveAttachmentChildren: async (from, to) => {
      lib.moves.push({ from: from.key, to: to.key, fromAlreadyTrashed: Boolean(from.deleted) });
    }
  };
}

async function apply(lib, selected, capabilities = hostCapabilities(lib)) {
  return applyRepairPlan({
    plan: {
      id: 'scan-1',
      scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
      summary: { issueCount: 1, actionCount: 1, byCategory: { duplicates: 1 } },
      issues: [],
      actions: [selected]
    },
    selectedActionIDs: [selected.id],
    runtime: {
      getItemByRef: (r) => lib.items[r.key] || null,
      getItemByID: (id) => lib.byID.get(id),
      moveRelations: async () => {},
      runTx: async (fn) => fn(),
      discardUnsavedChanges: async () => {},
      applyMergePlans: (plans, runtime) => applyMergePlans(plans, runtime),
      ...capabilities
    }
  });
}

test('a merge keeps the PDF the preview kept when that is the duplicate record\'s copy', async () => {
  const lib = library();
  const summary = await apply(lib, action([mergeChange, pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'applied');
  assert.equal(Boolean(lib.pdfB.deleted), false, 'the previewed keep survives');
  assert.equal(lib.pdfA.deleted, true);
  assert.equal(lib.pdfB.parentItemID, 10, 'and it now belongs to the survivor');
});

test('CONTROL: a merge keeps the PDF the preview kept when that is the survivor\'s copy', async () => {
  const lib = library();
  const summary = await apply(lib, action([mergeChange, pdfChange('PDFA', ['PDFB'])]));

  assert.equal(summary.results[0].status, 'applied');
  assert.equal(Boolean(lib.pdfA.deleted), false);
  assert.equal(lib.pdfB.deleted, true);
});

// Reconcile Duplicates groups live items, which have no `attachments` array, so its preview never
// holds a PDF change: whatever the merge trashed on its own was a PDF no preview had named.
test('a merge alone trashes no attachment: both copies move to the survivor', async () => {
  const lib = library();
  await applyMergePlans([{ survivor: ref('A'), mergeFrom: [ref('B')], updates: {} }], {
    getItemByRef: (r) => lib.items[r.key] || null,
    getItemByID: (id) => lib.byID.get(id),
    moveRelations: async () => {},
    runTx: async (fn) => fn()
  });

  assert.equal(Boolean(lib.pdfA.deleted), false);
  assert.equal(Boolean(lib.pdfB.deleted), false);
  assert.equal(lib.pdfB.parentItemID, 10);
  assert.equal(lib.items.B.deleted, true, 'the duplicate record itself is still trashed');
});

test('the PDF change refuses a keep that is already in the trash, and trashes nothing', async () => {
  const lib = library();
  lib.pdfB.deleted = true;
  const summary = await apply(lib, action([pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'failed');
  assert.match(summary.results[0].error, /PDFB/);
  assert.equal(Boolean(lib.pdfA.deleted), false, 'refused before writing');
});

test('the PDF change refuses a keep that is also listed for the trash', async () => {
  const lib = library();
  const summary = await apply(lib, action([pdfChange('PDFA', ['PDFB', 'PDFA'])]));

  assert.equal(summary.results[0].status, 'failed');
  assert.equal(Boolean(lib.pdfA.deleted), false);
  assert.equal(Boolean(lib.pdfB.deleted), false, 'refused before writing, so not even the other copy');
});

test('the PDF change refuses a keep that no longer exists', async () => {
  const lib = library();
  delete lib.items.PDFB;
  const summary = await apply(lib, action([pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'failed');
  assert.equal(Boolean(lib.pdfA.deleted), false);
});

// rmlint's original_check, run as if -p were always on: the copies must still be the same file the
// preview grouped, or the change is refused rather than applied to whatever is there now.
test('the PDF change refuses when a copy is no longer the file the preview matched', async () => {
  const lib = library();
  lib.fingerprints.PDFA = 'text:replaced-since-the-scan';
  const summary = await apply(lib, action([pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'failed');
  assert.match(summary.results[0].error, /PDFA/);
  assert.equal(Boolean(lib.pdfA.deleted), false);
  assert.equal(lib.moves.length, 0, 'refused before anything moved');
});

test('the PDF change refuses when the content of a copy cannot be read', async () => {
  const lib = library();
  lib.fingerprints.PDFB = '';
  const summary = await apply(lib, action([pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'failed');
  assert.equal(Boolean(lib.pdfA.deleted), false, 'an unverifiable copy is not trashed');
});

// Zotero moves the losing copy's annotations and relations onto the kept copy before trashing it
// (mergeItems.mjs doMerge). The plugin trashed the copy with its annotations still under it.
test('the losing copy\'s children move to the kept copy before it is trashed', async () => {
  const lib = library();
  const summary = await apply(lib, action([mergeChange, pdfChange('PDFB', ['PDFA'])]));

  assert.equal(summary.results[0].status, 'applied');
  assert.deepEqual(lib.moves, [{ from: 'PDFA', to: 'PDFB', fromAlreadyTrashed: false }]);
});

test('a host that cannot verify content or move children has the PDF change refused', async () => {
  for (const missing of ['attachmentFingerprint', 'moveAttachmentChildren']) {
    const lib = library();
    const capabilities = hostCapabilities(lib);
    delete capabilities[missing];
    const summary = await apply(lib, action([pdfChange('PDFB', ['PDFA'])]), capabilities);

    assert.equal(summary.results[0].status, 'failed', `without ${missing}`);
    assert.equal(Boolean(lib.pdfA.deleted), false, `without ${missing}`);
  }
});

// A Merges merge titles the preprint's moved PDF by its stage, as its preview said
// (core/health.js preprintPdfRetitles). The title is set as the PDF is moved, inside the merge's
// transaction, so the merge's one undo takes it back.
const runtimeFor = (lib) => ({
  getItemByRef: (r) => lib.items[r.key] || null,
  getItemByID: (id) => lib.byID.get(id),
  moveRelations: async () => {},
  runTx: async (fn) => fn()
});

test('a merge titles the moved PDF the plan names, and no other', async () => {
  const lib = library();
  lib.pdfA.fields.title = 'PDF';
  lib.pdfB.fields.title = 'PDF';
  const retitle = [{ key: 'PDFB', libraryID: 1, title: 'Submitted Version' }];
  await applyMergePlans([{ survivor: ref('A'), mergeFrom: [ref('B')], updates: {}, carry: { retitle } }], runtimeFor(lib));
  assert.equal(lib.pdfB.parentItemID, 10, 'moved to the kept record');
  assert.equal(lib.pdfB.fields.title, 'Submitted Version');
  assert.equal(lib.pdfA.fields.title, 'PDF', 'the kept record\'s own PDF is untouched');
});

test('CONTROL: without a retitle in the plan the moved PDF keeps its title', async () => {
  const lib = library();
  lib.pdfB.fields.title = 'PDF';
  await applyMergePlans([{ survivor: ref('A'), mergeFrom: [ref('B')], updates: {} }], runtimeFor(lib));
  assert.equal(lib.pdfB.fields.title, 'PDF');
});
