const test = require('node:test');
const assert = require('node:assert/strict');

const { openRepairPlanDialog } = require('../plugin/modules/repair-plan-dialog');
const { runScript, makeBootstrapContext } = require('./helpers/bootstrap-context');

// Cancel in the preview did not cancel. openRepairPlanDialog answered `null` both for "the user
// pressed Cancel" and for "the dialog could not open", and selectRepairActions read every `null` as
// the second, so a cancelled preview fell through to the text-prompt fallback -- where a blank
// answer applied every action in the plan, merges included. Measured on Zotero 10.0.1 with a
// 16-action plan: Cancel, then a prompt listing the same plan with "Leave blank to apply all shown
// actions". The product rule is that nothing is written until a human has ticked it; a Cancel that
// leads one keypress away from applying everything is the opposite.
//
// The prompt fallback had two more faults of the same family, held here as well:
//   - "all" applied `plan.actions`, though the prompt lists at most 50 of them, so it wrote actions
//     the user was never shown;
//   - numbers indexed `plan.actions`, though the prompt numbers its lines in category-grouped
//     order, so whenever categories interleave, typing "2" applied an action other than line 2.

function action(id, category = 'metadata', overrides = {}) {
  return { id, category, risk: 'safe', label: `Action ${id}`, itemRefs: [], changes: [], ...overrides };
}

function planOf(actions) {
  return {
    id: 'plan',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    summary: { issueCount: actions.length, actionCount: actions.length, byCategory: {} },
    issues: [],
    actions
  };
}

async function startedPlugin() {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  await context.PaperReconciler.startup({ id: context.addonID, rootURI: context.rootURI });
  return context;
}

// A dialog that opened, rendered, and was closed with whatever `io` the user left behind.
function dialogWindow(onOpen) {
  return {
    ww: {
      openWindow(_parent, _url, _name, _features, io) {
        onOpen(io);
        return { closed: false };
      }
    }
  };
}

test('a cancelled dialog reports a cancel, which is not the same answer as "could not open"', async () => {
  const cancelled = await openRepairPlanDialog(planOf([action('a1')]), {
    rootURI: 'resource://paper-reconciler/',
    windowServices: dialogWindow((io) => {
      io.selectedActionIDs = ['a1'];
      io.accepted = false;
    })
  });
  assert.equal(cancelled?.cancelled, true);
  assert.deepEqual([...cancelled.selected], [], 'a cancel applies nothing, whatever was ticked');
  assert.deepEqual([...cancelled.dismissed], []);
  assert.deepEqual([...cancelled.restored], []);

  const unopened = await openRepairPlanDialog(planOf([action('a1')]), {
    rootURI: 'resource://paper-reconciler/',
    windowServices: {}
  });
  assert.equal(unopened, null, 'only a dialog that never opened answers null');
});

test('cancelling the preview dialog applies nothing and opens no second preview', async () => {
  const context = await startedPlugin();
  const calls = [];
  context.PaperReconciler.openRepairPlanDialog = async () => {
    calls.push('dialog');
    return { cancelled: true, selected: [], dismissed: [], restored: [] };
  };
  context.PaperReconciler.confirmRepairPlanPreview = () => {
    calls.push('prompt');
    return ['a1'];
  };

  const answer = await context.PaperReconciler.selectRepairActions(planOf([action('a1')]));

  assert.deepEqual(calls, ['dialog'], 'the prompt fallback is for a dialog that could not open');
  assert.deepEqual([...answer.selected], []);
});

// The two stubs above only check that selectRepairActions honours a cancel once it is told of one.
// This drives the real dialog module through a main window whose dialog the user cancels, which is
// the route Zotero takes, and so is the test that fails while a cancel still answers null.
test('a cancel in the real dialog route never reaches the prompt fallback', async () => {
  const context = await startedPlugin();
  const opened = [];
  context.Zotero.getMainWindow = () => ({
    openDialog(url, _name, _features, io) {
      opened.push(url);
      io.selectedActionIDs = ['a1'];
      io.accepted = false;
      return { closed: false };
    }
  });
  let prompted = 0;
  context.PaperReconciler.confirmRepairPlanPreview = () => {
    prompted += 1;
    return ['a1'];
  };

  const answer = await context.PaperReconciler.selectRepairActions(planOf([action('a1')]));

  assert.equal(opened.length, 1, 'the dialog itself must have been opened for this to test anything');
  assert.equal(prompted, 0);
  assert.deepEqual([...answer.selected], []);
});

test('a command whose preview is cancelled writes nothing', async () => {
  const context = await startedPlugin();
  const item = { key: 'A', libraryID: 1 };
  let applied = 0;
  context.Zotero.getActiveZoteroPane = () => ({ getSelectedItems: () => [item] });
  context.PaperReconciler.createOpenAlexUpdateRepairPlan = async () => planOf([action('a1')]);
  context.PaperReconciler.openRepairPlanDialog = async () => ({ cancelled: true, selected: [], dismissed: [], restored: [] });
  context.PaperReconciler.confirmRepairPlanPreview = () => ['a1'];
  context.PaperReconciler.applyRepairPlan = async () => {
    applied += 1;
    return { applied: 1, skipped: 0, failed: 0, results: [] };
  };

  await context.PaperReconciler.onUpdateSelectedItemsFromOpenAlex();

  assert.equal(applied, 0);
});

test('CONTROL: a dialog that could not open still falls back to the prompt', async () => {
  const context = await startedPlugin();
  const calls = [];
  context.PaperReconciler.openRepairPlanDialog = async () => {
    calls.push('dialog');
    return null;
  };
  context.PaperReconciler.confirmRepairPlanPreview = () => {
    calls.push('prompt');
    return ['a1'];
  };

  const answer = await context.PaperReconciler.selectRepairActions(planOf([action('a1')]));

  assert.deepEqual(calls, ['dialog', 'prompt']);
  assert.deepEqual([...answer.selected], ['a1']);
});

function answering(context, value, accepted = true) {
  const asked = [];
  context.Services.prompt.prompt = (_window, _title, message, input) => {
    asked.push(message);
    input.value = value;
    return accepted;
  };
  return asked;
}

test('a blank answer in the prompt fallback applies nothing', async () => {
  const context = await startedPlugin();
  const asked = answering(context, '');

  const selected = context.PaperReconciler.confirmRepairPlanPreview(planOf([action('a1'), action('a2')]));

  assert.deepEqual([...selected], []);
  assert.match(asked[0], /blank to apply nothing/i, 'the prompt must say what a blank answer does');
});

test('"all" in the prompt fallback applies only the actions the prompt listed', async () => {
  const context = await startedPlugin();
  answering(context, 'all');
  const actions = Array.from({ length: 60 }, (_, index) => action(`a${index + 1}`));

  const selected = context.PaperReconciler.confirmRepairPlanPreview(planOf(actions));

  assert.equal(selected.length, 50, 'the prompt lists 50 actions, so "all" means those 50');
  assert.equal(selected.includes('a51'), false, 'an action never shown is never applied');
});

test('a number in the prompt fallback applies the action listed under that number', async () => {
  const context = await startedPlugin();
  const asked = answering(context, '2');
  // Interleaved categories: the prompt groups by category, so it lists m1, m2, t1.
  const plan = planOf([action('m1', 'metadata'), action('t1', 'tags'), action('m2', 'metadata')]);

  const selected = context.PaperReconciler.confirmRepairPlanPreview(plan);

  assert.match(asked[0], /2\. \[safe\] Action m2/, 'the prompt lists m2 second');
  assert.deepEqual([...selected], ['m2']);
});

test('CONTROL: a declined prompt applies nothing, whatever was typed', async () => {
  const context = await startedPlugin();
  answering(context, 'all', false);

  const selected = context.PaperReconciler.confirmRepairPlanPreview(planOf([action('a1')]));

  assert.deepEqual([...selected], []);
});

test('the confirm-only fallback applies only the actions it listed', async () => {
  const context = await startedPlugin();
  delete context.Services.prompt.prompt;
  context.Services.prompt.confirm = () => true;
  const actions = Array.from({ length: 60 }, (_, index) => action(`a${index + 1}`));

  const selected = context.PaperReconciler.confirmRepairPlanPreview(planOf(actions));

  assert.equal(selected.length, 50);
  assert.equal(selected.includes('a60'), false);
});
