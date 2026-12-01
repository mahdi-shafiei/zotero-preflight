// A merge offer is offered under one of two labels: safe or for review (core/duplicates.js
// MERGE_OFFER_LABELS). Tests find it by what it is, never by one label.

const { isMergeOffer, MERGE_OFFER_LABELS } = require('../../plugin/core/duplicates');

const MERGE_LABELS = new Set(Object.values(MERGE_OFFER_LABELS));

// A preview row carries its label, not its changes.
const isMergeView = (view) => MERGE_LABELS.has(view.label);

module.exports = { isMergeOffer, isMergeView };
