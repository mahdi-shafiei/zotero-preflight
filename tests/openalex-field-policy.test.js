const test = require('node:test');
const assert = require('node:assert/strict');

const { buildPreviewFieldChanges } = require('../plugin/modules/openalex-update');
const { acceptsIncomingCreators } = require('../plugin/core/registry');

// Per-field update rules. The updater had one rule for every field -- fill it when the item's is blank, or
// replace everything if the user turned on showReplacements -- and a two-level risk flag. That is
// conservative in the sense that it changes little, and wrong in the two cases that matter:
//
//   * a title truncated by whatever imported it stays truncated, because the field is not blank;
//   * a preprint whose venue reads "arXiv" keeps it after the article is published, for the same
//     reason -- and "arXiv" is not a venue, it is the absence of one.
//
// Turning showReplacements on fixes both and breaks everything else, since it also accepts a
// SHORTER title and FEWER authors, which is how a curated record gets worse.
//
// The policy ported here is from the cited pipeline's emit.py: title only if it corroborates and
// is not shorter; authors only if longer; venue when missing or when the library says arXiv;
// year, volume, issue, pages and abstract only when missing. Each rule names the failure it
// prevents, which is why they differ per field rather than being one switch.
//
// showReplacements is unchanged and still means "offer everything that differs". The policy is
// what the updater offers WITHOUT it, so the preference still widens rather than being replaced.

const build = (current, incoming, options) => buildPreviewFieldChanges(current, incoming, options);

// ------------------------------------------------------------------ title

test('a blank title is filled', () => {
  const { fields, risk } = build({ title: '' }, { title: 'Deep Residual Learning for Image Recognition' });
  assert.equal(fields.title, 'Deep Residual Learning for Image Recognition');
  assert.equal(risk, 'safe', 'filling a blank is not a replacement');
});

// The case the old rule could not reach: an importer truncated the title and the field is not
// blank, so nothing was ever offered.
test('a longer title that contains the stored one is offered, as a replacement', () => {
  const { fields, risk } = build(
    { title: 'Deep Residual Learning' },
    { title: 'Deep Residual Learning for Image Recognition' }
  );
  assert.equal(fields.title, 'Deep Residual Learning for Image Recognition');
  assert.equal(risk, 'review', 'it overwrites something the user has');
});

test('a SHORTER title is never offered, even though it corroborates', () => {
  const { fields } = build(
    { title: 'Deep Residual Learning for Image Recognition' },
    { title: 'Deep Residual Learning' }
  );
  assert.equal(fields.title, undefined, 'this is the truncation, arriving from the other side');
});

test('a title that does not corroborate is never offered', () => {
  const { fields } = build(
    { title: 'Deep Residual Learning for Image Recognition' },
    { title: 'Attention Is All You Need' }
  );
  assert.equal(fields.title, undefined, 'a longer title is not automatically the same work');
});

test('corroboration ignores case and punctuation, which is what normalization is for', () => {
  const { fields } = build(
    { title: 'deep residual learning' },
    { title: 'Deep Residual Learning, for Image Recognition' }
  );
  assert.equal(fields.title, 'Deep Residual Learning, for Image Recognition');
});

test('CONTROL: an identical title produces no change at all', () => {
  const { fields, risk } = build({ title: 'Deep Residual Learning' }, { title: 'Deep Residual Learning' });
  assert.deepEqual(fields, {});
  assert.equal(risk, 'safe');
});

// ------------------------------------------------------------------ authors

test('more authors than the item has are accepted', () => {
  assert.equal(acceptsIncomingCreators(['He', 'Zhang', 'Ren'], ['He', 'Zhang', 'Ren', 'Sun']), true);
});

test('an item with no authors takes them, which "longer" already covers', () => {
  assert.equal(acceptsIncomingCreators([], ['He', 'Sun']), true);
});

test('CONTROL: fewer authors are refused, which is the et-al case arriving backwards', () => {
  assert.equal(acceptsIncomingCreators(['He', 'Zhang', 'Ren', 'Sun'], ['He', 'et al.']), false);
});

test('CONTROL: the same number of authors is not an improvement', () => {
  assert.equal(acceptsIncomingCreators(['He', 'Sun'], ['Kaiming He', 'Jian Sun']), false);
});

test('CONTROL: no incoming authors changes nothing', () => {
  assert.equal(acceptsIncomingCreators(['He'], []), false);
  assert.equal(acceptsIncomingCreators([], []), false);
});

// ------------------------------------------------------------------ venue

test('a blank venue is filled', () => {
  const { fields, risk } = build({ publicationTitle: '' }, { publicationTitle: 'Physical Review D' });
  assert.equal(fields.publicationTitle, 'Physical Review D');
  assert.equal(risk, 'safe');
});

// "arXiv" in the venue field is not a venue; it is the absence of one, recorded by a translator.
test('a venue that says arXiv is replaced by the real one', () => {
  for (const stored of ['arXiv', 'arXiv e-prints', 'ArXiv', 'arxiv.org']) {
    const { fields, risk } = build({ publicationTitle: stored }, { publicationTitle: 'Physical Review D' });
    assert.equal(fields.publicationTitle, 'Physical Review D', `must replace: ${stored}`);
    assert.equal(risk, 'review');
  }
});

test('CONTROL: a real venue is left alone', () => {
  const { fields } = build({ publicationTitle: 'Nature' }, { publicationTitle: 'Physical Review D' });
  assert.equal(fields.publicationTitle, undefined, 'the library may well be right');
});

// ------------------------------------------------------------------ fill-when-missing

test('year, volume, issue, pages and abstract are filled only when missing', () => {
  const incoming = { date: '2016-06-27', volume: '76', issue: '2', pages: '770-778', abstractNote: 'An abstract.' };
  const filled = build({}, incoming).fields;
  for (const [field, value] of Object.entries(incoming)) {
    assert.equal(filled[field], value, `${field} should fill a blank`);
  }

  const held = { date: '2015', volume: '1', issue: '9', pages: '1-9', abstractNote: 'The stored abstract.' };
  const kept = build(held, incoming).fields;
  for (const field of Object.keys(incoming)) {
    assert.equal(kept[field], undefined, `${field} must not be replaced`);
  }
  assert.equal(build(held, incoming).risk, 'safe', 'nothing is replaced, so nothing to review');
});

// The per-field rules name title, authors, venue, year, volume, issue, pages and abstract. The remaining fields
// have no rule of their own and keep the behaviour they had, which is already the conservative
// one. The cited pipeline's URL rule -- an unpublished preprint keeps its arXiv URL, and only a real publisher
// DOI earns a doi.org URL -- is NOT implemented here; url stays fill-when-missing.
test('the fields with no rule of their own keep fill-when-missing', () => {
  const incoming = { DOI: '10.1/new', url: 'https://example.org/new', journalAbbreviation: 'Phys. Rev. D', publisher: 'APS', language: 'en' };
  const filled = build({}, incoming).fields;
  for (const field of Object.keys(incoming)) assert.equal(filled[field], incoming[field]);

  const held = { DOI: '10.1/old', url: 'https://arxiv.org/abs/0704.0001', journalAbbreviation: 'PRD', publisher: 'Elsevier', language: 'de' };
  const kept = build(held, incoming).fields;
  for (const field of Object.keys(incoming)) assert.equal(kept[field], undefined, `${field} must not be replaced`);
});

// ------------------------------------------------------------------ the preference still widens

test('showReplacements still offers everything that differs, including what the policy refuses', () => {
  const current = { title: 'A Much Longer Stored Title About Something', publicationTitle: 'Nature', pages: '1-9' };
  const incoming = { title: 'Short', publicationTitle: 'Physical Review D', pages: '770-778' };

  assert.deepEqual(build(current, incoming).fields, {}, 'the policy refuses all three');

  const widened = build(current, incoming, { showReplacements: true });
  assert.equal(widened.fields.title, 'Short');
  assert.equal(widened.fields.publicationTitle, 'Physical Review D');
  assert.equal(widened.fields.pages, '770-778');
  assert.equal(widened.risk, 'review');
});

test('CONTROL: a blank incoming value is never offered, whatever the policy', () => {
  for (const options of [undefined, { showReplacements: true }]) {
    const { fields } = build({ title: 'Stored' }, { title: '', publicationTitle: '   ' }, options);
    assert.deepEqual(fields, {});
  }
});

// Caught while tracing the blast radius, and it would have been a data-loss path. The first
// version compared the AUTHOR NAMES extractable from the item, and creatorName returns '' for any
// creator whose type is not author. An item edited by three people therefore yielded zero names,
// so "longer" was true for any incoming list, hasCurrentCreators was false, and setCreators --
// which overwrites the whole list -- would have replaced those three editors at risk "safe", as
// if it were filling a blank. The comparison is between creator ENTRIES, which is what is lost.
test('an item whose creators are all editors is not treated as having none', async () => {
  const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
  const editors = [
    { creatorType: 'editor', firstName: 'Ada', lastName: 'Lovelace' },
    { creatorType: 'editor', firstName: 'Alan', lastName: 'Turing' },
    { creatorType: 'editor', firstName: 'Grace', lastName: 'Hopper' }
  ];
  const item = {
    key: 'AAAAAAAA',
    libraryID: 1,
    itemType: 'book',
    getField: (field) => ({ title: 'An edited collection', date: '2016' }[field] || ''),
    getCreators: () => editors
  };
  const plan = await createOpenAlexUpdateRepairPlan([item], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => ({ title: 'An edited collection', creators: [{ firstName: 'Someone', lastName: 'Else' }] })
  });
  const setCreators = plan.actions.flatMap((a) => a.changes).filter((c) => c.kind === 'setCreators');
  assert.deepEqual(setCreators, [], 'one incoming author does not beat three editors');
});

test('CONTROL: more incoming authors than existing creators is still offered, as a review', async () => {
  const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
  const item = {
    key: 'BBBBBBBB',
    libraryID: 1,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'Deep Residual Learning', date: '2016' }[field] || ''),
    getCreators: () => [{ creatorType: 'author', firstName: 'Kaiming', lastName: 'He' }]
  };
  const plan = await createOpenAlexUpdateRepairPlan([item], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => ({
      title: 'Deep Residual Learning',
      creators: [{ lastName: 'He' }, { lastName: 'Zhang' }, { lastName: 'Ren' }, { lastName: 'Sun' }]
    })
  });
  const action = plan.actions.find((a) => a.changes.some((c) => c.kind === 'setCreators'));
  assert.ok(action, 'four authors beat one');
  assert.equal(action.risk, 'review', 'it overwrites a creator list the item has');
});

// This policy WIDENS what the updater offers by default: before it, a non-blank title or venue was
// never touched without the preference. A widening of what a repair touches has to be visible
// before it is written, so it is checked here against the dialog model a human actually reads.
test('a policy replacement reaches the preview as a replacement, not as a fill', async () => {
  const { createOpenAlexUpdateRepairPlan } = require('../plugin/modules/openalex-update');
  const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');
  const item = {
    key: 'CCCCCCCC',
    libraryID: 1,
    itemType: 'journalArticle',
    getField: (field) => ({ title: 'Calculation of prompt diphoton production', date: '2007', publicationTitle: 'arXiv' }[field] || ''),
    getCreators: () => []
  };
  const plan = await createOpenAlexUpdateRepairPlan([item], {
    scope: { kind: 'selection', libraryID: 1 },
    fetchOpenAlexMetadataForItem: async () => ({
      title: 'Calculation of prompt diphoton production cross sections',
      publicationTitle: 'Physical Review D'
    })
  });

  const [view] = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions);
  assert.match(view.changeSummary, /replace title with "Calculation of prompt diphoton production cross sections"/);
  assert.match(view.changeSummary, /replace publicationTitle with "Physical Review D"/);
  assert.equal(view.risk, 'review');
  assert.equal(view.selectedByDefault, false, 'a replacement is never pre-ticked');
});
