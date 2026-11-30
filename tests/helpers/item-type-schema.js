// A schema in the shape typeChangeFieldPlan reads. tests/item-type-change.test.js holds one
// quoted field-for-field from Zotero's schema v44; this one is the smaller set the duplicate classes
// need, with conferencePaper added because `conferencePaper + preprint` is the largest pair in the
// data. Each entry is [field, base field it maps to, if any].
const FIELDS = {
  preprint: [['title'], ['abstractNote'], ['genre', 'type'], ['repository', 'publisher'],
    ['archiveID', 'number'], ['date'], ['DOI'], ['url'], ['extra']],
  journalArticle: [['title'], ['abstractNote'], ['publicationTitle'], ['volume'], ['issue'],
    ['pages'], ['date'], ['DOI'], ['url'], ['extra']],
  conferencePaper: [['title'], ['abstractNote'], ['proceedingsTitle', 'publicationTitle'],
    ['conferenceName'], ['pages'], ['date'], ['DOI'], ['url'], ['extra']]
};

/**
 * The three functions bootstrap's itemTypeSchema() adapter names for Zotero's own, over FIELDS.
 */
const ITEM_TYPE_SCHEMA = {
  itemTypeFields: (type) => (FIELDS[type] || []).map(([f]) => f),
  baseIDFromTypeAndField: (type, fieldName) => {
    const entry = (FIELDS[type] || []).find(([f]) => f === fieldName);
    return entry && entry[1] ? entry[1] : null;
  },
  fieldIDFromTypeAndBase: (type, base) => {
    const list = FIELDS[type] || [];
    const literal = list.find(([f]) => f === base);
    if (literal) return literal[0];
    const mapped = list.find(([, b]) => b === base);
    return mapped ? mapped[0] : null;
  }
};

module.exports = { ITEM_TYPE_SCHEMA };
