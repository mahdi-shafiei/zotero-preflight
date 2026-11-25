#!/usr/bin/env node
// Builds a benchmark fixture from a copy of a real Zotero library: a data directory that
// scripts/benchmark-zotero.sh measures with BENCH_SOURCE_DIR.
//
//   node scripts/build-bench-fixture.js --copy <dir> --storage <dir> --out <dir>
//
//   --copy     a directory holding a closed zotero.sqlite, and the fulltext.sqlite beside it
//   --storage  the storage/ folder of the library that copy was taken from; only read
//   --out      a new or empty directory, on a filesystem with room for the fixture
//
// A scan reads, per attachment, its `.zotero-ft-cache` and whether its file exists; it reads the
// file itself only where Zotero 10.0.6's text getter does (item.js:4158-4214): a PDF that is not
// fully indexed, which it re-extracts, and a text/plain file. So the fixture carries every cache, the
// real file in those cases, and a ZERO-BYTE placeholder for every other file that exists, named as
// the database names it. Copying every file was never possible: the library this was written for
// holds 2.2 TB.
//
// Existence follows the source filesystem's answer, case-insensitively: Zotero's check is a plain
// exists() (item.js:3052-3055), so on the owner's exFAT drive a name differing only in case is
// present, and it is kept present here (3.0% of a 2,000-attachment random sample, 2026-11-24).
//
// Building is heavy I/O, not a measurement, so it takes no machine lock.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { hostIndexState } = require('../plugin/modules/bench-driver');

const CACHE_FILES = Object.freeze(['.zotero-ft-cache', '.zotero-ft-unprocessed']);
const LINK_MODE_LINKED_URL = 3;
// Room to leave beyond the fixture itself. A decision, not a measurement: 1 GiB.
const DEFAULT_HEADROOM_BYTES = 2 ** 30;

/**
 * What one attachment's fixture folder needs, from the database row and the names its source
 * folder holds.
 *
 * @param {object} row key, linkMode, contentType, path and its fulltextItems columns
 * @param {string[]|null} names the source folder's entries, or null when there is no folder
 * @returns {{copies: string[], file: object|null, outcome: string}} the caches to copy, the file to
 *   copy or stand in for (`real` false means a zero-byte placeholder), and what was found
 */
function planAttachment(row, names) {
  if (names === null) return { copies: [], file: null, outcome: 'folder-missing' };
  const copies = CACHE_FILES.filter((name) => names.includes(name));
  const stored = typeof row.path === 'string' && row.path.startsWith('storage:') ? row.path.slice('storage:'.length) : null;
  if (!stored) return { copies, file: null, outcome: 'no-path' };
  let found = names.includes(stored) ? stored : null;
  let outcome = 'present';
  if (!found) {
    const lower = stored.toLowerCase();
    const matches = names.filter((name) => name.toLowerCase() === lower);
    if (matches.length === 1) {
      found = matches[0];
      outcome = 'case-only';
    }
  }
  if (!found) return { copies, file: null, outcome: 'file-missing' };
  const isPdf = row.contentType === 'application/pdf';
  const real = (isPdf && hostIndexState(row, true) !== 'full') || row.contentType === 'text/plain';
  return { copies, file: { from: found, to: stored, real }, outcome };
}

function requireClosedDatabase(db) {
  for (const pending of [`${db}-wal`, `${db}-journal`]) {
    if (fs.existsSync(pending) && fs.statSync(pending).size > 0) {
      throw new Error(`${db} has an unfinished ${path.basename(pending)}; close the Zotero that owns it first: ${pending}`);
    }
  }
}

function freeBytesBeside(target) {
  let dir = path.resolve(target);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

function requireRoom(outDir, neededBytes, headroomBytes, freeBytes = freeBytesBeside) {
  const free = freeBytes(outDir);
  if (free < neededBytes + headroomBytes) {
    throw new Error(`Not enough room beside ${outDir}: the fixture needs ${neededBytes} bytes plus ${headroomBytes} of headroom, and ${free} are free`);
  }
}

async function copyVerified(from, to) {
  await fsp.copyFile(from, to);
  const [a, b] = await Promise.all([fsp.stat(from), fsp.stat(to)]);
  if (a.size !== b.size) throw new Error(`The copy differs in size from its source: ${from}`);
}

// Every imported or linked-file attachment, trashed ones included: a fixture is the library's files,
// and which of them a scan reaches is the scan's business. Linked URLs have no file.
function readAttachmentRows(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT i.key, a.linkMode, a.contentType, a.path,
        f.synced, f.indexedPages, f.totalPages, f.indexedChars, f.totalChars
      FROM itemAttachments a JOIN items i USING (itemID) LEFT JOIN fulltextItems f USING (itemID)
      WHERE a.linkMode != ?`).all(LINK_MODE_LINKED_URL);
  } finally {
    db.close();
  }
}

// The source is a slow external drive in the case this was written for, where one readdir is a
// round trip: listing folders a few at a time is what makes 140,000 of them a build, not a day.
async function listFolders(storageDir, keys, concurrency) {
  const out = new Map();
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next];
      next += 1;
      try {
        out.set(key, await fsp.readdir(path.join(storageDir, key)));
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        out.set(key, null);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}

/**
 * Build the fixture: into a sibling directory, renamed onto `outDir` only once everything is copied,
 * verified and fixture.json is written. A rename within one filesystem is atomic, so `outDir` is
 * either absent or a finished fixture -- never a half-copied library a later run would measure
 * without knowing. A build that fails removes its sibling.
 *
 * @param {object} options copyDir, storageDir, outDir, headroomBytes, concurrency, log, and
 *   freeBytes (the free-space reading, replaceable so a test can fill the disk)
 * @returns {Promise<object>} the manifest, also written to `outDir/fixture.json`
 */
async function buildLibraryCopyFixture({ copyDir, storageDir, outDir, headroomBytes = DEFAULT_HEADROOM_BYTES, concurrency = 16, log = () => {}, freeBytes = freeBytesBeside }) {
  const mainDb = path.join(copyDir, 'zotero.sqlite');
  const indexDb = path.join(copyDir, 'fulltext.sqlite');
  if (!fs.existsSync(mainDb)) throw new Error(`No zotero.sqlite in ${copyDir}`);
  if (fs.existsSync(outDir) && (!fs.statSync(outDir).isDirectory() || fs.readdirSync(outDir).length)) {
    throw new Error(`--out must be a new or empty directory: ${outDir}`);
  }
  requireClosedDatabase(mainDb);
  const databases = [mainDb];
  if (fs.existsSync(indexDb)) {
    requireClosedDatabase(indexDb);
    databases.push(indexDb);
  }
  requireRoom(outDir, databases.reduce((sum, db) => sum + fs.statSync(db).size, 0), headroomBytes, freeBytes);
  const building = `${path.resolve(outDir)}.partial-${process.pid}`;
  if (fs.existsSync(building)) throw new Error(`A build directory is already there: ${building}`);
  fs.mkdirSync(building, { recursive: true });
  try {
    const manifest = await buildInto(building, { copyDir, storageDir, outDir, databases, headroomBytes, concurrency, log, freeBytes });
    // An empty `outDir` is replaced by the rename; an absent one is created by it.
    if (fs.existsSync(outDir)) fs.rmdirSync(outDir);
    fs.renameSync(building, outDir);
    return manifest;
  } catch (error) {
    fs.rmSync(building, { recursive: true, force: true });
    throw error;
  }
}

async function buildInto(building, { copyDir, storageDir, outDir, databases, headroomBytes, concurrency, log, freeBytes }) {
  for (const db of databases) await copyVerified(db, path.join(building, path.basename(db)));
  log('databases copied');

  // Read from the copy, which is ours: opening the source would create a -shm beside it.
  const rows = readAttachmentRows(path.join(building, 'zotero.sqlite'));
  log(`${rows.length} attachments; listing their folders`);
  const folders = await listFolders(storageDir, [...new Set(rows.map((row) => row.key))], concurrency);
  const plans = rows.map((row) => ({ row, plan: planAttachment(row, folders.get(row.key)) }));

  const transfers = [];
  for (const { row, plan } of plans) {
    for (const name of plan.copies) transfers.push({ key: row.key, from: name, to: name, real: true });
    if (plan.file) transfers.push({ key: row.key, ...plan.file });
  }
  let needed = 0;
  for (const transfer of transfers) {
    if (transfer.real) {
      transfer.bytes = (await fsp.stat(path.join(storageDir, transfer.key, transfer.from))).size;
      needed += transfer.bytes;
    }
  }
  // Measured beside the copied databases, which now occupy their share of the disk.
  requireRoom(outDir, needed, headroomBytes, freeBytes);
  log(`${transfers.length} files to write, ${needed} bytes`);

  let verified = true;
  for (const transfer of transfers) {
    const dir = path.join(building, 'storage', transfer.key);
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, transfer.to);
    if (transfer.real) {
      await fsp.copyFile(path.join(storageDir, transfer.key, transfer.from), target);
      if ((await fsp.stat(target)).size !== transfer.bytes) verified = false;
    } else {
      await fsp.writeFile(target, '');
    }
  }

  const outcomes = {};
  for (const { plan } of plans) outcomes[plan.outcome] = (outcomes[plan.outcome] || 0) + 1;
  const manifest = {
    kind: 'library-copy',
    builtAt: new Date().toISOString(),
    copyDir,
    storageDir,
    attachments: rows.length,
    outcomes,
    caches: transfers.filter((t) => CACHE_FILES.includes(t.to)).length,
    realFiles: transfers.filter((t) => t.real && !CACHE_FILES.includes(t.to)).length,
    placeholders: transfers.filter((t) => !t.real).length,
    bytesCopied: needed,
    verified
  };
  if (!verified) throw new Error('A copied file differs in size from its source; the build was discarded');
  // Last, and only for a verified build: fixture.json is what says a fixture is finished.
  fs.writeFileSync(path.join(building, 'fixture.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = { '--copy': 'copyDir', '--storage': 'storageDir', '--out': 'outDir' }[argv[i]];
    if (!name || !argv[i + 1]) throw new Error('Usage: node scripts/build-bench-fixture.js --copy <dir> --storage <dir> --out <dir>');
    out[name] = argv[i + 1];
  }
  for (const name of ['copyDir', 'storageDir', 'outDir']) {
    if (!out[name]) throw new Error('Usage: node scripts/build-bench-fixture.js --copy <dir> --storage <dir> --out <dir>');
  }
  return out;
}

if (require.main === module) {
  const started = Date.now();
  buildLibraryCopyFixture({ ...parseArgs(process.argv.slice(2)), log: (line) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${line}`) })
    .then((manifest) => console.log(JSON.stringify(manifest, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

module.exports = { planAttachment, buildLibraryCopyFixture };
