const test = require('node:test');
const assert = require('node:assert/strict');

const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// An OpenAlex update writes another work's fields into a record. Whether that is a repair or a
// contamination turns entirely on whether the work IS the record's paper, and two paths assumed it:
//
//   * the title route, which matches on an equal title, a compatible year and a shared author --
//     an author check that passes when the record has none -- produced a SAFE, pre-ticked action;
//   * the DOI route never compared the work it fetched with the record at all, so a record that
//     already held another paper's DOI was offered that paper's abstract, venue, pages and
//     authors, pre-ticked when the record had no creators of its own.
//
// Measured on the 2026-11-29 audit of 1,870 library records a DOI pipeline had resolved by title:
// 75 held the DOI of a different paper. The 57 workshop records among them kept their own correct
// title and authors, which is exactly what makes the DOI route's lookup visibly wrong -- and what
// it never read. Record 2CNFAKE2, "Hiding in Plain Sight: Visible Gene Correlations Undermine
// Single-Cell Representations", held the DOI of a 2015 history article sharing its first three
// words.

const DIFFERENT_WORK = 'Hiding in Plain Sight: Love, life and the queering of domesticity in early twentieth-century New England';
const RECORD_TITLE = 'Hiding in Plain Sight: Visible Gene Correlations Undermine Single-Cell Representations';

function item(fields, creators = []) {
  return {
    key: fields.key || 'AAAAAAAA',
    libraryID: 1,
    itemType: 'journalArticle',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: (field) => fields[field] || '',
    getCreators: () => creators
  };
}

async function planFor(record, incoming) {
  return createOpenAlexUpdateRepairPlan([record], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => incoming
  });
}

const writes = (plan) => plan.actions.flatMap((action) => action.changes)
  .filter((change) => change.kind === 'setFields' || change.kind === 'setCreators');
const views = (plan) => createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions);

// ------------------------------------------------------------------ the title route

test('a title-route match never arrives ticked, even when it only fills blanks', async () => {
  const plan = await planFor(item({ title: 'Hydrogen exchange rates in algae', date: '2012' }), {
    matchSource: 'title',
    title: 'Hydrogen exchange rates in algae',
    DOI: '10.1000/algae',
    abstractNote: 'An abstract.'
  });
  const [view] = views(plan);
  assert.ok(view, 'the fill is still offered');
  assert.equal(view.risk, 'review');
  assert.equal(view.selectedByDefault, false, 'a match on title evidence is ticked by a human or not at all');
});

// ------------------------------------------------------------------ the DOI route

test('a DOI whose record has a different title is reported, and nothing is offered to write', async () => {
  const plan = await planFor(item({ title: RECORD_TITLE, DOI: '10.1080/17406315.2015.1046295', date: '2026' }), {
    matchSource: 'doi',
    title: DIFFERENT_WORK,
    DOI: '10.1080/17406315.2015.1046295',
    abstractNote: 'This article studies domesticity.',
    publicationTitle: 'Home Cultures',
    creators: [{ firstName: 'A', lastName: 'Historian', creatorType: 'author' }]
  });
  assert.deepEqual(writes(plan), [], 'not one field of the other work may be proposed');
  const reports = plan.actions.filter((action) => action.changes.every((change) => change.kind === 'reportOnly'));
  assert.equal(reports.length, 1);
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(reports[0].id));
  assert.match(issue.title, /different title/i);
  assert.match(JSON.stringify(issue.evidence), /queering of domesticity/, 'the evidence names what the DOI resolves to');
});

test('the same holds when the record has creators of its own', async () => {
  const creators = ['Hacohen', 'Bingham', 'Perets', 'Aran'].map((lastName) => ({ firstName: 'X', lastName, creatorType: 'author' }));
  const plan = await planFor(item({ title: RECORD_TITLE, DOI: '10.1080/17406315.2015.1046295', date: '2026' }, creators), {
    matchSource: 'doi',
    title: DIFFERENT_WORK,
    creators: ['A', 'B', 'C', 'D', 'E'].map((lastName) => ({ firstName: 'Y', lastName, creatorType: 'author' }))
  });
  assert.deepEqual(writes(plan), [], 'five strangers must not replace four authors');
});

// A title too generic to identify a work -- a list label such as "Camerer 2017" or a tool name --
// can neither confirm nor refute a DOI. The fill is still offered, because the DOI may well be
// right, but never ticked.
test('a title too generic to judge leaves the update offered, as a review', async () => {
  const plan = await planFor(item({ title: 'Camerer 2017', DOI: '10.1126/science.aaf0918', date: '2017' }), {
    matchSource: 'doi',
    title: 'Evaluating replicability of laboratory experiments in economics',
    publicationTitle: 'Science'
  });
  const [view] = views(plan);
  assert.ok(view, 'the update is still offered');
  assert.equal(view.risk, 'review');
  assert.equal(view.selectedByDefault, false);
});

// The shapes the audit's records showed a containment test getting wrong. Each is measured there.

const reported = (plan) => plan.issues.some((issue) => issue.title === 'DOI record has a different title');

test('a title one or two words long at the registry cannot be the record\'s title', async () => {
  const plan = await planFor(item({ title: 'Parcae: A Dynamical Systems Perspective to Stable Looped LLMs', DOI: '10.1163/x' }), {
    matchSource: 'doi', title: 'Parcae', publicationTitle: 'Brill\'s New Pauly'
  });
  assert.ok(reported(plan));
  assert.deepEqual(writes(plan), []);
});

// A record's title can sit at the END of another work's: that is not truncation, which keeps a
// title's start. It is not refuted either, since every word of it is there, so it is unticked.
test('a title found inside a longer, different title is not taken as the same work', async () => {
  const [view] = views(await planFor(item({ title: 'Generative adversarial neural operators', DOI: '10.1061/x' }), {
    matchSource: 'doi', title: 'Development of Synthetic Ground-Motion Records through Generative Adversarial Neural Operators', publicationTitle: 'ASCE'
  }));
  assert.equal(view.risk, 'review');
  assert.equal(view.selectedByDefault, false);
});

for (const [name, held, registry] of [
  ['a typo', 'LagrangeBench: A Lagrangian fluid nechanics benchmarking suite', 'LagrangeBench: A Lagrangian Fluid Mechanics Benchmarking Suite'],
  ['an added word', 'Deep Learning for BioImaging: What Are We Learning?', 'Deep Learning for BioImaging: What Are We Really Learning?'],
  ['a plural', 'Learning data-driven discretization for partial differential equations', 'Learning data-driven discretizations for partial differential equations']
]) {
  test(`${name} is never reported as a different work`, async () => {
    const plan = await planFor(item({ title: held, DOI: '10.1000/x' }), { matchSource: 'doi', title: registry, publicationTitle: 'Journal' });
    assert.equal(reported(plan), false);
    assert.ok(writes(plan).length, 'the update is still offered');
  });
}

test('an author-year label is not judged against the title it stands for', async () => {
  const plan = await planFor(item({ title: 'Strupler & Wilkinson 2017', DOI: '10.1000/x' }), {
    matchSource: 'doi', title: 'Reproducibility in the Field: Transparency, Version Control and Collaboration on the Project Panormos Survey', publicationTitle: 'Open Archaeology'
  });
  assert.equal(reported(plan), false);
  const [view] = views(plan);
  assert.equal(view.selectedByDefault, false, 'and never ticked, since nothing confirmed it');
});

// ------------------------------------------------------------------ controls

test('CONTROL: a DOI record with the same title is offered as before', async () => {
  const title = 'Deep Residual Learning for Image Recognition';
  const plan = await planFor(item({ title, DOI: '10.1109/cvpr.2016.90', date: '2016' }), {
    matchSource: 'doi',
    title,
    publicationTitle: 'CVPR'
  });
  const [view] = views(plan);
  assert.equal(view.risk, 'safe', 'a fill on corroborated identity is unchanged');
  assert.equal(view.selectedByDefault, true);
});

test('CONTROL: a stored title cut short, or a registry title cut short, still corroborates', async () => {
  const longer = await planFor(item({ title: 'Deep Residual Learning', DOI: '10.1109/cvpr.2016.90' }), {
    matchSource: 'doi', title: 'Deep Residual Learning for Image Recognition', publicationTitle: 'CVPR'
  });
  const shorter = await planFor(item({ title: 'Deep Residual Learning for Image Recognition', DOI: '10.1109/cvpr.2016.90' }), {
    matchSource: 'doi', title: 'Deep Residual Learning', publicationTitle: 'CVPR'
  });
  assert.ok(writes(longer).length, 'a truncated stored title is corroborated by its full form');
  assert.ok(writes(shorter).length, 'and the other way round');
});

// Awesome lists name an entry "Tool: paper title". The prefix is the list's, not the paper's.
test('CONTROL: a list record titled "Tool: paper title" corroborates on the paper title', async () => {
  const paper = 'Integrative analysis of transcriptomic and metabolomic data via sparse canonical correlation analysis';
  const plan = await planFor(item({ title: `sSCCA: ${paper}`, DOI: '10.1111/biom.12715' }), {
    matchSource: 'doi', title: paper, publicationTitle: 'Biometrics'
  });
  assert.ok(writes(plan).length, 'the list prefix must not read as a different work');
});

test('CONTROL: a record or registry with no title is not judged', async () => {
  const plan = await planFor(item({ title: RECORD_TITLE, DOI: '10.1000/x' }), {
    matchSource: 'doi', abstractNote: 'An abstract.'
  });
  assert.ok(writes(plan).length, 'with no registry title there is nothing to contradict the DOI');
});
