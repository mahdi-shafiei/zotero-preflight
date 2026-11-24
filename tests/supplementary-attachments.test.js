const test = require('node:test');
const assert = require('node:assert/strict');

const { isSupplementaryAttachment, createHealthScan } = require('../plugin/core/health');

// The supplementary-title check, SUPP_TITLE, for attachments. The attachment checks read content type and
// nothing else, so a paper with `article.pdf` plus `article_supp1.pdf` is reported as having
// "multiple PDFs that do not appear to be duplicates" -- noise on a correctly filed item.
//
// The signals are the ones measured on real attachments: a `_suppN` marker, the media and archive extensions, and a
// leading "Supplementary"/"Supporting Information". The last of those reuses the item-level
// recogniser rather than restating it, because its precision was expensive: the noun after
// "supplementary" is what separates the supplement from the research, and "supplementary motor
// area" is a brain region.
//
// Attachment snapshots keep their title under `fields` (bootstrap's
// zoteroAttachmentToHealthSnapshot), which `getAttachmentField` reads and health.js's own getField
// does not -- so the fixtures here use that shape, the one the host actually builds.

const supp = (fields = {}) => ({ key: 'X', libraryID: 1, contentType: 'application/pdf', ...fields });
const titled = (title, rest = {}) => supp({ fields: { title }, ...rest });

// ------------------------------------------------------------------ the recogniser

test('a _suppN marker in the filename marks an attachment supplementary', () => {
  assert.equal(isSupplementaryAttachment(supp({ filename: 'nature12373_supp1.pdf' })), true);
  assert.equal(isSupplementaryAttachment(supp({ filename: 'paper_supp.pdf' })), true);
  assert.equal(isSupplementaryAttachment(supp({ filename: 'paper_supp_2.pdf' })), true);
  assert.equal(isSupplementaryAttachment(supp({ filename: 'paper_supplementary.pdf' })), true);
});

test('a _suppN marker in the title counts too, since many titles are the filename', () => {
  assert.equal(isSupplementaryAttachment(titled('srep04567_supp2.pdf')), true);
});

test('the known media and archive extensions are supplementary', () => {
  for (const ext of ['mp4', 'avi', 'mov', 'zip', 'MP4', 'ZIP']) {
    assert.equal(isSupplementaryAttachment(supp({ filename: `movie1.${ext}` })), true, ext);
  }
});

test('an extension is read from the url when there is no stored filename', () => {
  // A linked-URL attachment has no attachmentPath, so Zotero's attachmentFilename is '' for it
  // (xpcom/data/item.js:3601) -- the url is the only place the extension appears.
  assert.equal(isSupplementaryAttachment(supp({ fields: { url: 'https://example.org/s1.zip' } })), true);
  assert.equal(
    isSupplementaryAttachment(supp({ fields: { url: 'https://example.org/s1.zip?token=abc#x' } })),
    true,
    'a query string or fragment must not hide the extension'
  );
});

test('a leading Supplementary or Supporting Information phrase is supplementary', () => {
  assert.equal(isSupplementaryAttachment(titled('Supplementary Material')), true);
  assert.equal(isSupplementaryAttachment(titled('Supplementary Data 1')), true);
  assert.equal(isSupplementaryAttachment(titled('Supporting Information')), true);
});

// The precision the item-level recogniser was given, inherited rather than restated.
test('CONTROL: a paper about something supplementary is not a supplement', () => {
  assert.equal(isSupplementaryAttachment(titled('Supplementary motor area activation in Parkinson disease')), false);
  assert.equal(isSupplementaryAttachment(titled('Supplementary cementitious materials in concrete')), false);
});

test('CONTROL: an ordinary attachment is not supplementary', () => {
  for (const attachment of [
    titled('Full Text PDF'),
    titled('Deep residual learning for image recognition'),
    supp({ filename: 'he-2016-deep-residual.pdf' }),
    supp({ filename: 'data_support.pdf' }),
    supp({ fields: { url: 'https://example.org/article.pdf' } }),
    supp({})
  ]) {
    assert.equal(isSupplementaryAttachment(attachment), false, JSON.stringify(attachment));
  }
});

// ------------------------------------------------------------------ what it changes in the scan

const LONG = 'The same paper content, long enough to fingerprint. '.repeat(20);

const itemWith = (attachments) => ({
  key: 'A',
  id: 10,
  libraryID: 1,
  title: 'A paper',
  DOI: '10.1/a',
  date: '2024',
  publicationTitle: 'Journal',
  tags: [],
  collections: [1],
  attachments
});

const scan = (items) => createHealthScan({ scope: { kind: 'selection', libraryID: 1 }, items });
const byTitle = (plan, title) => plan.issues.filter((issue) => issue.title === title);

// The false positive this closes.
test('an article plus its supplement is not reported as multiple PDFs', async () => {
  const plan = await scan([itemWith([
    { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 100, fileExists: true, fields: { title: 'Full Text PDF' } },
    { key: 'PB', id: 101, parentItemID: 10, contentType: 'application/pdf', text: `${LONG} different`, size: 900, fileExists: true, fields: { title: 'Supplementary Material' } }
  ])]);

  assert.deepEqual(byTitle(plan, 'Multiple PDFs'), []);
});

test('CONTROL: two genuine PDFs are still reported as multiple PDFs', async () => {
  const plan = await scan([itemWith([
    { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 100, fileExists: true, fields: { title: 'Full Text PDF' } },
    { key: 'PB', id: 101, parentItemID: 10, contentType: 'application/pdf', text: `${LONG} different`, size: 200, fileExists: true, fields: { title: 'Accepted manuscript' } }
  ])]);

  const found = byTitle(plan, 'Multiple PDFs');
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.count, 2);
  assert.equal(found[0].evidence.supplementary, 0);
});

test('the supplementary count is named where it suppressed the report', async () => {
  const plan = await scan([itemWith([
    { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 100, fileExists: true, fields: { title: 'Full Text PDF' } },
    { key: 'PB', id: 101, parentItemID: 10, contentType: 'application/pdf', text: `${LONG} b`, size: 900, fileExists: true, filename: 'x_supp1.pdf' },
    { key: 'PC', id: 102, parentItemID: 10, contentType: 'application/pdf', text: `${LONG} c`, size: 800, fileExists: true, filename: 'x_supp2.pdf' },
    { key: 'PD', id: 103, parentItemID: 10, contentType: 'application/pdf', text: `${LONG} d`, size: 150, fileExists: true, fields: { title: 'Accepted manuscript' } }
  ])]);

  const found = byTitle(plan, 'Multiple PDFs');
  assert.equal(found.length, 1, 'two non-supplementary PDFs still warrant the report');
  assert.equal(found[0].evidence.count, 4);
  assert.equal(found[0].evidence.supplementary, 2);
});

// A supplement is often the larger file -- scans of figures -- so picking by size alone can trash
// the article and keep the supplement. The merge is behind a preview, but the preview should not be
// proposing that in the first place.
test('a duplicate-PDF merge keeps the article over a larger supplement', async () => {
  const plan = await scan([itemWith([
    { key: 'ART', id: 100, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 100, fileExists: true, fields: { title: 'Full Text PDF' } },
    { key: 'SUP', id: 101, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 5000, fileExists: true, fields: { title: 'Supplementary Material' } }
  ])]);

  const merge = plan.actions
    .flatMap((action) => action.changes)
    .find((change) => change.kind === 'mergeAttachmentMetadata');
  assert.ok(merge, 'the identical fingerprints must still be found');
  assert.equal(merge.keep.key, 'ART', 'the article is kept even though the supplement is larger');
  assert.deepEqual(merge.trash.map((ref) => ref.key), ['SUP']);
});

test('CONTROL: with no supplement in the group the largest is still kept', async () => {
  const plan = await scan([itemWith([
    { key: 'SMALL', id: 100, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 100, fileExists: true, fields: { title: 'Full Text PDF' } },
    { key: 'BIG', id: 101, parentItemID: 10, contentType: 'application/pdf', text: LONG, size: 5000, fileExists: true, fields: { title: 'Full Text PDF' } }
  ])]);

  const merge = plan.actions
    .flatMap((action) => action.changes)
    .find((change) => change.kind === 'mergeAttachmentMetadata');
  assert.equal(merge.keep.key, 'BIG');
});

// Where the extension half of SUPP_TITLE earns its place: these attachments are not PDFs, so the
// content-type filter never sees them, and an item holding only a dataset is a different situation
// from one holding nothing at all.
test('an item whose only files are supplementary says so on the no-PDF report', async () => {
  const plan = await scan([itemWith([
    { key: 'Z1', id: 100, parentItemID: 10, contentType: 'application/zip', filename: 'dataset.zip', fileExists: true },
    { key: 'V1', id: 101, parentItemID: 10, contentType: 'video/mp4', filename: 'movie1.mp4', fileExists: true }
  ])]);

  const found = byTitle(plan, 'No PDF attachment');
  assert.equal(found.length, 1, 'it still has no PDF, so the report stands');
  assert.equal(found[0].evidence.supplementaryFiles, 2);
});

test('CONTROL: an item with no attachments at all reports no supplementary files', async () => {
  const plan = await scan([itemWith([])]);

  const found = byTitle(plan, 'No PDF attachment');
  assert.equal(found.length, 1);
  assert.equal(found[0].evidence.supplementaryFiles, 0);
});

test('a standalone PDF that looks supplementary says so', async () => {
  const plan = await scan([
    { key: 'S', id: 20, libraryID: 1, itemType: 'attachment', attachmentContentType: 'application/pdf', parentItemID: null, tags: [], fields: { title: 'Supplementary Material' } },
    { key: 'T', id: 21, libraryID: 1, itemType: 'attachment', attachmentContentType: 'application/pdf', parentItemID: null, tags: [], fields: { title: 'Full Text PDF' } }
  ]);

  const found = byTitle(plan, 'Standalone PDF');
  assert.equal(found.length, 2, 'both are still reported -- this only adds evidence');
  const byKey = new Map(found.map((issue) => [issue.itemRefs[0].key, issue.evidence.supplementary]));
  assert.equal(byKey.get('S'), true);
  assert.equal(byKey.get('T'), false);
});

// ------------------------------------------------------------------ the host supplies the filename

const { makeBootstrapContext, runScript } = require('./helpers/bootstrap-context');

// Without this the two filename signals would be dead in production and green in every fixture that
// set `filename` itself -- the shape of defect that once cost a whole feature.
test('the attachment snapshot carries the filename the recogniser reads', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  // The snapshot derives its text signals through the core namespace, which startup wires.
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const attachment = {
    key: 'PA',
    id: 100,
    libraryID: 1,
    parentItemID: 10,
    itemTypeID: 14,
    attachmentContentType: 'application/pdf',
    attachmentFilename: 'nature12373_supp1.pdf',
    attachmentText: 'text',
    getField: () => '',
    getAttachments: () => []
  };

  const snapshot = await context.PaperReconciler.zoteroAttachmentToHealthSnapshot(attachment);

  assert.equal(snapshot.filename, 'nature12373_supp1.pdf');
  assert.equal(isSupplementaryAttachment(snapshot), true, 'and the snapshot is recognised by it');
});

// A linked URL has no stored path, so Zotero answers '' -- that must not become "undefined".
test('an attachment with no filename yields an empty string, not undefined', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  // The snapshot derives its text signals through the core namespace, which startup wires.
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const snapshot = await context.PaperReconciler.zoteroAttachmentToHealthSnapshot({
    key: 'L', id: 1, libraryID: 1, parentItemID: 2, attachmentFilename: '', getField: () => '', getAttachments: () => []
  });
  assert.equal(snapshot.filename, '');
});

// The getter throws on some ancient relative paths; a scan must not die on one item.
test('a filename getter that throws is absorbed', async () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  // The snapshot derives its text signals through the core namespace, which startup wires.
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const hostile = {
    key: 'H', id: 3, libraryID: 1, parentItemID: 4, getField: () => '', getAttachments: () => [],
    get attachmentFilename() { throw new Error('NS_ERROR_FILE_UNRECOGNIZED_PATH'); }
  };

  const snapshot = await context.PaperReconciler.zoteroAttachmentToHealthSnapshot(hostile);
  assert.equal(snapshot.filename, '');
});
