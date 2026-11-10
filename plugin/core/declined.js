((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? { ...require('./common'), ...require('./duplicates') }
  : root.PaperReconcilerCore;
const { hashText, itemRefKey } = core;

// A merge change carries a nested copy of its own plan -- the same survivor, mergeFrom and
// updates it already states. Excluded from the fingerprint so that a field added to that nested
// copy later cannot churn every key a user has already declined.
const FINGERPRINT_SKIP_KEYS = Object.freeze(['plan']);

// JSON.stringify follows insertion order, so two planners building the same change with their
// keys in a different order would hash differently. Canonicalize first.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (FINGERPRINT_SKIP_KEYS.includes(key)) continue;
      out[key] = canonical(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * A stable identity for a finding the user has declined.
 *
 * NOT the action id. 31 of this plugin's 33 action ids are derived from the item they are about
 * and would do, but two are positional -- `duplicates-${index + 1}`, in core/health.js and
 * modules/duplicates.js -- so declining one duplicate group would suppress whichever group came
 * up in that position on the next scan, over entirely different records.
 *
 * The key is therefore built from what the action is ABOUT and what it would WRITE:
 *
 *   <category>|<sorted item refs>|<hash of the canonical changes>
 *
 * Including the changes is what makes a changed proposal a new question: declining "set DOI to X"
 * must not silence "set DOI to Y" when the registry later says something different.
 *
 * @param {object} action a repair action
 * @returns {string}
 */
function declinedKey(action = {}) {
  const refs = (action.itemRefs || [])
    .map((ref) => { try { return itemRefKey(ref); } catch (_error) { return ''; } })
    .filter(Boolean)
    .sort()
    .join(',');
  return `${action.category || 'other'}|${refs}|${hashText(JSON.stringify(canonical(action.changes || [])))}`;
}

function asKeySet(declined) {
  if (declined instanceof Set) return declined;
  // Duck-typed for the realm boundary: a Set built in a sub-script or a vm fails instanceof here.
  // Anything that is not set-like is treated as EMPTY -- never as "everything is declined", which
  // would silently hide every finding in the plugin.
  if (declined && typeof declined.has === 'function' && typeof declined.size === 'number') return declined;
  return new Set();
}

/**
 * The plan without the findings the user has already declined.
 *
 * Applied to the built plan rather than threaded through the three plan builders, so the builders
 * stay unaware of it and there is one place where a decline takes effect.
 *
 * @param {object} plan a built repair plan
 * @param {Set<string>} declined keys from declinedKey
 * @returns {object} a plan with the declined actions, and the issues that only explained them, gone
 */
function filterDeclinedFromPlan(plan = {}, declined) {
  const keys = asKeySet(declined);
  if (!keys.size) return plan;

  const actions = (plan.actions || []).filter((action) => !keys.has(declinedKey(action)));
  const liveIDs = new Set(actions.map((action) => action.id));
  const issues = (plan.issues || [])
    .map((issue) => ({ ...issue, actionIDs: (issue.actionIDs || []).filter((id) => liveIDs.has(id)) }))
    // An issue that named only declined actions explained nothing that is still on offer. One that
    // named several keeps the ones that remain.
    .filter((issue) => (issue.actionIDs || []).length > 0);

  return {
    ...plan,
    issues,
    actions,
    summary: { ...(plan.summary || {}), issueCount: issues.length, actionCount: actions.length }
  };
}

/**
 * The plan split into what is still on offer and what the user has already declined.
 *
 * `filterDeclinedFromPlan` removes the declined findings and that is all a scan needed while a
 * dismissal was one-way. Showing them back to the user needs the other half as well, so this
 * returns both from one pass over the same keys.
 *
 * The dismissed half is rendered from the LIVE plan, which is why nothing extra has to be
 * persisted and no existing declined file needs migrating: declinedKey hashes the action's
 * changes, so a decline only suppresses a finding while the same proposal recurs. The findings
 * worth restoring are exactly the ones this scan would re-propose.
 *
 * @param {object} plan a built repair plan
 * @param {Set<string>} declined keys from declinedKey
 * @returns {{plan: object, dismissed: object}} the live plan, and a plan-shaped view of the rest
 */
function partitionDeclinedFromPlan(plan = {}, declined) {
  const keys = asKeySet(declined);
  const empty = { issues: [], actions: [], summary: { issueCount: 0, actionCount: 0 } };
  if (!keys.size) return { plan, dismissed: { ...plan, ...empty } };

  const live = [];
  const gone = [];
  for (const action of plan.actions || []) {
    (keys.has(declinedKey(action)) ? gone : live).push(action);
  }

  // An issue may explain several actions, and they can fall on either side. Each half keeps the
  // ids that belong to it, and an issue left explaining nothing is dropped from that half.
  const sideIssues = (kept) => {
    const ids = new Set(kept.map((action) => action.id));
    return (plan.issues || [])
      .map((issue) => ({ ...issue, actionIDs: (issue.actionIDs || []).filter((id) => ids.has(id)) }))
      .filter((issue) => (issue.actionIDs || []).length > 0);
  };

  const liveIssues = sideIssues(live);
  const goneIssues = sideIssues(gone);
  return {
    plan: {
      ...plan,
      issues: liveIssues,
      actions: live,
      summary: { ...(plan.summary || {}), issueCount: liveIssues.length, actionCount: live.length }
    },
    dismissed: {
      ...plan,
      issues: goneIssues,
      actions: gone,
      summary: { ...(plan.summary || {}), issueCount: goneIssues.length, actionCount: gone.length }
    }
  };
}

/**
 * The keys to store, for the action ids the dialog reported as dismissed.
 *
 * @param {object} plan the plan the ids came from
 * @param {string[]} actionIDs
 * @returns {string[]}
 */
function declinedKeysFor(plan = {}, actionIDs = []) {
  const wanted = new Set((actionIDs || []).map(String));
  return (plan.actions || []).filter((action) => wanted.has(action.id)).map(declinedKey);
}

const declinedApi = { declinedKey, filterDeclinedFromPlan, partitionDeclinedFromPlan, declinedKeysFor };

if (typeof module !== 'undefined' && module.exports) module.exports = declinedApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, declinedApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
