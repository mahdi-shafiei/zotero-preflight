((root) => {
// Times Scan Current Library in a real Zotero, inside a disposable profile, and how long the
// main thread goes unanswered while it runs. Started by scripts/benchmark-zotero.sh, which sets
// PREFLIGHT_BENCH=1; never otherwise. It seeds a synthetic library (seed mode) or measures
// whatever library the profile holds (measure mode), writes a JSON result, and quits Zotero.
//
// What is timed is the command's own code: the same plugin methods Scan Current Library calls, in
// the same order, ending when the preview window has loaded. Applying uses the runtime the
// command applies through (repairApplyRuntime). Nothing here re-implements a phase.

const shared = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./disposable-run')
  : root;
const {
  assertDisposablePaths,
  disposableRunningPaths: runningPaths,
  disposableGetEnv: getEnv,
  disposableGetZotero: getZotero,
  disposableWriteTextFile: writeTextFile,
  disposableDelay: delay,
  disposableWaitForMainWindow: waitForMainWindow,
  disposableWaitForItemsView: waitForItemsView
} = shared;
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/health')
  : root.PreflightCore;
const { ruleNameOf } = core;

/**
 * Refuse to run unless Zotero is running in a disposable benchmark profile: named
 * `preflight-bench[._-]...`, with the Zotero data directory inside it, and both the
 * directories Zotero itself reports. See assertDisposablePaths in disposable-run.js.
 *
 * @param {object} [paths] profileDir, dataDir: the directories the environment names
 * @param {object} [running] profileDir, dataDir: the directories Zotero is running in
 * @returns {boolean} true, or it throws
 * @throws {Error} when any condition fails
 */
function assertDisposableBenchPaths(paths = {}, running = {}) {
  return assertDisposablePaths(paths, running, { prefix: 'preflight-bench', label: 'Benchmark' });
}

function debug(rootContext, message) {
  try {
    getZotero(rootContext)?.debug?.(`Preflight benchmark: ${message}`);
  } catch (_error) {
    // Debug logging must never make the benchmark fail.
  }
}

// ---------------------------------------------------------------------------------------------
// The synthetic library.
//
// The shape is measured, not chosen: every rate below was read on 2026-11-11 from a read-only,
// integrity-checked copy of the maintainer's zotero.sqlite (184,709 regular items in the user
// library, not trashed). Counts are allocated exactly rather than sampled, so a library of a given
// size and seed always holds the same records and every planted defect has a known count.

const LIBRARY_SHAPE = Object.freeze({
  itemTypes: Object.freeze({
    journalArticle: 0.4735, preprint: 0.3536, conferencePaper: 0.0775, computerProgram: 0.0443,
    webpage: 0.0106, thesis: 0.0080, dataset: 0.0067, bookSection: 0.0064, blogPost: 0.0061,
    book: 0.0060, document: 0.0037, report: 0.0009
  }),
  // Share of each type's records carrying a DOI. Types not listed carry none.
  doiByType: Object.freeze({
    journalArticle: 0.967, preprint: 0.962, conferencePaper: 0.562, bookSection: 0.937,
    book: 0.474, thesis: 0.286, dataset: 0.127, computerProgram: 0.016
  }),
  // Of the records carrying a DOI: 57,813 upper-case, 18 resolver URLs and 5 invalid of 158,050.
  doiUpper: 57813 / 158050,
  doiUrlForm: 18 / 158050,
  doiInvalid: 5 / 158050,
  dateMissing: 0.0438,
  abstractPresent: 0.7864,
  urlPresent: 0.9394,
  extraPresent: 0.7622,
  citationKeyField: 0.0659,
  creatorsNone: 0.0509,
  untagged: 0.3560,
  // 3.19 tags per item over all items; 35.6% have none, so 4.95 per tagged item.
  tagsPerTaggedItem: Object.freeze([3, 4, 5, 6, 7]),
  // 73,548 distinct tags over 184,709 items, and 6,004 of them have a case or spacing variant.
  tagVocabularyPerItem: 73548 / 184709,
  tagCaseVariantShare: 6004 / 73548,
  filed: 1 - 0.6892,
  // 1.16% of items share a DOI with another, 4.74% share a title and year.
  itemsSharingDoi: 0.0116,
  itemsSharingTitleYear: 0.0474
});

const VENUE_FIELD = Object.freeze({
  journalArticle: 'publicationTitle',
  conferencePaper: 'proceedingsTitle',
  preprint: 'repository',
  bookSection: 'bookTitle'
});

// mulberry32: a small, well-known 32-bit generator. Used only to order the synthetic records, so
// statistical quality beyond "deterministic and well mixed" does not matter here.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(values, random) {
  const out = values.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Split `total` across `shares` exactly, by largest remainder.
 *
 * @param {number} total the count to split
 * @param {object} shares name -> weight; weights need not sum to 1
 * @returns {object} name -> count, summing to total
 */
function allocate(total, shares) {
  const names = Object.keys(shares);
  const sum = names.reduce((acc, name) => acc + shares[name], 0);
  const exact = names.map((name) => ({ name, value: (total * shares[name]) / sum }));
  const out = Object.fromEntries(exact.map(({ name, value }) => [name, Math.floor(value)]));
  let left = total - Object.values(out).reduce((acc, value) => acc + value, 0);
  const byRemainder = exact.slice().sort((a, b) => (b.value % 1) - (a.value % 1) || a.name.localeCompare(b.name));
  for (const { name } of byRemainder) {
    if (left <= 0) break;
    out[name] += 1;
    left -= 1;
  }
  return out;
}

const SYLLABLES = ['ka', 'lo', 'mi', 'ner', 'tha', 'vis', 'qua', 'ren', 'sol', 'tri', 'po', 'lux',
  'dra', 'fen', 'gor', 'hal', 'is', 'jun', 'kel', 'mar', 'nov', 'or', 'pel', 'ru', 'syn', 'tor', 'um',
  'var', 'wes', 'xen', 'yor', 'zel'];

// A word for every index, built from syllables, so vocabularies of any size need no word list.
function word(index) {
  let n = index;
  let out = '';
  do {
    out += SYLLABLES[n % SYLLABLES.length];
    n = Math.floor(n / SYLLABLES.length);
  } while (n > 0);
  return out;
}

// A title unique to `slot`: its first three words spell the slot index, so no two records share a
// title by accident and every shared title is a planted one. Titles stay at least three content
// words long, which the duplicate scoring requires before it weighs a title at all.
function titleFor(slot, random) {
  const words = [word(slot % 997), word(1000 + Math.floor(slot / 997) % 997), word(2000 + Math.floor(slot / 994009))];
  const extra = 3 + Math.floor(random() * 6);
  for (let i = 0; i < extra; i += 1) words.push(word(3000 + Math.floor(random() * 2000)));
  return words.join(' ').replace(/^./, (c) => c.toUpperCase());
}

function abstractFor(random) {
  const words = [];
  const length = 170 + Math.floor(random() * 90);
  for (let i = 0; i < length; i += 1) words.push(word(5000 + Math.floor(random() * 4000)));
  return `${words.join(' ')}.`;
}

function pick(slots, count, random) {
  return new Set(shuffled(slots, random).slice(0, count));
}

/**
 * Build a synthetic library of `size` records in the measured shape.
 *
 * @param {number} size how many regular items
 * @param {number} seed the generator seed; the same pair always gives the same library
 * @param {object} [options] attachments: also give the records attachments in the measured shape
 *   (ATTACHMENT_SHAPE). Off, the library is exactly the one built before attachments existed.
 * @returns {{records: object[], planted: object, standalone?: object[]}} records to seed, what was
 *   planted in them, and with attachments the standalone ones
 */
function buildSyntheticLibrary(size, seed, { attachments = false } = {}) {
  const random = seededRandom(seed);
  const shape = LIBRARY_SHAPE;
  const typeCounts = allocate(size, shape.itemTypes);
  const types = shuffled(Object.entries(typeCounts).flatMap(([type, n]) => Array(n).fill(type)), random);
  const slots = types.map((_, i) => i);
  const pairing = planDuplicatePairs(size, types, slots, random);
  const defects = planRecordDefects(size, types, slots, pairing, random);

  const vocabulary = Math.max(1, Math.round(size * shape.tagVocabularyPerItem));
  const variantTags = Math.round(vocabulary * shape.tagCaseVariantShare);

  const records = slots.map((i) => syntheticRecord(i, types[i], { seed, random, defects, vocabulary, variantTags }));
  copyPairedFields(records, pairing);
  const planted = plantedCounts(records, { size, seed, typeCounts, pairing, defects, vocabulary });
  return attachments ? attachSyntheticAttachments({ records, planted }, size, seed) : { records, planted };
}

// Duplicate copies. Each copy duplicates an original of its own type, both journal articles, so
// a copy never changes the type mix.
function planDuplicatePairs(size, types, slots, random) {
  const shape = LIBRARY_SHAPE;
  const totalTitleYearPairs = Math.round((size * shape.itemsSharingTitleYear) / 2);
  const sharedDoiPairs = Math.min(Math.round((size * shape.itemsSharingDoi) / 2), totalTitleYearPairs);
  const titleYearPairs = totalTitleYearPairs - sharedDoiPairs;
  const articleSlots = shuffled(slots.filter((i) => types[i] === 'journalArticle'), random);
  const pairCount = Math.min(sharedDoiPairs + titleYearPairs, Math.floor(articleSlots.length / 2));
  const pairs = [];
  for (let p = 0; p < pairCount; p += 1) pairs.push([articleSlots[2 * p], articleSlots[2 * p + 1]]);
  const paired = new Set(pairs.flat());
  const free = slots.filter((i) => !paired.has(i));
  return { sharedDoiPairs, pairCount, pairs, paired, free };
}

// Every exact allocation below is over records whose counted property a pair cannot disturb:
// DOI form and date over unpaired records (pairs always carry a clean DOI and a date), and
// per-record properties a copy keeps as its own (tags, collection, key) over every record.
function planRecordDefects(size, types, slots, { paired, free }, random) {
  const shape = LIBRARY_SHAPE;
  const doiSlots = new Set();
  for (const [type, share] of Object.entries(shape.doiByType)) {
    const ofType = free.filter((i) => types[i] === type);
    for (const i of pick(ofType, Math.round(ofType.length * share), random)) doiSlots.add(i);
  }
  const doiList = [...doiSlots];
  const urlForm = pick(doiList, Math.round(doiList.length * shape.doiUrlForm), random);
  const invalidForm = pick(doiList.filter((i) => !urlForm.has(i)), Math.round(doiList.length * shape.doiInvalid), random);
  const upperForm = pick(doiList.filter((i) => !urlForm.has(i) && !invalidForm.has(i)), Math.round(doiList.length * shape.doiUpper), random);
  return {
    doiSlots,
    paired,
    urlForm,
    invalidForm,
    upperForm,
    dateMissing: pick(free, Math.round(size * shape.dateMissing), random),
    withAbstract: pick(slots, Math.round(size * shape.abstractPresent), random),
    withUrl: pick(slots, Math.round(size * shape.urlPresent), random),
    withExtra: pick(slots, Math.round(size * shape.extraPresent), random),
    withKey: pick(slots, Math.round(size * shape.citationKeyField), random),
    noCreators: pick(slots, Math.round(size * shape.creatorsNone), random),
    untagged: pick(slots, Math.round(size * shape.untagged), random),
    filed: pick(slots, Math.round(size * shape.filed), random)
  };
}

// One record: its fields, its creators and its tags, in the shape its slot was planned with.
function syntheticRecord(i, type, { seed, random, defects, vocabulary, variantTags }) {
  const shape = LIBRARY_SHAPE;
  const fields = syntheticFields(i, type, { seed, random, defects });
  const authors = defects.noCreators.has(i) ? 0 : 1 + (i % 8);
  const creators = Array.from({ length: authors }, (_, a) => ({
    firstName: word(7000 + ((i + a) % 500)),
    lastName: word(8000 + ((i * 7 + a) % 3000)),
    creatorType: 'author'
  }));
  const tagCount = defects.untagged.has(i) ? 0 : shape.tagsPerTaggedItem[i % shape.tagsPerTaggedItem.length];
  const tags = Array.from({ length: tagCount }, (_, k) => {
    const t = (i * 31 + k * 7919) % vocabulary;
    return t < variantTags && (i + k) % 2 === 0 ? `Bench Topic ${t}` : `bench topic ${t}`;
  });
  return { itemType: type, fields, creators, tags: [...new Set(tags)], filed: defects.filed.has(i) };
}

// A record's fields. The title draws before the abstract, so the generator's order is the order
// the fields are written in.
function syntheticFields(i, type, { seed, random, defects }) {
  const year = 1990 + (i % 37);
  const fields = { title: titleFor(i, random) };
  if (!defects.dateMissing.has(i)) fields.date = `${year}`;
  if (defects.doiSlots.has(i) || defects.paired.has(i)) fields.DOI = syntheticDoi(i, seed, defects);
  if (defects.withAbstract.has(i)) fields.abstractNote = abstractFor(random);
  if (defects.withUrl.has(i)) fields.url = `https://example.org/bench/${seed}/${i}`;
  if (defects.withExtra.has(i)) fields.extra = syntheticExtra(i, type);
  if (defects.withKey.has(i)) fields.citationKey = `bench${seed}key${i}`;
  if (VENUE_FIELD[type]) fields[VENUE_FIELD[type]] = `Venue ${word(i % 400)}`;
  return fields;
}

// The DOI of a record that carries one, in the form its slot was planted with.
function syntheticDoi(i, seed, { urlForm, invalidForm, upperForm }) {
  const doi = `10.5555/bench.${seed}.${i}`;
  if (urlForm.has(i)) return `https://doi.org/${doi}`;
  if (invalidForm.has(i)) return `not-a-doi/${seed}.${i}`;
  if (upperForm.has(i)) return doi.toUpperCase();
  return doi;
}

function syntheticExtra(i, type) {
  return type === 'preprint' ? `arXiv: ${2000 + (i % 600)}.${String(i).padStart(5, '0')}` : `bench note ${i}`;
}

// Each copy takes its original's title, date and (for a shared-DOI pair) DOI and abstract.
function copyPairedFields(records, { pairs, sharedDoiPairs }) {
  pairs.forEach(([original, copy], p) => {
    const from = records[original].fields;
    const into = records[copy].fields;
    into.title = from.title;
    into.date = from.date;
    if (p < sharedDoiPairs) {
      into.DOI = from.DOI;
      if (from.abstractNote) into.abstractNote = from.abstractNote;
      else delete into.abstractNote;
    }
  });
}

// What was planted in the records, counted from the plan and, for the DOIs, from the records.
function plantedCounts(records, { size, seed, typeCounts, pairing, defects, vocabulary }) {
  const { sharedDoiPairs, pairCount } = pairing;
  const count = (predicate) => records.filter(predicate).length;
  return {
    size,
    seed,
    itemTypes: typeCounts,
    sharedDoiPairs: Math.min(sharedDoiPairs, pairCount),
    titleYearPairs: Math.max(0, pairCount - sharedDoiPairs),
    doiUrlForm: defects.urlForm.size,
    doiInvalid: defects.invalidForm.size,
    doiUpper: defects.upperForm.size,
    dateMissing: defects.dateMissing.size,
    citationKeyField: defects.withKey.size,
    filed: defects.filed.size,
    untagged: defects.untagged.size,
    withDoi: count((r) => Boolean(r.fields.DOI)),
    tagVocabulary: vocabulary
  };
}

// The library with its attachments: each record's own, the standalone PDFs, and their planted counts.
function attachSyntheticAttachments({ records, planted }, size, seed) {
  const built = buildSyntheticAttachments(size, seed);
  records.forEach((record, i) => { record.attachments = built.perRecord[i]; });
  return { records, planted: { ...planted, attachments: built.planted }, standalone: built.standalone };
}

// ---------------------------------------------------------------------------------------------
// Synthetic attachments.
//
// Measured 2026-11-24 on the 2026-11-23 copy of the maintainer's library (185,106 regular items,
// not trashed; read-only, `immutable=1`), and on its live storage folder. Index states are Zotero
// 10.0.6's own (fulltext.js:2883 getIndexedState): a row marked synced=4 (MISSING) is unindexed,
// whatever its page counts say. Counts are allocated exactly, as for the records.
const ATTACHMENT_SHAPE = Object.freeze({
  // Regular items by how many PDFs they hold, linked URLs included.
  pdfsPerRecord: Object.freeze({
    0: 50857, 1: 116682, 2: 15226, 3: 1854, 4: 356, 5: 89, 6: 18, 7: 7, 8: 5, 10: 1, 11: 4, 12: 4,
    13: 1, 14: 1, 15: 1
  }),
  // How many non-PDF attachments a record holds, by whether it holds a PDF (3 means 3 or more).
  nonPdfPerPdfRecord: Object.freeze({ 0: 108674, 1: 22506, 2: 2499, 3: 570 }),
  nonPdfPerPdflessRecord: Object.freeze({ 0: 47549, 1: 2962, 2: 317, 3: 29 }),
  // Of 154,906 parented PDFs; the 22 linked files are counted as imported.
  pdfLinkModes: Object.freeze({ linkedURL: 31333, imported: 123573 }),
  // Of 123,755 imported PDFs, standalone ones included. Zotero never indexes a linked URL.
  importedPdfStates: Object.freeze({ full: 122805, partial: 523, unindexed: 427 }),
  // Of 33,473 parented non-PDF attachments. `importedNoFile` is an imported attachment with no type
  // and no path; `other` stands for the 1,597 spreadsheets, images, archives and plain text.
  nonPdfClasses: Object.freeze({
    htmlImported: 11498, htmlLinkedURL: 8793, importedNoFile: 5939, linkedURLUntyped: 5646, other: 1597
  }),
  // Of 11,498 imported HTML attachments; 65 MISSING, 20 unavailable and 1 partial are all "not fully
  // indexed", which is all the text getter asks (item.js:4183).
  htmlImportedStates: Object.freeze({ full: 11412, unindexed: 86 }),
  standalonePdfShare: 204 / 185106,
  // A random sample (seed 20261124) of 2,000 of 136,861 imported attachments with a stored path:
  // 16 files absent and 4 folders absent. A further 60 matched only ignoring letter case, which the
  // maintainer's case-insensitive exFAT drive serves, so they count as present.
  missingFileShare: 20 / 2000,
  // extensions.zotero.fulltext.pdfMaxPages (defaults/preferences/zotero.js:114): 511 of 524 partial
  // PDFs stop here.
  pdfMaxPages: 100,
  pdfPagesFull: Object.freeze([[0, 1], [0.1, 7], [0.25, 11], [0.5, 16], [0.75, 27], [0.9, 40], [0.99, 142], [1, 1578]]),
  pdfPagesPartial: Object.freeze([[0, 102], [0.1, 115], [0.25, 142], [0.5, 182], [0.75, 272], [0.9, 466], [0.99, 2292], [1, 4912]]),
  // `.zotero-ft-cache` sizes in bytes, a random sample (seed 20261125) of 1,987 fully indexed PDFs
  // and 600 HTML snapshots; the text is ASCII here, so bytes are characters.
  pdfTextBytes: Object.freeze([[0, 0], [0.05, 21395], [0.1, 29622], [0.2, 40531], [0.3, 47708], [0.4, 54426], [0.5, 61777],
    [0.6, 69922], [0.7, 79380], [0.8, 92676], [0.9, 115021], [0.95, 147748], [0.99, 271606], [1, 1252212]]),
  htmlTextBytes: Object.freeze([[0, 51], [0.05, 2215], [0.1, 2401], [0.2, 2649], [0.3, 2863], [0.4, 3051], [0.5, 3321],
    [0.6, 3537], [0.7, 3761], [0.8, 4074], [0.9, 17690], [0.95, 59454], [0.99, 138367], [1, 167255]])
});

// Below the floor the plugin does not fingerprint a text (core/duplicates.js:44), and reports it as
// short; mirrored here only to count what was planted.
const SHORT_TEXT_FLOOR = 100;

/**
 * The value at quantile `u` of a table of [quantile, value] pairs, interpolating linearly.
 *
 * @param {Array<Array<number>>} table ascending quantiles from 0 to 1
 * @param {number} u in [0, 1]
 * @returns {number}
 */
function quantileDraw(table, u) {
  for (let i = 1; i < table.length; i += 1) {
    const [q1, v1] = table[i];
    if (u <= q1) {
      const [q0, v0] = table[i - 1];
      return q1 === q0 ? v1 : v0 + ((u - q0) / (q1 - q0)) * (v1 - v0);
    }
  }
  return table[table.length - 1][1];
}

/**
 * Text of exactly `length` characters from the syllable vocabulary: lower-case words joined by
 * single spaces, so the plugin's normalization leaves it unchanged and its normalized length is the
 * planted one. Different seeds give different texts, so no two planted PDFs share a fingerprint.
 *
 * @param {number} length characters
 * @param {number} seed
 * @returns {string}
 */
function syntheticText(length, seed) {
  if (length <= 0) return '';
  const random = seededRandom(seed);
  const parts = [];
  // `joined` is the length of parts.join(' '): one separator fewer than words.
  let joined = -1;
  while (joined < length) {
    const next = word(Math.floor(random() * 50000));
    parts.push(next);
    joined += next.length + 1;
  }
  let text = parts.join(' ').slice(0, length);
  // A cut that lands on a space would leave trailing whitespace, which normalization trims.
  if (text.endsWith(' ')) text = `${text.slice(0, -1)}x`;
  return text;
}

/**
 * Attachments for `size` records and the standalone PDFs beside them, in ATTACHMENT_SHAPE.
 *
 * Drawn from a generator of their own, so turning attachments on changes no record.
 *
 * @param {number} size how many regular items
 * @param {number} seed the library's seed
 * @returns {{perRecord: object[][], standalone: object[], planted: object}}
 */
function buildSyntheticAttachments(size, seed) {
  const random = seededRandom((seed ^ 0x9E3779B9) >>> 0);
  const { perRecord, parented, standalone } = allocateAttachmentSlots(size, random);
  describeAttachments(parented.concat(standalone), seed, random);
  return { perRecord, standalone, planted: tallyPlantedAttachments(perRecord, parented, standalone) };
}

// Every draw from `random` below happens in the order it always has: the same size and seed must
// give the same library, or two fixtures built at different times stop being comparable.

/**
 * How many attachments each record has, and each one's class, link mode, content type and index
 * state, allocated exactly to ATTACHMENT_SHAPE.
 *
 * @param {number} size how many regular items
 * @param {function(): number} random the attachments' own generator
 * @returns {{perRecord: object[][], parented: object[], standalone: object[]}} the attachments by
 *   record, the same attachments flattened, and the standalone PDFs
 */
function allocateAttachmentSlots(size, random) {
  const shape = ATTACHMENT_SHAPE;
  const spread = (counts) => shuffled(Object.entries(counts).flatMap(([k, n]) => Array(n).fill(Number(k))), random);
  const pdfCounts = spread(allocate(size, shape.pdfsPerRecord));
  const withPdf = pdfCounts.filter((k) => k > 0).length;
  const nonPdfWith = spread(allocate(withPdf, shape.nonPdfPerPdfRecord));
  const nonPdfWithout = spread(allocate(size - withPdf, shape.nonPdfPerPdflessRecord));
  let w = 0;
  let wo = 0;
  const nonPdfCounts = pdfCounts.map((k) => (k > 0 ? nonPdfWith[w++] : nonPdfWithout[wo++]));

  const perRecord = pdfCounts.map((pdfs, i) => [
    ...Array.from({ length: pdfs }, () => ({ class: 'pdf', record: i })),
    ...Array.from({ length: nonPdfCounts[i] }, () => ({ class: null, record: i }))
  ]);
  const standalone = Array.from({ length: Math.round(size * shape.standalonePdfShare) }, () => ({ class: 'pdf', record: null }));
  const parented = perRecord.flat();

  const assign = (slots, counts, apply) => {
    const labels = shuffled(Object.entries(allocate(slots.length, counts)).flatMap(([k, n]) => Array(n).fill(k)), random);
    slots.forEach((slot, i) => apply(slot, labels[i]));
  };
  const parentedPdfs = parented.filter((a) => a.class === 'pdf');
  assign(parentedPdfs, shape.pdfLinkModes, (a, mode) => { a.linkMode = mode === 'linkedURL' ? 'linkedURL' : 'importedURL'; });
  for (const a of standalone) a.linkMode = 'importedFile';
  assign(parented.filter((a) => a.class === null), shape.nonPdfClasses, (a, kind) => { a.class = kind; });
  for (const a of parented.concat(standalone)) classifyAttachment(a);
  const importedPdfs = parentedPdfs.filter((a) => a.linkMode !== 'linkedURL').concat(standalone);
  assign(importedPdfs, shape.importedPdfStates, (a, state) => { a.state = state; });
  assign(parented.filter((a) => a.class === 'htmlImported'), shape.htmlImportedStates, (a, state) => { a.state = state; });
  return { perRecord, parented, standalone };
}

const CONTENT_TYPE_OF_CLASS = Object.freeze({
  pdf: 'application/pdf',
  htmlImported: 'text/html',
  htmlLinkedURL: 'text/html',
  other: 'application/octet-stream'
});

// The content type and link mode an attachment's class implies. A PDF's link mode was allocated
// already, so only the other classes take one here.
function classifyAttachment(a) {
  a.contentType = CONTENT_TYPE_OF_CLASS[a.class] || null;
  if (a.class === 'htmlLinkedURL' || a.class === 'linkedURLUntyped') a.linkMode = 'linkedURL';
  else if (a.class !== 'pdf') a.linkMode = 'importedURL';
}

/**
 * Give each attachment its file, its name, its URL and title, and its text and pages, in place.
 *
 * @param {object[]} all every attachment, parented first, then standalone
 * @param {number} seed the library's seed, which names the files
 * @param {function(): number} random the attachments' own generator, continued
 * @returns {void}
 */
function describeAttachments(all, seed, random) {
  const withFile = all.filter(hasSyntheticFile);
  const missing = new Set(shuffled(withFile, random).slice(0, Math.round(withFile.length * ATTACHMENT_SHAPE.missingFileShare)));
  all.forEach((a, n) => {
    a.state = a.state || null;
    describeFile(a, n, seed, missing);
    describeText(a, random);
    delete a.record;
  });
}

const SYNTHETIC_EXTENSION = Object.freeze({ pdf: 'pdf', htmlImported: 'html', other: 'bin' });

function hasSyntheticFile(a) {
  return a.linkMode !== 'linkedURL' && a.class !== 'importedNoFile';
}

function describeFile(a, n, seed, missing) {
  const hasFile = hasSyntheticFile(a);
  a.file = hasFile ? (missing.has(a) ? 'missing' : 'present') : null;
  a.filename = hasFile ? `bench-${seed}-${n}.${SYNTHETIC_EXTENSION[a.class]}` : null;
  a.url = a.linkMode === 'linkedURL' ? `https://example.org/bench/${seed}/attachment/${n}` : null;
  a.title = a.class === 'pdf' ? 'Full Text PDF' : 'Snapshot';
}

// Text for an indexed attachment, and pages for an indexed PDF: a partial PDF stops at the page
// limit, as Zotero's own indexing does.
function describeText(a, random) {
  const shape = ATTACHMENT_SHAPE;
  a.indexedPages = null;
  a.totalPages = null;
  a.textLength = null;
  a.textSeed = null;
  if (a.state !== 'full' && a.state !== 'partial') return;
  const u = random();
  a.textLength = Math.round(quantileDraw(a.class === 'pdf' ? shape.pdfTextBytes : shape.htmlTextBytes, u));
  a.textSeed = Math.floor(random() * 4294967296);
  if (a.class !== 'pdf') return;
  if (a.state === 'full') {
    a.totalPages = Math.max(1, Math.round(quantileDraw(shape.pdfPagesFull, random())));
    a.indexedPages = a.totalPages;
  } else {
    a.totalPages = Math.max(shape.pdfMaxPages + 1, Math.round(quantileDraw(shape.pdfPagesPartial, random())));
    a.indexedPages = shape.pdfMaxPages;
  }
}

/**
 * The counts a scan must report for the planted attachments.
 *
 * @param {object[][]} perRecord attachments by record
 * @param {object[]} parented the same attachments, flattened
 * @param {object[]} standalone the standalone PDFs
 * @returns {object} counts by rule, class, link mode, state and file, and the text's total length
 */
function tallyPlantedAttachments(perRecord, parented, standalone) {
  const all = parented.concat(standalone);
  const pdfsOf = (list) => list.filter((a) => a.class === 'pdf');
  const readableLength = (a) => (a.state === 'full' ? a.textLength : 0);
  const tally = (list, key) => {
    const out = {};
    for (const a of list) if (a[key] !== null) out[a[key]] = (out[a[key]] || 0) + 1;
    return out;
  };
  const parentedPdfList = pdfsOf(parented);
  return {
    total: all.length,
    parented: parented.length,
    standalonePdfs: standalone.length,
    recordsWithoutAttachment: perRecord.filter((list) => list.length === 0).length,
    recordsWithoutPdf: perRecord.filter((list) => pdfsOf(list).length === 0).length,
    recordsWithMultiplePdfs: perRecord.filter((list) => pdfsOf(list).length > 1).length,
    missingFilePdfs: parentedPdfList.filter((a) => a.file === 'missing').length,
    missingTextPdfs: parentedPdfList.filter((a) => readableLength(a) === 0).length,
    shortTextPdfs: parentedPdfList.filter((a) => readableLength(a) > 0 && readableLength(a) < SHORT_TEXT_FLOOR).length,
    classes: tally(all, 'class'),
    linkModes: tally(all, 'linkMode'),
    importedStates: tally(all, 'state'),
    files: tally(all, 'file'),
    textCharacters: all.reduce((sum, a) => sum + (a.textLength || 0), 0)
  };
}

/**
 * Write a built library into the Zotero the driver runs in, in transactions of `batchSize`.
 *
 * @param {object} rootContext the plugin object
 * @param {object} built from buildSyntheticLibrary
 * @param {object} [tuning] batchSize, onYield
 * @returns {Promise<object>} written, and fields a type does not accept, by name
 */
async function seedSyntheticLibrary(rootContext, built, { batchSize = 500, onYield = null } = {}) {
  const Zotero = getZotero(rootContext);
  const libraryID = Zotero.Libraries.userLibraryID;
  const collection = new Zotero.Collection({ libraryID, name: 'Benchmark: filed' });
  await collection.saveTx();
  const rejected = {};
  let written = 0;
  // In record order, so attachment seeding can find each record's parent.
  const parentIDs = [];
  for (let offset = 0; offset < built.records.length; offset += batchSize) {
    const batch = built.records.slice(offset, offset + batchSize);
    await Zotero.DB.executeTransaction(async () => {
      for (const record of batch) {
        const item = new Zotero.Item(record.itemType);
        item.libraryID = libraryID;
        for (const [field, value] of Object.entries(record.fields)) {
          if (!value) continue;
          const fieldID = Zotero.ItemFields.getID(field);
          if (!fieldID || !Zotero.ItemFields.isValidForType(fieldID, item.itemTypeID)) {
            rejected[`${record.itemType}.${field}`] = (rejected[`${record.itemType}.${field}`] || 0) + 1;
            continue;
          }
          item.setField(field, value);
        }
        if (record.creators.length) item.setCreators(record.creators);
        for (const tag of record.tags) item.addTag(tag);
        if (record.filed) item.setCollections([collection.id]);
        parentIDs.push(await item.save());
        written += 1;
      }
    });
    if (typeof onYield === 'function') await onYield();
  }
  return { written, rejected, parentIDs };
}

const LINK_MODE_NAME = Object.freeze({
  importedFile: 'LINK_MODE_IMPORTED_FILE',
  importedURL: 'LINK_MODE_IMPORTED_URL',
  linkedURL: 'LINK_MODE_LINKED_URL'
});

/**
 * Zotero's three full-text queues, read through its own counts (fulltext.js:1313, :1468, :1619 in
 * 10.0.6). Work left in any of them is done in the background once Zotero starts, inside whatever
 * is being measured: the 2026-11-12 copy without its index spent a whole run rebuilding it.
 *
 * @param {object} rootContext the plugin object
 * @returns {Promise<object|null>} extraction, attachmentIndex and noteIndex, or null when the host
 *   cannot say -- which is not zero
 */
async function readHostQueues(rootContext) {
  const fulltext = getZotero(rootContext)?.Fulltext;
  const readers = {
    extraction: fulltext?.getAttachmentExtractionQueueCount,
    attachmentIndex: fulltext?.getAttachmentIndexQueueCount,
    noteIndex: fulltext?.getNoteIndexQueueCount
  };
  if (Object.values(readers).some((reader) => typeof reader !== 'function')) return null;
  const out = {};
  for (const [name, reader] of Object.entries(readers)) out[name] = Number(await reader.call(fulltext));
  return out;
}

// Three passes in a row without progress end a drain, and each such pass but the last waits first:
// Zotero's own values in startQueueDrain (fulltext.js:1784-1800, 10.0.6).
const DRAIN_STALL_LIMIT = 3;
const DRAIN_STALL_WAIT_MS = 1000;

/**
 * Work Zotero's three full-text queues down to nothing, by the host's own rule for the same job
 * (startQueueDrain, fulltext.js:1747-1830 in 10.0.6; the background drain at :2015-2065 is the
 * same rule). Each processor, called with no time limit, drains its whole queue in one call
 * (:1333, :1491, :1639) -- unless another caller holds the host's single indexing flag, when it
 * returns at once having done nothing. So a pass that makes no progress is waited out and retried,
 * and only several in a row mean the queues cannot be drained. The processors run in the host's
 * order: content index, extraction, notes (:2051-2053; preferences_advanced.js:423-425).
 *
 * @param {object} rootContext the plugin object
 * @returns {Promise<{queues: object|null, passes: number, stalledPasses: number}>} the final
 *   queues (null when the host cannot report them), passes run, and checks that found no progress
 */
async function drainHostQueues(rootContext) {
  const fulltext = getZotero(rootContext).Fulltext;
  let previous = Infinity;
  let stalledInARow = 0;
  let passes = 0;
  let stalledPasses = 0;
  for (;;) {
    const queues = await readHostQueues(rootContext);
    if (!queues) return { queues, passes, stalledPasses };
    const remaining = Object.values(queues).reduce((sum, n) => sum + n, 0);
    if (remaining === 0) return { queues, passes, stalledPasses };
    if (remaining < previous) stalledInARow = 0;
    else {
      stalledPasses += 1;
      stalledInARow += 1;
      if (stalledInARow >= DRAIN_STALL_LIMIT) return { queues, passes, stalledPasses };
      await delay(rootContext, DRAIN_STALL_WAIT_MS);
    }
    previous = remaining;
    passes += 1;
    await fulltext.processAttachmentIndexQueue({});
    await fulltext.processAttachmentExtractionQueue({});
    await fulltext.processNoteIndexQueue({});
  }
}

/**
 * Zotero 10.0.6's index state of one fulltextItems row, as getIndexedState decides it
 * (fulltext.js:2883): a MISSING row is unindexed whatever its counts say; PDFs count pages, every
 * other type characters.
 *
 * @param {object|undefined} row synced, indexedPages, totalPages, indexedChars, totalChars
 * @param {boolean} isPdf whether the attachment is a PDF
 * @returns {string} 'full', 'partial' or 'unindexed'
 */
function hostIndexState(row, isPdf) {
  if (!row || Number(row.synced) === 4) return 'unindexed';
  const indexed = Number((isPdf ? row.indexedPages : row.indexedChars) || 0);
  const total = Number((isPdf ? row.totalPages : row.totalChars) || 0);
  if (!indexed) return 'unindexed';
  return indexed < total ? 'partial' : 'full';
}

function joinPath(rootContext, dir, name) {
  const pathUtils = rootContext.PathUtils || (typeof PathUtils !== 'undefined' ? PathUtils : null);
  return pathUtils?.join ? pathUtils.join(dir, name) : `${dir}/${name}`;
}

/**
 * Write the attachments of a built library, each through the route Zotero itself uses, so the
 * library ends in the state indexing leaves and with nothing left for Zotero to do later:
 *
 * - the attachment item, saved in batches like the records;
 * - a ZERO-BYTE file where the planted file is present, written before any text, because
 *   createDirectoryForItem empties the directory it makes (attachments.js, 10.0.6);
 * - the text of a fully or partly indexed attachment through the synced-content route,
 *   setItemContent then processSyncedContentNow (fulltext.js:1079, :1254), which writes the
 *   .zotero-ft-cache, the fulltextItems row and the content index in one transaction;
 * - an unindexed attachment gets no row at all, and the extraction queue then records it missing,
 *   exactly as it does for a file it cannot read (fulltext.js:1491, recordMissingContent).
 *
 * Then it drains Zotero's queues and checks that every planted index state is what Zotero reports.
 * A seed that leaves either undone fails: the measured run would otherwise do the rest.
 *
 * @param {object} rootContext the plugin object
 * @param {object} built from buildSyntheticLibrary with attachments
 * @param {object} tuning parentIDs (in record order), batchSize, onYield
 * @returns {Promise<object>} ok, failures, counts, the final queues, how the drain went, and the
 *   host's states
 */
async function seedSyntheticAttachments(rootContext, built, { parentIDs, batchSize = 500, onYield = null } = {}) {
  const planned = plannedAttachments(built, parentIDs);
  let placeholders = 0;
  let contents = 0;
  const seeded = [];
  for (let offset = 0; offset < planned.length; offset += batchSize) {
    const written = await writeAttachmentBatch(rootContext, planned.slice(offset, offset + batchSize));
    placeholders += written.placeholders;
    contents += written.contents;
    seeded.push(...written.saved);
    if (typeof onYield === 'function') await onYield();
  }

  const failures = [];
  const { queues, passes, stalledPasses } = await drainHostQueues(rootContext);
  if (!queues) failures.push("the host's full-text queues could not be read");
  else if (Object.values(queues).some((n) => n > 0)) failures.push(`the host's full-text queues did not drain: ${JSON.stringify(queues)}`);
  const { states, mismatched } = await readHostStates(rootContext, seeded);
  if (Object.keys(mismatched).length) failures.push(`index state differs from the plan: ${JSON.stringify(mismatched)}`);
  return { ok: failures.length === 0, failures, written: seeded.length, placeholders, contents, queues, drain: { passes, stalledPasses }, states };
}

// Every attachment to write, with the item its parent record was saved as; standalone PDFs last.
function plannedAttachments(built, parentIDs) {
  const planned = [];
  built.records.forEach((record, i) => {
    for (const spec of record.attachments || []) planned.push({ spec, parentID: parentIDs[i] });
  });
  for (const spec of built.standalone || []) planned.push({ spec, parentID: null });
  return planned;
}

/**
 * One batch: the items in a transaction, then each present file's placeholder, then each indexed
 * attachment's text, then the host's processing of that text.
 *
 * @param {object} rootContext the plugin object
 * @param {object[]} batch `{ spec, parentID }` pairs
 * @returns {Promise<{saved: object[], placeholders: number, contents: number}>} the saved items with
 *   their specs, and how many placeholders and texts were written
 */
async function writeAttachmentBatch(rootContext, batch) {
  const Zotero = getZotero(rootContext);
  const libraryID = Zotero.Libraries.userLibraryID;
  const saved = [];
  await Zotero.DB.executeTransaction(async () => {
    for (const { spec, parentID } of batch) {
      const item = newAttachmentItem(Zotero, spec, parentID, libraryID);
      await item.save();
      saved.push({ item, spec });
    }
  });
  const placeholders = await writePlaceholders(rootContext, saved);
  const contents = await writeIndexedText(Zotero, saved, libraryID);
  // Per batch, so the .zotero-ft-unprocessed files never hold more than one batch's text.
  await Zotero.Fulltext.processSyncedContentNow();
  return { saved, placeholders, contents };
}

function newAttachmentItem(Zotero, spec, parentID, libraryID) {
  const item = new Zotero.Item('attachment');
  item.libraryID = libraryID;
  if (parentID !== null) item.parentID = parentID;
  item.attachmentLinkMode = Zotero.Attachments[LINK_MODE_NAME[spec.linkMode]];
  if (spec.contentType) item.attachmentContentType = spec.contentType;
  if (spec.filename) item.attachmentPath = `storage:${spec.filename}`;
  item.setField('title', spec.title);
  if (spec.url) item.setField('url', spec.url);
  return item;
}

async function writePlaceholders(rootContext, saved) {
  const Zotero = getZotero(rootContext);
  let written = 0;
  for (const { item, spec } of saved) {
    if (spec.file !== 'present') continue;
    const dir = await Zotero.Attachments.createDirectoryForItem(item);
    await Zotero.File.putContentsAsync(joinPath(rootContext, dir, spec.filename), '');
    written += 1;
  }
  return written;
}

async function writeIndexedText(Zotero, saved, libraryID) {
  let written = 0;
  for (const { item, spec } of saved) {
    if (spec.state !== 'full' && spec.state !== 'partial') continue;
    const content = syntheticText(spec.textLength, spec.textSeed);
    const stats = spec.class === 'pdf'
      ? { indexedPages: spec.indexedPages, totalPages: spec.totalPages }
      : { indexedChars: content.length, totalChars: content.length };
    await Zotero.Fulltext.setItemContent(libraryID, item.key, { content, ...stats }, 0);
    written += 1;
  }
  return written;
}

/**
 * Every planted index state, as Zotero now reports it.
 *
 * @param {object} rootContext the plugin object
 * @param {object[]} seeded the saved items with their specs
 * @returns {Promise<{states: object, mismatched: object}>} the host's states, and each planned
 *   state the host disagrees with, as `planned->host` counts
 */
async function readHostStates(rootContext, seeded) {
  const Zotero = getZotero(rootContext);
  const withState = seeded.filter(({ spec }) => spec.state !== null);
  const rows = new Map();
  for (let offset = 0; offset < withState.length; offset += 500) {
    const ids = withState.slice(offset, offset + 500).map(({ item }) => item.id);
    const found = await Zotero.DB.queryAsync(
      `SELECT itemID, synced, indexedPages, totalPages, indexedChars, totalChars FROM fulltextItems WHERE itemID IN (${ids.map(() => '?').join(', ')})`,
      ids
    );
    for (const row of found || []) rows.set(Number(row.itemID), row);
  }
  const states = { full: 0, partial: 0, unindexed: 0 };
  const mismatched = {};
  for (const { item, spec } of withState) {
    const state = hostIndexState(rows.get(item.id), spec.class === 'pdf');
    states[state] += 1;
    if (state !== spec.state) mismatched[`${spec.state}->${state}`] = (mismatched[`${spec.state}->${state}`] || 0) + 1;
  }
  return { states, mismatched };
}

// ---------------------------------------------------------------------------------------------
// The stall sampler: how late a short timer on the main thread fires. A timer that should fire
// every `intervalMs` and fires N ms late means the main thread could not answer anything -- a
// click, a repaint -- for those N ms. This is the event-loop-lag measure Node exposes as
// perf_hooks.monitorEventLoopDelay; Gecko has no built-in equivalent for a chrome window, so the
// sampler is the timer itself.

/**
 * @param {object} clock now, setTimeout, clearTimeout -- the main window's own
 * @returns {{start: function, mark: function, since: function, stop: function(): number[]}}
 *   since and stop return each tick's lateness, ms, including the pending tick's when it is
 *   already overdue
 */
function createLagSampler({ now, setTimeout, clearTimeout, intervalMs = 20 }) {
  let late = [];
  let timer = null;
  let due = 0;
  const tick = () => {
    const at = now();
    late.push(Math.max(0, at - due));
    due = at + intervalMs;
    timer = setTimeout(tick, intervalMs);
  };
  // A tick that is already overdue is a reading, not a timer still to come. A stall is recorded
  // by the first tick to run after it, and a tick is a timer: it runs only once the thread is
  // free, after any window that ends on the stall has been read. Without this, such a stall is
  // recorded by no one. Two windows end that way: one closed by a timer due before the tick (the
  // stall holds both, and the earlier-due one runs first), and one read the moment a promise
  // resolves (microtasks run before any timer).
  const overdue = () => {
    const overdueMs = timer === null ? 0 : now() - due;
    return overdueMs > 0 ? [overdueMs] : [];
  };
  return {
    start() {
      late = [];
      due = now() + intervalMs;
      timer = setTimeout(tick, intervalMs);
    },
    // A window of interest (one notice delivery) read off this sampler rather than a
    // second one: another sampler would both perturb the thread it measures and see nothing of
    // the stalls between the windows. Reading the overdue tick here records nothing: the tick
    // still runs and is the run's one reading of that stall.
    mark: () => late.length,
    since: (from) => [...late.slice(from), ...overdue()],
    stop() {
      late.push(...overdue());
      if (timer !== null) clearTimeout(timer);
      timer = null;
      return late.slice();
    }
  };
}

/**
 * Count and time the items list's own re-sorts during an apply, the way the sort repro does.
 *
 * `collectionViewItemTree.notify` asks for a sort on an item notice and `itemTree._sort` does it
 * from an empty key cache, so this is the term the upstream proposal is about. Counting
 * it separates "a commit that re-sorted a 184,918-row list" from "a commit that did not" -- and
 * our per-commit figure is 3.5x cheaper than that proposal's curve predicts, which is only
 * explicable if one of those two things is not what we think.
 *
 * @param {object} rootContext the plugin object
 * @param {object} tuning now
 * @returns {object} stop() -> {viewSorts, viewSortMs}, having put the list back as it was
 */
function instrumentViewSorts(rootContext, { now }) {
  // getZotero, not rootContext.Zotero: in the real plugin the live Zotero is the sandbox global
  // and `rootContext.Zotero` is unset, so reading it directly found nothing and a whole run came
  // back "not instrumented" while the unit test passed -- the test had set rootContext.Zotero and
  // so exercised a branch the product never takes.
  const provider = getZotero(rootContext)?.getMainWindow?.()?.ZoteroPane?.itemsView?.rowProvider;
  if (!provider || typeof provider._sort !== 'function') {
    // read() is null, never a zero reading: a phase credited with "0 sorts" because nothing was
    // watching reads as a phase that does not sort, which is the opposite of not knowing.
    return { read: () => null, stop: () => ({ viewSorts: null, viewSortMs: null }) };
  }
  const original = provider._sort;
  let viewSorts = 0;
  let viewSortMs = 0;
  provider._sort = function instrumentedSort(...args) {
    const started = now();
    try {
      return original.apply(this, args);
    } finally {
      viewSorts += 1;
      viewSortMs += now() - started;
    }
  };
  return {
    // The running totals, so a caller can take a delta across a phase and say where the sorts
    // happened. The counters are global to the apply; only the differences attribute them.
    read: () => ({ sorts: viewSorts, ms: viewSortMs }),
    stop() {
      provider._sort = original;
      return { viewSorts, viewSortMs };
    }
  };
}

/**
 * Time the host's own observer dispatch, so a commit's seconds can be split in two.
 *
 * `Zotero.Notifier.commit` does two things of its own before any observer runs: it merges every
 * queue it was handed into one event per type and event (`notifier.js:334-359`, 10.0.6, whose
 * `_mergeEvent` re-allocates the id array once per queue at `:230`), then de-duplicates the merged
 * ids with an `indexOf` per id and an `await Zotero.Items.getAsync(id)` for every `modify`
 * (`:403-421`). Only then does it call `this.trigger` once per type and event (`:441-452`), which
 * is where the views are.
 *
 * So wrapping `trigger` measures the views' half directly, and whatever the commit spent outside
 * it is the merge and the de-duplication: the half nothing had measured, and the half that grows
 * with the number of QUEUES rather than with the number of ids. A whole apply's delivery cost
 * 4,356 ms of which its two re-sorts were 0.1 s, so ~4.2 s of it was neither.
 *
 * @param {object} rootContext the plugin object
 * @param {object} tuning now
 * @returns {object} available, read() -> the running totals or null, and stop(), which puts the
 *   notifier back as it was
 */
function instrumentNoticeTriggers(rootContext, { now }) {
  // getZotero, not rootContext.Zotero: in the real plugin the live Zotero is the sandbox global.
  const Notifier = getZotero(rootContext)?.Notifier;
  if (!Notifier || typeof Notifier.trigger !== 'function') {
    // Null, never zero. A commit credited with 0 ms of observers reads as a commit that was all
    // merge, which is a finding -- the opposite of not having measured it.
    return { available: false, read: () => null, stop: () => ({ triggers: null, triggerMs: null }) };
  }
  const original = Notifier.trigger;
  let triggers = 0;
  let triggerMs = 0;
  // A row per event and type, because one figure for five notices cannot say which of them costs
  // the apply its seconds, and the apply's five are nothing like each other: 5,000
  // `collection-item` adds beside 55 citation-key edits. The event and type are stored in the row
  // rather than parsed back out of the key, so a type containing the separator could not mislead.
  const byKey = new Map();
  // A call per trigger, and the notices currently executing, innermost last. A commit dispatches
  // one trigger per type and event in a loop, so a count of notices cannot tell a second
  // `modify`/`item` raised BY AN OBSERVER's own write from one the commit raised itself -- and
  // one measured run saw five triggers against four queued pairs, so one of them was the former.
  //
  // The stack of keys is only correct while notices nest serially, which is how the host runs them
  // (`notifier.js:441-452` awaits each trigger, and an observer's own trigger is awaited inside
  // its notify). Overlapping triggers would confuse the depth, which is why each call also records
  // the frames that raised it: those are evidence that does not depend on the counter.
  const executing = [];
  const calls = [];
  // Bounded, because this rides inside the measured commit: a run that raised thousands would cost
  // the thing it is measuring. One apply's commit raises a handful.
  const CALL_LIMIT = 64;
  Notifier.trigger = async function instrumentedTrigger(event, type, ids, ...rest) {
    const key = `${event}/${type}`;
    // Read before this call joins the stack: the notice it fired inside, or null at the top.
    const raisedInside = executing.length ? executing[executing.length - 1] : null;
    const depth = executing.length;
    const origin = framesAbove();
    executing.push(key);
    const named = idCount(ids);
    // Recorded on ENTRY and timed on exit, so the list reads in the order the notices were RAISED.
    // Pushing it in the `finally` ordered them by completion instead, which puts a nested notice
    // before the one it fired inside -- the reverse of the story the list exists to tell. `ms` is
    // null until it closes, so a call still running is visibly unfinished rather than free.
    const call = { event, type, ids: named, ms: null, depth, raisedInside, origin };
    if (calls.length < CALL_LIMIT) calls.push(call);
    const started = now();
    try {
      return await original.call(this, event, type, ids, ...rest);
    } finally {
      executing.pop();
      const spent = now() - started;
      triggers += 1;
      // Only the OUTERMOST trigger's time adds to the dispatch total: a nested one is already
      // inside its parent's measured span, and adding both double-counts it. A real run reported
      // commit 809 ms against observers 812 ms, which made `mergeMs = commit - observers` negative
      // -- an impossible number, and the only reason the double-count was found. The nested call
      // keeps its own figure in the call list, where it attributes rather than totals.
      if (depth === 0) triggerMs += spent;
      call.ms = spent;
      // Per notice, every call counts, nested included: this answers "what did this notice cost",
      // and a nested notice IS a cost of its type. It is therefore not a partition of the dispatch
      // total above, and the two must not be expected to sum to the same number.
      addToNoticeRow(byKey, key, { event, type, spent, ids });
    }
  };
  return {
    available: true,
    // The running totals, so a caller can take a delta across one commit or one phase. Copied by
    // value: a reading that handed back the live rows would have every delta come out at zero,
    // because the `before` would keep growing with the phase it was meant to bound.
    read: () => ({
      triggers,
      ms: triggerMs,
      byKey: copiedRows(byKey),
      calls: calls.map((call) => ({ ...call }))
    }),
    stop() {
      Notifier.trigger = original;
      return { triggers, triggerMs };
    }
  };
}

// How many ids a notice names. `trigger` takes a single id or an array and flattens it itself
// (notifier.js:118-140, 10.0.6). Counting only arrays would report 0 ids for every
// single-item notice, and a cost per item would divide by zero rather than fail.
function idCount(ids) {
  return Array.isArray(ids) ? ids.length : (ids === null || ids === undefined ? 0 : 1);
}

// The frames that raised a trigger, nearest first, with the instrument's own frames left out.
function framesAbove() {
  const frames = (new Error().stack || '').split('\n').slice(1)
    .filter((frame) => !frame.includes('instrumentedTrigger') && !frame.includes('framesAbove'));
  return frames.slice(0, 4).map((frame) => frame.trim()).join(' <- ') || null;
}

// Adds one trigger's time and ids to its event and type's row, creating the row on first sight.
function addToNoticeRow(byKey, key, { event, type, spent, ids }) {
  const row = byKey.get(key) || { event, type, triggers: 0, ms: 0, ids: 0 };
  row.triggers += 1;
  row.ms += spent;
  row.ids += idCount(ids);
  byKey.set(key, row);
}

// A map's rows as a plain object, each row copied by value.
function copiedRows(rows) {
  return Object.fromEntries([...rows].map(([key, row]) => [key, { ...row }]));
}

/**
 * The observers a plugin can reach by name, confirmed against Zotero 10.0.6.
 *
 * `Zotero.Notifier`'s `_observers` is a closure variable (`notifier.js:31`), so nothing outside the
 * notifier can enumerate them -- about thirty register for `item` alone. These five are the ones
 * reachable by a documented path, and whatever they do not account for is reported as a residual
 * rather than left implied.
 */
const NOTICE_OBSERVERS = [
  // collectionViewItemTree.jsx:660 and :1213; the items list, registered at itemTree.jsx:984.
  { name: 'items list', at: (Zotero) => Zotero?.getMainWindow?.()?.ZoteroPane?.itemsView },
  // collectionTree.jsx:77. Registered for collection, search, feed, share, group, trash and
  // bucket -- not for `item` -- so 0 ms here is a measurement rather than an absence.
  { name: 'collections tree', at: (Zotero) => Zotero?.getMainWindow?.()?.ZoteroPane?.collectionsView },
  // containers/tagSelectorContainer.jsx:50, assigned at zoteroPane.js:1652.
  { name: 'tag selector', at: (Zotero) => Zotero?.getMainWindow?.()?.ZoteroPane?.tagSelector },
  // elements/itemPane.js:65 registers the #zotero-item-pane element (zoteroPane.js:122).
  { name: 'item pane', at: (Zotero) => Zotero?.getMainWindow?.()?.ZoteroPane?.itemPane },
  // retractions.js:376, registered at :54 with priority 20, so it runs before the views.
  { name: 'retraction checker', at: (Zotero) => Zotero?.Retractions }
];

/**
 * Time each reachable observer's `notify`, so one notice's dispatch can be attributed.
 *
 * @param {object} rootContext the plugin object
 * @param {object} tuning now, and the observer table to use
 * @returns {object} found, missing, read() -> the running totals or null, and stop()
 */
function instrumentNoticeObservers(rootContext, { now, observers = NOTICE_OBSERVERS }) {
  const Zotero = getZotero(rootContext);
  const byName = new Map();
  const restore = [];
  const found = [];
  const missing = [];
  // A call per notify, because a per-observer TOTAL cannot say what froze the window. A
  // dispatch measured 1,267 ms shorter moved the worst frame gap by 46 ms, so the freeze is one
  // contiguous block; a sum over a delivery and the longest uninterrupted stretch inside it are
  // different quantities, and the one a person feels is the second.
  const calls = [];
  for (const { name, at } of observers) {
    const target = reachObserver(at, Zotero);
    if (!target || typeof target.notify !== 'function') {
      // Named as missing, never recorded as 0 ms: an observer this window does not have and one
      // that was reached and never notified are different measurements.
      missing.push(name);
      continue;
    }
    const row = { name, calls: 0, ms: 0 };
    byName.set(name, row);
    found.push(name);
    restore.push(timeObserverNotify(target, { name, row, calls, now }));
  }
  if (!found.length) {
    return { available: false, found, missing, read: () => null, stop: () => ({ observers: null }) };
  }
  return {
    available: true,
    found,
    missing,
    // Copied by value, so a delta across one delivery is not defeated by the `before` growing.
    read: () => ({
      byName: copiedRows(byName),
      calls: calls.map((call) => ({ ...call }))
    }),
    stop() {
      for (const undo of restore) undo();
      return { observers: copiedRows(byName) };
    }
  };
}

// The observer a table entry names, or null when looking it up throws.
function reachObserver(at, Zotero) {
  try {
    return at(Zotero);
  } catch {
    return null;
  }
}

const OBSERVER_CALL_LIMIT = 256;

// Wraps one observer's `notify` to time each call into its row and the call list, and returns
// what puts it back.
function timeObserverNotify(target, { name, row, calls, now }) {
  const original = target.notify;
  // Whether `notify` was the object's own property or its prototype's. Restoring a prototype
  // method by assignment would leave an own copy shadowing it for the life of the window -- the
  // instrument's own residue, invisible and permanent.
  const ownBefore = Object.prototype.hasOwnProperty.call(target, 'notify');
  target.notify = async function instrumentedNotify(...args) {
    const [event, type, ids] = args;
    // Recorded on entry and timed on exit, so the list reads in the order the observers were
    // called rather than the order they finished -- the same correction the trigger call list
    // needed, and for the same reason.
    const call = { name, event: event ?? null, type: type ?? null, ids: idCount(ids), ms: null };
    if (calls.length < OBSERVER_CALL_LIMIT) calls.push(call);
    const started = now();
    try {
      return await original.apply(this, args);
    } finally {
      const spent = now() - started;
      row.calls += 1;
      row.ms += spent;
      call.ms = spent;
    }
  };
  return () => {
    if (ownBefore) target.notify = original;
    else delete target.notify;
  };
}

// What a notice costs the items list, by how many items it names. One item takes the targeted path
// and anything more takes the full sort (collectionViewItemTree.jsx:923, :990), so a commit
// granularity trades N of the first for one of the second -- and nothing had measured the second at
// a real library's row count. 85 is the batch size the notice schedule actually reached on the real
// library; 7147 is a whole default selection in one commit.
const SORT_PROBE_SIZES = [1, 2, 8, 85, 1024, 7147];
const SORT_PROBE_REPEATS = 5;
// The two shapes a commit can have for the same ids, because they are not the same commit.
//
// The apply builds one queue per ACTION, not per change: `health-runtime.js:406` calls
// `notices?.queue()` once per action and passes that one queue to every save inside it. The count
// then comes from the selection, and a one-notice leg settles it from data rather than from
// the mechanism -- its single delivery recorded `changes: 7147`, so a default selection has one
// action per change and hands `commit` 7,147 queues. (This comment previously said "per change,
// health-runtime.js:252", which had the count right and the mechanism and the line wrong.)
//
// `commit`'s merge is per queue, so the two shapes are different commits for the same ids, and the
// merge is the term that separates them: quadratic in both, with constants about 6x apart. At
// 7,147 the per-item shape is 0.76x of naming-all; at 172,490 it is 3.15x.
//
// 🚨 **Measuring both is not a recommendation to switch, and the switch was declined.** The shape
// is part of the notice's contract rather than only its cost: `_mergeEvent` keys the merged
// `extraData` by id only when `ids.length == 1` (notifier.js:243, 10.0.6), so one queue per item
// gives the views a `data` with one key per id and one queue naming all gives them `{}` -- which
// `collectionViewItemTree.jsx:816` dereferences unguarded on its `add` + quick-search path. And the
// term is small where the product lives: the apply's own delivery spent 117 ms of 4,447 merging
// (2.6%), against 1,551 ms in a single observer call that was 85% of the unpainted window.
const SORT_PROBE_SHAPES = [
  {
    name: 'one queue naming all',
    build: (Notifier, named) => {
      const queue = new Notifier.Queue();
      Notifier.queue('modify', 'item', named, {}, queue);
      return [queue];
    }
  },
  {
    name: 'one queue per item',
    build: (Notifier, named) => named.map((id) => {
      const queue = new Notifier.Queue();
      Notifier.queue('modify', 'item', [id], {}, queue);
      return queue;
    })
  }
];
// A ceiling on the time one size may spend, because the cost this probe measures is the thing it
// is sweeping: a size naming 172,490 ids pays its commit six times over at the default repeats,
// and one such commit was measured in seconds. The budget bounds a size, never a reading -- a size
// always gets its discarded warm-up and one timed repeat, so no row is null for want of time.
const SORT_PROBE_BUDGET_MS = 60000;

/**
 * The sizes to sweep, from a comma-separated list, or the default sweep when there is none.
 *
 * Junk throws rather than being dropped: a silently shortened list sweeps a different set of sizes
 * than the one asked for, and the table it produces does not say so.
 *
 * @param {string|undefined} raw the variable's value
 * @param {number[]} fallback the sweep to use when it is unset
 * @returns {number[]} the sizes, ascending and deduplicated
 */
function parseProbeSizes(raw, fallback = SORT_PROBE_SIZES) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const sizes = String(raw).split(',').map((token) => {
    const text = token.trim();
    if (!/^[0-9]+$/.test(text) || Number(text) < 1) {
      throw new Error(`BENCH_SORT_PROBE_SIZES must be positive whole numbers separated by commas: "${raw}"`);
    }
    return Number(text);
  });
  return [...new Set(sizes)].sort((a, b) => a - b);
}

/**
 * Time a `modify`/`item` notice of each size, and the list's own sort inside it.
 *
 * Read-only: it triggers the notice a save would have triggered, with nothing changed, which is
 * what the upstream repro does. The size-1 row is the control -- it must land near the
 * per-commit figure a real apply measures, or the two are not comparable and the full-sort rows
 * must not be read beside it.
 *
 * @param {object} rootContext the plugin context, for the live Zotero
 * @param {object} tuning now and requestAnimationFrame, the sizes, the repeats and the budget
 * @returns {Promise<object>} measured, and either a reason or a row per size
 */
async function measureViewSortCost(rootContext, {
  now, requestAnimationFrame, setTimeout: schedule, sizes = SORT_PROBE_SIZES,
  shapes = SORT_PROBE_SHAPES, repeats = SORT_PROBE_REPEATS, budgetMs = SORT_PROBE_BUDGET_MS,
  at = 'unstated'
}) {
  const { view, provider, Notifier } = sortProbeHost(rootContext);
  const { reason, rowCount, ids } = sortProbeTargets(provider, Notifier, view, sizes);
  if (reason) return { at, measured: false, reason };

  const sortTally = tallyProviderSorts(provider, now);
  // The freeze as the window shows it, not only as a timer feels it. A host without rAF reports
  // the instrument absent and null readings, never 0 ms frozen: a suspended sampler and a frozen
  // window produce identical output, so the difference has to be said rather than inferred.
  const frames = createFrameSampler({ now, requestAnimationFrame });
  // The host's own dispatch, so each row says how much of its commit was the observers and how
  // much was the merge and de-duplication that run before them.
  const triggers = instrumentNoticeTriggers(rootContext, { now });
  const probe = { Notifier, ids, now, frames, triggers, sortTally, schedule, repeats, budgetMs };
  const rows = [];
  try {
    frames.start();
    for (const size of sizes) {
      for (const shape of shapes) rows.push(await probeShapeAtSize(probe, size, shape));
    }
  } finally {
    frames.stop();
    triggers.stop();
    sortTally.restore();
  }
  return {
    at,
    measured: true,
    rowCount,
    sortField: sortFieldOf(view),
    repeats,
    budgetMs,
    frames: frames.available,
    rows
  };
}

// The live items view, its row provider and the notifier, each undefined where the host has none.
function sortProbeHost(rootContext) {
  const Zotero = getZotero(rootContext);
  const view = Zotero?.getMainWindow?.()?.ZoteroPane?.itemsView;
  return { view, provider: view?.rowProvider, Notifier: Zotero?.Notifier };
}

// The rows a probe names and how many the view holds, or the reason it cannot probe this view.
function sortProbeTargets(provider, Notifier, view, sizes) {
  const refusal = sortProbeRefusal(provider, Notifier);
  if (refusal) return { reason: refusal };
  const rowCount = typeof provider.rowCount === 'number' ? provider.rowCount : null;
  const getRow = rowReader(provider, view);
  if (!rowCount || !getRow) return { reason: 'the items view does not expose its rows' };
  const ids = spreadTopLevelIDs(getRow, rowCount, sizes);
  if (!ids.length) return { reason: 'the items view held no top-level rows to name' };
  return { reason: null, rowCount, ids };
}

// Why this host's items view cannot be probed, or null when it can.
function sortProbeRefusal(provider, Notifier) {
  if (!provider || typeof provider._sort !== 'function') return 'no items view with a sort to probe';
  // The path the plugin pays, not a bare trigger: a one-item commit goes through a queue and
  // Notifier.commit (notice-delivery.js:130), which merges and applies event-level options. A
  // probe that called trigger() directly would be timing a different function than the one whose
  // cost it is quoted against.
  if (typeof Notifier?.Queue !== 'function' || typeof Notifier?.queue !== 'function' || typeof Notifier?.commit !== 'function') {
    return 'this host has no notifier queue to commit, so the plugin\'s own commit path cannot be timed';
  }
  return null;
}

// A reader of the view's rows by index: the provider's own, else the view's, else null.
function rowReader(provider, view) {
  if (typeof provider.getRow === 'function') return (index) => provider.getRow(index);
  return typeof view.getRow === 'function' ? (index) => view.getRow(index) : null;
}

// Spread across the list rather than taken from the front: a repair hits records all over a
// library, and the notify path looks each id up in the row map.
function spreadTopLevelIDs(getRow, rowCount, sizes) {
  const ids = [];
  const wanted = Math.min(Math.max(...sizes), rowCount);
  const step = Math.max(1, Math.floor(rowCount / wanted));
  for (let index = 0; index < rowCount && ids.length < wanted; index += step) {
    const ref = getRow(index)?.ref;
    if (isNameableRef(ref)) ids.push(ref.id);
  }
  return ids;
}

// A top-level item with a numeric id, which is what a `modify`/`item` notice can name.
function isNameableRef(ref) {
  return Boolean(ref) && typeof ref.id === 'number' && (typeof ref.isTopLevelItem !== 'function' || ref.isTopLevelItem());
}

// Wraps the provider's `_sort` to count and time every call, until restore() puts it back.
function tallyProviderSorts(provider, now) {
  const tally = { sortMs: 0, sorts: 0 };
  const original = provider._sort;
  provider._sort = function probedSort(...args) {
    const started = now();
    try {
      return original.apply(this, args);
    } finally {
      tally.sorts += 1;
      tally.sortMs += now() - started;
    }
  };
  tally.restore = () => { provider._sort = original; };
  return tally;
}

// The column a view is sorted by, or null for a view that does not say.
function sortFieldOf(view) {
  return typeof view.getSortField === 'function' ? view.getSortField() : null;
}

function medianOf(values) {
  return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// The gap that reveals a freeze is recorded by the FIRST frame AFTER it, which the refresh
// driver can only deliver once the thread is free -- that is, after the commit has returned.
// Reading the window the moment `commit` resolves therefore misses the one gap being measured:
// it read 0 ms of frozen window against a commit that blocked the thread for 180 ms. So wait
// for that frame, bounded, before reading the window; `elapsed` is taken before the wait, so
// nothing here lands inside the timed figure.
async function afterNextFrame(frames, schedule, before) {
  if (!frames.available) return null;
  const sleep = typeof schedule === 'function' ? schedule : setTimeout;
  for (let turn = 0; turn < 8 && frames.mark() === before; turn += 1) {
    await new Promise((resolve) => sleep(resolve, 25));
  }
  return frames.since(before);
}

// One size in one queue shape: a discarded warm-up, then up to `repeats` timed commits, as a row.
async function probeShapeAtSize(probe, size, shape) {
  const { ids, now, repeats, budgetMs } = probe;
  if (size > ids.length) {
    return {
      size, shape: shape.name, queues: null, available: ids.length, totalMs: null,
      sortMs: null, sorts: null, triggerMs: null, mergeMs: null,
      frameGapMs: null, frameGapMaxMs: null, repeatsUsed: 0, budgetSpent: false
    };
  }
  const named = ids.slice(0, size);
  const samples = { totals: [], sortTotals: [], sortCounts: [], triggerTotals: [], mergeTotals: [], worstGaps: [] };
  const shapeStarted = now();
  let budgetSpent = false;
  let queues = null;
  // One discarded run at this exact size first: the first notice of a size pays for whatever
  // the path compiles and caches, and a figure that includes that is not the steady cost.
  for (let repeat = 0; repeat <= repeats; repeat += 1) {
    const reading = await timeProbeCommit(probe, shape, named);
    queues = reading.queues;
    if (repeat === 0) continue;
    addProbeReading(samples, reading);
    // Checked after a timed repeat, so the budget can shorten a shape but never empty it.
    if (now() - shapeStarted > budgetMs && repeat < repeats) {
      budgetSpent = true;
      break;
    }
  }
  return probeRow(size, shape, { queues, available: ids.length, samples, budgetSpent });
}

// One commit of the shape's queues, timed, with the sorts, the dispatch and the frames inside it.
async function timeProbeCommit({ Notifier, now, frames, triggers, sortTally, schedule }, shape, named) {
  sortTally.sortMs = 0;
  sortTally.sorts = 0;
  // Built before the clock starts. The apply builds its queues as it works and times the
  // commit alone, so building them inside the timed region would measure the probe.
  const built = shape.build(Notifier, named);
  const queues = built.length;
  const framesBefore = frames.mark();
  const triggerBefore = triggers.read();
  const started = now();
  await Notifier.commit(built);
  const elapsed = now() - started;
  const triggerAfter = triggers.read();
  const during = await afterNextFrame(frames, schedule, framesBefore);
  return { queues, elapsed, sortMs: sortTally.sortMs, sorts: sortTally.sorts, triggerBefore, triggerAfter, during };
}

// Adds one timed commit's figures to the shape's samples.
function addProbeReading(samples, { elapsed, sortMs, sorts, triggerBefore, triggerAfter, during }) {
  samples.totals.push(elapsed);
  samples.sortTotals.push(sortMs);
  samples.sortCounts.push(sorts);
  if (triggerBefore && triggerAfter) {
    const spent = triggerAfter.ms - triggerBefore.ms;
    samples.triggerTotals.push(spent);
    samples.mergeTotals.push(elapsed - spent);
  }
  if (during !== null) samples.worstGaps.push(during.length ? Math.max(...during) : 0);
}

// A shape's row: the median of each figure, and null for a figure no repeat measured.
function probeRow(size, shape, { queues, available, samples, budgetSpent }) {
  const { totals, sortTotals, sortCounts, triggerTotals, mergeTotals, worstGaps } = samples;
  return {
    size,
    shape: shape.name,
    queues,
    available,
    totalMs: medianOf(totals),
    sortMs: medianOf(sortTotals),
    sorts: medianOf(sortCounts),
    triggerMs: triggerTotals.length ? medianOf(triggerTotals) : null,
    mergeMs: mergeTotals.length ? medianOf(mergeTotals) : null,
    frameGapMs: worstGaps.length ? medianOf(worstGaps) : null,
    frameGapMaxMs: worstGaps.length ? Math.max(...worstGaps) : null,
    repeatsUsed: totals.length,
    budgetSpent
  };
}

/**
 * Open a window on the view-sort counters, to attribute a phase's share of them.
 *
 * The probe counts every `_sort` the apply causes but says nothing about *when*; only a delta taken
 * across one phase does. Call this before the phase, then call what it returns after, and the
 * difference is that phase's sorts. With no probe every field is null, by the rule above.
 *
 * @param {object|null} sorts the view-sort probe, or null when this run has none
 * @returns {function(): {viewSorts: number|null, viewSortMs: number|null}} the delta, when called
 */
function sortsDuring(sorts) {
  const before = sorts?.read?.() ?? null;
  return () => {
    const after = sorts?.read?.() ?? null;
    if (!before || !after) return { viewSorts: null, viewSortMs: null };
    return { viewSorts: after.sorts - before.sorts, viewSortMs: after.ms - before.ms };
  };
}

/**
 * The same window on the observer-dispatch counters, so one delivery can be given its own share.
 *
 * @param {object|null} triggers the trigger instrument, or null when this run has none
 * @returns {function(): {triggers: number|null, triggerMs: number|null, byNotice: object[]|null}}
 *   the delta, when called -- the totals and a row per event and type, dearest first
 */
function triggersDuring(triggers) {
  const before = triggers?.read?.() ?? null;
  return () => {
    const after = triggers?.read?.() ?? null;
    // Null, not an empty list: a commit reported as having dispatched no notices is a finding
    // about the product, where this is the absence of an instrument.
    if (!before || !after) return { triggers: null, triggerMs: null, byNotice: null, nested: null };
    // The notices an observer raised inside another, during THIS delivery. Null with no
    // instrument, never an empty list, which would read as "none were raised".
    const nested = after.calls.slice(before.calls.length).filter((call) => call.depth > 0);
    const byNotice = [];
    for (const [key, row] of Object.entries(after.byKey)) {
      const was = before.byKey[key] || { triggers: 0, ms: 0, ids: 0 };
      const spent = { triggers: row.triggers - was.triggers, ms: row.ms - was.ms, ids: row.ids - was.ids };
      if (spent.triggers > 0) byNotice.push({ event: row.event, type: row.type, ...spent });
    }
    // Dearest first, which is the row a reader acts on.
    byNotice.sort((a, b) => b.ms - a.ms);
    return { triggers: after.triggers - before.triggers, triggerMs: after.ms - before.ms, byNotice, nested };
  };
}

/**
 * The same window on the per-observer counters, for one delivery.
 *
 * @param {object|null} observers the observer instrument, or null when this run has none
 * @returns {function(): {byObserver: object[]|null}} the delta, dearest first
 */
function observersDuring(observers) {
  const before = observers?.read?.() ?? null;
  return () => {
    const after = observers?.read?.() ?? null;
    if (!before || !after) return { byObserver: null, observerCalls: null, longestObserverCallMs: null };
    // This delivery's calls, dearest first: the first row is the block a person would have felt.
    const observerCalls = after.calls.slice(before.calls.length).sort((a, b) => (b.ms || 0) - (a.ms || 0));
    const byObserver = Object.entries(after.byName).map(([name, row]) => ({
      name,
      calls: row.calls - (before.byName[name]?.calls || 0),
      ms: row.ms - (before.byName[name]?.ms || 0)
    }));
    byObserver.sort((a, b) => b.ms - a.ms);
    return {
      byObserver,
      observerCalls,
      // Stated, not left to the reader to pick out of the list: this is the figure that belongs
      // beside the delivery's worst frame gap. Null rather than 0 when nothing was called, since a
      // zero would read as "nothing blocked".
      longestObserverCallMs: observerCalls.length ? (observerCalls[0].ms ?? null) : null
    };
  };
}

/**
 * Record what each notice delivery cost. The hook is already there: the batcher calls
 * `runtime.deliverNotices(queues, trigger)` once and hands back what the delivery reported --
 * mergedMs and commits (plugin/modules/health-runtime.js:269, plugin/modules/notice-delivery.js:39).
 * So the benchmark wraps that one call and adds nothing to the apply itself; the per-rule timing
 * stays exactly as it was.
 *
 * The one-item and idle-period fields this used to carry (items, longestItemMs, itemsMs, waitMs,
 * idleRequests, longestIdleGapMs, maxRoomOfferedMs, maxRejectedRoomMs, paced) measured a delivery
 * that split a batch into one commit per item and paced them. Three versions of that schedule were
 * measured and all of them paid one full re-sort of the list per item announced, so the split is
 * gone and so are its instruments.
 *
 * @param {object} runtime the apply runtime, wrapped in place
 * @param {object} tuning now, the run's lag sampler when one is running, and the view-sort probe
 *   when there is one, so each delivery says how much of the apply's sorting happened inside it
 * @returns {object} instrumented, and either a reason or the rows filled in as the apply runs
 */
function instrumentNoticeDeliveries(runtime, { now, sampler = null, sorts = null, frames = null, triggers = null, observers = null }) {
  if (typeof runtime.deliverNotices !== 'function') {
    // Not zero deliveries: this host holds no notices, so the apply notifies at each commit and
    // there is nothing of this kind to measure. A 0 here would read as "the notices were free".
    return { instrumented: false, reason: 'this host holds no notices: the apply notifies at each commit' };
  }
  const rows = [];
  const deliver = runtime.deliverNotices;
  runtime.deliverNotices = async (queues, trigger) => {
    const mark = sampler ? sampler.mark() : null;
    const frameMark = frameMarkOf(frames);
    const sorted = sortsDuring(sorts);
    const dispatched = triggersDuring(triggers);
    const attributed = observersDuring(observers);
    const started = now();
    const reported = await deliver(queues, trigger);
    const dispatch = dispatched();
    const perObserver = attributed();
    rows.push({
      ...sorted(),
      ...dispatch,
      ...perObserver,
      observerResidualMs: observerResidualMs(dispatch, perObserver),
      mergeMs: deliveryMergeMs(dispatch, reported),
      trigger: trigger ?? null,
      changes: Array.isArray(queues) ? queues.length : null,
      ms: now() - started,
      mergedMs: reportedFigure(reported, 'mergedMs'),
      commits: reportedFigure(reported, 'commits'),
      stallMs: mark === null ? null : Math.max(0, ...sampler.since(mark)),
      // What a person would have seen: the longest stretch with no frame painted, inside this
      // delivery's own window rather than the run's.
      //
      // This window is read the moment the delivery resolves, which depends on a frame landing
      // before then -- and a freeze's gap is only recorded by the first frame AFTER it. That held
      // for the one-notice apply by measurement, not by luck of phrasing: its delivery's gap came
      // in at 2,292.8 ms against 2,272.9 ms of lateness, 19.9 ms LARGER, so the revealing frame
      // arrived inside the window, during the ~2.8 s of commit that follows the block. A delivery
      // that returned the instant its block ended would read 0 ms frozen instead; the sort-cost
      // probe, whose commits do end there, waits for that frame explicitly (afterNextFrame).
      // No wait is inserted here: it would sit inside the apply this is measuring.
      frameGapMs: frameMark === null ? null : Math.max(0, ...frames.since(frameMark))
    });
    return reported;
  };
  return { instrumented: true, rows };
}

// Null when no frame sampler was threaded, and null again when the window has no
// requestAnimationFrame: a frame gap of 0 would read as a window that never froze.
function frameMarkOf(frames) {
  return frames?.available ? frames.mark() : null;
}

// What the observers this plugin cannot reach cost: the dispatch total less the named ones.
// Null unless BOTH instruments ran, because a residual with nothing named is the whole
// dispatch wearing a different label.
function observerResidualMs(dispatch, perObserver) {
  return dispatch.triggerMs === null || perObserver.byObserver === null
    ? null
    : dispatch.triggerMs - perObserver.byObserver.reduce((acc, row) => acc + row.ms, 0);
}

// What the commit spent before any observer ran: the merge of however many queues it was
// handed, and the de-duplication of the ids they named (notifier.js:334-421, 10.0.6). Null
// with no instrument, never the whole commit: crediting an unmeasured dispatch to the merge
// would read as a finding.
function deliveryMergeMs(dispatch, reported) {
  return dispatch.triggerMs === null || reported?.mergedMs === undefined || reported?.mergedMs === null
    ? null
    : reported.mergedMs - dispatch.triggerMs;
}

// One figure the delivery reported about itself, or null when it reported none.
function reportedFigure(reported, name) {
  return reported?.[name] ?? null;
}

// The sum of a field over the rows that measured it, or null when none did.
function sumWhereMeasured(rows, field) {
  return rows.some((row) => row[field] !== null)
    ? rows.reduce((acc, row) => acc + (row[field] || 0), 0)
    : null;
}

// The largest value of a field over the rows that measured it, or null when none did.
function maxWhereMeasured(rows, field) {
  return rows.some((row) => row[field] !== null)
    ? rows.reduce((acc, row) => Math.max(acc, row[field] || 0), 0)
    : null;
}

// How many deliveries each trigger asked for, with an unnamed trigger counted as 'unnamed'.
function countByTrigger(rows) {
  const byTrigger = {};
  for (const { trigger } of rows) byTrigger[trigger ?? 'unnamed'] = (byTrigger[trigger ?? 'unnamed'] || 0) + 1;
  return byTrigger;
}

/**
 * @param {object} collected what instrumentNoticeDeliveries returned
 * @param {number|null} betweenMs the apply's total less its transactions
 * @returns {object} the per-delivery rows, the delivery totals, and what is left unaccounted
 */
function summarizeDeliveries(collected, betweenMs) {
  if (!collected.instrumented) return collected;
  const { rows } = collected;
  const noticeMs = rows.reduce((acc, row) => acc + row.ms, 0);
  const byTrigger = countByTrigger(rows);
  return {
    instrumented: true,
    deliveries: rows.length,
    noticeMs,
    // betweenMs is a residual, so this is what nothing has measured yet: the progress window's
    // redraws and the apply's own bookkeeping, still together.
    unaccountedMs: betweenMs === null ? null : betweenMs - noticeMs,
    // The delivery happens after the transactions, so it cannot cost more than the gap between
    // them. If it does, it ran while one was open -- which is not allowed, and a test asserts
    // against. A quietly negative number here would read as rounding.
    overlapsTransaction: betweenMs !== null && betweenMs - noticeMs < 0,
    // How many commits the whole apply made. One per delivery, and one delivery per apply, is the
    // design; a run reporting more has lost the thing it was changed for.
    commits: rows.reduce((acc, row) => acc + (row.commits || 0), 0),
    // Stated, not left to the reader's arithmetic: what the delivery's own figures do not cover.
    unexplainedMs: rows.reduce((acc, row) => acc + row.ms - (row.mergedMs || 0), 0),
    // The commits' two halves across the whole apply, with the same absence discipline as the
    // stalls below: a run that threaded no trigger instrument says so rather than reporting that
    // the observers were free.
    triggerMs: sumWhereMeasured(rows, 'triggerMs'),
    mergeMs: sumWhereMeasured(rows, 'mergeMs'),
    // A stall no sampler was given to measure is not a stall of zero. The run path went a whole
    // leg without threading one, and the report read "longest stall: 0 ms" while the run's own
    // sampler had seen 2.9 s.
    longestStallMs: maxWhereMeasured(rows, 'stallMs'),
    // The same discipline for frames: a run with no frame sampler, or a window whose frames were
    // suspended, reports absence rather than a window that never froze.
    longestFrameGapMs: maxWhereMeasured(rows, 'frameGapMs'),
    // How much of the apply's sorting the host did inside a delivery. Without this the sorts are
    // one global count, and which phase pays for them is an inference: the first reading of them
    // was argued from a rule whose transaction was too short to contain a sort, not measured.
    viewSorts: sumWhereMeasured(rows, 'viewSorts'),
    viewSortMs: sumWhereMeasured(rows, 'viewSortMs'),
    byTrigger,
    rows
  };
}

// A stall is any tick more than STALL_MS late: the Long Tasks API and RAIL both draw the line for a
// task that delays input at 50 ms.
const STALL_MS = 50;

/**
 * @param {number[]} late each tick's lateness in ms
 * @returns {object} samples, p50Ms, p99Ms, maxMs, over100, over1000, stalledMs (total lateness of stalls)
 */
function summarizeLateness(late = []) {
  const sorted = late.slice().sort((a, b) => a - b);
  const quantile = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] : 0);
  return {
    samples: late.length,
    p50Ms: quantile(0.5),
    p99Ms: quantile(0.99),
    maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
    over100: late.filter((ms) => ms > 100).length,
    over1000: late.filter((ms) => ms > 1000).length,
    stalledMs: late.filter((ms) => ms > STALL_MS).reduce((acc, ms) => acc + ms, 0)
  };
}

/**
 * Record the gap between consecutive animation frames, so a freeze can be reported as frames the
 * window did not paint rather than as a timer that was late.
 *
 * The lag sampler says the event loop was blocked; this says the window stopped painting, which is
 * what a person sees. Same shape as `createLagSampler` on purpose -- start/mark/since/stop -- so
 * the apply threads this one through `sampled()` alongside it and a single notice delivery's
 * window is read off it rather than from a second sampler.
 *
 * **`available: false` and null readings, never zero frames.** Gecko suspends `requestAnimationFrame`
 * for a window it treats as hidden, so "0 frames" is exactly what a suspended instrument and a
 * frozen window have in common. A null says the instrument did not run; `runFrameControl` is what
 * tells the two apart before any figure is believed.
 *
 * @param {object} host now, setTimeout, clearTimeout and requestAnimationFrame -- the measured
 *   window's own
 * @returns {object} available, start(), mark(), since(from), stop() -> the gaps in ms, or null
 */
function createFrameSampler({ now, requestAnimationFrame }) {
  if (typeof requestAnimationFrame !== 'function') {
    return { available: false, start() {}, mark: () => null, since: () => null, stop: () => null };
  }
  let gaps = [];
  let last = null;
  let running = false;
  const frame = () => {
    if (!running) return;
    const at = now();
    if (last !== null) gaps.push(at - last);
    last = at;
    requestAnimationFrame(frame);
  };
  return {
    available: true,
    start() {
      gaps = [];
      last = null;
      running = true;
      requestAnimationFrame(frame);
    },
    mark: () => gaps.length,
    since: (from) => gaps.slice(from),
    stop() {
      running = false;
      return gaps.slice();
    }
  };
}

// A gap a person would notice. 100 ms is the RAIL figure for "feels instant"; the two above it are
// there because the freeze being measured is seconds long, and a count of gaps over 100 ms cannot
// tell thirty flickers from one freeze.
const NOTICEABLE_FRAME_GAP_MS = 100;

/**
 * Summarize frame gaps. Not `summarizeLateness`: a 16.7 ms gap is a painting window where 16.7 ms
 * of lateness is a late timer, so its `stalledMs` (everything over 50 ms) does not transfer.
 *
 * @param {number[]|null} gaps what the frame sampler returned
 * @returns {object|null} frames, the tail, the buckets, and the total time in noticeable gaps
 */
function summarizeFrameGaps(gaps) {
  if (!gaps) return null;
  const sorted = gaps.slice().sort((a, b) => a - b);
  const quantile = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] : 0);
  return {
    frames: gaps.length,
    p50Ms: quantile(0.5),
    p99Ms: quantile(0.99),
    maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
    over100: gaps.filter((ms) => ms > 100).length,
    over500: gaps.filter((ms) => ms > 500).length,
    over1000: gaps.filter((ms) => ms > 1000).length,
    // What the window was visibly frozen for, which a count of gaps cannot say.
    frozenMs: gaps.filter((ms) => ms > NOTICEABLE_FRAME_GAP_MS).reduce((acc, ms) => acc + ms, 0)
  };
}

/**
 * Prove the frame sampler on the window it will measure, before any measurement.
 *
 * Two ways it reads a freeze that is not there, and each needs its own check: a window whose frames
 * are suspended paints nothing and shows no long gaps either, and a window that paints must show a
 * deliberate block as one gap at least that long.
 *
 * @param {object} clock now, setTimeout, clearTimeout and requestAnimationFrame
 * @param {object} [tuning] idleMs, busyMs
 * @returns {Promise<object>} the idle and busy summaries, whether it passed, and why not
 */
async function runFrameControl(clock, { requestAnimationFrame = clock.requestAnimationFrame, idleMs = 1000, busyMs = 500 } = {}) {
  const wait = (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms));
  const sampler = createFrameSampler({ ...clock, requestAnimationFrame });
  if (!sampler.available) {
    return { available: false, passed: false, reason: 'this window has no requestAnimationFrame', idle: null, busy: null };
  }
  sampler.start();
  await wait(idleMs);
  const idle = summarizeFrameGaps(sampler.stop());

  const busySampler = createFrameSampler({ ...clock, requestAnimationFrame });
  busySampler.start();
  await wait(32);
  const until = clock.now() + busyMs;
  while (clock.now() < until) { /* a deliberate freeze: the control */ }
  await wait(64);
  const busy = summarizeFrameGaps(busySampler.stop());

  // At least two frames in the idle stretch, or there is nothing to compare: one frame yields no
  // gap at all, and zero frames is the suspended case this exists to catch.
  if (idle.frames < 2) {
    return { available: true, passed: false, reason: `no frames arrived while idle (${idle.frames})`, idle, busy };
  }
  if (busy.maxMs < busyMs * 0.8) {
    return {
      available: true,
      passed: false,
      reason: `a ${busyMs} ms block read as a ${busy.maxMs.toFixed(0)} ms gap`,
      idle,
      busy
    };
  }
  return { available: true, passed: true, reason: null, idle, busy };
}

/**
 * The positive control's verdict: a busy stretch of `busyMs` must show as a tick at least that
 * late, less the at most one interval the next tick could already have been due within.
 *
 * @returns {boolean} whether the sampler saw the stall it was shown
 */
function samplerControlPasses({ busyMs, intervalMs, maxLatenessMs }) {
  return maxLatenessMs >= busyMs - intervalMs;
}

/**
 * Wait until the main thread goes a whole window with no stall (no tick more than STALL_MS late),
 * so nothing is timed while the host is still doing its own work. Gives up after `maxWaitMs`.
 *
 * @param {object} clock now, setTimeout, clearTimeout -- the main window's own
 * @param {object} [tuning] windowMs, intervalMs, maxWaitMs
 * @returns {Promise<object>} whether it went quiet, how long that took, and each window's summary
 */
async function waitForQuietThread(clock, { windowMs = 1000, intervalMs = 20, quietWindows = 3, maxWaitMs = 120000 } = {}) {
  const started = clock.now();
  const windowSummaries = [];
  let consecutive = 0;
  for (;;) {
    const sampler = createLagSampler({ ...clock, intervalMs });
    sampler.start();
    await new Promise((resolve) => clock.setTimeout(resolve, windowMs));
    const summary = summarizeLateness(sampler.stop());
    windowSummaries.push(summary);
    consecutive = summary.maxMs <= STALL_MS ? consecutive + 1 : 0;
    const waitedMs = clock.now() - started;
    const result = { waitedMs, windows: windowSummaries.length, consecutiveQuietWindows: consecutive, windowSummaries };
    if (consecutive >= quietWindows) return { quiet: true, ...result };
    if (waitedMs >= maxWaitMs) return { quiet: false, ...result };
  }
}

/**
 * Settle until the sampler control itself passes, rather than until a heuristic says the thread
 * looks quiet.
 *
 * `waitForQuietThread` stops after three consecutive windows with no stall, and on 2026-11-19 its
 * OWN window summaries refuted that rule. On the 389,539-item library its eight windows ran
 * maxMs 502, 587, 616, 21, 91, 17, 0.5, 0.3 ms -- so window 4 was clean and window 5 was not --
 * and the sampler control 8 s later saw 63.5 ms and refused a 23-minute run. The host's remaining
 * startup work arrives in decaying bursts, so no fixed number of clean windows is a stopping rule:
 * a clean window does not predict the next one. The control is the criterion the run is judged on,
 * so it is what terminates the settle.
 *
 * A within-run A/B from that leg excludes time-since-work as the axis: the control that PASSED ran
 * with no gap at all, immediately after 616 s of probe work (0.47 ms idle max), while the one that
 * failed sat 8 s after the items view loaded. What the settle is waiting out is the host's startup,
 * not work in general.
 *
 * This NEVER accepts a thread the control rejects. When the budget runs out it returns the failing
 * control and `assessRun` refuses the run exactly as before, so the change converts a doomed
 * 23-minute run into a bounded wait or an early refusal and nothing else.
 *
 * @param {object} clock now, setTimeout, clearTimeout -- the main window's own
 * @param {object} [tuning] quietTuning, controlTuning, maxWaitMs, and the two injectable steps
 * @returns {Promise<object>} the last quiet wait and control, every attempt, and the total waited
 */
async function settleUntilControlPasses(clock, {
  quietTuning = {}, controlTuning = {}, maxWaitMs = 120000,
  waitForQuiet = waitForQuietThread, runControl = runSamplerControl, note = null
} = {}) {
  return settleAttempts(clock, { quietTuning, controlTuning, maxWaitMs, waitForQuiet, runControl, note });
}

// The settle's loop: a quiet wait and a control per attempt, until the control passes, cannot
// run, or the budget is spent.
async function settleAttempts(clock, { quietTuning, controlTuning, maxWaitMs, waitForQuiet, runControl, note }) {
  const started = clock.now();
  const attempts = [];
  let quietThread = null;
  let control = null;
  for (;;) {
    const leftMs = maxWaitMs - (clock.now() - started);
    // Both phases keep their own note, emitted per ATTEMPT rather than once. The progress file's
    // wall-clock stamps are what located this leg's failure in time -- the control ran 8.1 s after
    // the quiet wait, which is how the 63.5 ms was tied to the startup rather than to another
    // session's load -- so collapsing the two into one note would have removed the instrument that
    // diagnosed the defect this function fixes. A retry shows up as the pair appearing again.
    if (note) note('wait for a quiet main thread');
    quietThread = await waitForQuiet(clock, { ...quietTuning, maxWaitMs: Math.max(0, leftMs) });
    if (note) note('sampler control');
    control = await runControl(clock, controlTuning);
    attempts.push(settleAttempt(clock.now() - started, quietThread, control));
    if (isSettleOver(control, () => clock.now() - started >= maxWaitMs)) break;
  }
  return { quietThread, control, attempts, settledMs: clock.now() - started };
}

// One attempt's record: when it ended, and what the quiet wait and the control said.
function settleAttempt(atMs, quietThread, control) {
  return {
    atMs,
    quiet: quietThread?.quiet ?? null,
    controlPassed: control?.passed ?? null,
    idleMaxMs: control?.idle?.maxMs ?? null
  };
}

// Whether the settle stops after this attempt. The budget is asked last, and only when the
// control neither passed nor was absent.
function isSettleOver(control, isBudgetSpent) {
  if (control?.passed) return true;
  // An absent instrument is not a busy thread. Waiting cannot make it appear, so retrying it
  // would spin out the whole budget and then report what the first attempt already said.
  if (control?.available === false) return true;
  return isBudgetSpent();
}

// The ceiling on how far a run's warm scans may disagree with each other. They repeat identical
// work inside the one run, so their spread is noise -- and external contention shows up in it
// directly, where the load average cannot separate our own work from anyone else's.
//
// Derived, not snapshotted. Over five measured real-library legs, every leg whose own sampler
// control passed sat at 3.0%, 4.0%, 4.3%, 5.3% and 5.5%; the one leg with external contention sat
// at 36% (78.0, 106.1 and 97.7 s for the same three scans). 15% is about three times the worst
// clean spread and under half the contended one, so it has room on both sides rather than sitting
// on a measurement. A test pins that separation against those figures.
const MAX_WARM_SCAN_SPREAD = 0.15;

// One definition of "a warm scan", for the spread and for the verdict that reads it.
const warmScansOf = (runs) => (runs || []).filter((run) => typeof run.label === 'string' && run.label.startsWith('warm'));

/**
 * How far the warm scans of one run disagree, as a fraction of the fastest.
 *
 * The cold scan is left out: it measures a different thing (nothing hydrated) and is expected to
 * differ. Null, never 0, with fewer than two warm scans -- one scan cannot disagree with itself,
 * and a 0 would read as "they agreed perfectly".
 *
 * @param {object[]} runs the measured scans, each with a label and totalMs
 * @returns {object|null} warmRuns, minMs, maxMs and spread, or null when there is nothing to compare
 */
function warmScanSpread(runs) {
  const warm = warmScansOf(runs);
  if (warm.length < 2) return null;
  const times = warm.map((run) => run.totalMs);
  const minMs = Math.min(...times);
  const maxMs = Math.max(...times);
  return { warmRuns: warm.length, minMs, maxMs, spread: (maxMs - minMs) / minMs };
}

// Zotero's full-text queues, read before the work and after it: absent or non-empty refuses the run.
function hostQueueFailures(hostQueues) {
  const failures = [];
  for (const at of ['before', 'after']) {
    const queues = hostQueues?.[at];
    if (!queues) {
      failures.push(`Zotero's full-text queues ${at} the work were not measured`);
      continue;
    }
    const busy = Object.entries(queues).filter(([, n]) => n > 0);
    if (busy.length) {
      failures.push(`Zotero had full-text work queued ${at} the work (${busy.map(([name, n]) => `${name} ${n}`).join(', ')}): it runs in the background inside the measurement`);
    }
  }
  return failures;
}

/**
 * Whether a measured run may be reported, and what refused it.
 *
 * 🚨 **The load peak during the run is deliberately not one of these.** It was the verdict, and it
 * includes the measured work's own load: the apply that announces a whole library edit with one
 * notice does the same 7,147 changes in ~481 s where the old design took 1,027.2 s, so it drives
 * the load average about twice as hard. Three legs in a row were refused on it, the last with the
 * machine demonstrably quiet -- its four scans the fastest of any leg, and the first sample over
 * the limit falling exactly where the apply began. A limit that refuses a change for being
 * faster is measuring the wrong thing. The peak is still reported, labelled for what it includes.
 *
 * Each instrument here measures starvation of the thread by something OTHER than the measured work:
 * the control before it proves the sampler reads true, the control after it proves nothing was
 * eating the thread while the work ran (our own work is finished by then), and the warm scans'
 * spread catches contention during the run itself. An instrument that did not run refuses the run:
 * absence is not a pass.
 *
 * Zotero's own full-text queues are the one instrument here about the HOST rather than the thread:
 * work left in them runs in the background during the measurement, in transactions the scan waits
 * behind (the 2026-11-12 copy that lacked its index rebuilt it inside every timed step). They are
 * read before the work and after it, and either reading non-empty, or absent, refuses the run.
 *
 * @param {object} parts quietThread, control, controlAfter, runs, apply, spread and hostQueues
 * @returns {object} ok, and the failures by name
 */
function assessRun({ quietThread, control, controlAfter, runs, apply, spread, hostQueues }) {
  const failures = [
    ...hostQueueFailures(hostQueues),
    ...threadInstrumentFailures({ quietThread, control, controlAfter }),
    ...invalidScanFailures(runs)
  ];
  if (apply && apply.summary.failed > 0) failures.push(`${apply.summary.failed} changes failed in the apply`);
  failures.push(...spreadFailures(runs, spread));
  return { ok: failures.length === 0, failures };
}

// The instruments on the thread, in the order they are judged: each refuses the run when it was
// not measured, and again when it was measured and failed.
const THREAD_INSTRUMENTS = [
  {
    name: 'quietThread',
    passed: (reading) => reading.quiet,
    absent: 'the quiet-thread wait was not measured',
    failed: 'the main thread never went quiet before the run'
  },
  {
    name: 'control',
    passed: (reading) => reading.passed,
    absent: 'the sampler control before the work was not measured',
    failed: 'the sampler control before the work failed'
  },
  {
    name: 'controlAfter',
    passed: (reading) => reading.passed,
    absent: 'the sampler control after the work was not measured',
    failed: 'the sampler control after the work failed: something else was on the thread'
  }
];

function threadInstrumentFailures(readings) {
  const failures = [];
  for (const { name, passed, absent, failed } of THREAD_INSTRUMENTS) {
    const reading = readings[name];
    if (!reading) failures.push(absent);
    else if (!passed(reading)) failures.push(failed);
  }
  return failures;
}

function invalidScanFailures(runs) {
  return (runs || []).filter((run) => !run.valid)
    .map((run) => `the ${run.label || 'unlabelled'} scan was invalid: ${run.invalidReason || 'no reason given'}`);
}

// Required where it is APPLICABLE, which is not the same as accepting absence: a spread compares
// two repeats of the same work, so a run with fewer than two warm scans has none to measure. The
// frame-probe leg is exactly that run -- one cold scan and the controls -- and this verdict
// refused it for a spread that could not exist. A run that DID have repeats and reports no
// spread is still refused, below.
function spreadFailures(runs, spread) {
  const warmScans = warmScansOf(runs).length;
  if (!spread && warmScans >= 2) return ["the warm scans' spread was not measured, although this run had repeats to compare"];
  if (spread && spread.spread > MAX_WARM_SCAN_SPREAD) {
    return [`the warm scans disagree by ${(spread.spread * 100).toFixed(1)}%, over the ${(MAX_WARM_SCAN_SPREAD * 100).toFixed(0)}% ceiling: the machine was not steady`];
  }
  return [];
}

// How long the sampler control reads the thread at rest. The apply's samplers run on for the same
// span after it returns (AFTER_APPLY_MS).
const CONTROL_IDLE_MS = 1000;

/**
 * Prove the sampler on the thread it will measure, before any measurement: an idle stretch must
 * read as idle (or the timer is throttled), and a deliberate busy stretch must read as a stall.
 *
 * @param {object} clock now, setTimeout, clearTimeout -- the main window's own
 * @param {object} [tuning] idleMs, busyMs, intervalMs
 * @returns {Promise<object>} the idle and busy summaries, and whether both checks passed
 */
async function runSamplerControl(clock, { idleMs = CONTROL_IDLE_MS, busyMs = 500, intervalMs = 20 } = {}) {
  const wait = (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms));
  const idle = createLagSampler({ ...clock, intervalMs });
  idle.start();
  await wait(idleMs);
  const idleSummary = summarizeLateness(idle.stop());
  const busy = createLagSampler({ ...clock, intervalMs });
  busy.start();
  await wait(intervalMs * 3);
  const until = clock.now() + busyMs;
  while (clock.now() < until) { /* a deliberate stall: the control */ }
  await wait(intervalMs * 5);
  const busySummary = summarizeLateness(busy.stop());
  // Two ways an idle stretch fails to read as idle, and each needs its own check:
  // - a throttled timer -- Gecko clamps the timers of a window it treats as hidden -- makes EVERY
  //   tick late, so it shows in the median;
  // - host work on the thread is a stall, which the median cannot see: a stall eats the very ticks
  //   the median is taken over. A 5.4 s stall in the idle second of a real-copy run left three
  //   ticks, whose median of 12.5 ms passed. The control then vouches for an idle reading it never
  //   took, so a stall fails it by the same STALL_MS line the quiet-thread wait draws.
  // A maximum-only check once failed a run for one 50.7 ms tick at load 17; runs at that load are
  // now refused before they start, so that case no longer reaches the control.
  const idleOk = idleSummary.p50Ms < intervalMs && idleSummary.maxMs <= STALL_MS;
  const busyOk = samplerControlPasses({ busyMs, intervalMs, maxLatenessMs: busySummary.maxMs });
  return { intervalMs, idle: idleSummary, busyMs, busy: busySummary, passed: idleOk && busyOk };
}

// ---------------------------------------------------------------------------------------------
// The progress file: each step's start, written as it happens. The result is written only once the
// run is over, so a run that is slow, killed or timed out would otherwise say nothing about where
// its time went -- the first run over a real library copy spent half an hour in its cold scan and
// left no trace of which step it was in.

// How often a long step adds a line to the progress file: often enough to see it move, rarely
// enough that writing the file never shows in what is being timed.
const PROGRESS_EVERY_MS = 10000;

/**
 * A log that rewrites its whole file on every note, so the file always holds every step so far.
 * Notes never wait for the write: they are taken inside timed phases, and the writes are queued in
 * order behind one another. The first failed write is kept and raised by flushed().
 *
 * @param {object} io now (ms, for the elapsed column) and write(text)
 * @returns {{note: function(string): void, flushed: function(): Promise<void>}}
 */
function createProgressLog({ now, write }) {
  const started = now();
  const lines = [];
  let queue = Promise.resolve();
  let failure = null;
  return {
    note(text) {
      const elapsed = ((now() - started) / 1000).toFixed(1);
      lines.push(`${new Date().toISOString()}  +${elapsed} s  ${text}`);
      const snapshot = `${lines.join('\n')}\n`;
      queue = queue.then(() => write(snapshot)).catch((error) => { failure = failure || error; });
    },
    async flushed() {
      await queue;
      if (failure) throw failure;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// One measured scan.

/**
 * Process memory as the host reports it, through Gecko's memory reporter: `resident` and
 * `residentPeak` (both measured readable from plugin code in Zotero 10.0.6 on 2026-11-24, and
 * different instruments -- at one instant the peak read BELOW the current value -- so they are
 * recorded side by side and never merged). Null where there is no reporter, as in the node tests:
 * an unread figure is not a measurement of nothing.
 *
 * @returns {Function|null} a reader returning {resident, residentPeak}, or null
 */
function hostMemoryReader() {
  if (typeof Components === 'undefined' || !Components || !Components.classes) return null;
  let manager;
  try {
    manager = Components.classes['@mozilla.org/memory-reporter-manager;1']
      .getService(Components.interfaces.nsIMemoryReporterManager);
  } catch (error) {
    // No reporter in this host: memory goes unmeasured rather than failing the run.
    return null;
  }
  const field = (name) => {
    try {
      const value = manager[name];
      return Number.isFinite(value) ? value : null;
    } catch (error) {
      // One unreadable attribute leaves that figure unmeasured; the other may still read.
      return null;
    }
  };
  return () => ({ resident: field('resident'), residentPeak: field('residentPeak') });
}

/**
 * Wrap the plugin's own per-attachment reads for one hydration, and restore them after.
 *
 * Times and counts every text read and file check, so hydration splits into the attachment work
 * and the rest -- the rest being the data-layer load that has to stay on the main thread, which
 * bounds every speedup a concurrent design can buy. With `skipText`, text reads return '' without
 * running: the serial-stage ceiling. Wrapping the methods on the plugin object reaches every call,
 * because hydration calls them through `this`; no product code knows it is being measured.
 *
 * A method the plugin does not have leaves its figures null, never zero.
 *
 * @param {object} rootContext the plugin object
 * @param {object} tuning now, skipText
 * @returns {{stats: object, restore: Function}}
 */
function instrumentHydration(rootContext, { now, skipText = false }) {
  const hasText = typeof rootContext.safeGetAttachmentText === 'function';
  const hasFile = typeof rootContext.safeAttachmentFileExists === 'function';
  const counted = (present) => (present ? 0 : null);
  const stats = {
    textReads: counted(hasText),
    textChars: counted(hasText),
    textMs: counted(hasText),
    textSkipped: counted(hasText),
    fileChecks: counted(hasFile),
    fileMs: counted(hasFile)
  };
  const originals = {};
  if (hasText) {
    const original = rootContext.safeGetAttachmentText;
    originals.safeGetAttachmentText = original;
    rootContext.safeGetAttachmentText = async function profiledAttachmentText(...args) {
      if (skipText) {
        stats.textSkipped += 1;
        return '';
      }
      const started = now();
      const text = await original.apply(this, args);
      stats.textMs += now() - started;
      stats.textReads += 1;
      stats.textChars += typeof text === 'string' ? text.length : 0;
      return text;
    };
  }
  if (hasFile) {
    const original = rootContext.safeAttachmentFileExists;
    originals.safeAttachmentFileExists = original;
    rootContext.safeAttachmentFileExists = async function profiledFileExists(...args) {
      const started = now();
      const exists = await original.apply(this, args);
      stats.fileMs += now() - started;
      stats.fileChecks += 1;
      return exists;
    };
  }
  return { stats, restore: () => Object.assign(rootContext, originals) };
}

/**
 * Time each rule phase of a scan from the phase names it reports through onYield.
 *
 * A phase runs from its first report to the next phase's first report; the first from the scan's
 * start and the last to its end. The scan reports a phase only every `yieldEvery` records
 * (maybeYield, core/health.js), so a boundary is known to within one yield interval, and a phase
 * that never reaches one is never seen: it is listed by its absence and its time folds into the
 * phase before it, never reported as zero.
 *
 * @param {Function} now the clock
 * @returns {{onYield: Function, seen: Function, durations: Function}}
 */
function createRulePhaseClock(now) {
  const firstSeen = new Map();
  return {
    onYield(phase) {
      if (!firstSeen.has(phase)) firstSeen.set(phase, now());
    },
    seen: () => [...firstSeen.keys()],
    durations(startAt, endAt) {
      const order = [...firstSeen.entries()];
      const out = {};
      order.forEach(([phase, at], index) => {
        const from = index === 0 ? startAt : at;
        const to = index + 1 < order.length ? order[index + 1][1] : endAt;
        out[phase] = to - from;
      });
      return out;
    }
  };
}

/**
 * The attachment mix of a hydrated library: child attachments by content type, and by what a
 * file check said -- present, missing, or unknown (no check, a linked URL, or a check that failed).
 *
 * @param {object[]} snapshots hydrated records
 * @returns {{byContentType: object, fileExists: object}}
 */
function countAttachments(snapshots = []) {
  const byContentType = {};
  const fileExists = { present: 0, missing: 0, unknown: 0 };
  for (const snapshot of snapshots) {
    for (const attachment of snapshot.attachments || []) {
      const type = attachment.contentType || attachment.attachmentContentType || '(none)';
      byContentType[type] = (byContentType[type] || 0) + 1;
      if (attachment.fileExists === true) fileExists.present += 1;
      else if (attachment.fileExists === false) fileExists.missing += 1;
      else fileExists.unknown += 1;
    }
  }
  return { byContentType, fileExists };
}

/**
 * Run Scan Current Library's phases through the plugin's own methods and time each one, ending
 * when the preview window has loaded and been cancelled.
 *
 * @param {object} rootContext the plugin object
 * @param {object} tuning libraryID, now, keepPlan (to apply it afterwards), driverOptions, and
 *   onPhase(name), told each phase's name as it starts and 'done' at the end
 * @returns {Promise<object>} the run
 */
async function measureLibraryScan(rootContext, {
  libraryID, now, keepPlan = false, driverOptions = {}, onPhase = () => {}, skipText = false, memory = hostMemoryReader()
}) {
  const options = rootContext.readHealthOptions();
  const memoryLog = createMemoryLog(memory);
  const readMemoryAt = memoryLog.readAt;
  readMemoryAt('start');
  const { marks, mark } = createPhaseMarks(now, onPhase);
  mark('ids');
  const ids = await rootContext.collectCurrentLibraryItemIDs(libraryID);
  mark('wait');
  // The command waits for the library's item data between its search and hydration.
  await rootContext.waitForLibraryItemData?.(libraryID);
  mark('hydrate');
  const hydration = instrumentHydration(rootContext, { now, skipText });
  let hydrated;
  try {
    hydrated = await rootContext.hydrateHealthItemIDs(ids, options);
  } finally {
    hydration.restore();
  }
  const { snapshots, itemByRef } = hydrated;
  readMemoryAt('hydrated');
  // The rule phases are timed from the scan's own reports, through a copy of the options so that
  // hydration's reports (phase 'load') never reach this clock.
  const rulePhases = createRulePhaseClock(now);
  const scanOptions = optionsTimedBy(options, rulePhases);
  mark('scan');
  const scanned = await rootContext.PreflightCore.createHealthScan({
    items: snapshots,
    scope: { kind: 'library', libraryID, itemCount: ids.length },
    options: scanOptions
  });
  mark('partition');
  readMemoryAt('scanned');
  // The command's own step between scan and preview: declines filtered out, then the offered
  // changes' file renames listed (bootstrap partitionForPreview), so both are in this phase.
  const { plan } = await rootContext.partitionForPreview(scanned, (ref) => rootContext.getMappedItem(itemByRef, ref));
  mark('preview');
  const preview = await rootContext.openPreviewThenCancel(rootContext, driverOptions, plan, { settleMs: 0, now });
  mark('done');
  readMemoryAt('done');
  const run = scanRunRecord(marks, { ids, snapshots, plan, preview, stats: hydration.stats, skipText, rulePhases, memory: memoryLog.readings });
  const invalidReason = scanInvalidReason(snapshots, ids, preview);
  if (invalidReason) {
    run.valid = false;
    run.invalidReason = invalidReason;
  }
  if (keepPlan) Object.defineProperties(run, {
    plan: { value: plan, enumerable: false },
    itemByRef: { value: itemByRef, enumerable: false }
  });
  return run;
}

// Each mark ends one phase and starts the next; onPhase hears the name of the one starting.
function createPhaseMarks(now, onPhase) {
  const marks = [];
  const mark = (next) => {
    marks.push(now());
    onPhase(next);
  };
  return { marks, mark };
}

// Process memory read at named points of a scan, or no readings at all without a reader.
function createMemoryLog(memory) {
  const readMemory = typeof memory === 'function' ? memory : null;
  const readings = readMemory ? [] : null;
  return {
    readings,
    readAt: (at) => {
      if (readMemory) readings.push({ at, ...readMemory() });
    }
  };
}

// The health options with the rule-phase clock told every phase the scan reports.
function optionsTimedBy(options, rulePhases) {
  return {
    ...options,
    onYield: async (index, phase) => {
      rulePhases.onYield(phase);
      if (typeof options.onYield === 'function') await options.onYield(index, phase);
    }
  };
}

// A scan's record from its phase marks and what each phase returned, valid until judged otherwise.
function scanRunRecord(marks, { ids, snapshots, plan, preview, stats, skipText, rulePhases, memory }) {
  const [ids0, ids1, waited, hydratedAt, scannedAt, partitioned, previewed] = marks;
  const hydrateMs = hydratedAt - waited;
  return {
    phasesMs: {
      ids: ids1 - ids0,
      wait: waited - ids1,
      hydrate: hydrateMs,
      scan: scannedAt - hydratedAt,
      partition: partitioned - scannedAt,
      preview: previewed - partitioned
    },
    totalMs: previewed - ids0,
    libraryItems: ids.length,
    scannedItems: snapshots.length,
    ...planFigures(plan),
    ...previewFigures(preview),
    // Hydration split into the attachment work and the rest. The rest is known only when both
    // halves were measured; otherwise it is null, not hydrate minus nothing.
    hydration: {
      ...stats,
      otherMs: stats.textMs === null || stats.fileMs === null ? null : hydrateMs - stats.textMs - stats.fileMs
    },
    skippedText: Boolean(skipText),
    rulePhasesMs: rulePhases.durations(hydratedAt, scannedAt),
    rulePhasesSeen: rulePhases.seen(),
    memory,
    attachments: countAttachments(snapshots),
    valid: true,
    invalidReason: ''
  };
}

function planFigures(plan) {
  return { actions: plan?.actions?.length || 0, byRule: plan?.summary?.byRule || [], fileRenames: fileRenameFigures(plan) };
}

// The file renames the plan listed, and those it held back, by reason (core/file-renames.js). Over a
// library copy without its files every rename is held back as missing, so these counts are what
// show that the listing ran.
function fileRenameFigures(plan) {
  const actions = plan?.actions || [];
  const heldBack = {};
  for (const skip of actions.flatMap((action) => action.fileRenameSkips || [])) heldBack[skip.reason] = (heldBack[skip.reason] || 0) + 1;
  return { listed: actions.flatMap((action) => action.fileRenames || []).length, heldBack };
}

function previewFigures(preview) {
  return { previewLoadedMs: preview?.loadedAfterMs ?? null, previewCancelled: Boolean(preview?.cancelled) };
}

// Why a scan's figures cannot be reported, or '' when they can.
function scanInvalidReason(snapshots, ids, preview) {
  if (snapshots.length !== ids.length) return `scanned ${snapshots.length} of ${ids.length} library items`;
  if (preview?.ran && !preview.cancelled) return 'the preview was not cancelled';
  return '';
}

// Wraps a runtime's transaction runner so each change's outermost transaction is timed, both
// inside the change and in total; what the transaction adds is the difference. applyRepairPlan
// opens one transaction per change that writes, and a merge opens more inside it, which join the
// open one -- so only depth 0 is a change. The command's own runner still does the work.
function timeTransactions(runtime, { now, onStart = () => {}, sorts = null }) {
  const timings = [];
  const runTx = runtime.runTx;
  let depth = 0;
  runtime.runTx = async (fn) => {
    if (depth > 0) return runTx(fn);
    depth += 1;
    const timing = { insideMs: 0, totalMs: 0, viewSorts: null, viewSortMs: null };
    timings.push(timing);
    onStart(timings.length);
    const sorted = sortsDuring(sorts);
    const began = now();
    try {
      return await runTx(async () => {
        const entered = now();
        try {
          return await fn();
        } finally {
          timing.insideMs = now() - entered;
        }
      });
    } finally {
      timing.totalMs = now() - began;
      // Taken around the whole transaction, not its body: a commit callback can sort, and that is
      // the transaction's cost even though the body has returned.
      Object.assign(timing, sorted());
      depth -= 1;
    }
  };
  return timings;
}

// Pairs each timed transaction with the apply's result for that change, in order, and totals them
// by rule. Report-only changes are skipped without a transaction, so they have no timing. Any
// mismatch in count marks the timing invalid rather than pairing the wrong rows.
/**
 * Group an apply's transaction timings by repair rule, and account for the time outside them.
 *
 * @param {object} plan the plan that was applied, for each action's category and label
 * @param {object[]} results the apply's per-action results, in the order they ran
 * @param {object[]} timings one entry per transaction, from timeTransactions
 * @param {number} applyMs the apply's total, so the time outside the transactions is what is left
 * @param {object} [collected] what instrumentNoticeDeliveries returned, to take the notice
 *   deliveries out of that remainder by name
 * @returns {object} valid, byRule sorted slowest first, failures, betweenMs and deliveries
 */
function summarizeApplyTiming(plan, results = [], timings, applyMs, collected = { instrumented: false, reason: 'the deliveries were not instrumented' }) {
  const ruleOf = ruleNamesByAction(plan);
  const ran = results.filter((result) => result.status !== 'skipped');
  if (ran.length !== timings.length) {
    return { valid: false, invalidReason: `${timings.length} transactions for ${ran.length} results that ran`, byRule: [], failures: [], betweenMs: null, deliveries: summarizeDeliveries(collected, null) };
  }
  const rows = new Map();
  const failures = new Map();
  ran.forEach((result, index) => {
    const rule = ruleOf.get(result.actionID) || 'unknown rule';
    addToRuleRow(rows, rule, result, timings[index]);
    if (result.status === 'failed') addRuleFailure(failures, rule, result);
  });
  const timedMs = timings.reduce((acc, timing) => acc + timing.totalMs, 0);
  return {
    valid: true,
    invalidReason: '',
    byRule: [...rows.values()].sort((a, b) => b.totalMs - a.totalMs),
    failures: [...failures.values()].sort((a, b) => b.count - a.count),
    // The apply's time outside any transaction: its yields and its bookkeeping between changes.
    betweenMs: applyMs - timedMs,
    // What the transactions sorted, so the report can state the remainder -- sorts in neither a
    // transaction nor a delivery -- rather than implying the two phases cover all of them.
    viewSortsInTransactions: sumWhereMeasured(timings, 'viewSorts'),
    viewSortMsInTransactions: sumWhereMeasured(timings, 'viewSortMs'),
    deliveries: summarizeDeliveries(collected, applyMs - timedMs)
  };
}

// The plan's actions, or none for a plan without any.
function planActions(plan) {
  return plan?.actions || [];
}

// Each action's rule, by action id.
function ruleNamesByAction(plan) {
  return new Map(planActions(plan).map((action) => [action.id, ruleNameOf(action)]));
}

// Adds one change's transaction timing to its rule's row, creating the row on first sight.
function addToRuleRow(rows, rule, result, timing) {
  if (!rows.has(rule)) rows.set(rule, { rule, changes: 0, applied: 0, failed: 0, totalMs: 0, insideMs: 0, transactionMs: 0, maxMs: 0, viewSorts: null, viewSortMs: null });
  const row = rows.get(rule);
  row.changes += 1;
  row[result.status === 'failed' ? 'failed' : 'applied'] += 1;
  row.totalMs += timing.totalMs;
  row.insideMs += timing.insideMs;
  row.transactionMs += timing.totalMs - timing.insideMs;
  row.maxMs = Math.max(row.maxMs, timing.totalMs);
  // Null stays null until a measured transaction contributes one, so a rule whose sorts were
  // never watched is not reported as a rule that does not sort.
  if (timing.viewSorts !== null) row.viewSorts = (row.viewSorts || 0) + timing.viewSorts;
  if (timing.viewSortMs !== null) row.viewSortMs = (row.viewSortMs || 0) + timing.viewSortMs;
}

// Counts one failed change under its rule and error, naming the first FAILURE_EXAMPLES of them.
function addRuleFailure(failures, rule, result) {
  const key = `${rule}\u0000${result.error}`;
  if (!failures.has(key)) failures.set(key, { rule, error: result.error, count: 0, actionIDs: [] });
  const failure = failures.get(key);
  failure.count += 1;
  if (failure.actionIDs.length < FAILURE_EXAMPLES) failure.actionIDs.push(result.actionID);
}

// How many of a failure's actions are named in the result; the count says how many there were.
const FAILURE_EXAMPLES = 5;

/**
 * Apply what the preview ticks by default -- Tick Safe's selection -- through the command's runtime.
 *
 * @param {object} rootContext the plugin object
 * @param {object} run a measureLibraryScan run made with keepPlan
 * @param {object} tuning now, onProgress(started, selected) told as each change's transaction
 *   starts, `limit` for the first n of the plan, `perRule` for the first n of every rule, and the
 *   run's lag sampler
 * @returns {Promise<object>} selected, totalMs, summary, and timing: each rule's changes timed
 *   inside the change and in their transaction, and the failures grouped by error
 */
async function applyDefaultSelection(rootContext, run, { now, onProgress = null, limit = 0, perRule = 0, rules = null, sampler = null, frames = null, withProgressWindow = false }) {
  // The plan the scan previewed, with its file renames listed (scanOnce's partition step).
  const { plan } = run;
  const getItemByRef = (ref) => rootContext.getMappedItem(run.itemByRef, ref);
  const model = rootContext.createRepairPlanDialogModel(plan);
  const ruleFor = ruleNamesByAction(plan);
  const { selectionKind, selected } = selectForApply(model, ruleFor, { rules, limit, perRule });
  // The runtime the scan command applies through, built by the same method with the same lookup,
  // so the benchmark times the path a user's apply takes rather than a copy of it.
  const runtime = rootContext.repairApplyRuntime(getItemByRef);
  const probes = instrumentApply(rootContext, runtime, { now, onProgress, selected, sampler, frames });
  const progress = openApplyProgress(rootContext, plan, selected, withProgressWindow);
  const applyRuntime = progress ? withProgressHooks(rootContext, runtime, progress) : runtime;
  const { summary, totalMs } = await timedApply(rootContext, { now, plan, selected, runtime: applyRuntime, progress });
  return {
    selected: selected.length,
    selectionKind,
    totalMs,
    summary: { applied: summary.applied, skipped: summary.skipped, failed: summary.failed, renamedFiles: summary.renamedFiles },
    timing: applyTiming(plan, summary, totalMs, probes)
  };
}

// `rules` reaches changes Tick Safe leaves unticked. `selectedByDefault` is
// `action.risk === 'safe' && !isReportOnly` (repair-plan-dialog.js:168), so a rule whose risk is
// not safe -- `duplicates / Merge duplicate records`, 930 changes on the real library -- is never
// in a default selection, and no default-selection run can measure it however long it runs. A
// user can tick it, so its cost is worth knowing; the result says which selection was applied so
// the two are never read as the same measurement.
function selectForApply(model, ruleFor, { rules, limit, perRule }) {
  const wanted = Array.isArray(rules) ? new Set(rules) : null;
  const selectionKind = wanted ? 'named rules' : 'default';
  const everything = model.groups.flatMap((group) => group.actions)
    .filter((view) => (wanted ? wanted.has(ruleFor.get(view.id)) : view.selectedByDefault))
    .map((view) => view.id);
  const selected = Number(perRule) > 0
    ? firstOfEveryRule(everything, ruleFor, perRule)
    : planPrefix(everything, limit);
  return { selectionKind, selected };
}

// `perRule` takes the first n of EVERY rule instead of a prefix of the plan. The real selection
// holds 304,257 applying changes across 13 rules, and its first 20 are all
// `metadata / Normalize DOI` -- 820 changes, 0.27% of the work -- so a prefix measures whichever
// rule happens to sort first and says nothing about the two rules that are 98.5% of an apply.
function firstOfEveryRule(everything, ruleFor, perRule) {
  const taken = new Map();
  return everything.filter((id) => {
    const rule = ruleFor.get(id) || 'unknown rule';
    const soFar = taken.get(rule) || 0;
    if (soFar >= Number(perRule)) return false;
    taken.set(rule, soFar + 1);
    return true;
  });
}

// A bounded apply answers a question about per-change cost in minutes rather than the hours a
// full default selection takes. The FIRST n in plan order on purpose: that is the same prefix a
// timed-out full run gets through, so a bounded run and a killed one are comparable. A limit of
// 0, or one past the end, applies everything.
function planPrefix(everything, limit) {
  const bound = Number(limit) > 0 ? Math.min(Number(limit), everything.length) : everything.length;
  return everything.slice(0, bound);
}

// Every instrument an apply runs under, installed on the host and the runtime in the order the
// deltas between them need.
function instrumentApply(rootContext, runtime, { now, onProgress, selected, sampler, frames }) {
  // A runtime without a runner is passed through untouched: wrapping it would replace
  // applyRepairPlan's own default.
  // Created before the other two, because both take deltas from it. Without that the sorts are one
  // apply-wide count and attributing them to a phase is arithmetic over other rules' timings.
  const viewSortProbe = instrumentViewSorts(rootContext, { now });
  // The host's own observer dispatch, so a delivery's commit splits into the views' half and the
  // merge that runs before them.
  const triggerProbe = instrumentNoticeTriggers(rootContext, { now });
  // And which observer inside the dispatch. The unreachable ones become a residual rather than an
  // assumption; `observerProbe.missing` says which this window did not have.
  const observerProbe = instrumentNoticeObservers(rootContext, { now });
  const timings = typeof runtime.runTx === 'function'
    ? timeTransactions(runtime, { now, onStart: (started) => onProgress?.(started, selected.length), sorts: viewSortProbe })
    : null;
  const collected = instrumentNoticeDeliveries(runtime, { now, sampler, sorts: viewSortProbe, frames, triggers: triggerProbe, observers: observerProbe });
  return { viewSortProbe, triggerProbe, observerProbe, timings, collected };
}

// The progress window's bar for an action, keyed as the command's own window keys it.
function progressRuleOf(action) {
  return ruleNameOf(action || {});
}

// The apply is measured with the window the product opens, because it redraws every
// 250 ms and that cost belongs inside the measured time. The bench apply called applyRepairPlan
// directly, which is the path without it; this opens it the way the command does
// (bootstrap.js:1197) and wires the same two hooks into the runtime.
function openApplyProgress(rootContext, plan, selected, withProgressWindow) {
  const actionsByID = new Map(planActions(plan).map((action) => [action.id, action]));
  if (!withProgressWindow || typeof rootContext.openRunProgressWindow !== 'function') return null;
  const totals = new Map();
  for (const id of selected) {
    const action = actionsByID.get(id);
    if (action) totals.set(progressRuleOf(action), (totals.get(progressRuleOf(action)) || 0) + 1);
  }
  return rootContext.openRunProgressWindow({
    title: 'Benchmark apply',
    groups: [...totals].map(([label, total]) => ({ id: label, label, total })),
    rootURI: rootContext.rootURI,
    chromeURI: rootContext.chromeURI,
    windowServices: { Services: typeof Services !== 'undefined' ? Services : null, Zotero: rootContext.Zotero }
  });
}

// The runtime with the progress window's two hooks wired in, as the command wires them: the
// command's own reporter, with every record titled alike, as reading each title is no part of the
// apply being measured.
function withProgressHooks(rootContext, runtime, progress) {
  return {
    ...runtime,
    reportProgress: rootContext.applyProgressReporter(progress, {
      ruleOf: progressRuleOf,
      recordTitle: () => 'Benchmark record',
      describeRename: (rename) => rootContext.PreflightCore.describeFileRenameSkip(rename)
    }),
    isStopRequested: () => progress.isStopRequested()
  };
}

// The apply itself, timed from its start until the progress window has closed.
async function timedApply(rootContext, { now, plan, selected, runtime, progress }) {
  const started = now();
  let summary;
  try {
    summary = await rootContext.applyRepairPlan({
      plan,
      selectedActionIDs: selected,
      runtime
    });
  } finally {
    // Closed inside the measured window on purpose: the window is part of what was timed.
    progress?.close?.();
  }
  return { summary, totalMs: now() - started };
}

// Stops the apply's instruments and reports its timing: per rule when the runtime had a
// transaction runner to time, and refused when it had none.
function applyTiming(plan, summary, totalMs, { viewSortProbe, triggerProbe, observerProbe, timings, collected }) {
  const viewSortCounts = viewSortProbe.stop();
  triggerProbe.stop();
  const observersReached = { observersReached: observerProbe.found, observersNotReached: observerProbe.missing };
  observerProbe.stop();
  if (timings) {
    return { ...summarizeApplyTiming(plan, summary.results, timings, totalMs, collected), ...viewSortCounts, ...observersReached };
  }
  return {
    valid: false,
    invalidReason: 'the runtime has no transaction runner',
    byRule: [],
    failures: [],
    betweenMs: null,
    deliveries: summarizeDeliveries(collected, null),
    ...viewSortCounts,
    ...observersReached
  };
}

// ---------------------------------------------------------------------------------------------
// The run.

function windowClock(win) {
  return {
    now: () => win.performance.now(),
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (id) => win.clearTimeout(id),
    // Passed through rather than read off the window inside the sampler, so the node tests can
    // drive frames from a timer while the real run uses the window's refresh driver. Undefined on
    // a window that has none, which `createFrameSampler` reports as unavailable.
    requestAnimationFrame: typeof win.requestAnimationFrame === 'function'
      ? (fn) => win.requestAnimationFrame(fn)
      : undefined
  };
}

// Adds the stall summary to the result object itself rather than to a copy: a scan's plan rides on
// it as a non-enumerable property, and a spread would drop it (the first host run did exactly that).
/**
 * Run `work` with a stall sampler going, and attach its summary to what the work returned.
 *
 * The sampler is handed to the work so a window inside it can be read off this one; a second
 * sampler would perturb the thread it measures and would miss the stalls between the windows.
 *
 * `after`, when given, runs once the work has returned and before the samplers stop, so what the
 * host does in response to the work -- a view re-rendering after the work's notices -- is read as
 * part of it. `sampledMs` is the whole span the samplers ran, the work and `after` together.
 *
 * @param {object} clock now, setTimeout, clearTimeout -- the measured window's own
 * @param {Function} work told the sampler, resolving to the object the summary is added to
 * @param {object} [options] after: an async function the samplers keep running through
 * @returns {Promise<object>} what the work returned, with `lag`, `frames` and `sampledMs` added
 *   in place
 */
async function sampled(clock, work, { after = null } = {}) {
  const sampler = createLagSampler(clock);
  // Beside the lag sampler, not instead of it: lateness says the event loop was blocked, frames
  // say the window stopped painting, and the second is what a person sees. `frames` is null in its
  // summary where the window has no requestAnimationFrame.
  const frames = createFrameSampler(clock);
  const started = clock.now();
  sampler.start();
  frames.start();
  try {
    // The work is handed both so a window inside it -- one notice delivery -- can be
    // read off these rather than starting a second pair that would perturb the thread.
    const result = await work(sampler, frames);
    if (after) await after();
    const sampledMs = clock.now() - started;
    return Object.assign(result, {
      lag: summarizeLateness(sampler.stop()),
      frames: summarizeFrameGaps(frames.stop()),
      sampledMs
    });
  } catch (error) {
    sampler.stop();
    frames.stop();
    throw error;
  }
}

/**
 * Seed mode: build a synthetic library of PREFLIGHT_BENCH_SIZE records (and attachments, when
 * PREFLIGHT_BENCH_ATTACHMENTS is 1) from PREFLIGHT_BENCH_SEED, and write it into Zotero.
 *
 * @param {object} rootContext the plugin object
 * @param {object} run env, clock, progress and libraryID, from runDisposableBench
 * @returns {Promise<object>} the seed's result: ok, what was planted and written, and how long it took
 */
async function runSeedMode(rootContext, { env, clock, progress, libraryID }) {
  const size = Number(env('PREFLIGHT_BENCH_SIZE'));
  const seed = Number(env('PREFLIGHT_BENCH_SEED') || 1);
  if (!Number.isInteger(size) || size <= 0) throw new Error('PREFLIGHT_BENCH_SIZE must be a positive integer');
  const withAttachments = env('PREFLIGHT_BENCH_ATTACHMENTS') === '1';
  const built = buildSyntheticLibrary(size, seed, { attachments: withAttachments });
  const started = clock.now();
  progress.note('seed records');
  const seeded = await seedSyntheticLibrary(rootContext, built, { onYield: () => delay(rootContext, 0) });
  let attachments = null;
  if (withAttachments) {
    progress.note('seed attachments');
    attachments = await seedSyntheticAttachments(rootContext, built, {
      parentIDs: seeded.parentIDs,
      onYield: () => delay(rootContext, 0)
    });
  }
  const seedMs = clock.now() - started;
  const libraryItems = (await rootContext.collectCurrentLibraryItemIDs(libraryID)).length;
  return {
    ok: seeded.written === size && Object.keys(seeded.rejected).length === 0 && (!attachments || attachments.ok),
    mode: 'seed', planted: built.planted, seedMs, written: seeded.written, rejected: seeded.rejected, libraryItems,
    attachments
  };
}

/**
 * Seed or measure, write the result the shell script reads, and quit Zotero.
 *
 * @param {object} [rootContext] the plugin object
 * @param {object} [options] env, services and writer overrides
 * @returns {Promise<object>} the result written
 */
async function runDisposableBench(rootContext = root, options = {}) {
  const bench = await openBench(rootContext, options);
  const { env, Zotero, mode, writer, resultPath, progress } = bench;
  let result;

  if (mode === 'seed') {
    result = await runSeedMode(rootContext, bench);
  } else {
    result = await runMeasureMode(rootContext, options, bench);
  }

  progress.note('write result');
  await progress.flushed();
  await writer(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  debug(rootContext, `completed ${mode} with ok=${result.ok}`);
  if (env('PREFLIGHT_BENCH_QUIT') !== '0') Zotero.Utilities?.Internal?.quit?.();
  return result;
}

// The writer the result and progress files go through: the caller's, else the plugin's own.
function resultWriter(rootContext, options) {
  return options.writeTextFile || ((filePath, text) => writeTextFile(rootContext, filePath, text));
}

// What every run needs before it does anything: the environment, refused unless the profile is a
// disposable one and a result path is named, then the main window's clock, the mode and the
// progress file.
async function openBench(rootContext, options) {
  const env = (key) => getEnv(rootContext, options, key);
  const profileDir = env('PREFLIGHT_BENCH_PROFILE');
  const dataDir = env('PREFLIGHT_BENCH_DATA_DIR');
  const resultPath = env('PREFLIGHT_BENCH_RESULT');
  assertDisposableBenchPaths({ profileDir, dataDir }, runningPaths(rootContext));
  if (!resultPath) throw new Error('PREFLIGHT_BENCH_RESULT is required');
  const Zotero = getZotero(rootContext);
  const win = await waitForMainWindow(rootContext);
  const clock = windowClock(win);
  const libraryID = Zotero.Libraries.userLibraryID;
  const mode = env('PREFLIGHT_BENCH_MODE') || 'measure';
  const writer = resultWriter(rootContext, options);
  const progressPath = env('PREFLIGHT_BENCH_PROGRESS');
  const progress = progressPath
    ? createProgressLog({ now: clock.now, write: (text) => writer(progressPath, text) })
    : { note: () => {}, flushed: async () => {} };
  return { env, resultPath, Zotero, win, clock, libraryID, mode, writer, progress };
}

// Measure mode: settle the host, scan cold and warm, optionally apply, and judge the run.
async function runMeasureMode(rootContext, options, bench) {
  const { env, clock, progress, mode } = bench;
  const warmRuns = Number(env('PREFLIGHT_BENCH_WARM_RUNS') || 3);
  const before = await prepareMeasuredHost(rootContext, options, bench);
  const { settled } = before;
  const quietThread = settled.quietThread;
  const control = settled.control;
  const sortCost = createSortCostProbe(rootContext, bench);
  if (sortCost.enabled) await sortCost.take('cold', 'before the scans');
  const { runs, warmup } = await measureScans(rootContext, options, { ...bench, warmRuns });
  if (sortCost.enabled) await sortCost.take('warm', 'after the scans');
  const apply = env('PREFLIGHT_BENCH_APPLY') === '1' ? await benchApply(rootContext, bench, runs) : null;
  // Taken AFTER the work, and it is the instrument the load peak used to stand in for: by now
  // this run's own work is finished, so a 500 ms block that does not read as ~500 ms means
  // something else is on the thread. Before the work the same control proves the sampler reads
  // true at all; one without the other cannot tell a starved run from a starved sampler.
  progress.note('sampler control (after the work)');
  const controlAfter = await runSamplerControl(clock, options.controlTuning);
  progress.note('host queues (after the work)');
  const hostQueues = { before: before.queuesBefore, after: await readHostQueues(rootContext) };
  const spread = warmScanSpread(runs);
  const verdict = assessRun({ quietThread, control, controlAfter, runs, apply, spread, hostQueues });
  return {
    ok: verdict.ok,
    // Named, so a refused run says which instrument refused it instead of leaving the reader to
    // compare fields.
    failures: verdict.failures,
    mode,
    libraryLoadWaitMs: before.libraryLoadWaitMs,
    itemsViewWaitMs: before.itemsViewWaitMs,
    itemsViewRowCount: before.itemsViewRowCount,
    itemsViewSortField: before.itemsViewSortField,
    quietThread,
    settle: { attempts: settled.attempts, settledMs: settled.settledMs },
    control,
    controlAfter,
    frameControl: before.frameControl,
    windowFocus: before.windowFocus,
    hostQueues,
    warmScanSpread: spread,
    sortCost: sortCost.result(),
    warmupTotalMs: warmup ? warmup.totalMs : null,
    runs,
    apply
  };
}

// Everything a measured run does before its first timed point: wait out Zotero's startup, read
// what the items view shows, prove the frame sampler, read the host's queues and settle the thread.
async function prepareMeasuredHost(rootContext, options, bench) {
  const { env, clock, win, progress } = bench;
  const { libraryLoadWaitMs, itemsViewWaitMs, itemsView } = await waitForSettledHost(bench);
  const { itemsViewRowCount, itemsViewSortField } = itemsViewFacts(itemsView);
  // The frame sampler's own validity, before any figure from it is read. Gecko suspends
  // requestAnimationFrame for a window it treats as hidden, and a suspended instrument and a
  // frozen window both report no frames -- so this runs first and says which.
  //
  // Deliberately NOT part of assessRun's verdict yet: it is a new instrument whose validity is
  // the thing being tested, and gating a run on it on day one would refuse sound runs for an
  // instrument bug. It becomes a gate once it has proven itself on a leg or two.
  // Read here, before the controls, so nothing is inserted between the settle and the first timed
  // point; and again after the work. Both must be empty (assessRun).
  progress.note('host queues (before the work)');
  const queuesBefore = await readHostQueues(rootContext);
  progress.note('frame control');
  const frameControl = await runFrameControl(clock, options.frameControlTuning);
  const windowFocus = windowFocusOf(win);
  // ADJACENCY is what makes the control evidence rather than a forecast, so the settle is the
  // last thing that happens before the first timed point -- nothing between them.
  //
  // The counterexample that retired the old stopping rule ("a clean observation does not predict
  // the next one while the bursts are decaying") applies to ANY stopping rule, the control's
  // included. Swapping the heuristic for the control removed a bad predictor; it did not make the
  // next window predictable. What removes the forecast is leaving no room for a burst to arrive.
  //
  // Measured on the refused leg of 2026-11-19: the control ran at +51.3 s and the first timed
  // point at +54.7 s, a 1.7 s gap -- against bursts of 21 and 91 ms -- and the frame control sat
  // inside it, blocking the thread for 500 ms deliberately as its own positive control. So the
  // gap was not merely long, it contained a perturbation. The frame control therefore runs ABOVE,
  // before any figure is read, and the settle runs here. The progress file's stamps measure what
  // is left: the interval between the `sampler control` note and the first work note is the gap,
  // and it is checked on each leg rather than assumed. (kinase-challenge-c5 asked for it.)
  //
  // A fixed settle does not outlast the work Zotero does once a large library has loaded (a 2.5 s
  // stall at 100K records, one second after the load ended), so wait for the thread itself.
  const quietMaxWaitMs = Number(env('PREFLIGHT_BENCH_QUIET_MAX_WAIT_MS') || 120000);
  const settled = await settleUntilControlPasses(clock, {
    controlTuning: options.controlTuning,
    maxWaitMs: quietMaxWaitMs,
    note: (what) => progress.note(what)
  });
  return { libraryLoadWaitMs, itemsViewWaitMs, itemsViewRowCount, itemsViewSortField, queuesBefore, frameControl, windowFocus, settled };
}

// Waits for Zotero's startup to finish with the library: a fixed settle, the library's item data,
// then the items view.
async function waitForSettledHost({ env, clock, win, Zotero, libraryID, progress }) {
  // Zotero runs its own startup work for some seconds after the window appears. A person scans
  // long after startup, so the cold scan should not share the main thread with it.
  const settleMs = Number(env('PREFLIGHT_BENCH_SETTLE_MS') || 10000);
  progress.note('settle');
  await new Promise((resolve) => clock.setTimeout(resolve, settleMs));
  // Zotero loads a large library's item data in stages, in the background, after startup
  // (DataObjects.loadAll). A scan begun before it finishes reads items whose childItems are not
  // loaded and throws -- the first 100K run did. A person scans a library already on screen, so
  // wait for the load through Zotero's own API, and say how long that took.
  progress.note('wait for library data');
  const loadStarted = clock.now();
  await Zotero.Libraries.get?.(libraryID)?.waitForDataLoad?.('item');
  const libraryLoadWaitMs = clock.now() - loadStarted;
  // Once the library is loaded, the main window's items view builds and sorts a row for every item
  // -- 5-9 s in one stretch at 389,224 items, after more than a quiet second. Its own
  // waitForLoad() promise cannot be the signal: Zotero replaces it only when that refresh starts
  // (itemTree.js, _setRowProviderUpdateHandler), so read any earlier it is the one resolved when
  // the window mounted -- measured at 0.2 ms, with the sort still to come. The refresh is run by
  // startup's collection selection, which awaits the same library load and then loads the view
  // (zoteroPane.js, onCollectionSelected). Zotero runs selections one at a time (Zotero.serial, a
  // one-at-a-time queue), so a call queued behind startup's resolves only once the view is loaded;
  // with the selection unchanged it returns without doing anything. A window without these is not
  // the Zotero a person scans in: fail rather than skip the wait.
  progress.note('wait for the items view');
  const { itemsView, itemsViewWaitMs } = await waitForItemsView(win, clock);
  return { libraryLoadWaitMs, itemsViewWaitMs, itemsView };
}

function itemsViewFacts(itemsView) {
  // The N every notice cost is measured at. The list sorts ROWS, and `items` in a scan row is the
  // library's item count -- attachments and notes nest under their parents, so the two differ.
  // Without this a per-notice figure cannot be compared with a measurement taken at a stated
  // size, which is what the items-list sort proposal argues about.
  const itemsViewRowCount = typeof itemsView.rowCount === 'number'
    ? itemsView.rowCount
    : (typeof itemsView.rowProvider?.rowCount === 'number' ? itemsView.rowProvider.rowCount : null);
  // And the column it is sorted by, because that is what a sort costs: a locale-collated title
  // is not a numeric column. Without it a per-notice figure cannot be compared with one taken
  // "sorted by Title", which is how the upstream items-list proposal states its measurements.
  const itemsViewSortField = sortFieldOf(itemsView);
  return { itemsViewRowCount, itemsViewSortField };
}

// Whether the measured window had focus and how visible it was, or null for what it cannot say.
function windowFocusOf(win) {
  return {
    hasFocus: typeof win.document?.hasFocus === 'function' ? win.document.hasFocus() : null,
    visibilityState: win.document?.visibilityState ?? null
  };
}

// Taken at TWO points, because the first attempt took it only here -- before any scan, with
// nothing hydrated -- and its one-item row came in 5.44x the apply's own per-commit figure. Its
// own control caught that and the table was discarded. The reading that an apply is compared
// against has to be the one taken where the apply runs; this cold one is kept beside it
// because the first sort after a window opens is a real cost of its own.
function createSortCostProbe(rootContext, { env, clock, progress }) {
  const enabled = env('PREFLIGHT_BENCH_SORT_PROBE') === '1';
  // The sizes are read once, before any probe runs, so a typo stops the run here rather than
  // after a size has been measured and the table is already half wrong.
  const probeSizes = parseProbeSizes(env('PREFLIGHT_BENCH_SORT_PROBE_SIZES'));
  const probeTuning = { ...clock, sizes: probeSizes };
  const sortCost = [];
  return {
    enabled,
    async take(phase, at) {
      progress.note(`sort cost by notice size (${phase})`);
      sortCost.push(await measureViewSortCost(rootContext, { ...probeTuning, at }));
    },
    result: () => (enabled ? sortCost : null)
  };
}

// The cold scan, the warm-up and the warm scans, each run under its own stall sampler.
async function measureScans(rootContext, options, { env, clock, libraryID, progress, warmRuns }) {
  // The serial-stage ceiling: hydration without any text read. The script refuses it beside an
  // apply, because such a plan lacks every text-based finding.
  const skipText = env('PREFLIGHT_BENCH_SKIP_TEXT') === '1';
  const scan = (label, keepPlan) => sampled(clock, () => measureLibraryScan(rootContext, {
    libraryID, now: clock.now, keepPlan, driverOptions: options, skipText,
    onPhase: (phase) => progress.note(`${label} ${phase}`)
  }));
  // Labelled in place, never copied, so the last run keeps the plan the apply step needs.
  const runs = [Object.assign(await scan('cold', warmRuns === 0), { label: 'cold' })];
  debug(rootContext, `cold scan ${Math.round(runs[0].totalMs)} ms`);
  // The warm-up exists only to be discarded before warm runs; a cold-only run has none to warm.
  const warmup = warmRuns > 0 ? await scan('warm-up', false) : null;
  for (let i = 1; i <= warmRuns; i += 1) {
    const run = Object.assign(await scan(`warm-${i}`, i === warmRuns), { label: `warm-${i}` });
    runs.push(run);
    debug(rootContext, `warm scan ${i}: ${Math.round(run.totalMs)} ms`);
  }
  return { runs, warmup };
}

// How long the apply's samplers run on after it returns, unless PREFLIGHT_BENCH_AFTER_APPLY_MS
// says otherwise. Zotero's tag selector re-renders AFTER an apply returns: its notify ends in a
// React setState after an await (tagSelectorContainer.jsx at 10.0.6), so the render is scheduled
// once notify has resolved. Measured 2026-12-18 on a real library copy, it started 7-8 ms after
// the return and its freeze ended 226-235 ms after it, with and without the progress window. A
// person sees that freeze as part of the apply. The span is fixed at the length of the sampler
// control's idle reading, not fitted to that measurement: an aftermath inside it is counted in the
// apply, and one that outlasts it reaches the control's reading, which follows and refuses the run.
const AFTER_APPLY_MS = CONTROL_IDLE_MS;

// The apply step: the last scan's plan, applied under its own stall and frame samplers, with the
// selection and the progress window the environment names. The samplers run on for `afterMs`
// after the apply returns.
async function benchApply(rootContext, { env, clock, progress }, runs) {
  progress.note('apply');
  const afterMs = Number(env('PREFLIGHT_BENCH_AFTER_APPLY_MS') || AFTER_APPLY_MS);
  const after = () => {
    progress.note('after the apply');
    return new Promise((resolve) => clock.setTimeout(resolve, afterMs));
  };
  const onProgress = applyProgressNotes(clock, progress);
  const applyLimit = Number(env('PREFLIGHT_BENCH_APPLY_LIMIT') || 0);
  const applyPerRule = Number(env('PREFLIGHT_BENCH_APPLY_PER_RULE') || 0);
  const applyWithWindow = env('PREFLIGHT_BENCH_APPLY_WINDOW') === '1';
  // Semicolon-separated, because a rule name contains ' / '.
  const applyRules = (env('PREFLIGHT_BENCH_APPLY_RULES') || '').split(';').map((s) => s.trim()).filter(Boolean);
  const apply = await sampled(clock, (sampler, frames) => applyDefaultSelection(
    rootContext,
    runs[runs.length - 1],
    {
      now: clock.now,
      onProgress,
      limit: applyLimit,
      perRule: applyPerRule,
      rules: applyRules.length ? applyRules : null,
      sampler,
      frames,
      withProgressWindow: applyWithWindow
    }
  ), { after });
  debug(rootContext, `apply ${apply.selected} actions: ${Math.round(apply.totalMs)} ms`);
  return Object.assign(apply, { afterMs });
}

// The apply's progress notes: its first change, its last, and one every PROGRESS_EVERY_MS between.
function applyProgressNotes(clock, progress) {
  let lastNote = -Infinity;
  const onProgress = (done, total) => {
    const at = clock.now();
    if (done !== 1 && done !== total && at - lastNote < PROGRESS_EVERY_MS) return;
    lastNote = at;
    progress.note(`apply ${done} of ${total} changes`);
  };
  return onProgress;
}

/**
 * Start the benchmark when the environment asks for it, and never otherwise.
 *
 * @param {object} [rootContext] the plugin object
 * @param {object} [options] env, setTimeout and writer overrides
 * @returns {boolean} whether a run was scheduled
 */
function startDisposableBench(rootContext = root, options = {}) {
  if (getEnv(rootContext, options, 'PREFLIGHT_BENCH') !== '1') return false;
  const schedule = options.setTimeout || rootContext.setTimeout || ((fn) => fn());
  schedule(async () => {
    try {
      await runDisposableBench(rootContext, options);
    } catch (error) {
      await reportFailedRun(rootContext, options, error);
    }
  }, 0);
  return true;
}

function errorText(error) {
  return error?.message || String(error);
}

// A run that threw: its error in the debug log and, where a result path is named, as the result;
// then Zotero quits unless told not to.
async function reportFailedRun(rootContext, options, error) {
  debug(rootContext, errorText(error));
  const resultPath = getEnv(rootContext, options, 'PREFLIGHT_BENCH_RESULT');
  if (resultPath) {
    try {
      const writer = resultWriter(rootContext, options);
      await writer(resultPath, `${JSON.stringify({ ok: false, error: errorText(error) }, null, 2)}\n`);
    } catch (_writeError) {
      // Keep the original failure visible in the Zotero debug log.
    }
  }
  if (getEnv(rootContext, options, 'PREFLIGHT_BENCH_QUIT') !== '0') getZotero(rootContext)?.Utilities?.Internal?.quit?.();
}

const api = {
  LIBRARY_SHAPE,
  ATTACHMENT_SHAPE,
  assertDisposableBenchPaths,
  allocate,
  buildSyntheticLibrary,
  quantileDraw,
  syntheticText,
  seedSyntheticLibrary,
  seedSyntheticAttachments,
  readHostQueues,
  hostIndexState,
  createLagSampler,
  createProgressLog,
  summarizeLateness,
  measureViewSortCost,
  instrumentNoticeTriggers,
  instrumentNoticeObservers,
  NOTICE_OBSERVERS,
  instrumentNoticeDeliveries,
  SORT_PROBE_SIZES,
  SORT_PROBE_SHAPES,
  SORT_PROBE_BUDGET_MS,
  parseProbeSizes,
  samplerControlPasses,
  runSamplerControl,
  createFrameSampler,
  summarizeFrameGaps,
  runFrameControl,
  warmScanSpread,
  assessRun,
  MAX_WARM_SCAN_SPREAD,
  waitForQuietThread,
  settleUntilControlPasses,
  measureLibraryScan,
  applyDefaultSelection,
  summarizeApplyTiming,
  sampled,
  runDisposableBench,
  startDisposableBench
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given -- bootstrap
// passes the Preflight object. Do not resolve this as `globalThis` (measured on Zotero
// 10.0.1: a different object, so exports landed where nothing read them).
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
