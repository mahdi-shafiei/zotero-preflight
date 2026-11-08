((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/duplicates')
  : root.PaperReconcilerCore;
const { itemRefKey } = core;

const DIALOG_FEATURES = 'chrome,modal,centerscreen,resizable=yes,width=900,height=620';

function dialogUtils() {
  return root.PaperReconcilerDialogUtils || (typeof require !== 'undefined' ? require('./dialog-utils') : {});
}


function isReportOnlyAction(action = {}) {
  const changes = action.changes || [];
  return changes.length > 0 && changes.every((change) => change.kind === 'reportOnly');
}

function changeSummary(action = {}) {
  const kinds = [...new Set((action.changes || []).map((change) => change.kind).filter(Boolean))];
  return kinds.length ? kinds.join(', ') : 'No changes';
}

function actionView(action = {}) {
  return {
    id: action.id,
    category: action.category || 'other',
    risk: action.risk || 'review',
    label: action.label || action.id,
    itemRefs: action.itemRefs || [],
    refSummary: (action.itemRefs || []).map(itemRefKey).join(', ') || '(none)',
    changeSummary: changeSummary(action),
    selectedByDefault: action.risk === 'safe' && !isReportOnlyAction(action),
    reportOnly: isReportOnlyAction(action)
  };
}

function createRepairPlanDialogModel(plan = {}, options = {}) {
  const maxActions = Math.max(1, Number(options.maxActions || 500));
  const groups = [];
  const groupByCategory = new Map();
  const visibleActions = (plan.actions || []).slice(0, maxActions);

  for (const action of visibleActions) {
    const view = actionView(action);
    if (!groupByCategory.has(view.category)) {
      const group = { category: view.category, actions: [] };
      groupByCategory.set(view.category, group);
      groups.push(group);
    }
    groupByCategory.get(view.category).actions.push(view);
  }

  return {
    planID: plan.id || '',
    scope: plan.scope || {},
    summary: plan.summary || { issueCount: 0, actionCount: 0, byCategory: {} },
    truncated: Boolean(plan.truncated || plan.summary?.truncated || (plan.actions || []).length > visibleActions.length),
    hiddenActionCount: Math.max(0, (plan.actions || []).length - visibleActions.length),
    groups
  };
}

function selectDefaultActionIDs(model = {}) {
  const ids = [];
  for (const group of model.groups || []) {
    for (const action of group.actions || []) {
      if (action.selectedByDefault) ids.push(action.id);
    }
  }
  return ids;
}

function normalizeDialogSelection(plan = {}, selectedActionIDs = []) {
  const selected = new Set((selectedActionIDs || []).map(String));
  return (plan.actions || [])
    .map((action) => action.id)
    .filter((id) => selected.has(id));
}

async function openRepairPlanDialog(plan = {}, { rootURI = '', chromeURI = '', windowServices = null } = {}) {
  const model = createRepairPlanDialogModel(plan);
  const io = {
    plan,
    model,
    selectedActionIDs: selectDefaultActionIDs(model),
    accepted: false
  };
  io.wrappedJSObject = io;
  const opened = dialogUtils().openAddonDialog?.({
    rootURI,
    chromeURI,
    fileName: 'repair-plan-dialog.xhtml',
    name: 'paper-reconciler-repair-plan-dialog',
    features: DIALOG_FEATURES,
    io,
    windowServices
  });
  if (!opened?.window) return null;
  if (!io.accepted) return null;
  return normalizeDialogSelection(plan, io.selectedActionIDs);
}

const api = {
  createRepairPlanDialogModel,
  selectDefaultActionIDs,
  normalizeDialogSelection,
  openRepairPlanDialog
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
