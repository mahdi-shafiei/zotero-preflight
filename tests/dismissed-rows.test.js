const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRepairPlanDialogModel,
  normalizeDialogSelection,
  openRepairPlanDialog
} = require('../plugin/modules/repair-plan-dialog');

// Dismissing findings, in the preview. Two changes, and the first is a fix rather than a feature.
//
// "Dismiss Unselected" dismissed EVERY row the user had not ticked. A user who ticked one safe fix
// and pressed it declined every other finding in the plan, permanently, with no way back. A
// dismissal is now per row and explicit: it records the rows ticked FOR DISMISSAL and nothing else.
//
// And the findings already declined are rendered back into the same preview, from the live plan, so
// they can be restored. Nothing extra is persisted for that: declinedKey hashes an action's
// changes, so the declines still in force are exactly the ones this scan would re-propose.

const action = (id, category = 'metadata') => ({
  id,
  category,
  risk: 'safe',
  label: `Action ${id}`,
  itemRefs: [{ key: id.toUpperCase().padEnd(8, 'X'), libraryID: 1 }],
  changes: [{ kind: 'reportOnly', itemRef: { key: id.toUpperCase().padEnd(8, 'X'), libraryID: 1 }, reason: 'because' }]
});

const planOf = (actions) => ({
  id: 'p',
  scope: { kind: 'selection', libraryID: 1, itemCount: actions.length },
  summary: { issueCount: actions.length, actionCount: actions.length },
  issues: actions.map((a) => ({
    id: `i-${a.id}`, category: a.category, severity: 'info', itemRefs: a.itemRefs,
    title: `Issue ${a.id}`, detail: '', evidence: {}, actionIDs: [a.id]
  })),
  actions
});

const allViews = (model) => (model.groups || []).flatMap((g) => g.actions || []);

// ------------------------------------------------------------------ the model

test('the dismissed findings become their own group, marked as dismissed', () => {
  const live = planOf([action('a1')]);
  const dismissed = planOf([action('d1'), action('d2')]);

  const model = createRepairPlanDialogModel(live, { dismissed });

  const group = (model.groups || []).find((g) => g.dismissed);
  assert.ok(group, `no dismissed group: ${JSON.stringify((model.groups || []).map((g) => g.category))}`);
  assert.deepEqual(group.actions.map((a) => a.id), ['d1', 'd2']);
  for (const view of group.actions) {
    assert.equal(view.dismissed, true, 'each row says it is a dismissed one');
    assert.equal(view.selectedByDefault, false, 'a restored row is never pre-selected for applying');
  }
});

test('the live rows are untouched by the dismissed ones', () => {
  const live = planOf([action('a1'), action('a2')]);
  const withDismissed = createRepairPlanDialogModel(live, { dismissed: planOf([action('d1')]) });
  const without = createRepairPlanDialogModel(live);

  const ids = (m) => allViews(m).filter((v) => !v.dismissed).map((v) => v.id);
  assert.deepEqual(ids(withDismissed), ids(without));
  assert.deepEqual(ids(withDismissed), ['a1', 'a2']);
});

test('CONTROL: with nothing dismissed the model is exactly what it was before', () => {
  const live = planOf([action('a1')]);
  for (const dismissed of [undefined, null, planOf([]), { actions: [] }]) {
    const model = createRepairPlanDialogModel(live, { dismissed });
    assert.equal((model.groups || []).some((g) => g.dismissed), false, JSON.stringify(dismissed));
    assert.deepEqual(allViews(model).map((v) => v.id), ['a1']);
  }
});

test('a dismissed row still carries its description, so the user can tell what they are restoring', () => {
  const dismissed = planOf([action('d1')]);
  const model = createRepairPlanDialogModel(planOf([]), { dismissed });
  const view = allViews(model).find((v) => v.dismissed);

  assert.equal(typeof view.label, 'string');
  assert.ok(view.label.length > 0);
  assert.equal(typeof view.changeSummary, 'string');
  assert.ok(view.changeSummary.length > 0, 'a row with no description is not a choice');
});

// ------------------------------------------------------------------ the result

test('a restore is reported separately from a selection and a dismissal', async () => {
  const live = planOf([action('a1'), action('a2')]);
  const dismissed = planOf([action('d1')]);
  let io = null;

  const result = await openRepairPlanDialog(live, {
    dismissed,
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, _url, _name, _features, dialogIo) {
          io = dialogIo;
          io.selectedActionIDs = ['a1'];
          io.dismissedActionIDs = ['a2'];
          io.restoredActionIDs = ['d1'];
          io.accepted = true;
          return { closed: false };
        }
      }
    }
  });

  assert.deepEqual(result.selected, ['a1']);
  assert.deepEqual(result.dismissed, ['a2']);
  assert.deepEqual(result.restored, ['d1']);
});

// A restore names an action in the DISMISSED plan, which is not in the live one, so it cannot be
// normalized against the live plan's ids or every restore would be dropped.
test('a restored id is validated against the dismissed plan, not the live one', async () => {
  const live = planOf([action('a1')]);
  const dismissed = planOf([action('d1')]);

  const result = await openRepairPlanDialog(live, {
    dismissed,
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, _url, _name, _features, io) {
          io.selectedActionIDs = [];
          io.restoredActionIDs = ['d1', 'never-existed'];
          io.accepted = true;
          return { closed: false };
        }
      }
    }
  });

  assert.deepEqual(result.restored, ['d1'], 'a real dismissed id survives, an invented one does not');
});

test('CONTROL: a dialog that reports no restores returns an empty list, never undefined', async () => {
  const result = await openRepairPlanDialog(planOf([action('a1')]), {
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, _url, _name, _features, io) {
          io.selectedActionIDs = ['a1'];
          io.accepted = true;
          return { closed: false };
        }
      }
    }
  });
  assert.deepEqual(result.restored, []);
});

test('CONTROL: a cancelled dialog restores nothing, whatever it had ticked', async () => {
  const result = await openRepairPlanDialog(planOf([action('a1')]), {
    dismissed: planOf([action('d1')]),
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, _url, _name, _features, io) {
          io.restoredActionIDs = ['d1'];
          io.accepted = false;
          return { closed: false };
        }
      }
    }
  });
  // A cancel is an answer with nothing in it. It was `null`, the same value as a dialog that never
  // opened, and the caller read that as "show the prompt fallback" -- see preview-cancel.test.js.
  assert.equal(result.cancelled, true);
  assert.deepEqual([...result.restored], []);
  assert.deepEqual([...result.selected], []);
});

test('normalizeDialogSelection drops ids the plan does not contain', () => {
  const plan = planOf([action('a1'), action('a2')]);
  assert.deepEqual(normalizeDialogSelection(plan, ['a2', 'nope', 'a1']), ['a1', 'a2']);
  assert.deepEqual(normalizeDialogSelection(plan, []), []);
  assert.deepEqual(normalizeDialogSelection(plan, null), []);
});
