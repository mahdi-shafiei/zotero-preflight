const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan, planRecordsFromItems } = require('../plugin/core/health');
const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');
const { createRepairPlanDialogModel } = require('../plugin/modules/repair-plan-dialog');

// A merge offer must be something a person can judge, and it was not. Measured 2026-11-30 on a
// collection holding every record Zotero flags as a duplicate: of 166 merge offers, every one read
// "Why: Duplicate group with 2 records." over two rows that differ in nothing the preview showed --
// same title, same year -- and the PDF it would keep was named "1:2QNFAKE2". Nothing said what the
// records shared, which one would be kept, or why.
//
// So a merge offer now says what the records share and why the kept one is kept; each record in the
// detail pane says whether it is kept or goes to the Trash, and the facts that tell it apart; and an
// attachment is named by its file.

const BIORXIV_DOI = '10.64898/2026.05.05.722888';
const TITLE = 'A Differentiable dFBA Simulator for Scalable Bayesian Inference over Microbial Metabolic Models';
const ABSTRACT = 'Dynamic flux balance analysis couples metabolism to its environment, and we present a differentiable simulator that makes Bayesian inference over its parameters scale.';

function snapshot(key, fields) {
  return {
    key, id: key.charCodeAt(0) * 100 + key.charCodeAt(1), libraryID: 1, itemType: 'preprint', deleted: false,
    title: TITLE, url: '', DOI: '', date: '2026-05-08', publicationTitle: '', venueField: '', abstractNote: ABSTRACT,
    extra: '', citationKey: '', tags: [], collections: ['COLL'], attachments: [], arxivId: '', ...fields
  };
}

// The measured pair: a PDF import with nothing but the PDF's own fields, beside the bioRxiv page.
const PDF_IMPORT = snapshot('PDFIMPRT', { DOI: BIORXIV_DOI, url: `https://www.biorxiv.org/content/${BIORXIV_DOI}.full.pdf`, dateAdded: '2026-05-10 09:00:00' });
const PAGE_RECORD = snapshot('PAGERECD', {
  DOI: BIORXIV_DOI, url: `https://www.biorxiv.org/content/${BIORXIV_DOI}v1`, dateAdded: '2026-05-12 09:00:00',
  extra: 'ISSN: 2692-8205\nPages: 2026.05.05.722888\nSection: New Results',
  attachments: [{ key: 'PAGEPDF1', libraryID: 1, itemType: 'attachment', contentType: 'application/pdf', filename: 'Diederen et al. - 2026.pdf', size: 1258291, fields: { title: 'Full Text PDF', url: '' } }]
});

const scan = (items) => createHealthScan({ items, scope: { kind: 'collection', libraryID: 1 } });
const mergeIssue = (plan) => {
  const merge = plan.actions.find((action) => action.label === 'Merge duplicate records');
  return plan.issues.find((issue) => issue.actionIDs.includes(merge.id));
};

// ------------------------------------------------------------------ the Why

test('a merge offer says what its records share', async () => {
  const detail = mergeIssue(await scan([PDF_IMPORT, PAGE_RECORD])).detail;
  assert.match(detail, new RegExp(`share the DOI ${BIORXIV_DOI.replaceAll('.', '\\.')}, the title, the year and the abstract`), detail);
});

test('a merge offer says why the kept record is the one kept', async () => {
  const plan = await scan([PDF_IMPORT, PAGE_RECORD]);
  const detail = mergeIssue(plan).detail;
  assert.match(detail, /Neither is confirmed by a registrar over the other, so the more recently added is kept\./, detail);
});

// The reason is read off the rule that decided, here the published record over its preprint.
test('when one record is the published one, that is the reason it is kept', async () => {
  const published = snapshot('APUBLISH', { itemType: 'journalArticle', DOI: '10.1038/s41586-020-03051-4', date: '2020', publicationTitle: 'Nature', dateAdded: '2020-01-01 10:00:00' });
  const preprint = snapshot('ZPREPRNT', { itemType: 'journalArticle', DOI: '10.1038/s41586-020-03051-4', date: '2020', url: 'https://arxiv.org/abs/2001.00001', dateAdded: '2021-01-01 10:00:00' });
  const detail = mergeIssue(await scan([published, preprint])).detail;
  assert.match(detail, /The kept record is the published one; the other is a preprint\./, detail);
});

test('Reconcile Duplicates says the same about its merge offers', async () => {
  const live = (record) => ({ ...record, getField: (name) => record[name] || '', getCreators: () => [], isRegularItem: () => true, isTopLevelItem: () => true });
  const plan = await createDuplicateRepairPlan([live(PDF_IMPORT), live(PAGE_RECORD)], { scope: { kind: 'selection', libraryID: 1 } });
  const merge = plan.actions.find((action) => action.label === 'Merge duplicate records');
  const issue = plan.issues.find((candidate) => candidate.actionIDs.includes(merge.id));
  assert.match(issue.detail, /share the DOI .*the title.*\. Neither is confirmed by a registrar over the other, so the more recently added is kept\./, issue.detail);
});

// ------------------------------------------------------------------ the records

test('each record in a merge offer says whether it is kept, and what tells it apart', async () => {
  const plan = await scan([PDF_IMPORT, PAGE_RECORD]);
  const view = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions)
    .find((candidate) => candidate.label === 'Merge duplicate records');
  const facts = Object.fromEntries(view.itemRefs.map((ref, index) => [ref.key, view.refFacts[index]]));
  assert.equal(facts.PAGERECD, `kept · preprint · DOI ${BIORXIV_DOI} · www.biorxiv.org · 1 attachment`);
  assert.equal(facts.PDFIMPRT, `to the Trash · preprint · DOI ${BIORXIV_DOI} · www.biorxiv.org · no attachments`);
});

// ------------------------------------------------------------------ attachments

test('an attachment is named by its file and size, never by its key', () => {
  const parent = snapshot('PARENT01', {
    attachments: [
      { key: 'PDFKEEP1', libraryID: 1, itemType: 'attachment', contentType: 'application/pdf', filename: 'Diederen et al. - 2026.pdf', size: 1258291, fields: { title: 'Full Text PDF', url: '' } },
      { key: 'PDFTRSH1', libraryID: 1, itemType: 'attachment', contentType: 'application/pdf', filename: 'full.pdf', size: 2097152, fields: { title: 'Full Text PDF', url: '' } }
    ]
  });
  const change = { kind: 'mergeAttachmentMetadata', itemRef: { key: 'PARENT01', libraryID: 1 }, keep: { key: 'PDFKEEP1', libraryID: 1 }, trash: [{ key: 'PDFTRSH1', libraryID: 1 }] };
  const actions = [{ id: 'pdf-1', category: 'attachments', risk: 'review', label: 'Merge duplicate PDF attachments', itemRefs: [{ key: 'PARENT01', libraryID: 1 }], changes: [change] }];
  const plan = { id: 'p', scope: { kind: 'selection', libraryID: 1 }, issues: [], actions, records: planRecordsFromItems([parent], { issues: [], actions }) };
  const summary = createRepairPlanDialogModel(plan).groups.flatMap((group) => group.actions)[0].changeSummary;
  assert.equal(summary, 'keep attachment "Diederen et al. - 2026.pdf, 1.2 MB"; trash "full.pdf, 2.0 MB"');
});
