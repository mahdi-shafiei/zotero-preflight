const test = require('node:test');
const assert = require('node:assert/strict');

const { makeBootstrapContext, runScript, withItemTypeSchema } = require('./helpers/bootstrap-context');

// The last mile of the tier-2 supplier. core/arxiv.js finds the published DOI and
// core/duplicate-classes.js will propose a conversion once a registry confirms one -- but the two
// never met: `confirmedPublishedDois` had no caller, so all 1,111 preprint-beside-published groups
// reported instead of proposing. Nothing below stubs the plan builder or the classifier; the only
// stub is the registry lookup itself, whose own behaviour is covered in published-linkage.test.js.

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

  let previewed = null;
  context.PaperReconciler.openRepairPlanDialog = async (plan) => {
    previewed = plan;
    return { selected: [], dismissed: [], restored: [] };
  };
  await context.PaperReconciler.onReconcileSelectedItems();
  return previewed;
}

const changeKinds = (plan) => (plan?.actions || []).flatMap((a) => a.changes.map((c) => c.kind));

test('a confirmed published DOI reaches the classifier, so the conversion is proposed', async () => {
  const plan = await reconcile({ publishedDoi: PUBLISHED_DOI });

  assert.ok(plan, 'no plan was previewed at all');
  assert.ok(
    changeKinds(plan).includes('setItemType'),
    `no conversion proposed; changes were ${JSON.stringify(changeKinds(plan))}`
  );
  const change = plan.actions.flatMap((a) => a.changes).find((c) => c.kind === 'setItemType');
  assert.equal(change.fromType, 'preprint');
  assert.equal(change.toType, 'journalArticle');
});

// The control that makes the test above mean something: the SAME pair, the same plan builder, and
// no registry answer. If this proposed a conversion too, the assertion above would be measuring
// the fixture rather than the supply.
test('CONTROL: with no registry answer the same pair is still only reported', async () => {
  const plan = await reconcile({ publishedDoi: '' });

  assert.ok(plan, 'no plan was previewed at all');
  assert.equal(changeKinds(plan).includes('setItemType'), false, 'a conversion on no evidence');
  assert.ok(changeKinds(plan).includes('reportOnly'), `changes were ${JSON.stringify(changeKinds(plan))}`);
});

// The supplier normalizes its answer, but the set is the one half of the match that arrives from
// outside the classifier, and a future caller handing a registry's reply over verbatim must not
// silently match nothing. Keyed at the match, so this holds.
test('a published DOI supplied in a registry’s own form still matches', async () => {
  const plan = await reconcile({ publishedDoi: `https://doi.org/${PUBLISHED_DOI.toUpperCase()}` });
  assert.ok(changeKinds(plan).includes('setItemType'), `changes were ${JSON.stringify(changeKinds(plan))}`);
});
