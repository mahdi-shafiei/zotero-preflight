const test = require('node:test');
const assert = require('node:assert/strict');

const { annotateFileRenames, renameListedFile } = require('../plugin/modules/file-rename-runtime');
const { FILE_RENAME_SKIP } = require('../plugin/core/file-renames');
const { writeSurvivorFields } = require('../plugin/modules/duplicates-runtime');

// The host half of previewed renames: reading what Zotero would rename after a change, and making
// a listed rename after the change commits. Zotero here is a fake that does what Zotero 10.0.10
// does where it matters: a file name is built from creator, year and title
// (DEFAULT_ATTACHMENT_RENAME_TEMPLATE, renameFiles.mjs:31), an unsaved clone carries the record's
// fields (item.js clone), and an attachment's renameAttachmentFile renames its file as
// item.js:3225-3279 and Zotero.File.rename (file.js:599-664) do: false without a file, -1 when
// the name is taken and neither overwrite nor unique was asked for, " 2" added under unique, and
// a case-only change always allowed.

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

const folderOf = (key) => `/storage/${key}`;

function fakeAttachment(key, filename, { title = 'PDF', onDisk = true } = {}) {
  return {
    key,
    libraryID: 1,
    attachmentFilename: filename,
    present: onDisk,
    fields: { title },
    isAttachment: () => true,
    isEditable: () => true,
    getField(field) { return this.fields[field] ?? ''; },
    async loadDataType() {},
    async getFilePathAsync() { return this.present ? `${folderOf(key)}/${this.attachmentFilename}` : false; }
  };
}

const splitName = (name) => /^(.*?)(\.[^.]+)?$/.exec(name).slice(1);
const fileNameOf = (path) => path.replace(/^.*\//, '');
const parentOf = (path) => path.replace(/\/[^/]+$/, '');

// The files on disk: the attachments' own, while present, and the other names a test puts there.
function fakeDisk(attachments, others, caseInsensitive) {
  const fold = (path) => (caseInsensitive ? path.toLowerCase() : path);
  const paths = () => [...others, ...attachments.filter((a) => a.present).map((a) => `${folderOf(a.key)}/${a.attachmentFilename}`)];
  return {
    exists: (path) => paths().some((onDisk) => fold(onDisk) === fold(path)),
    namesIn: (folder) => paths().filter((onDisk) => parentOf(onDisk) === folder).map(fileNameOf)
  };
}

// renameAttachmentFile, setAutoAttachmentTitle and saveTx on one attachment, recording what they
// write.
function installFileWrites(attachment, disk, writes) {
  attachment.isStoredFileAttachment = () => true;
  attachment.renameAttachmentFile = async function renameAttachmentFile(newName, { overwrite = false, unique = false } = {}) {
    const path = await this.getFilePathAsync();
    if (!path) return false;
    if (this.attachmentFilename === newName) return true;
    const caseOnly = this.attachmentFilename.toLowerCase() === newName.toLowerCase();
    const [base, extension = ''] = splitName(newName);
    let name = newName;
    for (let n = 2; !(overwrite || caseOnly) && disk.exists(`${parentOf(path)}/${name}`); n += 1) {
      if (!unique) return -1;
      name = `${base} ${n}${extension}`;
    }
    writes.renamed.push(name);
    this.attachmentFilename = name;
    return true;
  };
  attachment.setAutoAttachmentTitle = function setAutoAttachmentTitle() { this.fields.title = 'PDF'; writes.retitled.push(this.key); };
  attachment.saveTx = async function saveTx() { writes.saved.push(this.key); };
}

function fakeHost({ items, onDisk = new Set(), renamesOnMetadataChange = true, caseInsensitive = false } = {}) {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const attachments = items.filter((item) => item.isAttachment());
  const disk = fakeDisk(attachments, onDisk, caseInsensitive);
  const logged = [];
  const writes = { renamed: [], retitled: [], saved: [] };
  for (const attachment of attachments) installFileWrites(attachment, disk, writes);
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
    writes,
    files: onDisk,
    get renamed() { return writes.renamed; },
    Zotero,
    getItemByRef: (r) => byKey.get(r.key) || null,
    renamesOnMetadataChange,
    previewRuntime: { resolveField: (_item, field) => field, resolveItemTypeID: () => 2, writeSurvivorFields },
    pathExists: async (path) => disk.exists(path),
    siblingPath: (path, name) => `${parentOf(path)}/${name}`,
    siblingNames: async (path) => disk.namesIn(parentOf(path))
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

async function appliedAndListed({ title } = {}) {
  const { record, pdf } = namedRecord();
  if (title !== undefined) pdf.fields.title = title;
  const host = fakeHost({ items: [record, pdf] });
  const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
  record.fields.title = 'Old';
  return { record, pdf, host, rename: out.actions[0].fileRenames[0] };
}

// The recheck reads the disk once, through pathExists; what happens after it is what the rename
// meets.
function afterTheRecheck(host, then) {
  const exists = host.pathExists;
  host.pathExists = async (path) => {
    const answer = await exists(path);
    then();
    return answer;
  };
}

test('after the change commits, a listed rename is made by Zotero\'s rename and read back', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  assert.deepEqual(await renameListedFile(rename, host), { ...rename, renamed: true });
  assert.deepEqual(host.renamed, ['Lovelace - 2025 - Old.pdf']);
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

test('a file of the listed name that appears after the recheck: no other name is used, and it is reported as taken', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  afterTheRecheck(host, () => host.files.add('/storage/REC-PDF/Lovelace - 2025 - Old.pdf'));
  const outcome = await renameListedFile(rename, host);
  assert.deepEqual(host.renamed, [], 'no "Lovelace - 2025 - Old 2.pdf" was made');
  assert.equal(pdf.attachmentFilename, 'Lovelace - 2025 - Old - ProQuest.pdf');
  assert.deepEqual([outcome.renamed, outcome.reason], [false, FILE_RENAME_SKIP.NAME_TAKEN]);
});

test('a file that goes missing after the recheck: its stored name is not changed, and it is reported as missing', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  afterTheRecheck(host, () => { pdf.present = false; });
  const outcome = await renameListedFile(rename, host);
  assert.equal(pdf.attachmentFilename, 'Lovelace - 2025 - Old - ProQuest.pdf', 'the record still names the file it had');
  assert.deepEqual(host.writes.saved, []);
  assert.deepEqual([outcome.renamed, outcome.reason], [false, FILE_RENAME_SKIP.FILE_MISSING]);
});

test('a rename Zotero reports as failed is not renamed, and says so', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  pdf.renameAttachmentFile = async () => -2;
  const outcome = await renameListedFile(rename, host);
  assert.deepEqual([outcome.renamed, outcome.reason], [false, 'Zotero could not rename the file']);
});

test('a rename Zotero made under another name says which, not that the file was left as it was', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  pdf.renameAttachmentFile = async function renameAttachmentFile() { this.attachmentFilename = 'Lovelace - 2025 - Old_.pdf'; return true; };
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.equal(outcome.reason, 'Zotero renamed it to "Lovelace - 2025 - Old_.pdf" instead');
});

test('a rename that throws is reported as not renamed, never thrown on', async () => {
  const { pdf, host, rename } = await appliedAndListed();
  pdf.renameAttachmentFile = async () => { throw new Error('disk full'); };
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /disk full/);
});

test('a file titled with its old name gets Zotero\'s automatic title, as Zotero\'s own rename gives it', async () => {
  const { pdf, host, rename } = await appliedAndListed({ title: 'lovelace - 2025 - old - proquest' });
  assert.equal(rename.retitles, true);
  assert.equal((await renameListedFile(rename, host)).renamed, true);
  assert.deepEqual([host.writes.retitled, host.writes.saved, pdf.fields.title], [['REC-PDF'], ['REC-PDF'], 'PDF']);
});

test('CONTROL: a file with a title of its own keeps it, and nothing more is saved', async () => {
  const { pdf, host, rename } = await appliedAndListed({ title: 'Full Text' });
  assert.equal((await renameListedFile(rename, host)).renamed, true);
  assert.deepEqual([host.writes.retitled, host.writes.saved, pdf.fields.title], [[], [], 'Full Text']);
});

// Whether the rename also gives the file Zotero's automatic title is decided at the preview and
// shown on the row. A title changed since (a sync, an edit in Zotero) can change that decision, and
// then the rename is not made, as for any other change since the preview: the apply never makes a
// write the row did not show, nor skips one it did.
test('a file retitled to its old name since the preview is not renamed, rather than given a title the row did not show', async () => {
  const { pdf, host, rename } = await appliedAndListed({ title: 'Full Text' });
  assert.equal(rename.retitles, false);
  pdf.fields.title = 'Lovelace - 2025 - Old - ProQuest';
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /title/);
  assert.deepEqual([host.renamed, host.writes.retitled, host.writes.saved, pdf.fields.title], [[], [], [], 'Lovelace - 2025 - Old - ProQuest']);
});

test('a file given a title of its own since the preview is not renamed, rather than renamed without the title the row showed', async () => {
  const { pdf, host, rename } = await appliedAndListed({ title: 'lovelace - 2025 - old - proquest' });
  assert.equal(rename.retitles, true);
  pdf.fields.title = 'My annotated copy';
  const outcome = await renameListedFile(rename, host);
  assert.equal(outcome.renamed, false);
  assert.match(outcome.reason, /title/);
  assert.deepEqual([host.renamed, host.writes.retitled, pdf.fields.title], [[], [], 'My annotated copy']);
});

// A rename that changes only letter case: on a case-insensitive file system (Windows, macOS) the
// new name finds the file itself, which Zotero renames anyway (file.js:615-617); on a
// case-sensitive one a different file can bear exactly the new name, and Zotero would overwrite it.
// As git's mv decides (builtin/mv.c:428-429): only a different entry is a taken name.
function caseOnlyRecord() {
  const { record, pdf } = namedRecord('REC', 'old');
  return { record, pdf, plan: planOf([titleFix('REC', 'Old')]) };
}

test('a case-only rename on a case-insensitive file system is listed, and made', async () => {
  const { record, pdf, plan } = caseOnlyRecord();
  const host = fakeHost({ items: [record, pdf], caseInsensitive: true });
  const out = await annotateFileRenames(plan, host);
  assert.deepEqual(out.actions[0].fileRenames.map((r) => [r.from, r.to]), [['Lovelace - 2025 - old.pdf', 'Lovelace - 2025 - Old.pdf']]);
  record.fields.title = 'Old';
  assert.equal((await renameListedFile(out.actions[0].fileRenames[0], host)).renamed, true);
  assert.equal(pdf.attachmentFilename, 'Lovelace - 2025 - Old.pdf');
});

test('CONTROL: a case-only rename onto a different file spelled exactly so is held back', async () => {
  const { record, pdf, plan } = caseOnlyRecord();
  const host = fakeHost({ items: [record, pdf], onDisk: new Set(['/storage/REC-PDF/Lovelace - 2025 - Old.pdf']) });
  const out = await annotateFileRenames(plan, host);
  assert.deepEqual(out.actions[0].fileRenames, []);
  assert.equal(out.actions[0].fileRenameSkips[0].reason, FILE_RENAME_SKIP.NAME_TAKEN);
});

test('a folder that cannot be listed at the apply: the case-only rename is not made, and says why', async () => {
  const { record, pdf, plan } = caseOnlyRecord();
  const host = fakeHost({ items: [record, pdf] });
  const out = await annotateFileRenames(plan, host);
  const [listed] = out.actions[0].fileRenames;
  assert.equal(listed.to, 'Lovelace - 2025 - Old.pdf', 'listed while the folder could be read');
  record.fields.title = 'Old';
  host.siblingNames = async () => { throw new Error('folder not readable'); };
  const outcome = await renameListedFile(listed, host);
  assert.deepEqual([outcome.renamed, host.renamed], [false, []]);
  assert.match(outcome.reason, /folder not readable/);
});

// Three facts the preview reads from Zotero, each of which decides a rename on its own.
test('a file Zotero does not rename automatically (its file type, or a linked file) gets no rename listed', async () => {
  const { record, pdf } = namedRecord();
  const host = fakeHost({ items: [record, pdf] });
  host.Zotero.Attachments.shouldAutoRenameAttachment = (attachment) => attachment !== pdf;
  const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
  assert.equal(out.actions[0].fileRenames, undefined);
  assert.equal(out.actions[0].fileRenameSkips, undefined);
});

test('a file that cannot be edited, in its library or by its own permissions, is held back', async () => {
  for (const lockDown of [
    (host) => { host.Zotero.Libraries.get = () => ({ filesEditable: false }); },
    (_host, pdf) => { pdf.isEditable = () => false; }
  ]) {
    const { record, pdf } = namedRecord();
    const host = fakeHost({ items: [record, pdf] });
    lockDown(host, pdf);
    const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
    assert.deepEqual(out.actions[0].fileRenames, []);
    assert.equal(out.actions[0].fileRenameSkips[0].reason, FILE_RENAME_SKIP.NOT_EDITABLE);
  }
});

test('the new name takes the extension Zotero corrects the file to, not the one it has', async () => {
  const { record, pdf } = namedRecord();
  pdf.attachmentFilename = 'Lovelace - 2025 - Old - ProQuest.bin';
  const host = fakeHost({ items: [record, pdf] });
  host.Zotero.Attachments.getCorrectFileExtension = () => 'pdf';
  const out = await annotateFileRenames(planOf([titleFix('REC', 'Old')]), host);
  assert.deepEqual(out.actions[0].fileRenames.map((r) => [r.from, r.to]), [['Lovelace - 2025 - Old - ProQuest.bin', 'Lovelace - 2025 - Old.pdf']]);
});
