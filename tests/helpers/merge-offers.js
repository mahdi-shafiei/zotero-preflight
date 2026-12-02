// A merge offer is told by its change (core/duplicates.js isMergeOffer); a preview row, which
// carries its label and not its changes, by the merge offer's one label.

const assert = require('node:assert/strict');
const { isMergeOffer, MERGE_OFFER_LABEL } = require('../../plugin/core/duplicates');

const isMergeView = (view) => view.label === MERGE_OFFER_LABEL;

/**
 * No record is in two merge offers, and no report claims one is. Two offers over one record cannot
 * both apply ("duplicate is already deleted"); the scan joins offers that share a record, so they
 * are disjoint by construction, as Zotero's own duplicate sets are (xpcom/duplicates.js, one
 * DisjointSetForest), and no report has another offer to point at.
 *
 * @param {{actions: object[], issues: object[]}} plan a scan's or a command's repair plan
 * @returns {number} how many records the offers hold, so a caller can show the check saw some
 */
function assertOffersDisjoint(plan) {
  const held = new Map();
  for (const action of plan.actions.filter(isMergeOffer)) {
    for (const { key } of action.itemRefs) {
      assert.equal(held.has(key), false, `${key} is in ${held.get(key)} and ${action.id}`);
      held.set(key, action.id);
    }
  }
  for (const issue of plan.issues) {
    assert.doesNotMatch(issue.detail || '', /another offer/, `${issue.id} claims another offer: ${issue.detail}`);
  }
  return held.size;
}

module.exports = { isMergeOffer, isMergeView, assertOffersDisjoint };
