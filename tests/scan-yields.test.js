const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// The scan runs on Zotero's main thread and hands control back through `options.onYield` every
// `yieldEvery` records. A stretch of the scan that reads the whole library between two yields
// freezes the window for that long: measured in Zotero 10.0.6 on 50,000 synthetic records, one
// stall of about 20 s, nearly the whole scan step. In Node over the same generator it was the
// stretch from the metadata phase's last yield to the duplicate phase's first, where
// `overFrequentIdentityBuckets` and `findDuplicateCandidateGroups` each built every record's
// bucket keys without yielding.
//
// The property pinned here is counted in records, not milliseconds, so it holds on any machine:
// between two consecutive yields the scan reads at most
//
//   2 * yieldEvery            the tail of one phase and the head of the next, each one step
//   + maxDuplicateBucketSize  one duplicate bucket, which is scored pairwise as a unit
//
// distinct records. The bound is a design choice: a step is `yieldEvery` records, and a bucket is
// the one unit of duplicate scoring that cannot be split without changing which pairs are compared.
//
// The stretch after the last yield is not covered. It builds the preview's labels from the records
// the plan names, and is a separate, smaller stretch.

const YIELD_EVERY = 10;
const MAX_BUCKET = 50;
const BOUND = 2 * YIELD_EVERY + MAX_BUCKET;

const WORDS = ['alpha', 'boreal', 'cobalt', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper'];
const wordsFor = (n) => [0, 1, 2, 3].map((k) => WORDS[Math.floor(n / 10 ** k) % 10]).join(' ');

/** A library of `size` journal articles; every tenth pair shares a DOI, so buckets exist. */
function library(size) {
  return Array.from({ length: size }, (_, i) => {
    const pairOf = i % 20 === 1 ? i - 1 : i;
    return {
      key: `K${String(i).padStart(7, '0')}`,
      id: i + 1,
      libraryID: 1,
      itemType: 'journalArticle',
      deleted: false,
      title: `Measured ${wordsFor(i)} survey number ${i}`,
      DOI: i % 2 === 0 || i % 20 === 1 ? `10.5555/scan.${pairOf}` : '',
      date: `${1990 + (i % 30)}`,
      url: '',
      abstractNote: `A study of ${wordsFor(pairOf)} ${'with enough words to discriminate '.repeat(4)}${pairOf}.`,
      extra: '',
      citationKey: '',
      publicationTitle: 'Journal of Records',
      venueField: 'publicationTitle',
      tags: [],
      collections: [],
      attachments: []
    };
  });
}

// What a record IS rather than what it SAYS: its identity and the fields `isRegularItemSnapshot`
// reads to decide whether it is a regular item at all. Every phase filters the library on these
// before its loop, which is one constant-cost check per record -- measured at 7 ms for 50,000
// records in Node -- and not the per-record work this test bounds.
const KIND_FIELDS = new Set([
  'key', 'id', 'libraryID', 'deleted', 'itemType', 'itemTypeID', 'parentItemID',
  'attachmentContentType', 'contentType', 'isRegularItem', 'isTopLevelItem'
]);

/** Wrap each record so reading any of its content marks it as read since the last yield. */
function watched(items, readSinceYield) {
  return items.map((item) => new Proxy(item, {
    get(target, property, receiver) {
      if (!KIND_FIELDS.has(property)) readSinceYield.add(target.key);
      return Reflect.get(target, property, receiver);
    }
  }));
}

test('every stretch between two yields reads a bounded number of records', async () => {
  const readSinceYield = new Set();
  const stretches = [];
  const items = watched(library(2000), readSinceYield);

  await createHealthScan({
    items,
    options: {
      yieldEvery: YIELD_EVERY,
      maxDuplicateBucketSize: MAX_BUCKET,
      onYield: async (index, phase) => {
        stretches.push({ phase, index, read: readSinceYield.size });
        readSinceYield.clear();
      }
    }
  });

  // The first stretch runs from the call to the first yield and is measured like the rest.
  const longest = stretches.reduce((worst, stretch) => (stretch.read > worst.read ? stretch : worst));
  assert.ok(
    longest.read <= BOUND,
    `${longest.read} records were read before the yield at ${longest.phase}@${longest.index}; the bound is ${BOUND}`
  );
});

test('the duplicate phase yields while it buckets and scores, not only per group', async () => {
  const phases = new Set();
  await createHealthScan({
    items: library(400),
    options: { yieldEvery: YIELD_EVERY, onYield: async (_index, phase) => { phases.add(phase); } }
  });
  // Named so a regression says which whole-library step stopped handing control back.
  for (const phase of ['duplicate-buckets', 'duplicate-scoring', 'duplicate-classes']) {
    assert.ok(phases.has(phase), `no yield in ${phase}; saw ${[...phases].join(', ')}`);
  }
});
