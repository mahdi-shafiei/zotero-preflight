((root) => {
const core = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? {
    ...require('../core/common'),
    ...require('../core/metadata'),
    ...require('../core/openalex'),
    ...require('../core/duplicates'),
    ...require('../core/item-types')
  }
  : root.PaperReconcilerCore;
const health = typeof require === 'function'
  && typeof module !== 'undefined'
  && module.exports
  ? require('../core/health')
  : root.PaperReconcilerCore;
const {
  buildMetadataUpdatePlan,
  fetchOpenAlexMetadataForItem,
  normalizeComparableTitle,
  normalizeComparisonText,
  METADATA_UPDATE_FIELDS
} = core;
const { createRepairPlan, planRecordsFromItems, validateRepairPlan, getField } = health;
const { sameValue, extractYear, itemRef, itemRefKey, saveInsideTransaction } = core;
const { isTypeChangeSchema, typeChangeFieldPlan, discardedFieldValues } = core;


function creatorName(creator = {}) {
  if (creator.creatorType && creator.creatorType !== 'author') return '';
  if (creator.name) return creator.name;
  return [creator.firstName, creator.lastName].filter(Boolean).join(' ').trim();
}

/**
 * A live item as the metadata an OpenAlex lookup is made from.
 *
 * Creators are flattened to names here because that is all the match needs; the records that
 * would be WRITTEN come back from OpenAlex, never from this.
 *
 * @param {object} item a live Zotero item
 * @returns {object} title, DOI, date, year, creators
 */
function zoteroItemToMetadata(item) {
  const date = getField(item, 'date');
  const creators = typeof item?.getCreators === 'function'
    ? item.getCreators().map(creatorName).filter(Boolean)
    : [];
  return {
    title: getField(item, 'title'),
    DOI: getField(item, 'DOI'),
    date,
    year: extractYear(date),
    url: getField(item, 'url'),
    abstractNote: getField(item, 'abstractNote'),
    publicationTitle: getField(item, 'publicationTitle'),
    volume: getField(item, 'volume'),
    issue: getField(item, 'issue'),
    pages: getField(item, 'pages'),
    publisher: getField(item, 'publisher'),
    language: getField(item, 'language'),
    creators
  };
}

/**
 * Is this item one the updater can look up at all?
 *
 * A regular top-level item that is not in the trash and carries either a DOI or a title -- with
 * neither there is nothing to query OpenAlex with, and a finding saying "no match" would imply a
 * request that was never made.
 *
 * @param {object} item
 * @returns {boolean}
 */
function isMetadataUpdateCandidate(item) {
  if (!item || item.deleted) return false;
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) return false;
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) return false;
  const metadata = zoteroItemToMetadata(item);
  return Boolean(`${metadata.DOI || metadata.title || ''}`.trim());
}

function resultKey(item, index) {
  return item?.key || item?.id || `item-${index + 1}`;
}


function resolveWritableField(item, field, runtime = {}) {
  if (typeof runtime.resolveField !== 'function') return field;
  return runtime.resolveField(item, field);
}

/**
 * Write an accepted update onto one item, inside the caller's transaction.
 *
 * Each field is resolved through the host before writing, because a base field name is not always
 * the name the item's own type uses, and a setField Zotero refuses throws mid-transaction. A
 * field the type cannot hold is skipped rather than attempted.
 *
 * @param {object} item a live Zotero item
 * @param {object} plan from the preview
 * @param {object} [runtime] resolveField and friends
 * @returns {Promise<string[]>} the fields actually written
 */
async function applyOpenAlexUpdatePlan(item, plan, runtime = {}) {
  const appliedFields = [];
  for (const field of METADATA_UPDATE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(plan.fields || {}, field)) continue;
    const zoteroField = resolveWritableField(item, field, runtime);
    if (!zoteroField) continue;
    item.setField(zoteroField, plan.fields[field]);
    appliedFields.push(field);
  }

  let appliedCreators = 0;
  if (plan.creators?.length && typeof item.setCreators === 'function') {
    item.setCreators(plan.creators);
    appliedCreators = plan.creators.length;
  }

  await saveInsideTransaction(item);
  return { fields: appliedFields, creators: appliedCreators };
}

function skippedResult(item, index, reason) {
  return { key: resultKey(item, index), status: 'skipped', reason };
}



// "arXiv" in a venue field is not a venue, it is the absence of one, written there by whatever
// imported the preprint. Matched on the leading token so "arXiv e-prints" and "arxiv.org" are
// caught while a journal whose name merely mentions arXiv later is not.
const PLACEHOLDER_VENUE_RX = /^arxiv\b/i;

/**
 * Whether OpenAlex's value for a field may replace what the library already holds.
 *
 * One rule for every field -- fill when blank, or replace everything under showReplacements --
 * could not reach the two cases that matter: a title an importer truncated, and a venue still
 * reading "arXiv" after the article was published. Neither field is blank, so neither was ever
 * offered. Turning showReplacements on reached both and also accepted a SHORTER title and FEWER
 * authors, which is how a curated record gets worse.
 *
 * So the rules are per field, each named for the failure it prevents (after the cited
 * pipeline's emit.py). A field with no rule of its own keeps fill-when-missing, which is the
 * conservative default it already had.
 *
 * @param {string} field
 * @param {unknown} currentValue what the library holds
 * @param {unknown} incomingValue what OpenAlex says
 * @returns {boolean} whether to offer the replacement; filling a blank is decided by the caller
 */
function replacesExistingValue(field, currentValue, incomingValue) {
  const held = `${currentValue ?? ''}`.trim();
  const incoming = `${incomingValue ?? ''}`.trim();
  if (field === 'title') {
    // Corroborated and not shorter. Containment is the corroboration: OpenAlex restoring a
    // subtitle the importer dropped reads as the stored title plus more. A longer title that does
    // not contain the stored one is a different work, and a shorter one is the truncation
    // arriving from the other side.
    const heldKey = normalizeComparableTitle(held);
    const incomingKey = normalizeComparableTitle(incoming);
    return Boolean(heldKey) && incomingKey.includes(heldKey) && incoming.length >= held.length;
  }
  if (field === 'publicationTitle') return PLACEHOLDER_VENUE_RX.test(held);
  // year (carried by date), volume, issue, pages, abstract and everything else: missing only.
  return false;
}

/**
 * Whether OpenAlex's author list may replace the item's.
 *
 * "Longer" rather than "the item has none", which it subsumes: the case this is for is a record
 * imported as "He et al." against a list of four. Equal length is not an improvement, and shorter
 * is the truncation arriving from the other side.
 *
 * @param {unknown[]} currentCreators
 * @param {unknown[]} incomingCreators
 * @returns {boolean}
 */
function acceptsIncomingCreators(currentCreators = [], incomingCreators = []) {
  const incoming = Array.isArray(incomingCreators) ? incomingCreators : [];
  const held = Array.isArray(currentCreators) ? currentCreators : [];
  return incoming.length > held.length;
}

// The one conversion this plugin offers. The PAIR is a product decision; everything the
// conversion costs is computed from the live schema and never written down here.
const PREPRINT_TYPE = 'preprint';
const PUBLISHED_TYPE = 'journalArticle';

/**
 * The type change to offer when OpenAlex has published metadata a preprint cannot hold.
 *
 * This is the defect it exists for, measured against Zotero 10.0.1: a Zotero `preprint` has no
 * publicationTitle, volume, issue, pages or journalAbbreviation field at all, and `setField`
 * THROWS `'publicationTitle' is not a valid field for type 'preprint'` (xpcom/data/item.js:811).
 * So for a preprint that has since appeared in a journal, this planner already proposed writes
 * that fail the action inside its own transaction. Converting the type is what makes them
 * writable, and it has to ride in the SAME action, FIRST -- which is why validateRepairPlan
 * enforces that order rather than leaving it to a comment.
 *
 * Returns null unless converting would actually unlock a field being written: a type change is a
 * destructive edit, so it is offered for a reason that is computed, never assumed.
 *
 * @param {object} item the Zotero item
 * @param {object} ref its itemRef
 * @param {object} fields the field writes already planned, keyed by Zotero field name
 * @param {object} schema the item-type schema, or undefined
 * @returns {object|null} a setItemType change
 */
function typeConversionChange(item, ref, fields = {}, schema) {
  if (`${item?.itemType || ''}` !== PREPRINT_TYPE) return null;
  if (!isTypeChangeSchema(schema)) return null;
  const fieldPlan = typeChangeFieldPlan(PREPRINT_TYPE, PUBLISHED_TYPE, schema);
  if (!fieldPlan) return null;
  const held = new Set(schema.itemTypeFields(PREPRINT_TYPE) || []);
  const target = new Set(schema.itemTypeFields(PUBLISHED_TYPE) || []);
  const unlocking = Object.keys(fields).filter((field) => !held.has(field) && target.has(field));
  if (!unlocking.length) return null;
  return {
    kind: 'setItemType',
    itemRef: ref,
    fromType: PREPRINT_TYPE,
    toType: PUBLISHED_TYPE,
    dropped: fieldPlan.dropped,
    remapped: fieldPlan.remapped,
    // Zotero's setType performs the clear and the base-field move itself, so these describe what
    // it will do rather than planning it -- two implementations of one rule is the alternative.
    discarding: discardedFieldValues(fieldPlan.dropped, (field) => getField(item, field)),
    unlocking
  };
}

/**
 * What the preview will say this update changes, field by field.
 *
 * One rule for every field was the defect. A field the item already holds
 * is only offered when replacing it is defensible for THAT field, or when the user has asked to
 * see replacements -- so the preview does not quietly propose overwriting a curated value.
 *
 * @param {object} [current] the item's own fields
 * @param {object} [incoming] the registry's
 * @param {object} [options] showReplacements
 * @returns {{fields: object, risk: string}} risk rises when a held value would be replaced
 */
function buildPreviewFieldChanges(current = {}, incoming = {}, { showReplacements = false } = {}) {
  const fields = {};
  let risk = 'safe';
  for (const field of METADATA_UPDATE_FIELDS) {
    const offer = previewFieldOffer(field, current[field], incoming[field], showReplacements);
    if (!offer) continue;
    if (offer.held) risk = 'review';
    fields[field] = offer.value;
  }
  return { fields, risk };
}

// The value the preview offers for one field, and what the item holds there, or null when the
// field is not offered: nothing incoming, nothing different, or a held value it may not replace.
function previewFieldOffer(field, currentValue, value, showReplacements) {
  if (value === undefined || value === null || `${value}`.trim() === '') return null;
  if (sameValue(currentValue, value)) return null;
  const held = `${currentValue ?? ''}`.trim();
  if (held && !showReplacements && !replacesExistingValue(field, held, value)) return null;
  return { held, value: `${value}`.trim() };
}

// The item's creator ENTRIES, not the author names creatorName can extract from them. setCreators
// overwrites the whole list, so what matters for both the "longer" comparison and the risk flag is
// how many entries would be lost. An item whose creators are all editors yields no author names at
// all, and counting names would have read it as having none -- making an overwrite of those
// editors look like filling a blank, at risk safe.
function currentCreators(item) {
  return typeof item?.getCreators === 'function' ? item.getCreators() : [];
}

function hasCurrentCreators(item) {
  return currentCreators(item).length > 0;
}

function reportOnlyAction(id, category, severity, item, title, detail, reason) {
  const ref = item ? itemRef(item) : { key: id, libraryID: null };
  return {
    issue: {
      id: `issue-${id}`,
      category,
      severity,
      itemRefs: item ? [ref] : [],
      title,
      detail,
      evidence: { reason },
      actionIDs: [id]
    },
    action: {
      id,
      category,
      risk: 'safe',
      label: title,
      itemRefs: item ? [ref] : [],
      changes: [{ kind: 'reportOnly', itemRef: ref, reason }]
    }
  };
}

/**
 * The repair plan for updating a selection's metadata from OpenAlex.
 *
 * The lookup loop is SEQUENTIAL and must stay so: USPTO documents a burst limit of one request
 * per key, and a patent is asked about there rather than at OpenAlex when a key is set. Without
 * a key a patent takes the OpenAlex path, finds nothing and reports "No match" -- no request to
 * USPTO, and no finding implying one failed.
 *
 * @param {object[]} [items] the selected live items
 * @param {object} [runtime] fetchers, showReplacements, overwrite
 * @returns {Promise<object>} a repair plan
 */
async function createOpenAlexUpdateRepairPlan(items = [], runtime = {}) {
  const lookup = openAlexLookup(runtime);
  const { isCancelled, reportProgress } = lookup;
  const sink = { issues: [], actions: [] };

  // The loop below must stay SEQUENTIAL -- one lookup in flight, never a batch. USPTO documents a
  // burst limit of 1 per API key ("you should not run any requests in parallel at all for the same
  // API key") and names submitting more than one request at a time as the cause of a 429. This
  // plugin has runBoundedTasks with a `concurrency` preference, and routing patents through it with
  // concurrency > 1 would make a 429 the documented outcome rather than bad luck. Measured
  // 2026-11-09: 45 sequential requests at three pacings produced zero 429s, so the sequential
  // pattern needs no throttle on top -- it needs to stay sequential. Two tests in tests/uspto.test.js
  // fail if a second lookup ever starts before the first resolves.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (isCancelled()) {
      reportProgress({ item, index, status: 'cancelled', message: 'Cancelled' });
      break;
    }
    await planOneOpenAlexUpdate(item, index, lookup, sink);
  }

  const { issues, actions } = sink;
  const plan = createRepairPlan({
    id: `openalex-${Date.now()}`,
    scope: openAlexPlanScope(runtime, items),
    issues,
    actions,
    records: planRecordsFromItems(items, { issues, actions })
  });
  validateRepairPlan(plan);
  return plan;
}

// The fetchers and callbacks the update reads off its runtime, read once, as they always were.
function openAlexLookup(runtime) {
  // A patent is not an OpenAlex record. Where the runtime supplies a patent lookup -- it only does
  // when a USPTO key is set -- a patent item is asked about there instead. Without one this is
  // undefined and a patent takes the OpenAlex path exactly as before, which finds nothing and
  // reports "No match": no request to USPTO, and no finding implying one failed.
  return {
    runtime,
    fetcher: runtime.fetchOpenAlexMetadataForItem || fetchOpenAlexMetadataForItem,
    patentFetcher: runtime.fetchPatentMetadataForItem,
    showReplacements: runtime.showReplacements === true,
    reportProgress: typeof runtime.reportProgress === 'function' ? runtime.reportProgress : () => {},
    isCancelled: typeof runtime.isCancelled === 'function' ? runtime.isCancelled : () => false
  };
}

function openAlexPlanScope(runtime, items) {
  return {
    kind: runtime.scope?.kind || 'selection',
    libraryID: runtime.scope?.libraryID ?? items.find((item) => item?.libraryID !== undefined)?.libraryID ?? null,
    itemCount: items.length
  };
}

// A finding with nothing to apply, as reportOnlyAction builds it: issue first, then action.
function pushReport(sink, report) {
  sink.issues.push(report.issue);
  sink.actions.push(report.action);
}

async function planOneOpenAlexUpdate(item, index, lookup, sink) {
  const { reportProgress } = lookup;
  const ref = itemRef(item || {});
  const refKey = item?.key ? itemRefKey(ref) : `item-${index + 1}`;
  if (!isMetadataUpdateCandidate(item)) {
    reportProgress({ item, index, status: 'unsupported', message: 'Unsupported item' });
    pushReport(sink, reportOnlyAction(`openalex-unsupported-${refKey}`, 'metadata', 'info', item, 'Unsupported item', 'The selected item cannot be updated from OpenAlex.', 'unsupported item'));
    return;
  }
  try {
    await planCandidateUpdate(item, index, { ref, refKey }, lookup, sink);
  } catch (error) {
    reportProgress({ item, index, status: 'failed', message: error?.message || String(error) });
    pushReport(sink, reportOnlyAction(`openalex-failed-${refKey}`, 'metadata', 'warning', item, 'OpenAlex lookup failed', 'OpenAlex metadata lookup failed for this item.', error?.message || String(error)));
  }
}

async function planCandidateUpdate(item, index, { ref, refKey }, lookup, sink) {
  const { fetcher, patentFetcher, reportProgress, showReplacements } = lookup;
  const current = zoteroItemToMetadata(item);
  const isPatent = `${item.itemType || ''}` === 'patent' && typeof patentFetcher === 'function';
  reportProgress({ item, index, status: 'checking', message: isPatent ? 'Looking up USPTO metadata' : 'Looking up OpenAlex metadata' });
  const incoming = isPatent ? await patentFetcher(item) : await fetcher(current);
  if (!incoming) {
    reportProgress({ item, index, status: 'unchanged', message: 'No OpenAlex match' });
    return;
  }
  const evidence = identityEvidence(current, incoming);
  if (evidence === 'contradicted') {
    reportTitleConflict({ item, index, refKey, current, incoming }, lookup, sink);
    return;
  }

  const { fields, risk: fieldRisk } = buildPreviewFieldChanges(current, incoming, { showReplacements });
    // First in the action, by contract: the field writes below are resolved against the item's
    // type at apply time, and a preprint refuses the venue fields outright.
  const conversion = typeConversionChange(item, ref, fields, lookup.runtime.itemTypeSchema);
  const incomingCreators = Array.isArray(incoming.creators) ? incoming.creators : [];
  const changes = openAlexChanges({ item, ref, fields, fieldRisk, conversion, incomingCreators, showReplacements });
  if (!changes.length) {
    reportProgress({ item, index, status: 'unchanged', message: 'No metadata changes' });
    return;
  }
  const actionID = `openalex-update-${refKey}`;
    // A type change clears fields, so an action carrying one is never applied as safe.
  const risk = openAlexActionRisk(item, conversion, fieldRisk, incomingCreators, evidence);
  reportProgress({
    item,
    index,
    status: 'updates',
    message: `${changes.length} metadata ${changes.length === 1 ? 'change' : 'changes'} available`
  });
  sink.actions.push({
    id: actionID,
    category: 'metadata',
    risk,
    label: `Update metadata from OpenAlex for ${item.key}`,
    itemRefs: [ref],
    changes
  });
  sink.issues.push(openAlexUpdateIssue(actionID, ref, conversion, incoming, fields));
}

// `evidence` is identityEvidence's verdict. Anything short of a corroborated identity -- a match on
// title evidence, or a title too generic to confirm the DOI -- is offered unticked.
function openAlexActionRisk(item, conversion, fieldRisk, incomingCreators, evidence = 'consistent') {
  if (evidence !== 'consistent') return 'review';
  return conversion || fieldRisk === 'review' || (hasCurrentCreators(item) && incomingCreators.length) ? 'review' : 'safe';
}

/**
 * Is the work this lookup returned the record's own paper, as far as the titles can tell?
 *
 * Every field an update offers is another work's value, so the update is a repair only if that
 * work IS the record's paper. The title route asked: an equal title, a compatible year and a shared
 * author. The DOI route never did -- it trusted the record's DOI -- and the 2026-11-29 audit of
 * 1,870 records a pipeline had resolved by title found 75 holding another paper's DOI. A record
 * that kept its own title shows the error plainly, so the titles are compared here:
 *
 *   'consistent'   -- the same content words, or one title the other cut short (truncation keeps
 *                     the start), or nothing to compare;
 *   'contradicted' -- the record's title identifies a work and the registry's either is too short
 *                     to be that title or shares fewer than half of the shorter title's content
 *                     words: the DOI and the title name different works;
 *   'undecided'    -- everything between: a retitled or reworded version, a typo, a title too
 *                     generic to tell, or an author-year label such as "Camerer 2017".
 *
 * Measured by replaying the DOI route over the audit's 1,870 records, each answered with the
 * registry record of its DOI: of 1,115 whose DOI their own link confirmed, 9 are reported -- and 7
 * of those 9 hold a DOI that is not the paper their title names, because the list they came from
 * linked another paper's DOI. Of the 75 holding another paper's DOI, 20 are reported, and 3 are
 * still offered pre-ticked where 8 were before; those had had their title rewritten to the wrong
 * paper's too, which no title comparison can see (core/link-identity.js reads their links instead).
 * The figures are in-sample: the rule's shape was chosen on these records, though its thresholds
 * (half the words, the repository's three-word floor, truncation keeping the start) were not fitted
 * to them. A containment test was tried first and rejected on the same records: it reported 45 of
 * the link-confirmed ones,
 * every typo and rewording among them, and it could not tell a title cut short from a different
 * paper's title that happens to end with it ("Generative adversarial neural operators" inside
 * "Development of Synthetic Ground-Motion Records through Generative Adversarial Neural Operators").
 *
 * A title-route match is 'undecided' by construction: its identity rests on the title itself, so
 * the title cannot also be the corroboration.
 *
 * @param {object} [current] the record's own metadata (zoteroItemToMetadata)
 * @param {object} [incoming] what the lookup returned
 * @returns {'consistent'|'undecided'|'contradicted'}
 */
function identityEvidence(current = {}, incoming = {}) {
  if (incoming.matchSource === 'title') return 'undecided';
  if (incoming.matchSource !== 'doi') return 'consistent';
  return doiTitleEvidence(`${current.title || ''}`, incoming.title);
}

// The DOI route's verdict from the two titles alone, as identityEvidence documents it.
function doiTitleEvidence(heldTitle, registryTitle) {
  const registryWords = contentWords(registryTitle);
  const heldVariants = titleVariants(heldTitle).map(contentWords).filter((words) => words.length);
  if (!registryWords.length || !heldVariants.length) return 'consistent';
  if (heldVariants.some((words) => titlesCorroborate(words, registryWords))) return 'consistent';
  if (AUTHOR_YEAR_LABEL_RX.test(heldTitle) || heldVariants[0].length < MIN_IDENTIFYING_WORDS) return 'undecided';
  return titlesContradict(heldVariants, registryWords) ? 'contradicted' : 'undecided';
}

// Words that carry no identity, and a trailing plural "s": "networks" and "network" are one word
// here, and so are "for" and nothing.
const TITLE_STOP_WORDS = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'in', 'on', 'to', 'with', 'by', 'from',
  'via', 'using', 'at', 'as', 'is', 'are', 'we', 'our', 'its', 'into']);
// The repository's title floor (core/common.js MIN_DISCRIMINATING_TITLE_WORDS), counted here on
// content words, since the stop words above carry no identity.
const MIN_IDENTIFYING_WORDS = 3;
// A list's label for a paper, not its title: "Camerer 2017", "Li et al 2018", "Strupler & Wilkinson
// 2017". It names the paper without being able to confirm or refute a DOI.
const AUTHOR_YEAR_LABEL_RX = /^\s*\p{Lu}[\p{L}'-]+(?:\s+(?:et al\.?|and|&)\s*[\p{L}'-]*)?,?\s+(?:19|20)\d\d[a-z]?\s*$/u;

function contentWords(title) {
  return normalizeComparisonText(title || '').split(' ')
    .filter((word) => word && !TITLE_STOP_WORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
}

// The stored title and, for a list's "Tool: paper title" entry, the part after the prefix -- the
// prefix is the list's label, not the paper's.
function titleVariants(title = '') {
  const raw = `${title || ''}`.replace(/^\s*-\s*/, '');
  const colon = raw.indexOf(': ');
  return colon > 0 ? [raw, raw.slice(colon + 2)] : [raw];
}

// The same content words, or one title the other cut short: truncation keeps a title's start, so
// the shorter must be the start of the longer and long enough to identify a work on its own.
function titlesCorroborate(left, right) {
  const leftSet = new Set(left);
  if (leftSet.size === new Set(right).size && right.every((word) => leftSet.has(word))) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return shorter.length >= MIN_IDENTIFYING_WORDS && shorter.every((word, index) => longer[index] === word);
}

// The registry's title is too short to be a title that identifies a work, or no variant of the
// record's shares half of the shorter title's content words with it.
function titlesContradict(heldVariants, registryWords) {
  if (new Set(registryWords).size < MIN_IDENTIFYING_WORDS) return true;
  return heldVariants.every((words) => sharedShare(words, registryWords) < 0.5);
}

function sharedShare(left, right) {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (Math.min(leftSet.size, rightSet.size) < MIN_IDENTIFYING_WORDS) return 0;
  let shared = 0;
  for (const word of leftSet) if (rightSet.has(word)) shared += 1;
  return shared / Math.min(leftSet.size, rightSet.size);
}

// The DOI resolves to a work with a different title: report it, and offer nothing from that work.
// The finding does not say which side is wrong -- the record's own url can be the stale one.
function reportTitleConflict({ item, index, refKey, current, incoming }, lookup, sink) {
  lookup.reportProgress({ item, index, status: 'unchanged', message: 'The DOI names a work with a different title' });
  const reason = `the DOI resolves to "${incoming.title}"`;
  const report = reportOnlyAction(
    `openalex-title-conflict-${refKey}`, 'metadata', 'warning', item, 'DOI record has a different title',
    'OpenAlex files this item\'s DOI under a work with a different title, so nothing is offered from it. '
      + 'The DOI or the title belongs to another work: check the item against its source.',
    reason
  );
  report.issue.evidence = { reason, DOI: incoming.DOI || current.DOI || '', itemTitle: current.title || '', doiTitle: incoming.title };
  pushReport(sink, report);
}

function openAlexChanges({ item, ref, fields, fieldRisk, conversion, incomingCreators, showReplacements }) {
  const changes = [];
  if (conversion) changes.push(conversion);
  if (Object.keys(fields).length) {
    changes.push({ kind: 'setFields', itemRef: ref, fields, overwrite: fieldRisk === 'review' });
  }
  // "Longer" rather than "the item has none"; showReplacements still widens it to anything.
  if (incomingCreators.length && (acceptsIncomingCreators(currentCreators(item), incomingCreators) || showReplacements)) {
    changes.push({ kind: 'setCreators', itemRef: ref, creators: incomingCreators, overwrite: true });
  }
  return changes;
}

function openAlexUpdateIssue(actionID, ref, conversion, incoming, fields) {
  return {
    id: `issue-${actionID}`,
    category: 'metadata',
    severity: 'warning',
    itemRefs: [ref],
    title: conversion ? 'Preprint has been published' : 'OpenAlex metadata update available',
    detail: conversion
      ? `OpenAlex has journal metadata this preprint has no fields for. Becoming a ${conversion.toType} makes them writable and clears the fields that type does not define.`
      : `OpenAlex ${incoming.matchSource || 'metadata'} match can improve this item.`,
    evidence: openAlexUpdateEvidence(conversion, incoming, fields),
    actionIDs: [actionID]
  };
}

function openAlexUpdateEvidence(conversion, incoming, fields) {
  if (!conversion) return { matchSource: incoming.matchSource || 'openalex', fields: Object.keys(fields) };
  return {
    matchSource: incoming.matchSource || 'openalex',
    fields: Object.keys(fields),
    unlocking: conversion.unlocking,
    dropped: conversion.dropped,
    discarding: conversion.discarding.map((entry) => entry.field)
  };
}

/**
 * The older, direct update path: look up and write, item by item.
 *
 * Kept because it is what the standalone command used before the repair-plan consolidation, and
 * it still runs each write in the caller's transaction. New work goes through
 * `createOpenAlexUpdateRepairPlan` so the user sees a preview first.
 *
 * @param {object[]} [items]
 * @param {object} [runtime] fetcher, runTx, overwrite
 * @returns {Promise<object[]>} one result per item
 */
async function updateItemsFromOpenAlex(items = [], runtime = {}) {
  const update = {
    runtime,
    runTx: typeof runtime.runTx === 'function' ? runtime.runTx : async (fn) => fn(),
    fetcher: runtime.fetchOpenAlexMetadataForItem || fetchOpenAlexMetadataForItem,
    overwrite: runtime.overwrite !== false
  };
  const results = [];
  for (let index = 0; index < items.length; index += 1) {
    results.push(await updateOneItemFromOpenAlex(items[index], index, update));
  }

  return {
    updated: results.filter((result) => result.status === 'updated').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
    failed: results.filter((result) => result.status === 'failed').length,
    results
  };
}

async function updateOneItemFromOpenAlex(item, index, { runtime, runTx, fetcher, overwrite }) {
  if (!isMetadataUpdateCandidate(item)) return skippedResult(item, index, 'unsupported item');
  try {
    const current = zoteroItemToMetadata(item);
    const incoming = await fetcher(current);
    if (!incoming) return skippedResult(item, index, 'no OpenAlex match');

    const plan = buildMetadataUpdatePlan(current, incoming, { overwrite });
    if (!plan.changed) return skippedResult(item, index, 'no metadata changes');

    let applied = { fields: [], creators: 0 };
    await runTx(async () => {
      applied = await applyOpenAlexUpdatePlan(item, plan, runtime);
    });
    return {
      key: resultKey(item, index),
      status: 'updated',
      matchSource: incoming.matchSource || 'openalex',
      fields: applied.fields,
      creators: applied.creators
    };
  } catch (error) {
    return {
      key: resultKey(item, index),
      status: 'failed',
      error: error?.message || String(error)
    };
  }
}

const api = {
  buildPreviewFieldChanges,
  acceptsIncomingCreators,
  zoteroItemToMetadata,
  isMetadataUpdateCandidate,
  typeConversionChange,
  applyOpenAlexUpdatePlan,
  createOpenAlexUpdateRepairPlan,
  updateItemsFromOpenAlex
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
