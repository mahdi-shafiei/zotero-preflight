const test = require('node:test');
const assert = require('node:assert/strict');

const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { validateRepairPlan } = require('../plugin/core/health');
const { EVIDENCE_TIERS, duplicateClassWording } = require('../plugin/core/duplicate-classes');
const { ITEM_TYPE_SCHEMA: SCHEMA } = require('./helpers/item-type-schema');

// The duplicates plan emitted one merge action per group, for every group, whatever the item
// types were. Measured against the maintainer's library that is wrong for a sixth of them: 405 of the 2,540
// unmergeable sets contain a software artifact, where the code is a distinct product of the same
// work and merging the set would take it along.
//
// So the plan now asks core/duplicate-classes.js what the group is, and emits per class:
//   sameType             -> the merge action, exactly as before
//   wrongType            -> a setItemType action, and NO merge
//   preprintAndPublished -> a setItemType action only with a confirmed linkage, else a report
//   distinctArtifact     -> a report, never a merge
//   unclassified         -> a report
//
// The type repair and the merge are never in one action. applyAction saves the items a change
// touched only after running every change (modules/health-runtime.js:212), so a merge sharing an
// action with a setItemType would be handed an item whose new type is unsaved. The merge comes on
// the next scan, once the group is same-type and Zotero itself would accept it.

// Shaped like a LIVE Zotero item, because this is the command path: isComparableZoteroItem
// requires `typeof item.getField === 'function'` (modules/duplicates.js:16), and Reconcile
// Duplicates runs on pane.getSelectedItems(). A plain-property snapshot is not comparable here and
// forms no group at all -- which is how the first draft of this file asserted against zero actions
// and read as nine honest failures.
const item = (key, itemType, fields = {}) => {
  const values = {
    title: 'Are Transformers Effective for Time Series Forecasting?',
    date: '2022',
    year: '2022',
    DOI: '',
    publicationTitle: '',
    proceedingsTitle: '',
    conferenceName: '',
    url: '',
    extra: '',
    abstractNote: '',
    ...fields
  };
  return {
    key,
    libraryID: 1,
    id: key.charCodeAt(0),
    itemType,
    attachments: fields.attachments || [],
    tags: [],
    getField: (field) => values[field] ?? '',
    // Overridable, because every fixture here shared one creator and the title route made creator agreement
    // a route to a group: a test about anything else has to be able to withhold it, or it
    // measures the title route instead of its own subject.
    getCreators: () => fields.creators || [{ lastName: 'Zeng', firstName: 'Ailing', creatorType: 'author' }],
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
};

const SHARED_ABSTRACT = 'We propose a self-adaptive weighting scheme for physics-informed neural networks that uses a soft attention mechanism over collocation points, improving convergence on stiff problems substantially.';

const plan = (items, options = {}) => createDuplicateRepairPlan(items, {
  scope: { kind: 'selection', libraryID: 1 },
  itemTypeSchema: SCHEMA,
  ...options
});

const kinds = (p) => p.actions.flatMap((a) => a.changes.map((c) => c.kind));
const typeActions = (p) => p.actions.filter((a) => a.changes.some((c) => c.kind === 'setItemType'));
const mergesActions = (p) => p.actions.filter((a) => a.category === 'merges');
const survivorOf = (action) => action.changes.find((c) => c.kind === 'mergeDuplicateItems').survivor.key;

// ------------------------------------------------------------------ what did not change

test('a same-type group still produces the merge action it always did', async () => {
  const p = await plan([
    item('AAAAAAAA', 'journalArticle', { DOI: '10.1038/x', publicationTitle: 'Nature' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1038/x', publicationTitle: 'Nature' })
  ]);
  assert.ok(kinds(p).includes('mergeDuplicateItems'));
  assert.deepEqual(typeActions(p), []);
});

// Every pre-existing suite feeds items with no itemType at all. Those must keep merging: being
// unable to tell two types apart is not evidence that they differ, and failing toward the old
// behaviour is the conservative direction.
test('CONTROL: items that declare no item type still merge, as the older suites expect', async () => {
  const p = await plan([
    item('AAAAAAAA', undefined, { DOI: '10.1/a' }),
    item('BBBBBBBB', undefined, { DOI: '10.1/a' })
  ]);
  assert.ok(kinds(p).includes('mergeDuplicateItems'));
});

// ------------------------------------------------------------------ wrongType

test('a conferencePaper that is really a preprint gets a type action and no merge', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2205.13504' }),
    item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.2205.13504' })
  ]);

  assert.ok(!kinds(p).includes('mergeDuplicateItems'), 'the merge waits for the next scan');
  const actions = typeActions(p);
  assert.equal(actions.length, 1);
  const change = actions[0].changes.find((c) => c.kind === 'setItemType');
  assert.equal(change.itemRef.key, 'BBBBBBBB');
  assert.equal(change.fromType, 'conferencePaper');
  assert.equal(change.toType, 'preprint');
  assert.equal(actions[0].risk, 'review', 'it drops fields, so it is never a safe action');
});

// A mis-typed record is necessarily a THIN one, and that interaction is worth pinning: anything in
// proceedingsTitle, conferenceName or pages would be published evidence, which would make the
// record correctly typed and no correction would be offered at all. So the schema still names those
// fields as dropped by the change, while `discarding` -- the values actually lost -- is empty.
test('the type action carries what the schema says the change costs', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2205.13504' }),
    item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.2205.13504' })
  ]);
  const change = typeActions(p)[0].changes.find((c) => c.kind === 'setItemType');

  assert.ok(Array.isArray(change.dropped));
  for (const field of ['proceedingsTitle', 'conferenceName', 'pages']) {
    assert.ok(change.dropped.includes(field), `${field} should be named as dropped: ${JSON.stringify(change.dropped)}`);
  }
  assert.ok(Array.isArray(change.remapped));
  assert.deepEqual(
    change.discarding,
    [],
    'a record that had any of those filled would read as published, and get no correction'
  );
});

// The converse, so the pair of tests states the whole rule: fill a venue and the record is
// correctly typed, so no type is corrected; the pair is a preprint beside its published version,
// offered as a merge that keeps the published record.
test('CONTROL: a conferencePaper with a real conference name is not corrected', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2205.13504' }),
    item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.2205.13504', conferenceName: 'ICLR' })
  ]);
  assert.deepEqual(typeActions(p), [], 'its own fields say it was published');
  const merges = mergesActions(p);
  assert.equal(merges.length, 1);
  assert.equal(survivorOf(merges[0]), 'BBBBBBBB', 'the published record is the one kept');
});

// bioRxiv's publisher written where the journal goes is not a venue (core/preprints.js
// isServerNameVenue). A journalArticle naming it beside the same work's preprint is the preprint
// typed as an article: over a 5,891-record collection, 61 such pairs were offered to merge "into the
// published version" before that rule; each is now this type correction, left for review.
test('a journalArticle naming bioRxiv\'s publisher as its journal gets a type action, not a Merges offer', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '', url: 'https://www.biorxiv.org/content/10.1101/2024.05.27.594872v1' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1101/2024.05.27.594872', publicationTitle: 'Cold Spring Harbor Laboratory' })
  ]);
  assert.deepEqual(mergesActions(p), [], 'no record here is the published version');
  const actions = typeActions(p);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].risk, 'review');
  const change = actions[0].changes[0];
  assert.equal(change.itemRef.key, 'BBBBBBBB');
  assert.equal(`${change.fromType}->${change.toType}`, 'journalArticle->preprint');
});

test('CONTROL: a Cold Spring Harbor journal beside the preprint is still its published version', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '', url: 'https://www.biorxiv.org/content/10.1101/2024.05.27.594872v1' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1101/2024.05.27.594872', publicationTitle: 'Cold Spring Harbor Perspectives in Biology' })
  ]);
  assert.deepEqual(typeActions(p), []);
  assert.equal(mergesActions(p).length, 1);
});

// The fail-closed rule: without the host's schema there is no honest wording for the consequence, so nothing
// is offered rather than a preview that cannot say what it would discard.
test('with no schema the type repair is reported, never proposed', async () => {
  const p = await createDuplicateRepairPlan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2205.13504' }),
    item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.2205.13504' })
  ], { scope: { kind: 'selection', libraryID: 1 } });

  assert.deepEqual(typeActions(p), []);
  assert.ok(kinds(p).includes('reportOnly'));
  assert.ok(!kinds(p).includes('mergeDuplicateItems'));
});

// ------------------------------------------------------------------ distinctArtifact

test('a group holding software is reported and never merged', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2304.04662', abstractNote: SHARED_ABSTRACT }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.48550/arXiv.2304.04662', publicationTitle: 'Mach. Learn.: Sci. Technol.', abstractNote: SHARED_ABSTRACT }),
    item('CCCCCCCC', 'computerProgram', { url: 'https://github.com/acme/selformer', abstractNote: SHARED_ABSTRACT })
  ]);

  assert.ok(!kinds(p).includes('mergeDuplicateItems'));
  assert.deepEqual(typeActions(p), [], 'not even a type change: the records are different things');
  assert.ok(kinds(p).includes('reportOnly'));
  const issue = p.issues.find((i) => /artifact|software/i.test(`${i.title} ${i.detail}`));
  assert.ok(issue, `expected an issue naming the artifact: ${p.issues.map((i) => i.title).join(' | ')}`);
});

// ------------------------------------------------------------------ preprintAndPublished

// A preprint beside its published version is offered as a merge into the published record, never
// as a conversion of the preprint's type: the published record already holds the right type.
test('a preprint beside a published version is a merge left for review while the linkage is unconfirmed', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.1016/j.jcp.2022.111722' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'J. Comput. Phys.' })
  ]);
  assert.deepEqual(typeActions(p), []);
  const merges = mergesActions(p);
  assert.equal(merges.length, 1);
  assert.equal(merges[0].risk, 'review', 'nothing has shown the two to be versions of one paper');
  assert.equal(survivorOf(merges[0]), 'BBBBBBBB');
});

test('with the linkage confirmed the preprint is merged into its published version, not converted', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.1016/j.jcp.2022.111722' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'J. Comput. Phys.' })
  ], { confirmedPublishedDois: new Set(['10.1016/j.jcp.2022.111722']) });

  assert.deepEqual(typeActions(p), [], 'no type is changed');
  const merges = mergesActions(p);
  assert.equal(merges.length, 1);
  assert.equal(survivorOf(merges[0]), 'BBBBBBBB', 'the published record is the one kept');
  assert.equal(merges[0].changes.filter((c) => c.kind === 'setItemType').length, 0);
});

// ------------------------------------------------------------------ contracts

test('every plan this builds passes validateRepairPlan', async () => {
  const groups = [
    [item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.1' }), item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.1' })],
    [item('CCCCCCCC', 'journalArticle', { DOI: '10.1/a', publicationTitle: 'N' }), item('DDDDDDDD', 'journalArticle', { DOI: '10.1/a', publicationTitle: 'N' })],
    [item('EEEEEEEE', 'preprint', { DOI: '10.48550/arXiv.2', abstractNote: SHARED_ABSTRACT }), item('FFFFFFFF', 'computerProgram', { url: 'https://github.com/a/b', abstractNote: SHARED_ABSTRACT })]
  ];
  for (const group of groups) {
    const p = await plan(group);
    validateRepairPlan(p);
  }
});

// The constraint that forced the split, asserted so nobody recombines them.
test('CONTROL: no action ever carries a setItemType and a merge together', async () => {
  for (const group of [
    [item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.1' }), item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.1' })],
    [item('CCCCCCCC', 'preprint', { DOI: '10.1/x' }), item('DDDDDDDD', 'journalArticle', { DOI: '10.1/x', publicationTitle: 'N' })]
  ]) {
    const p = await plan(group, { confirmedPublishedDois: new Set(['10.1/x']) });
    for (const action of p.actions) {
      const k = action.changes.map((c) => c.kind);
      assert.ok(
        !(k.includes('setItemType') && k.includes('mergeDuplicateItems')),
        `one action carried both: ${JSON.stringify(k)}`
      );
    }
  }
});

test('the issue records the class and the evidence tier, so a preview can explain itself', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.48550/arXiv.2205.13504' }),
    item('BBBBBBBB', 'conferencePaper', { DOI: '10.48550/arXiv.2205.13504' })
  ]);
  const issue = p.issues.find((i) => i.evidence && i.evidence.duplicateClass);
  assert.ok(issue, `no issue carried the class: ${JSON.stringify(p.issues.map((i) => i.evidence))}`);
  assert.equal(issue.evidence.duplicateClass, 'wrongType');
  assert.equal(issue.evidence.evidenceTier, EVIDENCE_TIERS.REGISTRAR);
});

test('CONTROL: a singleton selection still produces no actions', async () => {
  const p = await plan([item('AAAAAAAA', 'journalArticle', { DOI: '10.1/a' })]);
  assert.deepEqual(p.actions, []);
  assert.deepEqual(p.issues, []);
});

// The boundary worth knowing about, and it has MOVED. core/duplicates.js scores doi 10, arxivId 9,
// title 6, year 2, abstract 10 against a threshold of 10, so a pair agreeing on title and year
// alone scores 8 and is still never grouped by the score. The title route added a second way to be adjacent
// that is not a score at all: an equal discriminating title plus one creator agreeing on last name
// and first initial, vetoed by a conflicting pair of PUBLISHED identifiers. So the classifier is
// now consulted about title-matched groups too -- which is what it was built for, since of the
// 2,545 sets Zotero flags only 981 agree on an identifier.
//
// `item()` in this file gives every record the same creator, so every fixture here is
// creator-matched by accident. This test is about title and year ALONE, so it has to withhold the
// creator agreement to go on measuring what its name says.
test('CONTROL: a pair agreeing only on title and year is not grouped, so no class is assigned', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { creators: [{ lastName: 'Zeng', firstName: 'Ailing' }] }),
    item('BBBBBBBB', 'journalArticle', {
      publicationTitle: 'J. Comput. Phys.',
      creators: [{ lastName: 'Okafor', firstName: 'Ngozi' }]
    })
  ]);
  assert.deepEqual(p.actions, []);
  assert.deepEqual(p.issues, []);
});

// And the other side of that boundary, so this file records the change rather than only the gap.
test('a title-matched pair whose creators agree now reaches the classifier', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '', abstractNote: '' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '', abstractNote: '', publicationTitle: 'J. Comput. Phys.' })
  ]);
  assert.ok(p.actions.length > 0, 'the group formed on title and a shared creator');
  assert.ok(p.issues.length > 0, 'and the classifier said something about it');
});

// The arXiv enrichment exists because detection needs it: bootstrap resolves an arXiv id per
// selected item and passes the result into findDuplicateGroups, which folds it into each
// comparable (modules/duplicates.js:64). findDuplicateGroups accepts that map; this plan builder
// never forwarded one, so routing the Reconcile Duplicates command through the plan would have
// silently dropped the enrichment and found fewer duplicates than the command did before.
test('the enrichment map reaches detection through the plan builder', async () => {
  // Distinct creators, because this test's subject is the enrichment and the title route would
  // otherwise group the pair before the enrichment was consulted at all -- which would leave the
  // assertion below passing for a reason that has nothing to do with what it checks.
  const bare = (key, itemType, creators) => item(key, itemType, { DOI: '', abstractNote: '', creators });
  const a = bare('AAAAAAAA', 'preprint', [{ lastName: 'Zeng', firstName: 'Ailing' }]);
  const b = bare('BBBBBBBB', 'preprint', [{ lastName: 'Okafor', firstName: 'Ngozi' }]);

  // Title and year alone score 8 against a threshold of 10, so these do not group unaided.
  const unaided = await plan([a, b]);
  assert.deepEqual(unaided.actions, [], 'without enrichment there is no group to classify');

  // The registry supplies the DOI both records lack, which is worth 10 and makes them a group.
  const enrichment = new Map([
    ['1:AAAAAAAA', { DOI: '10.1016/j.jcp.2022.111722' }],
    ['1:BBBBBBBB', { DOI: '10.1016/j.jcp.2022.111722' }]
  ]);
  const enriched = await plan([a, b], { enrichment });
  assert.ok(
    enriched.actions.some((action) => action.changes.some((c) => c.kind === 'mergeDuplicateItems')),
    'with the enrichment forwarded, the pair groups and a merge is offered'
  );
});

// The Reconcile command and the health scan word one verdict once: the report's title here is the
// shared wording for the class, not a second copy of it.
test('the report is titled with the shared wording for its class', async () => {
  const p = await plan([
    item('AAAAAAAA', 'preprint', { DOI: '10.1016/j.jcp.2022.111722' }),
    item('BBBBBBBB', 'journalArticle', { DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'J. Comput. Phys.' })
  ]);
  const issue = p.issues.find((i) => i.evidence?.duplicateClass === 'preprintAndPublished');
  assert.ok(issue, `no preprintAndPublished issue: ${p.issues.map((i) => i.evidence?.duplicateClass).join(' | ')}`);
  const wording = duplicateClassWording('preprintAndPublished');
  assert.equal(issue.title, wording.title);
  assert.ok(issue.detail.startsWith(wording.why), issue.detail);
});
