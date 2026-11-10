const test = require('node:test');
const assert = require('node:assert/strict');

const { referringRecordKind, isReferringRecord, isDuplicateMergeCandidate } = require('../plugin/core/health');
const { isComparableZoteroItem } = require('../plugin/modules/duplicates');

// An early survey listed fifteen conventions and a later target kept six, dropping the seven REFERRING ones with
// no reason recorded. They are a different class from a correction notice: a peer review report,
// a decision letter, a recommendation and a comment are records ABOUT another work rather than
// corrections to it, so they get their own recogniser and their own finding. Routing them through
// isCorrectionNotice would make the scan tell the user that "Comment on ..." is an erratum.
//
// Why it matters, measured on the library copy rather than argued. One pair: an F1000 peer review
// report and the article it reviews share an identical 1,084-character abstract and score 12
// against a threshold of 10. They are held apart today only because their DOIs conflict, which is
// the double-contradiction veto -- and with the review report's DOI absent,
// `areDuplicateCandidates` returns TRUE. Both are journalArticle, so the group classifies
// `sameType` and MERGEABLE: a peer review report merged into the article it reviews, which is
// a destructive write, one missing field away.
//
// Precision was measured by reading every match, not by a filter. 71 of 184,802 titles match, all
// 71 are genuine referring records, and 23 real "Review of ..." articles are left alone.

const item = (title, itemType = 'journalArticle') => ({
  key: 'K',
  libraryID: 1,
  itemType,
  getField: (field) => ({ title }[field] || '')
});

// Every entry is a title shape the measured corpus actually holds.
const REFERRING_TITLES = [
  ['Peer Review Report For: Synthetic dataset to study perovskite cells', 'a peer review report'],
  ['Reviewer #1 (Public review): A predictive systems vaccinology framework', 'a reviewer report'],
  ['Reviewer #3 (Public Review): Statistical analysis supports localization', 'a reviewer report'],
  ['Decision letter: Distinct synaptic transfer functions in photoreceptors', 'an editorial decision letter'],
  ['eLife Assessment: A deep learning framework for synaptic event analysis', 'an eLife assessment'],
  ['Faculty Opinions recommendation of Metabolic engineering of novel lignin', 'a recommendation of another work'],
  ['Comment on "Hilbert\'s Sixth Problem: Derivation of Fluid Equations"', 'a comment on another work'],
  ['Comment on: Dietary yeast reduce inflammation in central nerve system', 'a comment on another work'],
  ['Comment on article by chkrebtii, campbell, calderhead, and girolami', 'a comment on another work'],
  ['Comments on ‘on large-scale circulations in convecting atmospheres’', 'a comment on another work'],
  ['Reply to Lesho and Clifford', 'a reply to another work'],
  ['Reply to: Deeper evaluation of a single-cell foundation model', 'a reply to another work'],
  ['Replies to "Issues arising from benchmarking imputation methods"', 'a reply to another work'],
  ['Review for "Towards robust statistical inference for complex models"', 'a review of another work'],
  ['Review for gonzalez-sanchez et al.', 'a review of another work'],
  ['Review of: "GeAR: Generation Augmented Retrieval"', 'a review of another work'],
  ['Review of watson-parris et al.', 'a review of another work'],
  ['Review of “Making Sense of Genes” by Kostas Kampourakis', 'a review of another work']
];

test('every referring convention is recognised, and names which one it is', () => {
  for (const [title, kind] of REFERRING_TITLES) {
    assert.equal(referringRecordKind(item(title)), kind, `wrong kind for: ${title}`);
    assert.equal(isReferringRecord(item(title)), true, `not recognised: ${title}`);
  }
});

// The false-positive guard, and the reason "Review of" needs a referenced work where "Comment on"
// does not. Measured: a bare `^review of` rule matches 28 titles, of which 23 are real review
// ARTICLES -- so the phrase has an ordinary sense and the rule must see a quoted title or an
// author list. "Comment on" and "Reply to" have no such sense: all 23 matches of those two
// patterns were referring records (14 + 9). This read "22 of 22" until a correction -- a figure no run
// produced, typed between a 20 and a 23.
test('CONTROL: a real review article is not a referring record', () => {
  for (const title of [
    'Review of Industrial Robot Stiffness Identification and Modelling',
    'Review of Machine Learning Methods for the Reconstruction of Pathways',
    'Review of Physics-Informed Neural Networks: Challenges in Loss Design',
    'Review of the Proteomics and Metabolic Properties of C. glutamicum',
    'Review of current methods for characterizing virulence potential',
    'Reviews on Artificial Intelligence',
    'Reviewing Scientific Papers for Critical Problems With Reasoning'
  ]) {
    assert.equal(isReferringRecord(item(title)), false, `must not flag the article: ${title}`);
    assert.equal(referringRecordKind(item(title)), '', `must name no kind: ${title}`);
  }
});

test('CONTROL: ordinary articles whose titles merely echo the vocabulary are left alone', () => {
  for (const title of [
    'Decision making by modular polyketide synthases',
    'Note on the John Transform for Object Classification',
    'Peer review in the age of large language models',
    'Assessment of soil carbon stocks under eLife-funded projects',
    'Recommendation systems for metabolic pathway design',
    'Commentary on the state of reproducibility',
    'Replying is not required: asynchronous review workflows'
  ]) {
    assert.equal(isReferringRecord(item(title)), false, `must not flag the article: ${title}`);
  }
});

// The anchor is what keeps a real article out, exactly as it does for the two shipped recognisers:
// a title that merely CONTAINS the phrase is not a referring record.
test('CONTROL: the patterns are anchored, so a mid-title phrase does not match', () => {
  for (const title of [
    'A reply to reviewers is not a publication',
    'Methods that comment on their own uncertainty',
    'Evidence from a decision letter archive',
    'Our review of "GeAR: Generation Augmented Retrieval" is forthcoming'
  ]) {
    assert.equal(isReferringRecord(item(title)), false, `must not flag: ${title}`);
  }
});

test('a blank or missing title is not a referring record', () => {
  assert.equal(isReferringRecord(), false);
  assert.equal(isReferringRecord({}), false);
  assert.equal(referringRecordKind({ title: '' }), '');
  assert.equal(referringRecordKind({ title: '   ' }), '');
});

// A snapshot carries its title as a plain property; a live item answers getField. Both reach the
// recogniser, because candidacy is asked on both sides of the pipeline.
test('a snapshot and a live item are read the same way', () => {
  const title = 'Decision letter: Distinct synaptic transfer functions';
  assert.equal(isReferringRecord({ title }), true, 'snapshot property');
  assert.equal(isReferringRecord(item(title)), true, 'live getField');
});

// The consequence, which is the only reason the recogniser exists.
test('both commands refuse a referring record', () => {
  const live = (title) => ({
    ...item(title),
    deleted: false,
    isRegularItem: () => true,
    isTopLevelItem: () => true
  });
  for (const [title] of REFERRING_TITLES) {
    assert.equal(isDuplicateMergeCandidate(live(title)), false, `scan must refuse: ${title}`);
    assert.equal(isComparableZoteroItem(live(title)), false, `standalone must refuse: ${title}`);
  }
});

test('CONTROL: both commands still accept a real review article', () => {
  const live = {
    ...item('Review of Industrial Robot Stiffness Identification and Modelling'),
    deleted: false,
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
  assert.equal(isDuplicateMergeCandidate(live), true);
  assert.equal(isComparableZoteroItem(live), true);
});

// The measured pair, reduced to the shape that made it dangerous. A peer review report sharing its
// parent's abstract reaches the threshold; the recogniser is why it never gets there now, instead
// of the identifier veto being the only thing standing between it and a merge.
test('a peer review report never reaches the comparison, with or without a DOI to contradict on', () => {
  const report = (doi) => ({
    key: 'R',
    libraryID: 1,
    itemType: 'journalArticle',
    deleted: false,
    getField: (field) => ({ title: 'Peer Review Report For: Synthetic dataset to study perovskite cells', DOI: doi }[field] || ''),
    isRegularItem: () => true,
    isTopLevelItem: () => true
  });
  assert.equal(isDuplicateMergeCandidate(report('10.5256/f1000research.189916.r426082')), false, 'with its review DOI');
  assert.equal(isDuplicateMergeCandidate(report('')), false, 'and with no DOI, which is what removed the veto');
});

// The finding itself, because the wording is the reason this is a separate recogniser rather than
// three more alternatives in CORRECTION_REFERRING_RX. Neither sibling finding (Correction notice,
// Supplementary record) has a test for its row; this one does, and that gap is recorded rather
// than inherited silently.
const { createHealthScan } = require('../plugin/core/health');

const snapshot = (key, title) => ({
  key,
  id: Number(key.replace(/\D/g, '')) || 1,
  libraryID: 1,
  itemType: 'journalArticle',
  title,
  DOI: '',
  date: '2026',
  creators: [],
  attachments: [],
  tags: []
});

test('the scan reports a referring record and names the convention it matched', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [snapshot('R1', 'Decision letter: Distinct synaptic transfer functions in photoreceptors')]
  });

  const issue = (plan.issues || []).find((one) => one.title === 'Record about another work');
  assert.ok(issue, `no referring-record finding: ${(plan.issues || []).map((i) => i.title).join(' | ')}`);
  assert.equal(issue.severity, 'info');
  assert.match(issue.detail, /an editorial decision letter/, 'the row must name the convention');
  assert.equal(issue.evidence.referringKind, 'an editorial decision letter');
  assert.doesNotMatch(issue.detail, /erratum|correction/i, 'and must not call it a correction, which it is not');

  // Followed through the plan's own link rather than by rebuilding the id, which keys on the
  // ref rather than the bare item key.
  assert.equal(issue.actionIDs.length, 1, 'the finding names exactly one action');
  const action = (plan.actions || []).find((one) => one.id === issue.actionIDs[0]);
  assert.ok(action, `the finding's action is missing: ${issue.actionIDs[0]}`);
  assert.match(action.id, /^metadata-referring-record-/);
  assert.equal(action.risk, 'safe');
  assert.ok(action.changes.every((change) => change.kind === 'reportOnly'), 'it must propose no write');
});

test('CONTROL: a real review article gets no such finding', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [snapshot('R2', 'Review of Industrial Robot Stiffness Identification and Modelling')]
  });

  assert.equal((plan.issues || []).some((one) => one.title === 'Record about another work'), false);
});
