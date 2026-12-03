((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('../core/duplicates'), ...require('../core/health'), ...require('../core/file-renames') }
  : root.PaperReconcilerCore;
const {
  itemRefKey, isRecordMap, isReportOnlyAction, recordName, ruleNameOf, describeMergeCarry,
  describeFileRename, describeFileRenameSkip
} = core;

const DIALOG_FEATURES = 'chrome,modal,centerscreen,resizable=yes,width=900,height=620';

function dialogUtils() {
  return root.PaperReconcilerDialogUtils || (typeof require !== 'undefined' ? require('./dialog-utils') : {});
}



// A record the user can recognise, falling back to the database key when the plan carries no
// label for it -- which is better than an empty row, and is what every row showed before.
function recordLabel(ref, records) {
  const key = itemRefKey(ref);
  return recordName(records?.get?.(key), key);
}

const quoteList = (values) => (values || []).map((value) => `"${value}"`).join(', ');

// `overwrite` is the difference between filling a blank and discarding what the user had, and it
// was invisible: both rendered as the word `setFields`.
function fieldWrites(fields, overwrite = false) {
  return Object.entries(fields || {})
    .map(([field, value]) => (overwrite ? `replace ${field} with "${value}"` : `set ${field} to "${value}"`))
    .join(', ');
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * What one change will do, in the words of its own payload.
 *
 * The preview used to show the change's KIND -- `setFields`, `mergeDuplicateItems` -- which named
 * the mechanism and withheld everything the user needed to consent to it. Every value below was
 * already on the change and already thrown away.
 *
 * An unrecognised kind returns its name rather than throwing or rendering `undefined`: two of the
 * twelve allowed kinds are emitted by no planner today, and a preview that breaks on a new one
 * would be worse than the names it replaces.
 *
 * @param {object} change one entry of an action's `changes`
 * @param {Map<string, object>|null} records labels from the plan, keyed by itemRefKey
 * @returns {string}
 */
function changeDescription(change = {}, records = null) {
  const describe = CHANGE_DESCRIBERS.get(change.kind);
  return describe ? describe(change, (ref) => recordLabel(ref, records)) : change.kind || '';
}

// Every word here comes off the payload. The planner computed the consequences from the live
// schema, so a Zotero release that moves a field changes this sentence without anyone editing
// it -- which is the point: these three field names must not exist in the preview's source.
function describeTypeChange(change) {
  const unlocking = change.unlocking || [];
  const head = `change type from "${change.fromType}" to "${change.toType}"`;
  const parts = [unlocking.length ? `${head} (so ${unlocking.join(', ')} can be written)` : head];
  for (const move of change.remapped || []) parts.push(`move ${move.from} to ${move.to}`);
  const discarding = change.discarding || [];
  if (discarding.length) {
    parts.push(`discard ${discarding.map((entry) => `${entry.field} ("${entry.value}")`).join(', ')}`);
  } else if ((change.dropped || []).length) {
    parts.push(`no values lost (${(change.dropped || []).join(', ')} are empty)`);
  }
  return parts.join('; ');
}

function describeCreatorsChange(change) {
  const count = (change.creators || []).length;
  return change.overwrite
    ? `replace creators with ${plural(count, 'name')}`
    : `set ${plural(count, 'creator')}`;
}

// A merge's correction names the registrar its value comes from, so a person can see that a
// replaced title or author list is the registered record's and not a guess.
function fromSource(text, change) {
  return change.source ? `${text} (from the registered record at ${change.source})` : text;
}

// What the merge carries besides its fields is core's describeMergeCarry, shared with Reconcile
// Duplicates' text preview.
function describeItemMerge(change, label) {
  const parts = [
    `keep ${label(change.survivor)}`,
    `trash ${(change.mergeFrom || []).map(label).join(', ') || '(none)'}`
  ];
  const updates = fieldWrites(change.updates);
  if (updates) parts.push(updates);
  parts.push(...describeMergeCarry(change.plan?.carry));
  return parts.join('; ');
}

// One describer per change kind, each given the change and a ref-to-label function.
const CHANGE_DESCRIBERS = new Map([
  ['setFields', (change) => fromSource(fieldWrites(change.fields, change.overwrite) || change.kind, change)],
  ['setItemType', describeTypeChange],
  ['setCreators', (change) => fromSource(describeCreatorsChange(change), change)],
  ['mergeDuplicateItems', describeItemMerge],
  ['mergeAttachmentMetadata', (change, label) => `keep attachment ${label(change.keep)}; trash ${(change.trash || []).map(label).join(', ') || '(none)'}`],
  ['addTags', (change) => `add tags: ${quoteList(change.tags)}`],
  ['removeTags', (change) => `remove tags: ${quoteList(change.tags)}`],
  ['removeExtraLines', (change) => `remove ${quoteList(change.lines)} from extra`],
  // Said in the row because the applier creates the collection on first use.
  ['addToReviewCollection', (change) => `add to collection "${change.collectionName}", creating it if it does not exist`],
  ['reportOnly', (change) => `${change.reason || 'reported only'}`]
]);

// The file renames a change causes are part of what the user agrees to, so they are on its row:
// each listed rename, and each rename Zotero's rule would make that is held back, with why
// (core/file-renames.js).
function changeSummary(action = {}, records = null) {
  const parts = [
    ...(action.changes || []).map((change) => changeDescription(change, records)),
    ...(action.fileRenames || []).map(describeFileRename),
    ...(action.fileRenameSkips || []).map(describeFileRenameSkip)
  ].filter(Boolean);
  return parts.length ? parts.join('; ') : 'No changes';
}

// An issue's evidence is the measured detail behind the finding -- the current and normalized
// DOI, the recovered identifier and where it was found, the parent of a supplementary record.
// An object value is stringified rather than rendered as [object Object].
//
// `refs` and `members` are left out: both carry the records the row already names by title, as
// database keys or as objects, and a line of keys is what the preview stopped showing everywhere
// else. `members` used to reach the screen as "[object Object], [object Object]".
const EVIDENCE_SHOWN_ELSEWHERE = new Set(['refs', 'members']);

const evidenceText = (value) => (value && typeof value === 'object' ? JSON.stringify(value) : `${value}`);

function evidenceSummary(evidence) {
  if (!evidence || typeof evidence !== 'object') return '';
  return Object.entries(evidence)
    .filter(([key, value]) => !EVIDENCE_SHOWN_ELSEWHERE.has(key) && value !== undefined && value !== null && value !== '')
    .map(([key, value]) => {
      if (Array.isArray(value)) return `${key}: ${value.map(evidenceText).join(', ')}`;
      return `${key}: ${evidenceText(value)}`;
    })
    .join('; ');
}

function findingView(issue = {}) {
  return {
    id: issue.id,
    severity: issue.severity || 'info',
    title: issue.title || '',
    detail: issue.detail || '',
    evidenceSummary: evidenceSummary(issue.evidence)
  };
}

// The scan builds a finding for every action it proposes, with a title, a human detail and the
// evidence behind it -- and the model returned no issues at all, so none of it was ever shown.
function findingsByActionID(plan = {}) {
  const byAction = new Map();
  for (const issue of plan.issues || []) {
    for (const actionID of issue.actionIDs || []) {
      if (!byAction.has(actionID)) byAction.set(actionID, []);
      byAction.get(actionID).push(findingView(issue));
    }
  }
  return byAction;
}

function actionView(action = {}, { records = null, findings = [] } = {}) {
  return {
    id: action.id,
    category: action.category || 'other',
    risk: action.risk || 'review',
    label: action.label || action.id,
    ...refViews(action, records),
    changeSummary: changeSummary(action, records),
    findings,
    selectedByDefault: action.risk === 'safe' && !isReportOnlyAction(action),
    reportOnly: isReportOnlyAction(action)
  };
}

// The records an action names, as refs and as the labels the preview shows for them.
function refViews(action, records) {
  const roles = mergeRoles(action);
  return {
    itemRefs: action.itemRefs || [],
    refLabels: (action.itemRefs || []).map((ref) => recordLabel(ref, records)),
    refFacts: (action.itemRefs || []).map((ref) => recordFactsLine(records?.get?.(itemRefKey(ref)), roles.get(itemRefKey(ref)))),
    refSummary: (action.itemRefs || []).map((ref) => recordLabel(ref, records)).join('; ') || '(none)'
  };
}

// In a merge, which record is kept and which go to the Trash, by ref key.
function mergeRoles(action) {
  const roles = new Map();
  for (const change of action.changes || []) {
    if (change.kind !== 'mergeDuplicateItems') continue;
    if (change.survivor) roles.set(itemRefKey(change.survivor), 'kept');
    for (const ref of change.mergeFrom || []) roles.set(itemRefKey(ref), 'to the Trash');
  }
  return roles;
}

// One line under a record: its part in a merge, then what tells it apart from a record with the
// same title -- often the only thing that does, since a merge's records usually share one.
function recordFactsLine(record, role) {
  if (!record) return role || '';
  const count = record.attachmentCount;
  const attachments = Number.isInteger(count) ? `${count === 0 ? 'no' : count} attachment${count === 1 ? '' : 's'}` : '';
  return [role, record.itemType, record.DOI ? `DOI ${record.DOI}` : '', record.host, attachments].filter(Boolean).join(' · ');
}

const CATEGORY_LABELS = Object.freeze({
  metadata: 'Metadata',
  duplicates: 'Duplicates',
  merges: 'Merges',
  attachments: 'Attachments',
  tags: 'Tags',
  citationKeys: 'Citation keys',
  organization: 'Organization'
});

/**
 * A category as the preview names it: "Citation keys", not `citationKeys`.
 *
 * @param {string} [category]
 * @returns {string}
 */
function categoryLabel(category = '') {
  if (CATEGORY_LABELS[category]) return CATEGORY_LABELS[category];
  return category ? `${category.charAt(0).toUpperCase()}${category.slice(1)}` : 'Other';
}

const SECTION_TITLES = Object.freeze({
  apply: 'Changes to review',
  report: 'Reported only, nothing to apply',
  dismissed: 'Previously dismissed'
});

const ruleName = (view) => ruleNameOf(view);
const ruleTotalKey = (reportOnly, rule) => `${reportOnly ? 'report' : 'apply'}\u0000${rule}`;

/**
 * The preview's tree: three sections, each a list of rules, each rule its rows.
 *
 * A plan is mostly a report. Measured on a 184,802-record library, 42,314 of the 45,049 actions
 * whose counts could be trusted were report-only. So the rows that would write come first, under
 * "Changes to review", and the findings to fix by hand sit in their own section, never mixed in.
 * Previously dismissed findings are a third, last, so restoring one is never an accident.
 *
 * A rule is a category plus a label. Its `total` is what the scan found, from the plan's
 * `summary.byRule`, less what the user dismissed -- so a rule the scan cut can say "5,000 of
 * 14,286". Only a rule whose every row is safe offers one tick for all of it: a review rule, such as
 * a merge that trashes a record, is ticked row by row.
 *
 * Built from the same views as `groups`, in the same category-then-rule order, and carrying only
 * plain values, because it crosses into the dialog's window.
 *
 * @param {object[]} groups the model's category groups, dismissed group last
 * @param {object} plan
 * @returns {object[]} the sections that have rows
 */
function previewSections(groups = [], plan = {}) {
  const totals = ruleTotals(plan);
  const dismissedByRule = dismissedCountsByRule(groups);
  const { sections, rules } = rulesBySection(groups);
  for (const rule of rules.values()) finishRule(rule, totals, dismissedByRule);
  return sections.filter((section) => section.rules.length);
}

function ruleTotals(plan) {
  const totals = new Map();
  for (const entry of plan.summary?.byRule || []) totals.set(ruleTotalKey(entry.reportOnly, entry.rule), entry.total);
  return totals;
}

function dismissedCountsByRule(groups) {
  const dismissedByRule = new Map();
  for (const group of groups.filter((candidate) => candidate.dismissed)) {
    for (const view of group.actions || []) {
      const key = ruleTotalKey(view.reportOnly, ruleName(view));
      dismissedByRule.set(key, (dismissedByRule.get(key) || 0) + 1);
    }
  }
  return dismissedByRule;
}

// Every row, under its section and rule, in the order the groups list them.
function rulesBySection(groups) {
  const sections = ['apply', 'report', 'dismissed'].map((id) => ({ id, title: SECTION_TITLES[id], rules: [] }));
  const byID = new Map(sections.map((section) => [section.id, section]));
  const rules = new Map();
  for (const group of groups) {
    for (const view of group.actions || []) {
      const sectionID = group.dismissed ? 'dismissed' : view.reportOnly ? 'report' : 'apply';
      const key = `${sectionID}\u0000${ruleName(view)}`;
      if (!rules.has(key)) {
        const rule = newRule(key, sectionID, view);
        rules.set(key, rule);
        byID.get(sectionID).rules.push(rule);
      }
      rules.get(key).actions.push(view);
    }
  }
  return { sections, rules };
}

function newRule(key, sectionID, view) {
  return {
    key,
    section: sectionID,
    rule: ruleName(view),
    label: view.label,
    category: view.category,
    categoryLabel: categoryLabel(view.category),
    reportOnly: view.reportOnly,
    actions: []
  };
}

function finishRule(rule, totals, dismissedByRule) {
  const risks = [...new Set(rule.actions.map((view) => view.risk))];
  rule.risk = risks.length === 1 ? risks[0] : 'review';
  rule.shown = rule.actions.length;
  rule.bulkSelectable = rule.section === 'apply' && rule.actions.every((view) => view.risk === 'safe');
  const totalKey = ruleTotalKey(rule.reportOnly, rule.rule);
  rule.total = rule.section === 'dismissed'
    ? rule.shown
    : Math.max(rule.shown, (totals.get(totalKey) || 0) - (dismissedByRule.get(totalKey) || 0));
}

/**
 * The model the preview renders: grouped rows, each with what it would do and why.
 *
 * Every word a row shows comes off the change's own payload, so a Zotero release that moves a
 * field changes the sentence without anyone editing this. The dismissed findings become
 * one group of their own, last and flagged, never pre-selected -- restoring a finding and
 * applying it are two decisions.
 *
 * @param {object} [plan]
 * @param {object} [options] dismissed, maxActions
 * @returns {object} the model
 */
function createRepairPlanDialogModel(plan = {}, options = {}) {
  // Unbounded unless a caller asks: the dialog renders rows a page at a time, so its model no longer
  // slices. It sliced to 500 in plan order, which on a library scan meant the first 500 metadata
  // rows and nothing a later rule found. The text-prompt fallback still asks for its 50.
  const maxActions = options.maxActions ? Math.max(1, Number(options.maxActions)) : Infinity;
  // The findings this user already declined, rendered from the live plan so the preview can offer
  // them back. Nothing about them is persisted beyond the key: declinedKey hashes an action's
  // changes, so the declines still in force are exactly the ones this scan would re-propose, and
  // those are the only ones worth restoring. See core/declined.js partitionDeclinedFromPlan.
  const dismissedPlan = dismissedPlanOf(options);
  const visibleActions = (plan.actions || []).slice(0, maxActions);
  // Duck-typed rather than `instanceof Map`: a Map built in another realm -- a sub-script's
  // sandbox, a vm in the tests -- fails `instanceof` here, and the labels would go silently
  // missing while every row fell back to a database key.
  const records = isRecordMap(plan.records) ? plan.records : null;
  const groups = groupViewsByCategory(visibleActions, records, findingsByActionID(plan));
  // One group, last, and flagged rather than given a category -- a dismissed finding keeps its own
  // category, and burying these among the live rows is how a user would restore one by accident.
  const dismissedGroup = dismissedGroupOf(dismissedPlan, records, maxActions);
  if (dismissedGroup) groups.push(dismissedGroup);

  return {
    planID: plan.id || '',
    scope: plan.scope || {},
    summary: plan.summary || { issueCount: 0, actionCount: 0, byCategory: {} },
    ...modelCounts(plan, visibleActions, dismissedPlan),
    groups,
    sections: previewSections(groups, plan)
  };
}

function dismissedPlanOf(options) {
  return options.dismissed && Array.isArray(options.dismissed.actions)
    ? options.dismissed
    : null;
}

// The rows, one group per category, in the order the plan first names each category.
function groupViewsByCategory(visibleActions, records, findings) {
  const groups = [];
  const groupByCategory = new Map();
  for (const action of visibleActions) {
    const view = actionView(action, { records, findings: findings.get(action.id) || [] });
    if (!groupByCategory.has(view.category)) {
      const group = { category: view.category, actions: [] };
      groupByCategory.set(view.category, group);
      groups.push(group);
    }
    groupByCategory.get(view.category).actions.push(view);
  }
  return groups;
}

function dismissedGroupOf(dismissedPlan, records, maxActions) {
  if (!dismissedPlan || !dismissedPlan.actions.length) return null;
  const dismissedFindings = findingsByActionID(dismissedPlan);
  const dismissedRecords = isRecordMap(dismissedPlan.records) ? dismissedPlan.records : records;
  return {
    category: 'dismissed',
    dismissed: true,
    actions: dismissedPlan.actions.slice(0, maxActions).map((action) => ({
      ...actionView(action, { records: dismissedRecords, findings: dismissedFindings.get(action.id) || [] }),
      dismissed: true,
      // Never pre-selected: restoring a finding and applying it are two decisions, and a row
      // that arrives ticked would make the second one for the user.
      selectedByDefault: false
    }))
  };
}

function modelCounts(plan, visibleActions, dismissedPlan) {
  return {
    truncated: Boolean(plan.truncated || plan.summary?.truncated || (plan.actions || []).length > visibleActions.length),
    hiddenActionCount: Math.max(0, (plan.actions || []).length - visibleActions.length),
    dismissedCount: dismissedPlan ? dismissedPlan.actions.length : 0
  };
}

/**
 * Which rows arrive ticked: the safe ones that would actually write something.
 *
 * A report-only row is never pre-selected, and nor is a dismissed one.
 *
 * @param {object} [model]
 * @returns {string[]}
 */
function selectDefaultActionIDs(model = {}) {
  const ids = [];
  for (const group of model.groups || []) {
    for (const action of group.actions || []) {
      if (action.selectedByDefault) ids.push(action.id);
    }
  }
  return ids;
}

/**
 * The dialog's answer reduced to ids the plan actually contains, in the plan's own order.
 *
 * A restore names an action in the DISMISSED plan, which the live one deliberately does not hold,
 * so that call passes the dismissed plan here instead -- normalizing it against the live plan
 * would discard every restore.
 *
 * @param {object} [plan]
 * @param {string[]} [selectedActionIDs]
 * @returns {string[]}
 */
function normalizeDialogSelection(plan = {}, selectedActionIDs = []) {
  const selected = new Set((selectedActionIDs || []).map(String));
  return (plan.actions || [])
    .map((action) => action.id)
    .filter((id) => selected.has(id));
}

/**
 * Show the preview and return what the user decided.
 *
 * Three answers, kept apart because they are three different decisions: what to apply, what to
 * dismiss, and what to restore. Unticking a row and pressing Apply must NOT mean "declined" --
 * applying one safe fix would otherwise silently dismiss every other finding in the plan.
 *
 * A cancel is an answer, not a failure: it comes back as `cancelled: true` with nothing selected,
 * dismissed or restored. Only a dialog that never opened returns null, because that is the one
 * case the caller may cover with its text-prompt fallback. Both used to return null, so a Cancel
 * fell through to that prompt, where a blank answer applied the whole plan.
 *
 * @param {object} [plan]
 * @param {object} [options] rootURI, chromeURI, windowServices, dismissed
 * @returns {Promise<object|null>} selected, dismissed and restored ids (and `cancelled`), or null
 *   if the dialog could not be opened
 */
async function openRepairPlanDialog(plan = {}, { rootURI = '', chromeURI = '', windowServices = null, dismissed = null } = {}) {
  const model = createRepairPlanDialogModel(plan, { dismissed });
  const io = {
    plan,
    model,
    selectedActionIDs: selectDefaultActionIDs(model),
    // Filled only by the dialog's Dismiss button. Unticking a row and pressing Apply must NOT
    // mean "declined" -- applying one safe fix would otherwise silently dismiss every other
    // finding in the plan -- so a decline needs its own, explicit action.
    dismissedActionIDs: [],
    // Filled by the Restore button on a previously dismissed row. Separate from the other two
    // because it is the opposite decision, and because the ids name actions in the DISMISSED plan,
    // which the live plan does not contain.
    restoredActionIDs: [],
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
  return dialogAnswer(plan, io, dismissed);
}

function dialogAnswer(plan, io, dismissed) {
  if (!io.accepted) return { cancelled: true, selected: [], dismissed: [], restored: [] };
  return {
    cancelled: false,
    selected: normalizeDialogSelection(plan, io.selectedActionIDs),
    dismissed: normalizeDialogSelection(plan, io.dismissedActionIDs),
    // Validated against the dismissed plan, not the live one: a restore names something the live
    // plan deliberately does not hold, so normalizing it against `plan` would discard every one.
    restored: normalizeDialogSelection(dismissed || { actions: [] }, io.restoredActionIDs)
  };
}

const api = {
  categoryLabel,
  changeDescription,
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
