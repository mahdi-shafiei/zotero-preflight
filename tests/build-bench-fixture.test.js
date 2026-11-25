const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planAttachment, buildLibraryCopyFixture } = require('../scripts/build-bench-fixture');

// A real library's fixture keeps what a scan reads and nothing it does not: each attachment's text
// cache, the file itself where the text getter reads it (a PDF Zotero would re-extract, a plain-text
// file), and a zero-byte placeholder for every other file, so Zotero's existence check answers as
// it does for the owner.

const row = (over = {}) => ({
  key: 'ABCD1234', linkMode: 1, contentType: 'application/pdf', path: 'storage:Paper.pdf',
  synced: 1, indexedPages: 12, totalPages: 12, indexedChars: null, totalChars: null, ...over
});

test('a fully indexed PDF keeps its cache and gets a placeholder', () => {
  const plan = planAttachment(row(), ['Paper.pdf', '.zotero-ft-cache']);
  assert.deepEqual(plan.copies, ['.zotero-ft-cache']);
  assert.deepEqual(plan.file, { from: 'Paper.pdf', to: 'Paper.pdf', real: false });
  assert.equal(plan.outcome, 'present');
});

test('a PDF Zotero would re-extract keeps the real file: partial, or marked missing', () => {
  for (const over of [{ indexedPages: 100, totalPages: 400 }, { synced: 4 }]) {
    const plan = planAttachment(row(over), ['Paper.pdf', '.zotero-ft-cache']);
    assert.equal(plan.file.real, true, JSON.stringify(over));
  }
});

test('a plain-text file keeps the real file, because the getter reads the file itself', () => {
  const plan = planAttachment(row({ contentType: 'text/plain', path: 'storage:notes.txt' }), ['notes.txt']);
  assert.equal(plan.file.real, true);
});

test('a name that matches only ignoring case is present, under the database name', () => {
  const plan = planAttachment(row(), ['paper.PDF', '.zotero-ft-cache']);
  assert.deepEqual(plan.file, { from: 'paper.PDF', to: 'Paper.pdf', real: false });
  assert.equal(plan.outcome, 'case-only');
});

test('an absent file or folder is recorded, and the cache still travels when it is there', () => {
  const noFile = planAttachment(row(), ['.zotero-ft-cache']);
  assert.equal(noFile.file, null);
  assert.equal(noFile.outcome, 'file-missing');
  assert.deepEqual(noFile.copies, ['.zotero-ft-cache']);
  const noFolder = planAttachment(row(), null);
  assert.equal(noFolder.outcome, 'folder-missing');
  assert.deepEqual(noFolder.copies, []);
});

test('an unprocessed synced-content file travels with the cache', () => {
  const plan = planAttachment(row({ synced: 2 }), ['Paper.pdf', '.zotero-ft-unprocessed']);
  assert.deepEqual(plan.copies, ['.zotero-ft-unprocessed']);
});

test('an attachment with no stored path copies only what its folder holds of text', () => {
  const plan = planAttachment(row({ path: null, contentType: null }), ['.zotero-ft-cache']);
  assert.equal(plan.file, null);
  assert.equal(plan.outcome, 'no-path');
  assert.deepEqual(plan.copies, ['.zotero-ft-cache']);
});

// --- end to end, over a database made here ----------------------------------------------------

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-fixture-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSource(t) {
  const { DatabaseSync } = require('node:sqlite');
  const root = tempDir(t);
  const copy = path.join(root, 'copy');
  const storage = path.join(root, 'storage');
  fs.mkdirSync(copy);
  const db = new DatabaseSync(path.join(copy, 'zotero.sqlite'));
  db.exec(`CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);
    CREATE TABLE fulltextItems (itemID INTEGER PRIMARY KEY, indexedPages INT, totalPages INT, indexedChars INT, totalChars INT, version INT, synced INT);`);
  const add = (id, key, linkMode, contentType, storedPath, ft) => {
    db.prepare('INSERT INTO items VALUES (?, ?)').run(id, key);
    db.prepare('INSERT INTO itemAttachments VALUES (?, NULL, ?, ?, ?)').run(id, linkMode, contentType, storedPath);
    if (ft) db.prepare('INSERT INTO fulltextItems VALUES (?, ?, ?, ?, ?, 0, ?)').run(id, ...ft);
  };
  add(1, 'FULL0001', 1, 'application/pdf', 'storage:a.pdf', [5, 5, null, null, 1]);
  add(2, 'PART0002', 1, 'application/pdf', 'storage:b.pdf', [100, 300, null, null, 1]);
  add(3, 'CASE0003', 0, 'application/pdf', 'storage:C.pdf', [3, 3, null, null, 0]);
  add(4, 'GONE0004', 1, 'application/pdf', 'storage:d.pdf', [2, 2, null, null, 1]);
  add(5, 'LINK0005', 3, 'application/pdf', null, null);
  add(6, 'HTML0006', 1, 'text/html', 'storage:e.html', [null, null, 40, 40, 1]);
  db.close();
  fs.writeFileSync(path.join(copy, 'fulltext.sqlite'), 'content index');
  const put = (key, name, text) => {
    fs.mkdirSync(path.join(storage, key), { recursive: true });
    fs.writeFileSync(path.join(storage, key, name), text);
  };
  put('FULL0001', 'a.pdf', 'pdf bytes 1');
  put('FULL0001', '.zotero-ft-cache', 'text one');
  put('PART0002', 'b.pdf', 'pdf bytes 2, the real file');
  put('PART0002', '.zotero-ft-cache', 'first hundred pages');
  put('CASE0003', 'c.pdf', 'pdf bytes 3');
  put('CASE0003', '.zotero-ft-cache', 'text three');
  put('GONE0004', '.zotero-ft-cache', 'text four, file gone');
  put('HTML0006', 'e.html', '<html>');
  put('HTML0006', '.zotero-ft-cache', 'snapshot text');
  // A folder of an item the copy does not have: never copied.
  put('ORPHAN99', 'x.pdf', 'not in this library');
  return { copy, storage, out: path.join(tempDir(t), 'fixture') };
}

test('a library-copy fixture holds the databases, every cache, real files only where read, and a manifest', async (t) => {
  const { copy, storage, out } = makeSource(t);
  const manifest = await buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out });
  const read = (...p) => fs.readFileSync(path.join(out, ...p), 'utf8');
  assert.equal(read('fulltext.sqlite'), 'content index');
  assert.ok(fs.statSync(path.join(out, 'zotero.sqlite')).size > 0);
  assert.equal(read('storage', 'FULL0001', '.zotero-ft-cache'), 'text one');
  assert.equal(fs.statSync(path.join(out, 'storage', 'FULL0001', 'a.pdf')).size, 0, 'indexed: a placeholder');
  assert.equal(read('storage', 'PART0002', 'b.pdf'), 'pdf bytes 2, the real file', 'partial: the real file');
  assert.equal(fs.statSync(path.join(out, 'storage', 'CASE0003', 'C.pdf')).size, 0, 'case-only: under the database name');
  assert.equal(fs.existsSync(path.join(out, 'storage', 'GONE0004', 'd.pdf')), false, 'missing stays missing');
  assert.equal(read('storage', 'GONE0004', '.zotero-ft-cache'), 'text four, file gone');
  assert.equal(read('storage', 'HTML0006', '.zotero-ft-cache'), 'snapshot text');
  assert.equal(fs.existsSync(path.join(out, 'storage', 'ORPHAN99')), false);
  assert.equal(fs.existsSync(path.join(out, 'storage', 'LINK0005')), false);

  assert.deepEqual(manifest.outcomes, { present: 3, 'case-only': 1, 'file-missing': 1 });
  assert.equal(manifest.realFiles, 1);
  assert.equal(manifest.placeholders, 3);
  assert.equal(manifest.caches, 5);
  assert.equal(manifest.verified, true);
  assert.deepEqual(JSON.parse(read('fixture.json')).kind, 'library-copy');
});

test('the build refuses an output that is not new or empty, and a database left open', async (t) => {
  const { copy, storage, out } = makeSource(t);
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'left-over'), '');
  await assert.rejects(buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out }), /new or empty/);
  const fresh = path.join(path.dirname(out), 'fresh');
  fs.writeFileSync(path.join(copy, 'zotero.sqlite-wal'), 'unfinished');
  await assert.rejects(buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: fresh }), /zotero\.sqlite-wal/);
});

test('the build refuses when the copy would not fit, before copying anything', async (t) => {
  const { copy, storage, out } = makeSource(t);
  await assert.rejects(
    buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out, headroomBytes: 1e18 }),
    /Not enough room/
  );
  assert.equal(fs.existsSync(path.join(out, 'storage')), false);
});

test('CONTROL: room for the databases is not room for the files; the second check refuses', async (t) => {
  const { copy, storage, out } = makeSource(t);
  const databases = ['zotero.sqlite', 'fulltext.sqlite'].reduce((sum, name) => sum + fs.statSync(path.join(copy, name)).size, 0);
  // Enough for the databases, and fewer bytes than the cache and file copies need after them.
  let reading = 0;
  const freeBytes = () => (reading++ === 0 ? databases : 10);
  await assert.rejects(
    buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out, headroomBytes: 0, freeBytes }),
    /Not enough room/
  );
  assert.equal(reading, 2, 'both checks ran');
  assert.equal(fs.existsSync(out), false, 'nothing at the final path, not even the databases');
  const siblings = fs.readdirSync(path.dirname(out)).filter((name) => name.startsWith(path.basename(out)));
  assert.deepEqual(siblings, [], 'and no partial build beside it');
});

test('a build that fails part-way leaves nothing at the final path', async (t) => {
  const { copy, storage, out } = makeSource(t);
  // A source file the build can stat but not read: the copy fails mid-way, after the databases and
  // some files are already written. (Mode 000 stops a non-root reader; the temp directory's own
  // cleanup still removes it.)
  fs.chmodSync(path.join(storage, 'PART0002', 'b.pdf'), 0o000);
  await assert.rejects(buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out }));
  assert.equal(fs.existsSync(out), false);
  const siblings = fs.readdirSync(path.dirname(out)).filter((name) => name.startsWith(path.basename(out)));
  assert.deepEqual(siblings, []);
});

test('CONTROL: a finished build is at the final path, with fixture.json, and nothing beside it', async (t) => {
  const { copy, storage, out } = makeSource(t);
  await buildLibraryCopyFixture({ copyDir: copy, storageDir: storage, outDir: out });
  assert.ok(fs.existsSync(path.join(out, 'fixture.json')));
  const siblings = fs.readdirSync(path.dirname(out)).filter((name) => name.startsWith(path.basename(out)));
  assert.deepEqual(siblings, [path.basename(out)]);
});
