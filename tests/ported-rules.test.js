// Rules ported from the "paper discovery" Zotero DOI-repair pipeline, where each one is
// recorded as a bug that shipped. Only the rules transfer: that project reads a Zotero
// SQLite copy offline and emits an RDF to re-import, which creates new items beside the
// originals, while this plugin repairs in place behind a preview.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createHealthScan,
  normalizeDoi,
  findDuplicateCandidateGroups
} = require('../plugin/core/health');
const { similarityScore, fingerprintItem } = require('../plugin/core/duplicates');

function snapshot(overrides = {}) {
  return {
    key: overrides.key || 'A',
    libraryID: 1,
    itemType: 'journalArticle',
    title: 'A sufficiently discriminating article title',
    DOI: '',
    date: '2026',
    url: '',
    extra: '',
    publicationTitle: 'Journal',
    abstractNote: '',
    tags: [],
    collections: [1],
    attachments: [],
    ...overrides
  };
}

async function scan(items, options = {}) {
  return createHealthScan({
    items,
    scope: { kind: 'selection', libraryID: 1, itemCount: items.length },
    options: { maxIssues: 5000, maxActions: 5000, ...options }
  });
}

function actionsMatching(plan, pattern) {
  return plan.actions.filter((action) => pattern.test(action.id));
}

function reasonsMatching(plan, pattern) {
  return plan.actions
    .flatMap((action) => action.changes || [])
    .map((change) => change.reason || '')
    .filter((reason) => pattern.test(reason));
}

// ---------------------------------------------------------------- tier 3a: clean_doi
// resolve.py clean_doi: "URLs bolt things onto the end that are not part of the DOI...
// Left in place these produce DOIs that resolve nowhere."
test('normalizeDoi strips the junk URLs bolt onto a DOI', () => {
  assert.equal(normalizeDoi('https://doi.org/10.1234/abcd?commit=abc'), '10.1234/abcd');
  assert.equal(normalizeDoi('https://doi.org/10.1234/abcd#fragment'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd/full'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd/abstract'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd/supplemental'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd.pdf'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd.xml'), '10.1234/abcd');
  assert.equal(normalizeDoi('10.1234/abcd.epub'), '10.1234/abcd');
});

// README: "DOIs have more than one path segment. 10.1088/2632-2153/ae7d85 truncated at
// the first slash becomes the journal, not the article."
test('normalizeDoi keeps every path segment of a multi-segment DOI', () => {
  assert.equal(normalizeDoi('10.1088/2632-2153/ae7d85'), '10.1088/2632-2153/ae7d85');
  assert.equal(normalizeDoi('https://doi.org/10.1088/2632-2153/ae7d85'), '10.1088/2632-2153/ae7d85');
});

// clean_doi strips a trailing version only on the bioRxiv dated shape, so a DOI whose
// own suffix merely ends in a digit-v-digit is left alone.
test('normalizeDoi strips a bioRxiv version suffix but not any trailing vN', () => {
  assert.equal(normalizeDoi('10.1101/2026.01.02.688526v1'), '10.1101/2026.01.02.688526');
  assert.equal(normalizeDoi('10.1234/abcdv1'), '10.1234/abcdv1');
});

// ---------------------------------------------------------------- tier 3b: DOI-expected types
// zdb.py EXPECT: only types "where a DOI is normally expected" are candidates.
test('missing DOI is reported only for item types where a DOI is expected', async () => {
  const plan = await scan([
    snapshot({ key: 'ART', itemType: 'journalArticle' }),
    snapshot({ key: 'WEB', itemType: 'webpage' }),
    snapshot({ key: 'SOFT', itemType: 'computerProgram' }),
    snapshot({ key: 'PRES', itemType: 'presentation' })
  ]);

  const reported = actionsMatching(plan, /^metadata-missing-doi-/).map((action) => action.itemRefs[0].key);
  assert.deepEqual(reported, ['ART']);
});

// A type that does not expect a DOI and has none is not a finding of any kind. The blank DOI
// used to fall through the missing-DOI branch to the malformed-DOI one, because an empty string
// does not match the DOI pattern: a 1,000-record synthetic library with no planted malformed
// DOIs reported 64 "Malformed DOI" rows, one per DOI-less record of these types.
const TYPES_WITHOUT_DOI = ['computerProgram', 'webpage', 'blogPost', 'document', 'presentation'];
const ANY_DOI_ACTION = /^metadata-(missing|recover|normalize|invalid)-doi-/;

test('a blank DOI on a type that does not expect one yields no DOI finding', async () => {
  for (const itemType of TYPES_WITHOUT_DOI) {
    for (const DOI of ['', '   ']) {
      const plan = await scan([snapshot({ key: 'NODOI', itemType, DOI })]);
      assert.deepEqual(actionsMatching(plan, ANY_DOI_ACTION).map((action) => action.id), [], `${itemType} with DOI ${JSON.stringify(DOI)}`);
      assert.deepEqual(plan.issues.filter((issue) => issue.title === 'Malformed DOI').length, 0, itemType);
    }
  }
});

test('CONTROL: a malformed non-blank DOI is still reported invalid on a type without DOIs', async () => {
  for (const itemType of TYPES_WITHOUT_DOI) {
    const plan = await scan([snapshot({ key: 'BAD', itemType, DOI: 'not-a-doi' })]);
    const reported = actionsMatching(plan, ANY_DOI_ACTION);
    assert.deepEqual(reported.map((action) => action.label), ['Report invalid DOI'], itemType);
    assert.equal(reported[0].itemRefs[0].key, 'BAD');
  }
});

test('CONTROL: a blank DOI on a type that expects one is still reported missing', async () => {
  for (const itemType of ['journalArticle', 'report']) {
    const plan = await scan([snapshot({ key: 'MISS', itemType })]);
    const reported = actionsMatching(plan, ANY_DOI_ACTION);
    assert.deepEqual(reported.map((action) => action.label), ['Report missing DOI'], itemType);
  }
});

test('an item whose type is unknown still reports a missing DOI', async () => {
  const plan = await scan([snapshot({ key: 'NOTYPE', itemType: undefined })]);
  assert.equal(actionsMatching(plan, /^metadata-missing-doi-/).length, 1);
});

// ---------------------------------------------------------------- tier 2: arXiv doi.org URL
// fix-arxiv-doi-urls.js: rewrite a doi.org arXiv URL to the arXiv page, DOI untouched.
test('a doi.org arXiv URL is rewritten to the arXiv abstract page', async () => {
  const plan = await scan([snapshot({
    key: 'ARX',
    DOI: '10.48550/arXiv.2607.11079',
    url: 'https://doi.org/10.48550/arXiv.2607.11079'
  })]);

  const [action] = actionsMatching(plan, /^metadata-arxiv-doi-url-/);
  assert.ok(action, 'expected an arXiv URL rewrite action');
  const [change] = action.changes;
  assert.equal(change.kind, 'setFields');
  assert.deepEqual(change.fields, { url: 'https://arxiv.org/abs/2607.11079' });
  assert.equal(Object.prototype.hasOwnProperty.call(change.fields, 'DOI'), false);
});

test('the rewrite accepts dx.doi.org, http, and any casing of arXiv', async () => {
  for (const url of [
    'http://doi.org/10.48550/arxiv.2607.11079',
    'https://dx.doi.org/10.48550/ARXIV.2607.11079',
    'https://doi.org/10.48550/arXiv/2607.11079'
  ]) {
    const plan = await scan([snapshot({ key: 'ARX', url })]);
    const [action] = actionsMatching(plan, /^metadata-arxiv-doi-url-/);
    assert.ok(action, `expected a rewrite for ${url}`);
    assert.deepEqual(action.changes[0].fields, { url: 'https://arxiv.org/abs/2607.11079' });
  }
});

test('a versioned arXiv id is rewritten to the latest version', async () => {
  const plan = await scan([snapshot({ key: 'ARX', url: 'https://doi.org/10.48550/arXiv.2607.11079v3' })]);
  assert.deepEqual(actionsMatching(plan, /^metadata-arxiv-doi-url-/)[0].changes[0].fields, {
    url: 'https://arxiv.org/abs/2607.11079'
  });
});

test('a legacy arXiv id keeps its slash', async () => {
  const plan = await scan([snapshot({ key: 'ARX', url: 'https://doi.org/10.48550/arXiv.cond-mat/0001001' })]);
  assert.deepEqual(actionsMatching(plan, /^metadata-arxiv-doi-url-/)[0].changes[0].fields, {
    url: 'https://arxiv.org/abs/cond-mat/0001001'
  });
});

test('trailing punctuation carried in from prose is stripped before validation', async () => {
  const plan = await scan([snapshot({ key: 'ARX', url: 'https://doi.org/10.48550/arXiv.2607.11079>).' })]);
  assert.deepEqual(actionsMatching(plan, /^metadata-arxiv-doi-url-/)[0].changes[0].fields, {
    url: 'https://arxiv.org/abs/2607.11079'
  });
});

// The script's own warning: "searching for 48550 alone also matches innocent items -
// a PubMed id (24855027), a journal article id (S0021925819348550)."
test('a bare 48550 substring elsewhere in a URL is never rewritten', async () => {
  const plan = await scan([
    snapshot({ key: 'PMID', url: 'https://pubmed.ncbi.nlm.nih.gov/24855027/' }),
    snapshot({ key: 'JART', url: 'https://www.sciencedirect.com/science/article/pii/S0021925819348550' }),
    snapshot({ key: 'OTHER', url: 'https://example.test/10.48550/arXiv.2607.11079' })
  ]);
  assert.equal(actionsMatching(plan, /^metadata-arxiv-doi-url-/).length, 0);
});

// "matched but unusable - report, don't guess"
test('a doi.org arXiv URL whose id does not validate is reported, not rewritten', async () => {
  const plan = await scan([snapshot({ key: 'BAD', url: 'https://doi.org/10.48550/arXiv.not-an-id' })]);
  assert.equal(actionsMatching(plan, /^metadata-arxiv-doi-url-/).length, 0);
  assert.equal(reasonsMatching(plan, /unparseable arXiv id/).length, 1);
});

test('a URL that already points at arxiv.org is left alone', async () => {
  const plan = await scan([snapshot({ key: 'OK', url: 'https://arxiv.org/abs/2607.11079' })]);
  assert.equal(actionsMatching(plan, /^metadata-arxiv-doi-url-/).length, 0);
});

// ---------------------------------------------------------------- tier 1: write guards
// README: "Correction notices share their title with the original article. Skip anything
// whose title starts Correction/Erratum/Retraction/Addendum."
test('a correction notice is never grouped with the article it corrects', async () => {
  const shared = 'Deep learning for protein folding at scale';
  const groups = findDuplicateCandidateGroups([
    snapshot({ key: 'ORIG', title: shared, abstractNote: 'x'.repeat(200) }),
    snapshot({ key: 'CORR', title: `Correction: ${shared}`, abstractNote: 'x'.repeat(200) })
  ], { threshold: 8 });
  assert.deepEqual(groups, []);

  const plan = await scan([
    snapshot({ key: 'ORIG', title: shared, abstractNote: 'x'.repeat(200) }),
    snapshot({ key: 'CORR', title: `Erratum to: ${shared}`, abstractNote: 'x'.repeat(200) })
  ], { duplicateThreshold: 8 });
  assert.equal(actionsMatching(plan, /^duplicates-/).length, 0);
  assert.equal(reasonsMatching(plan, /correction notice/).length, 1);
});

test('every correction prefix the pipeline records is recognized', async () => {
  for (const prefix of ['Correction', 'Erratum', 'Retraction', 'Addendum']) {
    const plan = await scan([snapshot({ key: 'C', title: `${prefix}: a paper title here` })]);
    assert.equal(reasonsMatching(plan, /correction notice/).length, 1, `${prefix} not recognized`);
  }
});

// README: "ACS deposits <doi>.s001 for supporting information and IEEE deposits <doi>/mm1
// for video. They inherit the article's title but carry no authors."
test('a supplementary record is never grouped with its parent article', async () => {
  const shared = 'Catalytic mechanism of a copper complex';
  const groups = findDuplicateCandidateGroups([
    snapshot({ key: 'ART', title: shared, DOI: '10.1021/jacs.1c01234' }),
    snapshot({ key: 'SI', title: shared, DOI: '10.1021/jacs.1c01234.s001' })
  ], { threshold: 8 });
  assert.deepEqual(groups, []);
});

test('both supplementary DOI shapes are recognized and reported', async () => {
  const plan = await scan([
    snapshot({ key: 'ACS', DOI: '10.1021/jacs.1c01234.s001' }),
    snapshot({ key: 'IEEE', DOI: '10.1109/tmi.2020.1234567/mm1' })
  ]);
  assert.equal(reasonsMatching(plan, /supplementary record/).length, 2);
});

test('an ordinary multi-segment DOI is not mistaken for a supplementary record', async () => {
  const plan = await scan([snapshot({ key: 'OK', DOI: '10.1088/2632-2153/ae7d85' })]);
  assert.equal(reasonsMatching(plan, /supplementary record/).length, 0);
});

// ---------------------------------------------------------------- tier 4: short titles
// README: "under 3 content words a title is not discriminating at all". Ported as a
// tightening: an indiscriminate title earns no title weight. The pipeline's fuzzy overlap
// bands are deliberately NOT ported - scoring here is exact equality between library
// items, so adding overlap would loosen matching and create false merges.
test('a title under three content words earns no title weight', () => {
  const short = fingerprintItem({ title: 'Introduction' });
  const alsoShort = fingerprintItem({ title: 'Introduction' });
  assert.equal(similarityScore(short, alsoShort), 0);

  const twoWords = fingerprintItem({ title: 'T Rex' });
  assert.equal(similarityScore(twoWords, fingerprintItem({ title: 'T Rex' })), 0);
});

test('a title of three or more content words still earns title weight', () => {
  const fp = fingerprintItem({ title: 'Attention is all you need' });
  assert.equal(similarityScore(fp, fingerprintItem({ title: 'Attention is all you need' })), 6);
});

test('two different papers sharing a short title and year are not duplicates', () => {
  const groups = findDuplicateCandidateGroups([
    snapshot({ key: 'P1', title: 'Preface', date: '2026' }),
    snapshot({ key: 'P2', title: 'Preface', date: '2026' })
  ], { threshold: 8 });
  assert.deepEqual(groups, []);
});

test('a short title does not stop a DOI match from grouping', () => {
  const groups = findDuplicateCandidateGroups([
    snapshot({ key: 'D1', title: 'Preface', DOI: '10.1234/abcd' }),
    snapshot({ key: 'D2', title: 'Preface', DOI: '10.1234/abcd' })
  ], { threshold: 10 });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['D1', 'D2']);
});

// ---------------------------------------------------------------- responsiveness
// Zotero's UI is single threaded. A scan that never returns control to the event loop freezes
// the application for its whole duration, so every per-item phase must yield. The yield
// callback carries the phase name, which makes this assertion exact rather than a count.
function manyItems(count) {
  return Array.from({ length: count }, (_, index) => snapshot({
    key: `K${index}`,
    title: `A sufficiently discriminating title number ${index}`,
    DOI: '',
    date: '2026'
  }));
}

test('the metadata phase yields to the event loop', async () => {
  const phases = new Set();
  const items = manyItems(24);

  await createHealthScan({
    items,
    scope: { kind: 'library', libraryID: 1, itemCount: items.length },
    options: { yieldEvery: 4, onYield: (_index, phase) => phases.add(phase) }
  });

  assert.ok(phases.has('metadata'), `metadata never yielded; saw ${[...phases].join(', ') || 'nothing'}`);
});

test('each per-item scan phase identifies itself when it yields', async () => {
  const phases = new Set();
  const items = manyItems(24);

  await createHealthScan({
    items,
    scope: { kind: 'library', libraryID: 1, itemCount: items.length },
    options: { yieldEvery: 4, onYield: (_index, phase) => phases.add(phase) }
  });

  for (const phase of ['metadata', 'attachments', 'tags', 'citation-keys', 'organization']) {
    assert.ok(phases.has(phase), `${phase} never yielded`);
  }
});

test('a scan lets a queued task run before it finishes', async () => {
  let ranDuringScan = false;
  const items = manyItems(40);

  const scan = createHealthScan({
    items,
    scope: { kind: 'library', libraryID: 1, itemCount: items.length },
    options: {
      yieldEvery: 4,
      onYield: () => new Promise((resolve) => setTimeout(resolve, 0))
    }
  });
  setTimeout(() => { ranDuringScan = true; }, 0);

  await scan;

  assert.equal(ranDuringScan, true, 'the scan starved the event loop for its whole duration');
});
