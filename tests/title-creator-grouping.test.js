const test = require('node:test');
const assert = require('node:assert/strict');

const {
  WEIGHTS,
  DEFAULT_DUPLICATE_THRESHOLD,
  creatorMatchKeys,
  creatorsAgree,
  conflictsOnPublishedIdentifier,
  similarityScore,
  groupDuplicates
} = require('../plugin/core/duplicates');

// A reach gap. Of the 2,545 duplicate sets Zotero flags on this library, only 981 agree on an
// identifier; the rest are TITLE-matched and this plugin's scoring never sees them, because
// title 6 + year 2 = 8 against a threshold of 10.
//
// The threshold is not the fix. An earlier measurement found that a title-year bucket scoring 12 merged records
// that were not duplicates, and the reason is structural: the score is ADDITIVE with no rejection
// step, so more weight anywhere buys false merges everywhere. Zotero's own detector is not a
// score at all -- it matches on a signal and then VETOES on contradictions.
//
// What evidence makes a title-matched pair safe, measured on the library copy over all 7,873
// equal-title pairs:
//
//   3,771  rejected: the two DOIs differ          <- Zotero's largest rejection class
//   2,663  grouped:  a creator agrees
//     725  rejected: one side has no creators
//     428  rejected: no creator agrees
//     249  rejected: years more than one apart
//      33  grouped:  NEITHER side has creators    <- Zotero is permissive here; this is not
//       4  rejected: the two ISBNs differ
//
// So creator agreement is the evidence, and it carries 2,663 of the 2,696 pairs Zotero groups.
//
// But Zotero's biggest veto is measurably WRONG for this plugin's subject. Of those 3,771
// DOI-conflict rejections, 2,916 are a preprint beside its published version (2,858 with
// agreeing creators) and only 646 are two published DOIs. A preprint and its published record
// are SUPPOSED to carry different DOIs -- that is the preprint-and-published class, the thing the classifier exists
// for -- so a differing DOI is evidence against identity only when neither side's DOI came from
// a preprint registrar. The same reasoning applies to the year veto: 227 of those pairs are more
// than one year apart, which is what a preprint-to-publication delay looks like.
//
// Zotero's own `Zotero.Duplicates` was considered and is deliberately NOT used; see the note in
// core/duplicates.js for why.

const creator = (lastName, firstName = '', fieldMode = 0) => ({ lastName, firstName, fieldMode, creatorType: 'author' });

const rec = (key, fields = {}) => ({
  key,
  libraryID: 1,
  title: 'A self adaptive weighting scheme for physics informed networks',
  year: '2022',
  DOI: '',
  ISBN: '',
  arxivId: '',
  abstractNote: '',
  creators: [creator('Zeng', 'Ailing')],
  ...fields
});

const grouped = (a, b) => groupDuplicates([a, b]).length === 1;

// ------------------------------------------------------------------ the creator key

test('a creator key is the last name and the first initial, as the host stores them', () => {
  assert.deepEqual(
    creatorMatchKeys([creator('Zeng', 'Ailing'), creator('van der Berg', 'Jan P.')]),
    ['zeng|a', 'van der berg|j']
  );
});

// Zotero holds a one-field name (an institution) with fieldMode 1 and takes no initial from it.
test('a single-field name carries no initial, so it matches on the name alone', () => {
  assert.deepEqual(creatorMatchKeys([creator('World Health Organization', '', 1)]), ['world health organization|']);
});

test('diacritics and case do not decide whether two creators are the same person', () => {
  assert.ok(creatorsAgree(creatorMatchKeys([creator('Müller', 'Jürgen')]), creatorMatchKeys([creator('Muller', 'Jurgen')])));
  assert.ok(creatorsAgree(creatorMatchKeys([creator('ZENG', 'ailing')]), creatorMatchKeys([creator('Zeng', 'Ailing')])));
});

test('CONTROL: a different initial is a different person, and an empty list agrees with nothing', () => {
  assert.equal(creatorsAgree(creatorMatchKeys([creator('Smith', 'John')]), creatorMatchKeys([creator('Smith', 'Alice')])), false);
  assert.equal(creatorsAgree(creatorMatchKeys([creator('Smith', 'John')]), []), false);
  assert.equal(creatorsAgree([], []), false, 'no evidence on either side is not agreement');
});

// ------------------------------------------------------------------ the new route

test('an equal discriminating title plus one agreeing creator groups a pair', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { creators: [creator('Zeng', 'Ailing'), creator('Li', 'Wei')] }),
    rec('BBBBBBBB', { creators: [creator('Chen', 'Bo'), creator('Zeng', 'Ailing')] })
  ), 'one agreeing creator anywhere in either list is the rule Zotero uses');
});

test('CONTROL: without an agreeing creator the same pair does not group', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { creators: [creator('Zeng', 'Ailing')] }),
    rec('BBBBBBBB', { creators: [creator('Chen', 'Bo')] })
  ), false, 'the 428 pairs no creator agrees on');
});

test('CONTROL: one side with no creators does not group, and neither side does not either', () => {
  assert.equal(grouped(rec('AAAAAAAA'), rec('BBBBBBBB', { creators: [] })), false, 'the 725 one-sided pairs');
  // Zotero groups this case -- 33 pairs on this library. This is deliberately stricter: the rule
  // is that creator agreement is the EVIDENCE, and two records with no creators at all supply
  // none. A title alone is what an earlier measurement found merging non-duplicates.
  assert.equal(grouped(rec('AAAAAAAA', { creators: [] }), rec('BBBBBBBB', { creators: [] })), false);
});

test('CONTROL: a title too generic to discriminate groups nothing, whoever wrote it', () => {
  for (const title of ['Preface', 'Editorial', '']) {
    assert.equal(grouped(rec('AAAAAAAA', { title }), rec('BBBBBBBB', { title })), false, title || '(blank)');
  }
});

// ------------------------------------------------------------------ the vetoes

test('two conflicting PUBLISHED DOIs veto the pair, title and creators notwithstanding', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { DOI: '10.1109/TCAD.2025.3531776' }),
    rec('BBBBBBBB', { DOI: '10.1145/3626184.3633321' })
  ), false, 'the 646 two-published-DOI pairs: two publications, not one record');
});

// The measured correction to Zotero's rule, and the whole point of doing this in the plugin.
test('a preprint DOI beside a published one is NOT a conflict -- it is the shape of the class', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { DOI: '10.48550/arXiv.2503.09427' }),
    rec('BBBBBBBB', { DOI: '10.1145/3770855.3819031' })
  ), '2,858 pairs Zotero rejects here, with agreeing creators');
  assert.ok(grouped(
    rec('AAAAAAAA', { DOI: '10.1101/2022.10.28.514305' }),
    rec('BBBBBBBB', { DOI: '10.1038/s41467-024-46361-1' })
  ), 'bioRxiv beside Nature Communications');
});

test('two differing preprint DOIs are not a conflict either, which is what a version is', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { DOI: '10.1101/2023.11.28.568918v2' }),
    rec('BBBBBBBB', { DOI: '10.1101/2023.11.28.568918' })
  ), 'the same deposit, two versions');
  assert.ok(grouped(
    rec('AAAAAAAA', { DOI: '10.48550/arXiv.2503.15391' }),
    rec('BBBBBBBB', { DOI: '10.21203/rs.3.rs-6209794/v1' })
  ), 'the same work on two servers');
});

// These records are comparable-shaped, which means their ISBNs arrive already normalized by
// core/health.js's comparableFromItem -- the fingerprint only case-folds. That two spellings of
// one ISBN are not a conflict is therefore a fact about the comparable, and it is asserted in
// tests/title-creator-wiring.test.js where the normalizing actually happens.
test('conflicting ISBNs veto the pair, which is how two editions stay two records', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { ISBN: '9780521431088' }),
    rec('BBBBBBBB', { ISBN: '9781402894626' })
  ), false);
  assert.ok(grouped(
    rec('AAAAAAAA', { ISBN: '9780521431088' }),
    rec('BBBBBBBB', { ISBN: '9780521431088' })
  ), 'the same ISBN is no veto');
  assert.ok(grouped(
    rec('AAAAAAAA', { ISBN: '9780521431088' }),
    rec('BBBBBBBB', { ISBN: '' })
  ), 'one ISBN is no conflict, as one DOI is none');
});

test('years more than one apart veto the pair, unless a preprint explains the gap', () => {
  assert.equal(grouped(rec('AAAAAAAA', { year: '2018' }), rec('BBBBBBBB', { year: '2022' })), false);
  assert.ok(grouped(rec('AAAAAAAA', { year: '2021' }), rec('BBBBBBBB', { year: '2022' })), 'one year apart is Zotero’s own tolerance');
  assert.ok(grouped(
    rec('AAAAAAAA', { year: '2018', DOI: '10.48550/arXiv.1812.06491' }),
    rec('BBBBBBBB', { year: '2022', DOI: '10.3934/fods.2022018' })
  ), 'the 227 pairs a preprint-to-publication delay separates by more than a year');
});

test('CONTROL: a veto is reported by its own predicate, so the reason is inspectable', () => {
  // Fingerprint shape, which is what the grouper holds: normalized and lower-cased keys.
  const published = (doi) => ({ doi, isbn: '', year: '' });
  assert.equal(conflictsOnPublishedIdentifier(published('10.1109/a'), published('10.1145/b')), true);
  assert.equal(conflictsOnPublishedIdentifier(published('10.48550/arXiv.1'), published('10.1145/b')), false);
  assert.equal(conflictsOnPublishedIdentifier(published('10.1109/a'), published('10.1109/a')), false);
  assert.equal(conflictsOnPublishedIdentifier(published('10.1109/a'), published('')), false, 'one DOI is no conflict');
});

// ------------------------------------------------------------------ nothing existing may move

test('CONTROL: the threshold and every weight are untouched', () => {
  assert.equal(DEFAULT_DUPLICATE_THRESHOLD, 10, 'measured: raising this merged non-duplicates');
  assert.deepEqual({ ...WEIGHTS }, { doi: 10, arxivId: 9, title: 6, year: 2, abstract: 10 });
});

test('CONTROL: the score itself is unchanged, including that title plus year still falls short', () => {
  const a = { title: 'a self adaptive weighting scheme', year: '2022', doi: '', arxivId: '', abstract: '' };
  const b = { ...a };
  assert.equal(similarityScore(a, b), 8, 'title 6 + year 2, still below the threshold of 10');
  assert.equal(similarityScore({ ...a, doi: '10.1/x' }, { ...b, doi: '10.1/x' }), 18);
});

test('CONTROL: the identifier routes still group without any creator evidence at all', () => {
  assert.ok(grouped(
    rec('AAAAAAAA', { title: 'One title', DOI: '10.1/x', creators: [] }),
    rec('BBBBBBBB', { title: 'Another title entirely', DOI: '10.1/x', creators: [] })
  ), 'a shared DOI is the strong evidence and never needed a creator');
});

test('CONTROL: a pair with nothing in common is still not a group', () => {
  assert.equal(grouped(
    rec('AAAAAAAA', { title: 'Transformers for protein folding', creators: [creator('Jumper', 'John')] }),
    rec('BBBBBBBB', { title: 'A survey of graph neural networks', creators: [creator('Zeng', 'Ailing')] })
  ), false);
});
