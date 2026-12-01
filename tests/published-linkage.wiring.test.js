const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript, withItemTypeSchema } = require('./helpers/bootstrap-context');

// The last mile of the tier-2 supplier. core/arxiv.js finds the published DOI and
// core/duplicate-classes.js records the linkage as tier 2 once a registry confirms one -- but the
// two once never met: `confirmedPublishedDois` had no caller. The pair is offered as the preprint
// merged into its published version either way, so the tier on its finding is what the supply
// changes. Nothing below stubs the plan builder or the classifier; the only stubs are the two network
// lookups, arXiv's (covered in published-linkage.test.js) and the registrar's for the merge offer.

const item = (key, itemType, fields = {}) => {
  const values = {
    title: 'Self-adaptive weighting for physics-informed neural networks',
    year: '2022', DOI: '', publicationTitle: '', url: '', extra: '', abstractNote: '',
    ...fields
  };
  return {
    key,
    libraryID: 1,
    id: key.charCodeAt(0),
    itemType,
    attachments: [],
    tags: [],
    getField: (name) => values[name] ?? '',
    getCreators: () => [{ lastName: 'Zeng', firstName: 'Ailing', creatorType: 'author' }],
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getAttachments: () => []
  };
};

// The measured shape: the pair SHARES the published DOI. Neither core nor Zotero groups a pair
// whose DOIs conflict, so a preprint sitting beside its published record is generally already
// carrying that DOI -- which is also why the enrichment cannot deliver this, since it fills blanks
// and the DOI is not blank.
const PUBLISHED_DOI = '10.1016/j.jcp.2022.111722';
const PAIR = () => [
  item('AAAAAAAA', 'preprint', { DOI: PUBLISHED_DOI, url: 'https://arxiv.org/abs/2009.04544' }),
  item('BBBBBBBB', 'journalArticle', { DOI: PUBLISHED_DOI, publicationTitle: 'Journal of Computational Physics' })
];

async function reconcile({ publishedDoi }) {
  const context = withItemTypeSchema(makeBootstrapContext());
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });

  const items = PAIR();
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => items });
  // The seam: what the registries said about this record. The real method returns the merged
  // metadata with `publishedDoi` beside it (core/arxiv.js), which is what this returns.
  context.PaperReconciler.enrichArxivMetadata = async (selected) => ({
    title: selected.getField('title'),
    DOI: selected.getField('DOI'),
    year: selected.getField('year'),
    url: selected.getField('url'),
    extra: '',
    publishedDoi: selected.itemType === 'preprint' ? publishedDoi : ''
  });

  // The pair is a merge offer, and Reconcile Duplicates checks an offer against its DOI's registrar
  // first. That lookup is network, so it is stubbed as a registrar that could not be reached.
  context.PaperReconciler.lookupRegistryRecords = async (dois) => ({ records: new Map(), unchecked: new Set(dois) });

  let previewed = null;
  context.PaperReconciler.openRepairPlanDialog = async (plan) => {
    previewed = plan;
    return { selected: [], dismissed: [], restored: [] };
  };
  await context.PaperReconciler.onReconcileSelectedItems();
  return previewed;
}

const changeKinds = (plan) => (plan?.actions || []).flatMap((a) => a.changes.map((c) => c.kind));
// The tier on the Merges offer's finding, and the record that offer keeps.
const mergesOffer = (plan) => {
  const action = (plan?.actions || []).find((a) => a.category === 'merges');
  const issue = action && plan.issues.find((i) => i.actionIDs.includes(action.id));
  return { tier: issue?.evidence?.evidenceTier ?? null, kept: action?.changes.find((c) => c.kind === 'mergeDuplicateItems').survivor.key ?? null };
};

test('a confirmed published DOI reaches the classifier, so the merge offer is tier 2', async () => {
  const plan = await reconcile({ publishedDoi: PUBLISHED_DOI });

  assert.ok(plan, 'no plan was previewed at all');
  assert.deepEqual(mergesOffer(plan), { tier: 2, kept: 'BBBBBBBB' }, `changes were ${JSON.stringify(changeKinds(plan))}`);
  assert.equal(changeKinds(plan).includes('setItemType'), false, 'the preprint is merged, not converted');
});

// The control that makes the test above mean something: the SAME pair, the same plan builder, and
// no registry answer. If this were tier 2 too, the assertion above would be measuring the fixture
// rather than the supply.
test('CONTROL: with no registry answer the same pair is offered at tier 3', async () => {
  const plan = await reconcile({ publishedDoi: '' });

  assert.ok(plan, 'no plan was previewed at all');
  assert.deepEqual(mergesOffer(plan), { tier: 3, kept: 'BBBBBBBB' }, `changes were ${JSON.stringify(changeKinds(plan))}`);
});

// The supplier normalizes its answer, but the set is the one half of the match that arrives from
// outside the classifier, and a future caller handing a registry's reply over verbatim must not
// silently match nothing. Keyed at the match, so this holds.
test('a published DOI supplied in a registry’s own form still matches', async () => {
  const plan = await reconcile({ publishedDoi: `https://doi.org/${PUBLISHED_DOI.toUpperCase()}` });
  assert.equal(mergesOffer(plan).tier, 2, `changes were ${JSON.stringify(changeKinds(plan))}`);
});
