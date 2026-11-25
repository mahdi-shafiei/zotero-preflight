#!/usr/bin/env node
// Builds a benchmark fixture: a data directory that scripts/benchmark-zotero.sh measures with
// BENCH_SOURCE_DIR. Both kinds are published here, so both are finished the same way: built in a
// sibling directory, fixture.json written last, and renamed onto the final path only then.
//
//   node scripts/build-bench-fixture.js --copy <dir> --storage <dir> --out <dir>
//
//   --copy     a directory holding a closed zotero.sqlite, and the fulltext.sqlite beside it
//   --storage  the storage/ folder of the library that copy was taken from; only read
//   --out      a new or empty directory, on a filesystem with room for the fixture
//
//   node scripts/build-bench-fixture.js synthetic --data <dir> --seed-result <file> --zotero <version> --out <dir>
//
//   The synthetic kind: a data directory benchmark-zotero.sh has just seeded (BENCH_FIXTURE_OUT),
//   with the seed's own result file. Published only when the seed succeeded.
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

const { execFileSync } = require('node:child_process');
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
  const { found, outcome } = findStoredFile(stored, names);
  if (!found) return { copies, file: null, outcome };
  const isPdf = row.contentType === 'application/pdf';
  const real = (isPdf && hostIndexState(row, true) !== 'full') || row.contentType === 'text/plain';
  return { copies, file: { from: found, to: stored, real }, outcome };
}

// The folder's entry for the stored name: exact, or the one entry matching it ignoring case.
function findStoredFile(stored, names) {
  if (names.includes(stored)) return { found: stored, outcome: 'present' };
  const lower = stored.toLowerCase();
  const matches = names.filter((name) => name.toLowerCase() === lower);
  return matches.length === 1 ? { found: matches[0], outcome: 'case-only' } : { found: null, outcome: 'file-missing' };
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

/**
 * Copy a file and compare the copy with its source byte for byte, with cmp(1) as
 * benchmark-zotero.sh's copy_verified does. Used for the databases: a copy that is the right size
 * and wrong is still a different library.
 *
 * @param {string} from the source
 * @param {string} to the copy
 * @param {object} [options] copy: the copying function, replaceable so a test can corrupt a copy
 * @returns {Promise<void>}
 */
async function copyVerified(from, to, { copy = fsp.copyFile } = {}) {
  await copy(from, to);
  try {
    execFileSync('cmp', ['-s', '--', from, to]);
  } catch (error) {
    // cmp exits 1 when the files differ and 2 when it could not compare them.
    if (error.status === 1) throw new Error(`The copy differs from its source: ${from}`);
    throw new Error(`Could not compare the copy with its source (cmp exit ${error.status}): ${from}`, { cause: error });
  }
}

function requireNewOrEmpty(outDir) {
  if (fs.existsSync(outDir) && (!fs.statSync(outDir).isDirectory() || fs.readdirSync(outDir).length)) {
    throw new Error(`--out must be a new or empty directory: ${outDir}`);
  }
}

// The databases of a data directory that exist, each checked closed: zotero.sqlite, and the
// fulltext.sqlite beside it when there is one.
function closedDatabases(dir) {
  const main = path.join(dir, 'zotero.sqlite');
  if (!fs.existsSync(main)) throw new Error(`No zotero.sqlite in ${dir}`);
  const databases = [main, path.join(dir, 'fulltext.sqlite')].filter((db) => fs.existsSync(db));
  for (const db of databases) requireClosedDatabase(db);
  return databases;
}

const sizeOf = (files) => files.reduce((sum, file) => sum + fs.statSync(file).size, 0);

/**
 * Publish a fixture at `outDir`: built by `build` into a sibling directory, given fixture.json last,
 * and renamed onto `outDir` only then. A rename within one filesystem is atomic, so `outDir` is
 * either absent or a finished fixture -- never a half-copied library a later run would measure
 * without knowing. A build that fails removes its sibling.
 *
 * @param {string} outDir the final path: new, or an empty directory
 * @param {function(string): Promise<object>} build fills the directory it is given and returns the
 *   manifest
 * @returns {Promise<object>} the manifest, also written to `outDir/fixture.json`
 */
async function publishFixture(outDir, build) {
  const building = `${path.resolve(outDir)}.partial-${process.pid}`;
  if (fs.existsSync(building)) throw new Error(`A build directory is already there: ${building}`);
  fs.mkdirSync(building, { recursive: true });
  try {
    const manifest = await build(building);
    // Last: fixture.json is what says a fixture is finished.
    fs.writeFileSync(path.join(building, 'fixture.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    // An empty `outDir` is replaced by the rename; an absent one is created by it.
    if (fs.existsSync(outDir)) fs.rmdirSync(outDir);
    fs.renameSync(building, outDir);
    return manifest;
  } catch (error) {
    fs.rmSync(building, { recursive: true, force: true });
    throw error;
  }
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
 * Build a fixture from a copy of a real library and the storage folder it was taken from.
 *
 * @param {object} options copyDir, storageDir, outDir, headroomBytes, concurrency, log, and
 *   freeBytes (the free-space reading, replaceable so a test can fill the disk)
 * @returns {Promise<object>} the manifest, also written to `outDir/fixture.json`
 */
async function buildLibraryCopyFixture({ copyDir, storageDir, outDir, headroomBytes = DEFAULT_HEADROOM_BYTES, concurrency = 16, log = () => {}, freeBytes = freeBytesBeside }) {
  if (!fs.existsSync(path.join(copyDir, 'zotero.sqlite'))) throw new Error(`No zotero.sqlite in ${copyDir}`);
  requireNewOrEmpty(outDir);
  const databases = closedDatabases(copyDir);
  requireRoom(outDir, sizeOf(databases), headroomBytes, freeBytes);
  const room = (needed) => requireRoom(outDir, needed, headroomBytes, freeBytes);
  return publishFixture(outDir, (building) => copyLibraryInto(building, { copyDir, storageDir, databases, concurrency, log, room }));
}

async function copyLibraryInto(building, { copyDir, storageDir, databases, concurrency, log, room }) {
  for (const db of databases) await copyVerified(db, path.join(building, path.basename(db)));
  log('databases copied');

  // Read from the copy, which is ours: opening the source would create a -shm beside it.
  const rows = readAttachmentRows(path.join(building, 'zotero.sqlite'));
  log(`${rows.length} attachments; listing their folders`);
  const folders = await listFolders(storageDir, [...new Set(rows.map((row) => row.key))], concurrency);
  const plans = rows.map((row) => ({ row, plan: planAttachment(row, folders.get(row.key)) }));
  const transfers = planTransfers(plans);
  const needed = await measureTransfers(storageDir, transfers);
  // Measured beside the copied databases, which now occupy their share of the disk.
  room(needed);
  log(`${transfers.length} files to write, ${needed} bytes`);
  const verified = await writeTransfers(building, storageDir, transfers);
  if (!verified) throw new Error('A copied file differs in size from its source; the build was discarded');
  return libraryCopyManifest({ copyDir, storageDir, rows, plans, transfers, needed });
}

// What each attachment's folder needs written: its caches, and the file or its placeholder.
function planTransfers(plans) {
  const transfers = [];
  for (const { row, plan } of plans) {
    for (const name of plan.copies) transfers.push({ key: row.key, from: name, to: name, real: true });
    if (plan.file) transfers.push({ key: row.key, ...plan.file });
  }
  return transfers;
}

// The bytes the real copies need, recorded on each transfer for the size check after copying.
async function measureTransfers(storageDir, transfers) {
  let needed = 0;
  for (const transfer of transfers) {
    if (!transfer.real) continue;
    transfer.bytes = (await fsp.stat(path.join(storageDir, transfer.key, transfer.from))).size;
    needed += transfer.bytes;
  }
  return needed;
}

// Storage files are checked by size, not compared byte for byte as the databases are: the source
// this was written for is a slow external drive, and a second full read of every file would double
// the build's reading of it.
async function writeTransfers(building, storageDir, transfers) {
  let verified = true;
  for (const transfer of transfers) {
    const dir = path.join(building, 'storage', transfer.key);
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, transfer.to);
    if (!transfer.real) {
      await fsp.writeFile(target, '');
      continue;
    }
    await fsp.copyFile(path.join(storageDir, transfer.key, transfer.from), target);
    if ((await fsp.stat(target)).size !== transfer.bytes) verified = false;
  }
  return verified;
}

function libraryCopyManifest({ copyDir, storageDir, rows, plans, transfers, needed }) {
  const outcomes = {};
  for (const { plan } of plans) outcomes[plan.outcome] = (outcomes[plan.outcome] || 0) + 1;
  return {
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
    verified: true
  };
}

/**
 * Publish a synthetic library benchmark-zotero.sh has just seeded: its databases, compared byte for
 * byte, its storage folder, and a manifest of what was planted. Nothing is published for a seed
 * that did not succeed.
 *
 * @param {object} options dataDir (the seeded Zotero data directory), outDir, seedResult (the seed's
 *   result file, parsed), zotero (the version that seeded it), headroomBytes, and freeBytes
 * @returns {Promise<object>} the manifest, also written to `outDir/fixture.json`
 */
async function publishSyntheticFixture({ dataDir, outDir, seedResult, zotero, headroomBytes = DEFAULT_HEADROOM_BYTES, freeBytes = freeBytesBeside }) {
  if (seedResult?.ok !== true) throw new Error('The seed did not succeed, so no fixture was written');
  requireNewOrEmpty(outDir);
  const databases = closedDatabases(dataDir);
  const storage = path.join(dataDir, 'storage');
  const hasStorage = fs.existsSync(storage);
  requireRoom(outDir, sizeOf(databases) + (hasStorage ? treeBytes(storage) : 0), headroomBytes, freeBytes);
  return publishFixture(outDir, async (building) => {
    for (const db of databases) await copyVerified(db, path.join(building, path.basename(db)));
    if (hasStorage) {
      fs.cpSync(storage, path.join(building, 'storage'), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
      requireSameTree(storage, path.join(building, 'storage'));
    }
    return syntheticManifest(seedResult, zotero);
  });
}

// Every file under `dir`, by relative path, with its size.
function treeFiles(dir) {
  const files = new Map();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    files.set(path.relative(dir, full), fs.statSync(full).size);
  }
  return files;
}

const treeBytes = (dir) => [...treeFiles(dir).values()].reduce((sum, size) => sum + size, 0);

// The copy holds the same files at the same sizes; storage is checked by size, as the library-copy
// build checks its transfers.
function requireSameTree(source, copy) {
  const a = treeFiles(source);
  const b = treeFiles(copy);
  const same = a.size === b.size && [...a].every(([name, size]) => b.get(name) === size);
  if (!same) throw new Error(`The copy of the storage folder differs from its source: ${source}`);
}

function syntheticManifest(seed, zotero) {
  const attachments = seed.attachments;
  return {
    kind: 'synthetic',
    size: seed.planted.size,
    seed: seed.planted.seed,
    attachments: Boolean(attachments),
    zotero,
    builtAt: new Date().toISOString(),
    seedMs: seed.seedMs,
    planted: seed.planted,
    attachmentSeed: attachments
      ? { queues: attachments.queues, states: attachments.states, placeholders: attachments.placeholders, contents: attachments.contents, drain: attachments.drain }
      : null
  };
}

const USAGE = [
  'Usage: node scripts/build-bench-fixture.js --copy <dir> --storage <dir> --out <dir>',
  '       node scripts/build-bench-fixture.js synthetic --data <dir> --seed-result <file> --zotero <version> --out <dir>'
].join('\n');

const FLAGS = Object.freeze({
  library: { '--copy': 'copyDir', '--storage': 'storageDir', '--out': 'outDir' },
  synthetic: { '--data': 'dataDir', '--seed-result': 'seedResultPath', '--zotero': 'zotero', '--out': 'outDir' }
});

function parseArgs(argv) {
  const kind = argv[0] === 'synthetic' ? 'synthetic' : 'library';
  const flags = FLAGS[kind];
  const args = kind === 'synthetic' ? argv.slice(1) : argv;
  const out = { kind };
  for (let i = 0; i < args.length; i += 2) {
    const name = flags[args[i]];
    if (!name || args[i + 1] === undefined) throw new Error(USAGE);
    out[name] = args[i + 1];
  }
  // Every path must be named; the Zotero version may be empty, when benchmark-zotero.sh could not
  // read it from the installation, as the fixture's manifest has always allowed.
  if (Object.values(flags).some((name) => out[name] === undefined || (out[name] === '' && name !== 'zotero'))) throw new Error(USAGE);
  return out;
}

function runCli(argv) {
  const started = Date.now();
  const log = (line) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)} s] ${line}`);
  const { kind, seedResultPath, ...options } = parseArgs(argv);
  if (kind === 'synthetic') {
    const seedResult = JSON.parse(fs.readFileSync(seedResultPath, 'utf8'));
    return publishSyntheticFixture({ ...options, seedResult });
  }
  return buildLibraryCopyFixture({ ...options, log });
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((manifest) => console.log(JSON.stringify(manifest, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

module.exports = { planAttachment, buildLibraryCopyFixture, publishSyntheticFixture, copyVerified };
