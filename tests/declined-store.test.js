const test = require('node:test');
const assert = require('node:assert/strict');

const { declinedStorePath, readDeclinedKeys, recordDeclinedKeys } = require('../plugin/modules/declined-store');

// Where a declined set lives, and why not the two obvious places.
//
// A preference is the wrong shape: this grows with the library, and prefs.js is rewritten whole on
// every change. Zotero.SyncedSettings is the right shape -- per-library JSON -- but it UPLOADS:
// the syncedSettings table carries a `synced` column, getUnsynced(libraryID) and markAsSynced
// (xpcom/syncedSettings.js:80, 186, 195), so a declined set would be pushed to Zotero's servers.
// That set encodes what is in someone's library, and sending it there is not a side effect a
// usability feature should have.
//
// So: a JSON file in the Zotero data directory. Zotero exposes no per-plugin writable directory --
// Zotero.Plugins has getRootURI, resolveURI, getName and getIconURI and nothing for data, checked
// against a control that finds Zotero.DataDirectory in 15 files -- so the path is ours.
//
// Every failure here degrades to "nothing is declined". A scan that cannot read the file must
// still run and still show every finding; the cost of that is re-proposing something, and the cost
// of the other direction is silently hiding repairs the user never dismissed.

function fakeHost({ files = {}, failRead = null, failWrite = null, failMkdir = null } = {}) {
  const made = [];
  const written = {};
  return {
    made,
    written,
    files,
    Zotero: {
      DataDirectory: { dir: '/data' },
      debug() {}
    },
    IOUtils: {
      async readUTF8(path) {
        if (failRead) throw failRead;
        if (!(path in files)) {
          const error = new Error(`NotFoundError: ${path}`);
          error.name = 'NotFoundError';
          throw error;
        }
        return files[path];
      },
      async writeUTF8(path, text) {
        if (failWrite) throw failWrite;
        written[path] = text;
        files[path] = text;
      },
      async makeDirectory(path) {
        if (failMkdir) throw failMkdir;
        made.push(path);
      }
    }
  };
}

const PATH = '/data/paper-reconciler/declined.json';

test('the store lives beside the library, in the Zotero data directory', () => {
  assert.equal(declinedStorePath(fakeHost()), PATH);
});

test('CONTROL: with no data directory there is no path, and nothing throws', () => {
  assert.equal(declinedStorePath({ Zotero: {} }), null);
  assert.equal(declinedStorePath({}), null);
});

test('a stored key comes back as a set', async () => {
  const host = fakeHost({ files: { [PATH]: JSON.stringify({ version: 1, declined: { 'metadata|1:AAAAAAAA|abc': '2026-11-09T21:40:00Z' } }) } });
  const keys = await readDeclinedKeys(host);
  assert.equal(keys.has('metadata|1:AAAAAAAA|abc'), true);
  assert.equal(keys.size, 1);
});

test('CONTROL: no file yet means nothing is declined', async () => {
  assert.equal((await readDeclinedKeys(fakeHost())).size, 0);
});

// The direction that matters: a broken store must never read as "everything is declined".
test('CONTROL: malformed JSON reads as nothing declined, not as everything', async () => {
  for (const content of ['', '{', 'null', '[]', '{"version":1}', '{"declined":"not an object"}']) {
    const host = fakeHost({ files: { [PATH]: content } });
    assert.equal((await readDeclinedKeys(host)).size, 0, `must be empty for: ${JSON.stringify(content)}`);
  }
});

test('CONTROL: an unreadable file reads as nothing declined', async () => {
  const host = fakeHost({ failRead: new Error('EACCES') });
  assert.equal((await readDeclinedKeys(host)).size, 0);
});

test('CONTROL: a host with no IOUtils still scans', async () => {
  assert.equal((await readDeclinedKeys({ Zotero: { DataDirectory: { dir: '/data' }, debug() {} } })).size, 0);
});

test('a decline is written, with the directory created first', async () => {
  const host = fakeHost();
  const count = await recordDeclinedKeys(host, ['metadata|1:AAAAAAAA|abc']);
  assert.equal(count, 1);
  assert.deepEqual(host.made, ['/data/paper-reconciler']);
  const stored = JSON.parse(host.written[PATH]);
  assert.equal(stored.version, 1);
  assert.ok(stored.declined['metadata|1:AAAAAAAA|abc'], 'the key is present with a timestamp');
});

test('a second decline is merged rather than replacing the first', async () => {
  const host = fakeHost({ files: { [PATH]: JSON.stringify({ version: 1, declined: { first: '2026-11-01T00:00:00Z' } }) } });
  await recordDeclinedKeys(host, ['second']);
  const stored = JSON.parse(host.written[PATH]);
  assert.deepEqual(Object.keys(stored.declined).sort(), ['first', 'second']);
  assert.equal(stored.declined.first, '2026-11-01T00:00:00Z', 'the earlier decline keeps its date');
});

test('declining the same thing twice does not move its date', async () => {
  const host = fakeHost({ files: { [PATH]: JSON.stringify({ version: 1, declined: { same: '2026-11-01T00:00:00Z' } }) } });
  await recordDeclinedKeys(host, ['same']);
  assert.equal(JSON.parse(host.written[PATH]).declined.same, '2026-11-01T00:00:00Z');
});

test('CONTROL: recording nothing writes nothing', async () => {
  const host = fakeHost();
  assert.equal(await recordDeclinedKeys(host, []), 0);
  assert.deepEqual(Object.keys(host.written), [], 'no file is created for an empty dismissal');
});

// A failed write must not take the command down with it: the repairs the user applied have
// already been applied, and losing the dismissal is the smaller harm.
test('CONTROL: a write that fails is reported, not thrown', async () => {
  const host = fakeHost({ failWrite: new Error('ENOSPC') });
  assert.equal(await recordDeclinedKeys(host, ['k']), 0);
});

test('CONTROL: a directory that cannot be created is reported, not thrown', async () => {
  const host = fakeHost({ failMkdir: new Error('EACCES') });
  assert.equal(await recordDeclinedKeys(host, ['k']), 0);
});

test('what is written can be read back', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['metadata|1:AAAAAAAA|abc', 'duplicates|1:BBBBBBBB,1:CCCCCCCC|def']);
  const keys = await readDeclinedKeys(host);
  assert.equal(keys.size, 2);
  assert.equal(keys.has('duplicates|1:BBBBBBBB,1:CCCCCCCC|def'), true);
});

test('the file is readable JSON a person can inspect and edit', async () => {
  const host = fakeHost();
  await recordDeclinedKeys(host, ['k']);
  assert.match(host.written[PATH], /\n/, 'pretty-printed rather than one long line');
  assert.doesNotThrow(() => JSON.parse(host.written[PATH]));
});
