const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// When a merge has to choose between two copies of the same PDF, the planner keeps the larger file
// (preferredAttachmentKeep in core/health.js). Until this change the snapshot's `size` was read from
// `attachmentSize`, `fileSize` or `size` on the Zotero item, and Zotero 10's Zotero.Item has none of
// them: at tags 10.0.6 and 10.0.9, `attachmentSize` appears in data/item.js only as a key of
// toResponseJSONAsync's output links (item.js:6224). So every real attachment snapshot said 0, the
// size tie-break compared 0 with 0, and only fixtures that set the field themselves ever exercised it.
//
// Zotero reads a file's size the way toResponseJSONAsync's own getFileSize does (data/item.js:
// 6199-6212 at 10.0.6 and 10.0.9): the synchronous getFilePath() (item.js:2899), which returns false
// for a linked URL, then IOUtils.stat(path).size. The fakes below model exactly that pair, beside the
// async fileExists() that throws for a linked URL (item.js:3183-3196). Whether bootstrap reaches the
// real IOUtils at all is the e2e driver's attachment-size leg, since no fake can show it.

const LINK_MODE_LINKED_URL = 3;
const LONG = 'text of a paper that is long enough to fingerprint '.repeat(5);

function pdf(id, key, { exists = true, linkMode = 0, path = `/storage/${key}/paper.pdf`, filename = 'paper.pdf' } = {}) {
  return {
    id,
    key,
    libraryID: 1,
    parentItemID: 10,
    attachmentContentType: 'application/pdf',
    attachmentLinkMode: linkMode,
    attachmentFilename: filename,
    attachmentText: Promise.resolve(LONG),
    getField: () => '',
    getTags: () => [],
    async fileExists() {
      if (linkMode === LINK_MODE_LINKED_URL) throw new Error('Zotero.Item.fileExists() cannot be called on link attachments');
      return exists;
    },
    getFilePath() {
      return linkMode === LINK_MODE_LINKED_URL ? false : path;
    }
  };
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

// `sizes` maps a path to its size in bytes; a path absent from it is not on disk, so stat throws
// the NotFoundError IOUtils raises. `io: null` is a host with no IOUtils at all.
function fakeIOUtils(sizes, statCalls) {
  return {
    async stat(path) {
      statCalls.push(path);
      if (!(path in sizes)) {
        const error = new Error(`Could not stat ${path}`);
        error.name = 'NotFoundError';
        throw error;
      }
      return { type: 'regular', size: sizes[path] };
    }
  };
}

async function hydrateAndScan(attachments, { sizes = {}, io } = {}) {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  context.Zotero.Attachments = { ...(context.Zotero.Attachments || {}), LINK_MODE_LINKED_URL };
  const statCalls = [];
  context.IOUtils = io === null ? undefined : (io || fakeIOUtils(sizes, statCalls));
  const byID = new Map(attachments.map((a) => [a.id, a]));
  context.Zotero.Items = { get: (id) => byID.get(id) || null };
  const options = context.PaperReconciler.readHealthOptions();
  const { snapshots } = await context.PaperReconciler.hydrateHealthItems([parent(attachments.map((a) => a.id))], options);
  const plan = await context.PaperReconciler.PaperReconcilerCore.createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: snapshots
  });
  let kept = null;
  for (const issue of plan.issues) {
    if (issue.title === 'Duplicate PDF attachments') kept = String(issue.evidence.kept);
  }
  return { snapshot: (key) => snapshots[0].attachments.find((a) => a.key === key), statCalls, kept };
}

test('a present PDF carries the size Zotero reports for its file', async () => {
  const { snapshot, statCalls } = await hydrateAndScan([pdf(20, 'HERE')], { sizes: { '/storage/HERE/paper.pdf': 4096 } });

  assert.deepEqual([...statCalls], ['/storage/HERE/paper.pdf'], 'stat is asked for the path getFilePath() gives');
  assert.equal(snapshot('HERE').size, 4096);
});

test('of two copies of the same PDF, the merge keeps the larger file', async () => {
  // The larger copy is SECOND, so a 0-against-0 comparison, which keeps the first, cannot pass.
  const small = pdf(21, 'SMALL');
  const large = pdf(22, 'LARGE');
  const { kept } = await hydrateAndScan([small, large], {
    sizes: { '/storage/SMALL/paper.pdf': 100_000, '/storage/LARGE/paper.pdf': 900_000 }
  });

  assert.equal(kept, 'LARGE');
});

test('CONTROL: with the larger copy first, the larger is still kept', async () => {
  const large = pdf(23, 'LARGE');
  const small = pdf(24, 'SMALL');
  const { kept } = await hydrateAndScan([large, small], {
    sizes: { '/storage/LARGE/paper.pdf': 900_000, '/storage/SMALL/paper.pdf': 100_000 }
  });

  assert.equal(kept, 'LARGE');
});

test('a linked-URL attachment is never asked for a size', async () => {
  const { snapshot, statCalls } = await hydrateAndScan([pdf(25, 'LINK', { linkMode: LINK_MODE_LINKED_URL })]);

  assert.equal(statCalls.length, 0);
  assert.equal(snapshot('LINK').size, undefined, 'unknown, never 0 as if measured');
});

test('a file Zotero reports missing is not asked for a size', async () => {
  const { snapshot, statCalls } = await hydrateAndScan([pdf(26, 'GONE', { exists: false })]);

  assert.equal(statCalls.length, 0);
  assert.equal(snapshot('GONE').size, undefined);
});

test('a stat that throws leaves the size unknown', async () => {
  // Present by fileExists(), absent by the time stat runs: the file went between the two calls.
  const { snapshot, statCalls } = await hydrateAndScan([pdf(27, 'RACE')], { sizes: {} });

  assert.equal(statCalls.length, 1);
  assert.equal(snapshot('RACE').size, undefined, 'a failed stat is not a size of 0');
});

test('a host without IOUtils leaves the size unknown and still scans', async () => {
  const { snapshot } = await hydrateAndScan([pdf(28, 'NOIO')], { io: null });

  assert.equal(snapshot('NOIO').size, undefined);
});

const { assessAttachmentSize } = require('../plugin/modules/e2e-driver');

test('the host leg passes when the stored file reports its own length and the link reports none', () => {
  assert.equal(assessAttachmentSize({ ran: true, expectedBytes: 69, storedSize: 69, linkedSize: null }), true);
});

test('the host leg fails when the stored file reports no size, as it would without IOUtils', () => {
  assert.equal(assessAttachmentSize({ ran: true, expectedBytes: 69, storedSize: null, linkedSize: null }), false);
});

test('the host leg fails when the stored file reports 0, the value every snapshot carried before', () => {
  assert.equal(assessAttachmentSize({ ran: true, expectedBytes: 69, storedSize: 0, linkedSize: null }), false);
});

test('the host leg fails when a linked URL is given a size', () => {
  assert.equal(assessAttachmentSize({ ran: true, expectedBytes: 69, storedSize: 69, linkedSize: 0 }), false);
});

test('a host that cannot store a file is left to run-zotero-e2e.sh to refuse', () => {
  assert.equal(assessAttachmentSize({ ran: false, reason: 'node fakes' }), true);
});
