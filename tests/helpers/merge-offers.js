// A merge offer is told by its change (core/duplicates.js isMergeOffer); a preview row, which
// carries its label and not its changes, by the merge offer's one label.

const { isMergeOffer, MERGE_OFFER_LABEL } = require('../../plugin/core/duplicates');

const isMergeView = (view) => view.label === MERGE_OFFER_LABEL;

module.exports = { isMergeOffer, isMergeView };
