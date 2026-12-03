const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRepairPlanDialogModel,
  normalizeDialogSelection,
  openRepairPlanDialog,
  selectDefaultActionIDs
} = require('../plugin/modules/repair-plan-dialog');

function makePlan() {
  return {
    id: 'plan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    summary: { issueCount: 2, actionCount: 3, byCategory: { metadata: 2, duplicates: 1 } },
    issues: [],
    actions: [
      {
        id: 'safe-1',
        category: 'metadata',
        risk: 'safe',
        label: 'Fill missing DOI',
        itemRefs: [{ libraryID: 1, key: 'A' }],
        changes: [{ kind: 'setFields', fields: { DOI: '10.1000/a' } }]
      },
      {
        id: 'review-1',
        category: 'metadata',
        risk: 'review',
        label: 'Replace title',
        itemRefs: [{ libraryID: 1, key: 'B' }],
        changes: [{ kind: 'setFields', fields: { title: 'Better title' }, overwrite: true }]
      },
      {
        id: 'report-1',
        category: 'duplicates',
        risk: 'safe',
        label: 'Report duplicate group',
        itemRefs: [{ libraryID: 1, key: 'A' }, { libraryID: 1, key: 'B' }],
        changes: [{ kind: 'reportOnly', reason: 'duplicate DOI' }]
      }
    ]
  };
}

test('createRepairPlanDialogModel groups actions and preselects only safe non-report repairs', () => {
  const model = createRepairPlanDialogModel(makePlan());

  assert.equal(model.planID, 'plan-1');
  assert.equal(model.summary.issueCount, 2);
  assert.deepEqual(model.groups.map((group) => group.category), ['metadata', 'duplicates']);
  assert.deepEqual(model.groups[0].actions.map((action) => action.id), ['safe-1', 'review-1']);
  assert.equal(model.groups[0].actions[0].selectedByDefault, true);
  assert.equal(model.groups[0].actions[1].selectedByDefault, false);
  assert.equal(model.groups[1].actions[0].selectedByDefault, false);
  assert.equal(model.groups[0].actions[0].refSummary, '1:A');
  // This asserted /setFields/ -- the change's KIND, which is what the preview showed the user
  // instead of what it was about to write. See tests/preview-content.test.js for the full set.
  assert.equal(model.groups[0].actions[0].changeSummary, 'set DOI to "10.1000/a"');
  assert.equal(model.groups[0].actions[1].changeSummary, 'replace title with "Better title"');
  assert.equal(model.groups[1].actions[0].changeSummary, 'duplicate DOI');
  assert.equal(model.groups[1].actions[0].refSummary, '1:A; 1:B', 'no records on this plan, so keys');
});

test('selectDefaultActionIDs returns safe repair actions without report-only actions', () => {
  assert.deepEqual(selectDefaultActionIDs(createRepairPlanDialogModel(makePlan())), ['safe-1']);
});

test('normalizeDialogSelection filters unknown ids, dedupes, and preserves plan order', () => {
  assert.deepEqual(
    normalizeDialogSelection(makePlan(), ['review-1', 'missing', 'safe-1', 'review-1']),
    ['safe-1', 'review-1']
  );
});

test('openRepairPlanDialog opens the chrome dialog and returns normalized accepted selections', async () => {
  const calls = [];
  const selected = await openRepairPlanDialog(makePlan(), {
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, url, name, features, io) {
          calls.push([url, name, features, io.model.planID]);
          io.selectedActionIDs = ['review-1', 'missing'];
          io.accepted = true;
          return { closed: false };
        }
      }
    }
  });

  assert.deepEqual(calls, [[
    'resource://paper-reconciler/chrome/content/repair-plan-dialog.xhtml',
    'paper-reconciler-repair-plan-dialog',
    'chrome,modal,centerscreen,resizable=yes,width=900,height=620',
    'plan-1'
  ]]);
  // The dialog now reports both decisions: what to apply, and what the Dismiss button declined.
  assert.deepEqual(selected.selected, ['review-1']);
  assert.deepEqual(selected.dismissed, []);
});

// A listed file rename is part of what ticking the row agrees to, so it is on the row; so is a
// rename Zotero's rule would make that the plan holds back, with why (core/file-renames.js).
test('a row lists the file renames its change causes, and the ones held back', () => {
  const plan = makePlan();
  const rename = { recordRef: { libraryID: 1, key: 'B' }, attachmentRef: { libraryID: 1, key: 'P' }, from: 'Old.pdf', to: 'Better title.pdf', retitles: false };
  plan.actions[1] = { ...plan.actions[1], fileRenames: [rename], fileRenameSkips: [{ ...rename, to: 'Other.pdf', reason: 'a file of that name is already in its folder' }] };
  const summary = createRepairPlanDialogModel(plan).groups[0].actions[1].changeSummary;
  assert.match(summary, /^replace title with "Better title"; rename the file "Old\.pdf" to "Better title\.pdf"/);
  assert.match(summary, /the file "Old\.pdf" is not renamed to "Other\.pdf": a file of that name is already in its folder$/);
  assert.equal(createRepairPlanDialogModel(makePlan()).groups[0].actions[1].changeSummary, 'replace title with "Better title"', 'CONTROL: no rename, no rename text');
});
