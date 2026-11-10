((root) => {

// What an item type change costs, decided by the rule Zotero itself applies.
//
// `Zotero.Item.prototype.setType` (chrome/content/zotero/xpcom/data/item.js:442-545, read from
// Zotero 10.0.1's omni.ja) keeps a field that is valid in the new type; otherwise it looks up the
// field's base field and then the new type's field for that base, moves the value there if one
// exists, and CLEARS the old field either way (item.js:518). Two transitions are additionally
// hand-coded -- book <-> bookSection moves title <-> bookTitle (item.js:479-497, :522-536) -- and
// are not modelled here, because the base-field rule already predicts the dropped set for them
// and this plugin converts neither.
//
// Nothing in this plugin may hard-code the consequence. A preview that names three field names
// stops being true the day Zotero ships a schema version that moves one of them, and the preview
// is the user's only consent step.

// Named for Zotero's own functions so the adapter cannot drift in shape, only in data:
//   itemTypeFields(type)                  <- Zotero.ItemFields.getItemTypeFields
//   baseIDFromTypeAndField(type, field)   <- Zotero.ItemFields.getBaseIDFromTypeAndField
//   fieldIDFromTypeAndBase(type, base)    <- Zotero.ItemFields.getFieldIDFromTypeAndBase
// all in field NAMES rather than ids, since a plan is persisted and read by humans.
const TYPE_CHANGE_SCHEMA_METHODS = Object.freeze([
  'itemTypeFields',
  'baseIDFromTypeAndField',
  'fieldIDFromTypeAndBase'
]);

/**
 * Whether a value can answer the three questions a type change needs.
 *
 * @param {object} schema
 * @returns {boolean}
 */
function isTypeChangeSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  return TYPE_CHANGE_SCHEMA_METHODS.every((method) => typeof schema[method] === 'function');
}

/**
 * The fields a type change would clear, and the ones whose values move.
 *
 * Returns null rather than an empty plan when either type is unknown to the schema: "this change
 * costs nothing" and "nobody could work out what it costs" must not look the same to a caller
 * that is about to show a preview.
 *
 * @param {string} fromType the item's current type name
 * @param {string} toType the type it would become
 * @param {object} schema the three functions above
 * @returns {{dropped: string[], remapped: Array<{from: string, to: string}>}|null}
 */
function typeChangeFieldPlan(fromType, toType, schema) {
  if (!isTypeChangeSchema(schema)) return null;
  const fromFields = schema.itemTypeFields(fromType) || [];
  const toFields = schema.itemTypeFields(toType) || [];
  if (!fromFields.length || !toFields.length) return null;

  const validInTarget = new Set(toFields);
  const dropped = [];
  const remapped = [];
  for (const field of fromFields) {
    if (validInTarget.has(field)) continue;
    const base = schema.baseIDFromTypeAndField(fromType, field);
    const target = base ? schema.fieldIDFromTypeAndBase(toType, base) : null;
    if (target) remapped.push({ from: field, to: target });
    else dropped.push(field);
  }
  return { dropped, remapped };
}

/**
 * The subset of the dropped fields this item actually holds, with the values that would be lost.
 *
 * The schema says what a type change clears; this says what it clears *here*. A preview listing
 * fields the item has left empty warns about a loss that is not going to happen, and a user who
 * learns to dismiss that warning dismisses the real one with it.
 *
 * @param {string[]} dropped field names from typeChangeFieldPlan
 * @param {function(string): string} readField reads the item's value for a field name
 * @returns {Array<{field: string, value: string}>}
 */
function discardedFieldValues(dropped = [], readField) {
  if (typeof readField !== 'function') return [];
  const discarding = [];
  for (const field of dropped) {
    const value = `${readField(field) ?? ''}`.trim();
    if (value) discarding.push({ field, value });
  }
  return discarding;
}

const itemTypesApi = {
  TYPE_CHANGE_SCHEMA_METHODS,
  isTypeChangeSchema,
  typeChangeFieldPlan,
  discardedFieldValues
};

if (typeof module !== 'undefined' && module.exports) module.exports = itemTypesApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, itemTypesApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
