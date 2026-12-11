const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ATTACHMENT_SHAPE,
  allocate,
  buildSyntheticLibrary,
  syntheticText,
  quantileDraw,
  seedSyntheticAttachments,
  readHostQueues,
  runDisposableBench
} = require('../plugin/modules/bench-driver');
const { runningIn } = require('./helpers/disposable-host');
const { normalizeComparisonText } = require('../plugin/core/common');
const { attachmentTextSignals } = require('../plugin/core/duplicates');
const { createHealthScan } = require('../plugin/core/health');

// Synthetic libraries gain attachments in the measured shape of a real one (ATTACHMENT_SHAPE). They
// are opt-in: a library built without them must be the library every earlier synthetic figure was
// measured on, record for record.

const withAttachments = (size, seed) => buildSyntheticLibrary(size, seed, { attachments: true });
const allAttachments = (built) => built.records.flatMap((r) => r.attachments);

test('without attachments the library is exactly the one built before they existed', () => {
  const plain = buildSyntheticLibrary(3000, 4);
  assert.deepEqual(buildSyntheticLibrary(3000, 4, { attachments: false }), plain);
  assert.equal(plain.records.some((r) => 'attachments' in r), false);
  assert.equal('attachments' in plain.planted, false);
  assert.equal('standalone' in plain, false);
});

test('adding attachments leaves every record and every planted metadata count unchanged', () => {
  const plain = buildSyntheticLibrary(3000, 4);
  const rich = withAttachments(3000, 4);
  assert.deepEqual(rich.records.map(({ attachments, ...rest }) => rest), plain.records);
  const { attachments, ...metadataPlanted } = rich.planted;
  assert.deepEqual(metadataPlanted, plain.planted);
  assert.ok(attachments.total > 0);
});

test('the same size and seed always build the same attachments, and another seed does not', () => {
  assert.equal(JSON.stringify(withAttachments(2000, 7)), JSON.stringify(withAttachments(2000, 7)));
  assert.notEqual(JSON.stringify(allAttachments(withAttachments(2000, 8))), JSON.stringify(allAttachments(withAttachments(2000, 7))));
});

test('PDFs per record, link modes, index states and attachment classes are allocated exactly', () => {
  const size = 20000;
  const built = withAttachments(size, 2);
  const shape = ATTACHMENT_SHAPE;
  const perRecord = {};
  for (const r of built.records) {
    const k = String(r.attachments.filter((a) => a.class === 'pdf').length);
    perRecord[k] = (perRecord[k] || 0) + 1;
  }
  const expected = Object.fromEntries(Object.entries(allocate(size, shape.pdfsPerRecord)).filter(([, n]) => n > 0));
  assert.deepEqual(perRecord, expected);

  const pdfs = allAttachments(built).filter((a) => a.class === 'pdf');
  assert.deepEqual(
    { linkedURL: pdfs.filter((a) => a.linkMode === 'linkedURL').length, imported: pdfs.filter((a) => a.linkMode !== 'linkedURL').length },
    allocate(pdfs.length, shape.pdfLinkModes)
  );
  // Standalone PDFs are imported PDFs too, and share the states' allocation.
  const imported = pdfs.filter((a) => a.linkMode !== 'linkedURL').concat(built.standalone);
  const states = {};
  for (const a of imported) states[a.state] = (states[a.state] || 0) + 1;
  assert.deepEqual(states, Object.fromEntries(Object.entries(allocate(imported.length, shape.importedPdfStates)).filter(([, n]) => n > 0)));

  const nonPdf = allAttachments(built).filter((a) => a.class !== 'pdf');
  const classes = {};
  for (const a of nonPdf) classes[a.class] = (classes[a.class] || 0) + 1;
  assert.deepEqual(classes, Object.fromEntries(Object.entries(allocate(nonPdf.length, shape.nonPdfClasses)).filter(([, n]) => n > 0)));
});

test('records with no attachment at all follow the measured share', () => {
  const size = 20000;
  const built = withAttachments(size, 3);
  const none = built.records.filter((r) => r.attachments.length === 0).length;
  const pdfLess = allocate(size, ATTACHMENT_SHAPE.pdfsPerRecord)[0];
  assert.equal(none, allocate(pdfLess, ATTACHMENT_SHAPE.nonPdfPerPdflessRecord)[0]);
  assert.equal(built.planted.attachments.recordsWithoutAttachment, none);
});

test('a linked URL has no file and no index state; an imported attachment has both', () => {
  for (const a of [...allAttachments(withAttachments(5000, 5)), ...withAttachments(5000, 5).standalone]) {
    if (a.linkMode === 'linkedURL') {
      assert.equal(a.file, null);
      assert.equal(a.filename, null);
      assert.equal(a.state, null);
      assert.ok(a.url, 'a linked URL carries its URL');
    } else if (a.class === 'importedNoFile') {
      assert.equal(a.file, null);
      assert.equal(a.filename, null);
      assert.equal(a.contentType, null);
    } else {
      assert.ok(['present', 'missing'].includes(a.file));
      assert.ok(a.filename && !a.filename.includes('/'));
    }
  }
});

test('missing files are planted at the measured rate over the attachments that have a file', () => {
  const built = withAttachments(30000, 6);
  const withFile = [...allAttachments(built), ...built.standalone].filter((a) => a.file !== null);
  const missing = withFile.filter((a) => a.file === 'missing').length;
  assert.equal(missing, Math.round(withFile.length * ATTACHMENT_SHAPE.missingFileShare));
  assert.ok(missing > 0);
});

test('page counts follow the index state: a partial PDF stops at the page limit', () => {
  const pdfs = allAttachments(withAttachments(30000, 8)).filter((a) => a.class === 'pdf' && a.linkMode !== 'linkedURL');
  for (const a of pdfs) {
    if (a.state === 'full') {
      assert.equal(a.indexedPages, a.totalPages);
      assert.ok(a.totalPages >= 1);
    } else if (a.state === 'partial') {
      assert.equal(a.indexedPages, ATTACHMENT_SHAPE.pdfMaxPages);
      assert.ok(a.totalPages > a.indexedPages);
    } else {
      assert.equal(a.state, 'unindexed');
      assert.equal(a.textLength, null, 'an unindexed attachment has no text to plant');
    }
  }
  assert.ok(pdfs.some((a) => a.state === 'partial'));
});

test('quantileDraw interpolates inside the table and never leaves it', () => {
  const table = [[0, 10], [0.5, 20], [1, 100]];
  assert.equal(quantileDraw(table, 0), 10);
  assert.equal(quantileDraw(table, 0.25), 15);
  assert.equal(quantileDraw(table, 0.75), 60);
  assert.equal(quantileDraw(table, 1), 100);
  for (let u = 0; u <= 1; u += 0.01) {
    const v = quantileDraw(ATTACHMENT_SHAPE.pdfTextBytes, u);
    assert.ok(v >= 0 && v <= ATTACHMENT_SHAPE.pdfTextBytes.at(-1)[1]);
  }
});

test('synthetic text has exactly the planted length, survives normalization unchanged, and differs by seed', () => {
  for (const length of [0, 1, 2, 99, 100, 101, 5000, 250000]) {
    const text = syntheticText(length, 42);
    assert.equal(text.length, length);
    assert.equal(normalizeComparisonText(text), text, `length ${length}`);
  }
  assert.equal(syntheticText(5000, 42), syntheticText(5000, 42));
  assert.notEqual(syntheticText(5000, 42), syntheticText(5000, 43));
});

/**
 * What hydration would hand the scan for these specs on Zotero 10.0.6: readable text only for a
 * fully indexed attachment (item.js:4183 reads the cache only then; anything else is re-extracted,
 * and a zero-byte placeholder yields nothing), and a file state only where Zotero can answer.
 */
function snapshotsOf(built) {
  let id = 1;
  const attachmentSnapshot = (a, parentID) => ({
    key: `A${id}`,
    id: id++,
    libraryID: 1,
    parentItemID: parentID,
    itemType: 'attachment',
    contentType: a.contentType || '',
    attachmentContentType: a.contentType || '',
    filename: a.filename || '',
    fileExists: a.linkMode === 'linkedURL' || a.file === null ? undefined : a.file === 'present',
    textSignals: attachmentTextSignals(a.state === 'full' ? syntheticText(a.textLength, a.textSeed) : '')
  });
  const items = built.records.map((r, i) => {
    const parentID = 1000000 + i;
    return {
      key: `R${i}`, id: parentID, libraryID: 1, itemType: r.itemType, title: r.fields.title, tags: [], collections: [1],
      attachments: r.attachments.map((a) => attachmentSnapshot(a, parentID))
    };
  });
  for (const a of built.standalone) items.push({ ...attachmentSnapshot(a, null), title: 'standalone' });
  return items;
}

test("the planted attachment counts are what the plugin's own scan reports", async () => {
  const built = withAttachments(4000, 9);
  const plan = await createHealthScan({ scope: { kind: 'library', libraryID: 1 }, items: snapshotsOf(built) });
  const count = (title) => plan.issues.filter((issue) => issue.title === title).length;
  const p = built.planted.attachments;
  assert.equal(count('Missing file'), p.missingFilePdfs);
  assert.equal(count('Missing full-text index'), p.missingTextPdfs);
  assert.equal(count('Short full-text index'), p.shortTextPdfs);
  assert.equal(count('No PDF attachment'), p.recordsWithoutPdf);
  assert.equal(count('Multiple PDFs'), p.recordsWithMultiplePdfs);
  assert.equal(count('Standalone PDF'), p.standalonePdfs);
  assert.equal(count('Duplicate PDF attachments'), 0, 'every planted text is distinct');
  assert.ok(p.missingFilePdfs > 0 && p.missingTextPdfs > 0 && p.recordsWithMultiplePdfs > 0 && p.standalonePdfs > 0);
});

// --- seeding through the host's own routes ----------------------------------------------------
//
// A fake of the Zotero 10.0.6 calls seeding uses, keeping only what they must model: an attachment
// item that knows its key and storage directory, the synced-content route that ends in a row
// (fulltext.js:1079, :2073), and the extraction queue that turns an attachment with no row into a
// MISSING one (:1491, :1453).
//
// It also models what makes a drain need more than one pass: another caller holding the host's
// single indexing flag, in which case every processor returns at once having done nothing
// (`contendedPasses`, fulltext.js:1337, :1492, :1640); a content-index backlog the index processor
// works through one item per call (`slowBacklog`); and queued notes (`notes`), which only the note
// processor drains.

function fakeHost({ stuckQueue = false, wrongState = null, contendedPasses = 0, slowBacklog = 0, notes = 0 } = {}) {
  const events = [];
  const delays = [];
  const queue = { contended: contendedPasses, blocked: false, backlog: slowBacklog, notes };
  const rows = new Map();
  const items = new Map();
  let nextID = 1;
  let nextKey = 0;
  class Item {
    constructor(itemType) {
      this.itemType = itemType;
      this.fields = {};
      this.key = `K${String(nextKey++).padStart(7, '0')}`;
    }
    setField(field, value) { this.fields[field] = value; }
    setCreators() {}
    addTag() {}
    setCollections() {}
    async save() { this.id = nextID++; items.set(this.id, this); events.push(`save:${this.itemType}:${this.key}`); return this.id; }
    async saveTx() { return this.save(); }
  }
  const Zotero = {
    Libraries: { userLibraryID: 1 },
    Collection: class { constructor() { this.id = 99; } async saveTx() {} },
    Item,
    ItemFields: { getID: () => 1, isValidForType: () => true },
    Items: { getByLibraryAndKey: (_lib, key) => [...items.values()].find((i) => i.key === key) || null },
    DB: {
      executeTransaction: async (fn) => fn(),
      queryAsync: async (sql, params) => {
        events.push(`sql:${sql.split(' ')[0]}`);
        if (/FROM fulltextItems/.test(sql)) {
          return params.map((itemID) => rows.get(itemID)).filter(Boolean).map((row) => ({ ...row }));
        }
        return [];
      }
    },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0,
      LINK_MODE_IMPORTED_URL: 1,
      LINK_MODE_LINKED_FILE: 2,
      LINK_MODE_LINKED_URL: 3,
      createDirectoryForItem: async (item) => { events.push(`mkdir:${item.key}`); return `/data/storage/${item.key}`; }
    },
    File: { putContentsAsync: async (path, data) => { events.push(`write:${path}:${data.length}`); } },
    Fulltext: {
      setItemContent: async (libraryID, key, data) => {
        events.push(`content:${key}:${data.content.length}`);
        const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
        item.pending = data;
      },
      processSyncedContentNow: async () => {
        events.push('process-synced');
        for (const item of items.values()) {
          if (!item.pending) continue;
          const d = item.pending;
          rows.set(item.id, { itemID: item.id, synced: 1, indexedPages: d.indexedPages ?? null, totalPages: d.totalPages ?? null, indexedChars: d.indexedChars ?? null, totalChars: d.totalChars ?? null });
          delete item.pending;
        }
      },
      processAttachmentExtractionQueue: async () => {
        events.push('extract');
        if (stuckQueue || queue.blocked) return 0;
        for (const item of items.values()) {
          if (item.itemType !== 'attachment' || rows.has(item.id)) continue;
          if (item.attachmentLinkMode === 3) continue;
          if (!/^(application\/pdf|text\/)/.test(item.attachmentContentType || '')) continue;
          rows.set(item.id, { itemID: item.id, synced: 4, indexedPages: null, totalPages: null, indexedChars: null, totalChars: null });
        }
        return 1;
      },
      processAttachmentIndexQueue: async () => {
        events.push('index-queue');
        queue.blocked = queue.contended > 0;
        if (queue.blocked) {
          queue.contended -= 1;
          return 0;
        }
        if (queue.backlog === 0) return 0;
        queue.backlog -= 1;
        return 1;
      },
      processNoteIndexQueue: async () => {
        events.push('note-queue');
        if (queue.blocked) return 0;
        const done = queue.notes;
        queue.notes = 0;
        return done;
      },
      getAttachmentExtractionQueueCount: async () => {
        let n = 0;
        for (const item of items.values()) {
          if (item.itemType === 'attachment' && !rows.has(item.id) && item.attachmentLinkMode !== 3
            && /^(application\/pdf|text\/)/.test(item.attachmentContentType || '')) n += 1;
        }
        return n;
      },
      getAttachmentIndexQueueCount: async () => queue.backlog,
      getNoteIndexQueueCount: async () => queue.notes
    },
    Promise: { delay: async (ms) => { delays.push(ms); } }
  };
  if (wrongState) {
    const real = Zotero.Fulltext.processSyncedContentNow;
    Zotero.Fulltext.processSyncedContentNow = async () => { await real(); for (const row of rows.values()) Object.assign(row, wrongState); };
  }
  return { context: { Zotero }, events, rows, items, delays };
}

const smallBuilt = () => {
  const built = withAttachments(400, 11);
  assert.ok(allAttachments(built).some((a) => a.file === 'missing'), 'the fixture must plant a missing file');
  assert.ok(allAttachments(built).some((a) => a.state === 'unindexed'), 'the fixture must plant an unindexed PDF');
  return built;
};

test('seeding writes each attachment through Zotero, a placeholder only where the file is present', async () => {
  const built = smallBuilt();
  const host = fakeHost();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });

  const saved = [...host.items.values()].filter((i) => i.itemType === 'attachment');
  assert.equal(saved.length, built.planted.attachments.total);
  const writes = host.events.filter((e) => e.startsWith('write:'));
  const present = [...allAttachments(built), ...built.standalone].filter((a) => a.file === 'present').length;
  assert.equal(writes.length, present);
  assert.ok(writes.every((e) => e.endsWith(':0')), 'placeholders are zero bytes');
  for (const item of saved) {
    if (item.attachmentLinkMode === 3) assert.equal(item.attachmentPath, undefined);
  }
  assert.equal(seeded.ok, true, seeded.failures.join('; '));
});

test('a placeholder is written before the text, because creating the directory empties it', async () => {
  const host = fakeHost();
  const built = smallBuilt();
  await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  for (const item of host.items.values()) {
    const mkdir = host.events.indexOf(`mkdir:${item.key}`);
    const content = host.events.findIndex((e) => e.startsWith(`content:${item.key}:`));
    if (mkdir >= 0 && content >= 0) assert.ok(mkdir < content, `${item.key}: directory after its text`);
  }
});

test('text goes through the synced-content route for indexed attachments only', async () => {
  const host = fakeHost();
  const built = smallBuilt();
  await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  const indexed = [...allAttachments(built), ...built.standalone].filter((a) => a.state === 'full' || a.state === 'partial').length;
  assert.equal(host.events.filter((e) => e.startsWith('content:')).length, indexed);
  assert.ok(host.events.includes('process-synced'));
});

test('an unindexed attachment is left for the host to mark missing, and the queues end empty', async () => {
  const host = fakeHost();
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.ok(host.events.includes('extract'));
  assert.deepEqual(seeded.queues, { extraction: 0, attachmentIndex: 0, noteIndex: 0 });
  assert.equal(seeded.states.unindexed, built.planted.attachments.importedStates.unindexed);
});

test('CONTROL: a queue that never drains fails the seed rather than leaving work for the measured run', async () => {
  const host = fakeHost({ stuckQueue: true });
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.equal(seeded.ok, false);
  assert.match(seeded.failures.join('; '), /queue/);
  // The host's own rule (fulltext.js:1784-1800, 10.0.6): three passes in a row without progress,
  // with a pause before each of the second and third.
  assert.equal(seeded.drain.passes, 3);
  assert.deepEqual(host.delays, [1000, 1000]);
});

// The drain follows Zotero's own startQueueDrain (fulltext.js:1747-1830, 10.0.6), which exists for
// exactly this job: keep going while a pass makes progress, wait before retrying a pass that made
// none (another caller may hold the indexing flag), and stop after three such passes in a row.

test('queued notes are drained too, since the host counts them as queued work', async () => {
  const host = fakeHost({ notes: 2 });
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.equal(seeded.ok, true, seeded.failures.join('; '));
  assert.deepEqual(seeded.queues, { extraction: 0, attachmentIndex: 0, noteIndex: 0 });
  assert.ok(host.events.includes('note-queue'));
});

test('a drain held off by another indexer waits and retries, rather than failing the seed', async () => {
  const host = fakeHost({ contendedPasses: 2 });
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.equal(seeded.ok, true, seeded.failures.join('; '));
  assert.deepEqual(host.delays, [1000, 1000], 'one pause before each pass that follows a pass with no progress');
  assert.equal(seeded.drain.passes, 3);
  assert.equal(seeded.drain.stalledPasses, 2);
});

test('a queue that keeps shrinking is drained however many passes it takes', async () => {
  const host = fakeHost({ slowBacklog: 150 });
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.equal(seeded.ok, true, seeded.failures.join('; '));
  assert.equal(seeded.queues.attachmentIndex, 0);
  assert.deepEqual(host.delays, [], 'no pass stalled, so none waited');
});

test('CONTROL: a host state that differs from the plan fails the seed', async () => {
  const host = fakeHost({ wrongState: { synced: 4 } });
  const built = smallBuilt();
  const seeded = await seedSyntheticAttachments(host.context, built, { parentIDs: built.records.map((_, i) => i + 1) });
  assert.equal(seeded.ok, false);
  assert.match(seeded.failures.join('; '), /state/);
});

// --- the host's queues at measurement time ----------------------------------------------------

test('the host queues are read through Zotero, and a host without them reads as unmeasured', async () => {
  const counts = { extraction: 2, attachmentIndex: 0, noteIndex: 1 };
  const Zotero = {
    Fulltext: {
      getAttachmentExtractionQueueCount: async () => counts.extraction,
      getAttachmentIndexQueueCount: async () => counts.attachmentIndex,
      getNoteIndexQueueCount: async () => counts.noteIndex
    }
  };
  assert.deepEqual(await readHostQueues({ Zotero }), counts);
  assert.equal(await readHostQueues({ Zotero: { Fulltext: {} } }), null);
  assert.equal(await readHostQueues({ Zotero: {} }), null);
});

// --- seed mode, end to end ------------------------------------------------------------------

async function runSeed(host, env) {
  const written = {};
  const win = {
    document: { readyState: 'complete' },
    performance: { now: () => performance.now() },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id)
  };
  host.context.Zotero.getMainWindow = () => win;
  host.context.Zotero.Utilities = { Internal: { quit: () => {} } };
  Object.assign(host.context.Zotero, runningIn('/tmp/paper-reconciler-bench.t'));
  host.context.collectCurrentLibraryItemIDs = async () => [...host.items.keys()];
  const result = await runDisposableBench(host.context, {
    env: {
      PAPER_RECONCILER_BENCH_PROFILE: '/tmp/paper-reconciler-bench.t',
      PAPER_RECONCILER_BENCH_DATA_DIR: '/tmp/paper-reconciler-bench.t/zotero-data',
      PAPER_RECONCILER_BENCH_RESULT: '/tmp/paper-reconciler-bench.t/seed.json',
      PAPER_RECONCILER_BENCH_MODE: 'seed',
      PAPER_RECONCILER_BENCH_SIZE: '300',
      PAPER_RECONCILER_BENCH_SEED: '11',
      ...env
    },
    writeTextFile: async (filePath, text) => { written[filePath] = text; }
  });
  return { result, written };
}

test('seed mode plants attachments only when asked, and reports what the host ended with', async () => {
  const plainHost = fakeHost();
  const plain = await runSeed(plainHost, {});
  assert.equal(plain.result.ok, true);
  assert.equal(plain.result.attachments, null);
  assert.equal([...plainHost.items.values()].filter((i) => i.itemType === 'attachment').length, 0);

  const richHost = fakeHost();
  const rich = await runSeed(richHost, { PAPER_RECONCILER_BENCH_ATTACHMENTS: '1' });
  assert.equal(rich.result.ok, true, JSON.stringify(rich.result.attachments?.failures));
  assert.equal(rich.result.attachments.written, rich.result.planted.attachments.total);
  assert.deepEqual(rich.result.attachments.queues, { extraction: 0, attachmentIndex: 0, noteIndex: 0 });
  const saved = [...richHost.items.values()].filter((i) => i.itemType === 'attachment');
  assert.ok(saved.length > 0 && saved.every((i) => i.parentID === undefined || richHost.items.has(i.parentID)),
    'every parented attachment hangs off a seeded record');
});

test('CONTROL: a seed whose attachments did not settle is not ok', async () => {
  const { result } = await runSeed(fakeHost({ stuckQueue: true }), { PAPER_RECONCILER_BENCH_ATTACHMENTS: '1' });
  assert.equal(result.ok, false);
});
