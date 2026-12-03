const test = require('node:test');
const assert = require('node:assert/strict');

const { annotateFileRenames, renameListedFile } = require('../plugin/modules/file-rename-runtime');
const { FILE_RENAME_SKIP } = require('../plugin/core/file-renames');
const { writeSurvivorFields } = require('../plugin/modules/duplicates-runtime');

// The host half of previewed renames: reading what Zotero would rename after a change, and making
// a listed rename after the change commits. Zotero here is a fake that does what Zotero 10.0.6
// does where it matters: a file name is built from creator, year and title
// (DEFAULT_ATTACHMENT_RENAME_TEMPLATE, renameFiles.mjs:31), an unsaved clone carries the record's
// fields (item.js clone), and renameFileFromParent renames the best file to the record's name.

const ref = (key) => ({ libraryID: 1, key });

function templateName(item) {
  const parts = [item.fields.creator, item.fields.date, item.fields.title].filter(Boolean);
  return parts.join(' - ');
}

function fakeRecord(key, fields, attachment = null) {
  const record = {
    key,
    libraryID: 1,
    itemTypeID: 1,
    fields: { ...fields },
    deleted: false,
    attachments: attachment ? [attachment] : [],
    isRegularItem: () => true,
    isAttachment: () => false,
    isFeedItem: false,
    setField(field, value) { this.fields[field] = value; },
    getField(field) { return this.fields[field] ?? ''; },
    setType(typeID) { this.itemTypeID = typeID; },
    setCreators() {},
    getTags: () => [],
    addTag() {},
    addToCollection() {},
    clone() { return fakeRecord(`${key}-copy`, this.fields); },
    async getBestAttachment() { return this.attachments[0] || null; },
    async loadDataType() {},
    numAttachments() { return this.attachments.length; }
  };
  if (attachment) attachment.parent = record;
  return record;
}

function fakeAttachment(key, filename, { title = 'PDF', onDisk = true } = {}) {
  return {
    key,
    libraryID: 1,
    attachmentFilename: filename,
    fields: { title },
    isAttachment: () => true,
    isEditable: () => true,
    getField(field) { return this.fields[field] ?? ''; },
    async loadDataType() {},
    async getFilePathAsync() { return onDisk ? `/storage/${key}/${this.attachmentFilename}` : false; }
  };
}

function fakeHost({ items, onDisk = new Set(), renamesOnMetadataChange = true, rename = null } = {}) {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const logged = [];
  const renamed = [];
  const Zotero = {
    Attachments: {
      getFileBaseNameFromItem: (item) => templateName(item),
      shouldAutoRenameAttachment: () => true,
      getCorrectFileExtension: (attachment) => attachment.attachmentFilename.split('.').pop()
    },
    Libraries: { get: () => ({ filesEditable: true }) },
    Items: { getByLibraryAndKey: (_libraryID, key) => byKey.get(key) || false },
    logError: (error) => logged.push(error)
  };
  return {
    logged,
    renamed,
    Zotero,
    getItemByRef: (r) => byKey.get(r.key) || null,
    renamesOnMetadataChange,
    previewRuntime: { resolveField: (_item, field) => field, resolveItemTypeID: () => 2, writeSurvivorFields },
    pathExists: async (path) => onDisk.has(path),
    siblingPath: (path, name) => path.replace(/[^/]+$/, name),
    renameFileFromParent: rename || (async (attachment) => {
      renamed.push(attachment.key);
      attachment.attachmentFilename = `${templateName(attachment.parent)}.pdf`;
    })
  };
}

const planOf = (actions) => ({ id: 'p', scope: { kind: 'selection' }, issues: [], actions });
const titleFix = (key, title) => ({
  id: `fix-${key}`, category: 'metadata', risk: 'safe', label: 'fix', itemRefs: [ref(key)],
  changes: [{ kind: 'setFields', itemRef: ref(key), fields: { title } }]
});

function namedRecord(key = 'REC', title = 'Old - ProQuest') {
  const fields = { creator: 'Lovelace', date: '2025', title };
  const pdf = fakeAttachment(`${key}-PDF`, `${templateName({ fields })}.pdf`);
  return { record: fakeRecord(key, fields, pdf), pdf };
}

test('a title fix on a record whose PDF is named from its metadata lists that rename', async () => {
  const { record, pdf } = namedRecord();
  const plan = planOf([titleFix('REC', 'Old')]);
  const out = await annotateFileRenames(plan, fakeHost({ items: [record, pdf] }));
  assert.deepEqual(out.actions[0].fileRenames.map((r) => [r.from, r.to]), [['Lovelace - 2025 - Old - ProQuest.pdf', 'Lovelace - 2025 - Old.pdf']]);
  assert.equal(plan.actions[0].fileRenames, undefined, 'the scanned plan is not changed');
  assert.equal(record.fields.title, 'Old - ProQuest', 'the record itself is not written; its copy is');
});

test('a rename whose new name is already taken is listed as held back', async () => {
  const { record, pdf } = namedRecord();
  const host = fakeHost({ items: [record, pdf], onDisk: new Set(['/storage/REC-PDF/Lovelace - 2025 - Old.pdf']) });
  const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
  assert.deepEqual(out.actions[0].fileRenames, []);
  assert.equal(out.actions[0].fileRenameSkips[0].reason, FILE_RENAME_SKIP.NAME_TAKEN);
});

test('with Zotero\'s rename-on-change preference off, nothing is listed and the plan is returned as it was', async () => {
  const { record, pdf } = namedRecord();
  const plan = planOf([titleFix('REC', 'Old')]);
  assert.equal(await annotateFileRenames(plan, fakeHost({ items: [record, pdf], renamesOnMetadataChange: false })), plan);
});

test('a merge whose trashed record holds files is held back, found through Zotero when the lookup lacks it', async () => {
  const { record: kept, pdf } = namedRecord('KEPT', 'Paper');
  delete kept.fields.date;
  pdf.attachmentFilename = 'Lovelace - Paper.pdf';
  const gonePdf = fakeAttachment('GONE-PDF', 'other.pdf');
  const gone = fakeRecord('GONE', { creator: 'Lovelace', date: '2026', title: 'Paper' }, gonePdf);
  const mergePlan = { survivor: ref('KEPT'), mergeFrom: [ref('GONE')], updates: { date: '2026' } };
  const merge = { id: 'merge', category: 'duplicates', risk: 'review', label: 'merge', itemRefs: [ref('KEPT'), ref('GONE')],
    changes: [{ kind: 'mergeDuplicateItems', survivor: mergePlan.survivor, mergeFrom: mergePlan.mergeFrom, plan: mergePlan }] };
  const host = fakeHost({ items: [kept, pdf, gone, gonePdf] });
  const lookup = host.getItemByRef;
  host.getItemByRef = (r) => (r.key === 'GONE' ? null : lookup(r));
  const out = await annotateFileRenames(planOf([merge]), host);
  assert.equal(out.actions[0].fileRenameSkips[0].reason, FILE_RENAME_SKIP.MOVES_ATTACHMENTS);
  assert.equal(out.actions[0].fileRenameSkips[0].to, 'Lovelace - 2026 - Paper.pdf');
});

test('CONTROL: the same merge from a record without files lists the rename', async () => {
  const { record: kept, pdf } = namedRecord('KEPT', 'Paper');
  delete kept.fields.date;
  pdf.attachmentFilename = 'Lovelace - Paper.pdf';
  const gone = fakeRecord('GONE', { creator: 'Lovelace', date: '2026', title: 'Paper' });
  const mergePlan = { survivor: ref('KEPT'), mergeFrom: [ref('GONE')], updates: { date: '2026' } };
  const merge = { id: 'merge', category: 'duplicates', risk: 'review', label: 'merge', itemRefs: [ref('KEPT'), ref('GONE')],
    changes: [{ kind: 'mergeDuplicateItems', survivor: mergePlan.survivor, mergeFrom: mergePlan.mergeFrom, plan: mergePlan }] };
  const out = await annotateFileRenames(planOf([merge]), fakeHost({ items: [kept, pdf, gone] }));
  assert.deepEqual(out.actions[0].fileRenames.map((r) => r.to), ['Lovelace - 2026 - Paper.pdf']);
});

test('a record whose name cannot be worked out gets no rename, the error is logged, and the others are still read', async () => {
  const broken = namedRecord('BAD');
  broken.record.clone = () => { throw new Error('clone failed'); };
  const fine = namedRecord('OK');
  const host = fakeHost({ items: [broken.record, broken.pdf, fine.record, fine.pdf] });
  const out = await annotateFileRenames(planOf([titleFix('BAD', 'Old'), titleFix('OK', 'Old')]), host);
  assert.equal(out.actions[0].fileRenames, undefined);
  assert.equal(out.actions[1].fileRenames.length, 1);
  assert.equal(host.logged.length, 1);
  assert.match(`${host.logged[0].message}`, /clone failed/);
});

async function appliedAndListed() {
  const { record, pdf } = namedRecord();
  const host = fakeHost({ items: [record, pdf] });
  const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
  record.fields.title = 'Old';
  return { record, pdf, host, rename: out.actions[0].fileRenames[0] };
}

test('after the change commits, a listed rename is made with Zotero\'s own rename and read back', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  assert.deepEqual(await renameListedFile(rename, host), { ...rename, renamed: true });
  assert.deepEqual(host.renamed, ['REC-PDF']);
  assert.equal(pdf.attachmentFilename, 'Lovelace - 2025 - Old.pdf');
});

test('a listed rename whose file changed since the preview is not made, and says why', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  pdf.attachmentFilename = 'renamed by hand.pdf';
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /renamed by hand\.pdf/);
  assert.deepEqual(host.renamed, []);
});

test('a rename Zotero did not carry out to the listed name is reported as not renamed', async () => {
  const { host, rename } = await appliedAndListed();
  host.renameFileFromParent = async () => {};
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /Zotero left it named "Lovelace - 2025 - Old - ProQuest\.pdf"/);
});

test('a rename that throws is reported as not renamed, never thrown on', async () => {
  const { host, rename } = await appliedAndListed();
  host.renameFileFromParent = async () => { throw new Error('disk full'); };
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /disk full/);
});
