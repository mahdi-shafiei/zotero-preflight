((root) => {
const duplicatesCore = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('./duplicates')
  : root.PaperReconcilerCore;

const {
  groupDuplicates,
  buildMergePlan,
  itemRef,
  itemRefKey
} = duplicatesCore;

const ALLOWED_ACTION_KINDS = Object.freeze([
  'setFields',
  'setCreators',
  'mergeDuplicateItems',
  'trashItems',
  'reparentChildren',
  'mergeAttachmentMetadata',
  'addTags',
  'removeTags',
  'appendExtraLine',
  'addToReviewCollection',
  'reportOnly'
]);
const ALLOWED_ACTION_KIND_SET = new Set(ALLOWED_ACTION_KINDS);
const DOI_RX = /(10\.\d{4,9}\/[-._;()/:A-Z0-9]+)/i;
const PDF_TEXT_FINGERPRINT_MIN_LENGTH = 100;
const DEFAULT_REVIEW_COLLECTION = 'Paper Reconciler Review';
const DEFAULT_YIELD_EVERY = 10;
const DEFAULT_MAX_DUPLICATE_BUCKET_SIZE = 500;
const DEFAULT_MAX_ISSUES = 5000;
const DEFAULT_MAX_ACTIONS = 5000;
const ABSTRACT_INDEX_MIN_LENGTH = 80;

function isBlank(value) {
  return value === undefined || value === null || `${value}`.trim() === '';
}

function cleanString(value) {
  return `${value ?? ''}`.replace(/\s+/g, ' ').trim();
}

function normalizeText(value = '') {
  return `${value}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getField(item = {}, field) {
  try {
    if (typeof item.getField === 'function') return item.getField(field) || '';
  } catch (_error) {
    return '';
  }
  return item[field] || '';
}

async function maybeYield(index, options = {}) {
  const yieldEvery = Number(options.yieldEvery || DEFAULT_YIELD_EVERY);
  if (!options.onYield || !yieldEvery || yieldEvery <= 0) return;
  if (index > 0 && index % yieldEvery === 0) await options.onYield(index);
}

function getItemRef(item = {}) {
  return { key: item.key, libraryID: item.libraryID ?? null };
}

function isAttachmentLike(item = {}) {
  return item.itemType === 'attachment'
    || item.itemTypeID === 'attachment'
    || !isBlank(item.attachmentContentType)
    || !isBlank(item.contentType);
}

function isRegularItemSnapshot(item = {}) {
  if (!item?.key || item.deleted) return false;
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) return false;
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) return false;
  return !isAttachmentLike(item);
}

function normalizeDoi(value = '') {
  const raw = `${value || ''}`
    .replace(/^https?:\/\/(dx\.)?doi.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  const match = raw.match(DOI_RX);
  return match ? match[1].replace(/[.,;)\]]+$/, '').toLowerCase() : raw.toLowerCase();
}

function validDoi(value = '') {
  return DOI_RX.test(`${value}`);
}

function normalizeTag(tag) {
  return typeof tag === 'string' ? tag : (tag?.tag || tag?.name || '');
}

function tagType(tag) {
  return typeof tag === 'string' ? undefined : tag?.type;
}

function getTags(item = {}) {
  if (typeof item.getTags === 'function') return item.getTags().map(normalizeTag).filter(Boolean);
  return (item.tags || []).map(normalizeTag).filter(Boolean);
}

function getTagEntries(item = {}) {
  if (typeof item.getTags === 'function') return item.getTags();
  return item.tags || [];
}

function getCollections(item = {}) {
  if (typeof item.getCollections === 'function') return item.getCollections() || [];
  return item.collections || [];
}

function parseCitationKey(extra = '') {
  const match = `${extra || ''}`.match(/^Citation Key:\s*(.+)$/im);
  return match ? match[1].trim() : '';
}

function getExtra(item = {}) {
  return getField(item, 'extra') || item.extra || '';
}

function extractExtraLine(extra = '', label = '') {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = `${extra || ''}`.match(new RegExp(`^${escaped}:\\s*(.+)$`, 'im'));
  return match ? match[1].trim() : '';
}

function hasPreprintMarker(item = {}) {
  const haystack = [
    getExtra(item),
    getField(item, 'url') || item.url || '',
    getField(item, 'DOI') || item.DOI || ''
  ].join(' ');
  return /\b(arxiv|biorxiv|medrxiv|chemrxiv|techrxiv|research\s+square|authorea|hal|zenodo|osf|ssrn)\b/i.test(haystack);
}

function nearTagKey(tag = '') {
  return normalizeText(tag).replace(/\b(and|the|of)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function makeCitationKey(item = {}, existing = new Set()) {
  const title = normalizeText(getField(item, 'title') || item.title || item.key || 'item');
  const year = `${getField(item, 'date') || item.date || ''}`.match(/\d{4}/)?.[0] || 'nodate';
  const base = `${(title.split(' ').slice(0, 3).join('-') || 'item')}-${year}`;
  let candidate = base;
  let suffix = 2;
  while (existing.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  existing.add(candidate);
  return candidate;
}

function makeAction(id, category, risk, label, itemRefs, changes) {
  return { id, category, risk, label, itemRefs, changes };
}

function makeIssue(id, category, severity, itemRefs, title, detail, evidence, actionIDs = []) {
  return { id, category, severity, itemRefs, title, detail, evidence, actionIDs };
}

function summarize(issues, actions, { truncated = false, totalIssues = issues.length, totalActions = actions.length } = {}) {
  const byCategory = {};
  for (const issue of issues) byCategory[issue.category] = (byCategory[issue.category] || 0) + 1;
  const summary = { issueCount: issues.length, actionCount: actions.length, byCategory };
  if (truncated) Object.assign(summary, { truncated, totalIssues, totalActions });
  return summary;
}

function createRepairPlan({ id = `scan-${Date.now()}`, scope = {}, issues = [], actions = [], validate = true, truncated = false, totalIssues, totalActions } = {}) {
  const normalizedScope = {
    kind: scope.kind || 'selection',
    libraryID: scope.libraryID ?? null,
    itemCount: scope.itemCount ?? 0
  };
  const plan = {
    id,
    scope: normalizedScope,
    summary: summarize(issues, actions, { truncated, totalIssues: totalIssues ?? issues.length, totalActions: totalActions ?? actions.length }),
    issues,
    actions
  };
  if (truncated) plan.truncated = true;
  if (validate) validateRepairPlan(plan);
  return plan;
}

function pushBounded(target, value, limit, stats, key) {
  stats[key] += 1;
  if (target.length < limit) {
    target.push(value);
    return true;
  }
  stats.truncated = true;
  return false;
}

function makeCollector(options = {}) {
  const maxIssues = Number.isFinite(Number(options.maxIssues)) ? Number(options.maxIssues) : DEFAULT_MAX_ISSUES;
  const maxActions = Number.isFinite(Number(options.maxActions)) ? Number(options.maxActions) : DEFAULT_MAX_ACTIONS;
  const stats = { totalIssues: 0, totalActions: 0, truncated: false };
  return {
    stats,
    addIssue(issues, issue) { return pushBounded(issues, issue, maxIssues, stats, 'totalIssues'); },
    addAction(actions, action) { return pushBounded(actions, action, maxActions, stats, 'totalActions'); }
  };
}

function validateRepairPlan(plan) {
  if (!plan || typeof plan !== 'object') throw new Error('repair plan is required');
  if (!plan.scope?.kind) throw new Error('repair plan requires scope.kind');
  for (const action of plan.actions || []) {
    if (!action.id) throw new Error('repair action requires id');
    for (const change of action.changes || []) {
      if (!ALLOWED_ACTION_KIND_SET.has(change.kind)) {
        throw new Error(`unsupported repair action kind: ${change.kind}`);
      }
    }
  }
  return true;
}

function normalizeScope(scope, items) {
  return {
    kind: scope?.kind || 'selection',
    libraryID: scope?.libraryID ?? items.find((item) => item.libraryID !== undefined)?.libraryID ?? null,
    itemCount: scope?.itemCount ?? items.length
  };
}

function addMetadataIssues(items, issues, actions, collector) {
  const doiGroups = new Map();
  for (const item of items.filter(isRegularItemSnapshot)) {
    const ref = getItemRef(item);
    const refKey = itemRefKey(ref);
    const rawDoi = getField(item, 'DOI') || item.DOI || '';
    const normalizedDoi = normalizeDoi(rawDoi);

    if (isBlank(rawDoi)) {
      const actionID = `metadata-missing-doi-${refKey}`;
      collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Report missing DOI', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'missing DOI' }
      ]));
      collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'Missing DOI', 'The item has no DOI.', { field: 'DOI' }, [actionID]));
    } else if (normalizedDoi !== cleanString(rawDoi).toLowerCase() && validDoi(normalizedDoi)) {
      const actionID = `metadata-normalize-doi-${refKey}`;
      collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Normalize DOI', [ref], [
        { kind: 'setFields', itemRef: ref, fields: { DOI: normalizedDoi }, overwrite: true }
      ]));
      collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'Unnormalized DOI', 'The DOI can be normalized safely.', { current: rawDoi, normalized: normalizedDoi }, [actionID]));
    } else if (!validDoi(normalizedDoi)) {
      const actionID = `metadata-invalid-doi-${refKey}`;
      collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Report invalid DOI', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: `invalid DOI: ${rawDoi}` }
      ]));
      collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'Malformed DOI', 'The DOI does not match the DOI pattern.', { DOI: rawDoi }, [actionID]));
    }

    if (!isBlank(normalizedDoi) && validDoi(normalizedDoi)) {
      if (!doiGroups.has(normalizedDoi)) doiGroups.set(normalizedDoi, []);
      doiGroups.get(normalizedDoi).push(ref);
    }

    for (const [field, title] of [['title', 'Missing title'], ['date', 'Missing date'], ['publicationTitle', 'Missing venue']]) {
      if (isBlank(getField(item, field) || item[field])) {
        const actionID = `metadata-${field}-${refKey}`;
        collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', `Report ${title.toLowerCase()}`, [ref], [
          { kind: 'reportOnly', itemRef: ref, reason: `${field} is blank` }
        ]));
        collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'info', [ref], title, `${field} is blank.`, { field }, [actionID]));
      }
    }

    const extra = getExtra(item);
    const openAlexDoi = item.openAlexDoi || item.openalexDoi || extractExtraLine(extra, 'OpenAlex DOI');
    if (!isBlank(rawDoi) && !isBlank(openAlexDoi) && normalizeDoi(rawDoi) !== normalizeDoi(openAlexDoi)) {
      const actionID = `metadata-openalex-mismatch-${refKey}`;
      collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Report OpenAlex mismatch', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: `OpenAlex DOI ${openAlexDoi} differs from item DOI ${rawDoi}` }
      ]));
      collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'warning', [ref], 'OpenAlex mismatch', 'The stored OpenAlex DOI does not match the item DOI.', { DOI: rawDoi, openAlexDoi }, [actionID]));
    }

    if (hasPreprintMarker(item) && !isBlank(rawDoi) && !isBlank(getField(item, 'publicationTitle') || item.publicationTitle)) {
      const actionID = `metadata-preprint-published-${refKey}`;
      collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Report preprint-to-published candidate', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'preprint marker appears on an item with published venue metadata' }
      ]));
      collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'info', [ref], 'Preprint-to-published candidate', 'The item has preprint evidence and published-record metadata; review whether it should be reconciled with a published version.', { extra }, [actionID]));
    }
  }

  for (const [doi, refs] of doiGroups) {
    if (refs.length < 2) continue;
    const actionID = `metadata-duplicate-doi-${doi}`;
    collector.addAction(actions, makeAction(actionID, 'metadata', 'safe', 'Report duplicate DOI', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: `duplicate DOI ${doi}` }
    ]));
    collector.addIssue(issues, makeIssue(`issue-${actionID}`, 'metadata', 'warning', refs, 'Duplicate DOI', 'Multiple records share the same DOI.', { DOI: doi }, [actionID]));
  }
}

function comparableFromItem(item) {
  return {
    key: item.key,
    libraryID: item.libraryID ?? null,
    title: getField(item, 'title') || item.title || '',
    DOI: normalizeDoi(getField(item, 'DOI') || item.DOI || ''),
    year: getField(item, 'year') || `${getField(item, 'date') || item.date || ''}`.match(/\d{4}/)?.[0] || '',
    arxivId: item.arxivId || '',
    abstractNote: getField(item, 'abstractNote') || item.abstractNote || item.abstract || ''
  };
}

function duplicateBucketKeys(item) {
  const comparable = comparableFromItem(item);
  const keys = [];
  if (comparable.DOI) keys.push(`doi:${comparable.DOI}`);
  if (comparable.arxivId) keys.push(`arxiv:${comparable.arxivId}`);
  if (comparable.title && comparable.year) keys.push(`title-year:${normalizeText(comparable.title)}:${comparable.year}`);
  const normalizedAbstract = normalizeText(comparable.abstractNote);
  if (normalizedAbstract.length >= ABSTRACT_INDEX_MIN_LENGTH) {
    keys.push(`abstract:${normalizedAbstract.length}:${hashText(normalizedAbstract)}`);
  }
  return [...new Set(keys)];
}

function findDuplicateCandidateGroups(items = [], { maxBucketSize = DEFAULT_MAX_DUPLICATE_BUCKET_SIZE, threshold, weights } = {}) {
  const buckets = new Map();
  for (const item of items.filter(isRegularItemSnapshot)) {
    for (const key of duplicateBucketKeys(item)) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(item);
    }
  }

  const seenGroups = new Set();
  const out = [];
  for (const bucket of buckets.values()) {
    if (bucket.length < 2 || bucket.length > maxBucketSize) continue;
    const groups = groupDuplicates(bucket.map(comparableFromItem), { threshold, weights });
    for (const group of groups) {
      const keySet = new Set(group.map((entry) => itemRefKey(getItemRef(entry))));
      const signature = [...keySet].sort().join('|');
      if (seenGroups.has(signature)) continue;
      seenGroups.add(signature);
      out.push(bucket.filter((item) => keySet.has(itemRefKey(getItemRef(item)))));
    }
  }
  return out;
}

async function addDuplicateIssues(items, issues, actions, options = {}) {
  const duplicateGroups = findDuplicateCandidateGroups(items, {
    maxBucketSize: options.maxDuplicateBucketSize,
    threshold: options.duplicateThreshold,
    weights: options.duplicateWeights
  });
  for (let i = 0; i < duplicateGroups.length; i += 1) {
    await maybeYield(i, options);
    const groupItems = duplicateGroups[i];
    const refs = groupItems.map(getItemRef);
    const plan = buildMergePlan(groupItems.map(comparableFromItem));
    const changes = [{ kind: 'mergeDuplicateItems', survivor: plan.survivor, mergeFrom: plan.mergeFrom, updates: plan.updates, plan }];
    const pdfChange = duplicatePdfChange(groupItems);
    if (pdfChange) changes.push(pdfChange);
    const actionID = `duplicates-${i + 1}`;
    actions.push(makeAction(actionID, 'duplicates', 'review', 'Merge duplicate records', refs, changes));
    issues.push(makeIssue(`issue-${actionID}`, 'duplicates', 'warning', refs, 'Duplicate records', `Duplicate group with ${refs.length} records.`, { refs: refs.map(itemRefKey) }, [actionID]));
  }
}

function attachmentRef(attachment = {}, fallbackLibraryID = null) {
  return { key: attachment.key, libraryID: attachment.libraryID ?? fallbackLibraryID };
}

function isPdf(attachment = {}) {
  return (attachment.contentType || attachment.attachmentContentType || getField(attachment, 'contentType')) === 'application/pdf';
}

function attachmentText(attachment = {}) {
  return attachment.text || attachment.attachmentText || '';
}

function attachmentFingerprint(attachment = {}) {
  if (!isPdf(attachment)) return '';
  const normalized = normalizeText(attachmentText(attachment));
  if (normalized.length >= PDF_TEXT_FINGERPRINT_MIN_LENGTH) return `text:${normalized.length}:${hashText(normalized)}`;
  const rawHash = attachment.md5 || attachment.contentHash || attachment.attachmentHash || '';
  return rawHash ? `raw:${rawHash}` : '';
}

function attachmentSize(attachment = {}) {
  const parsed = Number(attachment.size ?? attachment.fileSize ?? attachment.attachmentSize ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function duplicatePdfChange(items) {
  const pdfs = [];
  for (const item of items) {
    for (const attachment of item.attachments || []) {
      if (isPdf(attachment)) pdfs.push({ parent: item, attachment });
    }
  }
  const groups = new Map();
  for (const entry of pdfs) {
    const fp = attachmentFingerprint(entry.attachment);
    if (!fp) continue;
    if (!groups.has(fp)) groups.set(fp, []);
    groups.get(fp).push(entry);
  }
  const duplicateGroup = [...groups.values()].find((group) => group.length > 1);
  if (!duplicateGroup) return null;
  const keep = [...duplicateGroup].sort((a, b) => attachmentSize(b.attachment) - attachmentSize(a.attachment))[0];
  return {
    kind: 'mergeAttachmentMetadata',
    keep: attachmentRef(keep.attachment, keep.parent.libraryID ?? null),
    trash: duplicateGroup
      .filter((entry) => entry !== keep)
      .map((entry) => attachmentRef(entry.attachment, entry.parent.libraryID ?? null))
  };
}

async function addAttachmentIssues(items, issues, actions, options = {}) {
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options);
    const item = items[itemIndex];
    if (isAttachmentLike(item) && isPdf(item) && (item.parentItemID === null || item.parentItemID === undefined)) {
      const ref = getItemRef(item);
      const actionID = `attachments-standalone-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'attachments', 'safe', 'Report standalone PDF', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'standalone PDF attachment' }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'info', [ref], 'Standalone PDF', 'The PDF is not attached to a regular parent item.', { parentItemID: item.parentItemID }, [actionID]));
    }

    const attachments = item.attachments || [];
    const pdfs = attachments.filter(isPdf);
    if (isRegularItemSnapshot(item) && !pdfs.length) {
      const ref = getItemRef(item);
      const actionID = `attachments-no-pdf-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'attachments', 'safe', 'Report item without PDF', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'item has no PDF attachment' }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'info', [ref], 'No PDF attachment', 'The item has no PDF attachment.', {}, [actionID]));
    }

    const groups = new Map();
    for (const attachment of pdfs) {
      const ref = attachmentRef(attachment, item.libraryID ?? null);
      if (attachment.fileExists === false) {
        const actionID = `attachments-missing-file-${itemRefKey(ref)}`;
        actions.push(makeAction(actionID, 'attachments', 'safe', 'Report missing file', [ref], [
          { kind: 'reportOnly', itemRef: ref, reason: 'missing file for attachment' }
        ]));
        issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'warning', [ref], 'Missing file', 'The attachment file appears to be missing.', {}, [actionID]));
      }
      if (normalizeText(attachmentText(attachment)).length > 0 && normalizeText(attachmentText(attachment)).length < PDF_TEXT_FINGERPRINT_MIN_LENGTH) {
        const actionID = `attachments-short-text-${itemRefKey(ref)}`;
        actions.push(makeAction(actionID, 'attachments', 'safe', 'Report short full-text index', [ref], [
          { kind: 'reportOnly', itemRef: ref, reason: 'short indexed full-text for PDF' }
        ]));
        issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'info', [ref], 'Short full-text index', 'The PDF full-text index is missing or too short for safe content comparison.', {}, [actionID]));
      }
      if (normalizeText(attachmentText(attachment)).length === 0) {
        const actionID = `attachments-missing-text-${itemRefKey(ref)}`;
        actions.push(makeAction(actionID, 'attachments', 'safe', 'Report missing full-text index', [ref], [
          { kind: 'reportOnly', itemRef: ref, reason: 'missing indexed full-text for PDF' }
        ]));
        issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'info', [ref], 'Missing full-text index', 'The PDF has no indexed full text for content comparison.', {}, [actionID]));
      }
      const fp = attachmentFingerprint(attachment);
      if (!fp) continue;
      if (!groups.has(fp)) groups.set(fp, []);
      groups.get(fp).push(attachment);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const keep = [...group].sort((a, b) => attachmentSize(b) - attachmentSize(a))[0];
      const refs = group.map((attachment) => attachmentRef(attachment, item.libraryID ?? null));
      const actionID = `attachments-duplicate-pdf-${itemRefKey(getItemRef(item))}-${attachmentRef(keep, item.libraryID ?? null).key}`;
      actions.push(makeAction(actionID, 'attachments', 'review', 'Merge duplicate PDF attachments', refs, [
        {
          kind: 'mergeAttachmentMetadata',
          keep: attachmentRef(keep, item.libraryID ?? null),
          trash: group.filter((attachment) => attachment !== keep).map((attachment) => attachmentRef(attachment, item.libraryID ?? null))
        }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'warning', refs, 'Duplicate PDF attachments', 'Multiple PDFs have the same normalized content fingerprint.', { kept: keep.key }, [actionID]));
    }

    if (pdfs.length > 1 && ![...groups.values()].some((group) => group.length > 1)) {
      const ref = getItemRef(item);
      const actionID = `attachments-multiple-pdfs-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'attachments', 'safe', 'Report multiple PDFs', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'multiple nonduplicate PDFs' }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'attachments', 'info', [ref], 'Multiple PDFs', 'The item has multiple PDFs that do not appear to be duplicates.', { count: pdfs.length }, [actionID]));
    }
  }
}

async function addTagIssues(items, issues, actions, options = {}) {
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options);
    const item = items[itemIndex];
    const ref = getItemRef(item);
    const refKey = itemRefKey(ref);
    const tags = getTagEntries(item);
    const normalizedTags = tags.map(normalizeTag).filter(Boolean);
    const byLower = new Map();
    const byNear = new Map();
    for (const tag of tags) {
      const rawTag = normalizeTag(tag);
      if (rawTag.trim() !== '') continue;
      const actionID = `tags-empty-${refKey}`;
      actions.push(makeAction(actionID, 'tags', 'safe', 'Remove empty tag', [ref], [
        { kind: 'removeTags', itemRef: ref, tags: [rawTag] }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'Empty tag', 'The item has an empty tag.', {}, [actionID]));
    }
    for (const tag of normalizedTags) {
      const trimmed = tag.trim();
      if (trimmed !== tag) {
        const actionID = `tags-whitespace-${refKey}-${hashText(tag)}`;
        actions.push(makeAction(actionID, 'tags', 'safe', 'Normalize tag whitespace', [ref], [
          { kind: 'removeTags', itemRef: ref, tags: [tag] },
          { kind: 'addTags', itemRef: ref, tags: [trimmed] }
        ]));
        issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'Tag whitespace', 'A tag has surrounding whitespace.', { tag }, [actionID]));
      }
      const lower = trimmed.toLowerCase();
      if (!byLower.has(lower)) byLower.set(lower, new Set());
      byLower.get(lower).add(trimmed);
      const near = nearTagKey(trimmed);
      if (near) {
        if (!byNear.has(near)) byNear.set(near, new Set());
        byNear.get(near).add(trimmed);
      }
      if (/^https?:\/\//i.test(trimmed) || validDoi(normalizeDoi(trimmed))) {
        const actionID = `tags-url-doi-${refKey}-${hashText(trimmed)}`;
        actions.push(makeAction(actionID, 'tags', 'safe', 'Report URL or DOI tag', [ref], [
          { kind: 'reportOnly', itemRef: ref, reason: `URL/DOI-like tag: ${trimmed}` }
        ]));
        issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'URL or DOI tag', 'A tag looks like a URL or DOI.', { tag: trimmed }, [actionID]));
      }
    }
    for (const [lower, variants] of byLower) {
      if (variants.size < 2) continue;
      const [keep, ...remove] = [...variants].sort();
      const actionID = `tags-case-${refKey}-${hashText(lower)}`;
      actions.push(makeAction(actionID, 'tags', 'safe', 'Merge tag case variants', [ref], [
        { kind: 'removeTags', itemRef: ref, tags: remove },
        { kind: 'addTags', itemRef: ref, tags: [keep] }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'Tag case variants', 'Tags differ only by case or spacing.', { variants: [...variants] }, [actionID]));
    }
    for (const [near, variants] of byNear) {
      if (variants.size < 2) continue;
      const lowerVariants = new Set([...variants].map((variant) => variant.toLowerCase()));
      if (lowerVariants.size < 2 && byLower.has([...lowerVariants][0])) continue;
      const [keep, ...remove] = [...variants].sort((a, b) => a.length - b.length || a.localeCompare(b));
      const actionID = `tags-near-${refKey}-${hashText(near)}`;
      actions.push(makeAction(actionID, 'tags', 'review', 'Review near-duplicate tag variants', [ref], [
        { kind: 'removeTags', itemRef: ref, tags: remove },
        { kind: 'addTags', itemRef: ref, tags: [keep] }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'Near-duplicate tag variants', 'Tags normalize to the same words with different punctuation or spacing.', { variants: [...variants] }, [actionID]));
    }
    for (const tag of tags) {
      if (tagType(tag) !== 1) continue;
      const tagName = normalizeTag(tag);
      const actionID = `tags-automatic-${refKey}-${hashText(tagName)}`;
      actions.push(makeAction(actionID, 'tags', 'safe', 'Report automatic tag', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: `automatic tag: ${tagName}` }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'tags', 'info', [ref], 'Automatic tag', 'The item has an automatic tag that may be noisy.', { tag: tagName }, [actionID]));
    }
  }
}

async function addCitationKeyIssues(items, issues, actions, options = {}) {
  const keyGroups = new Map();
  const existing = new Set();
  const regularItems = items.filter(isRegularItemSnapshot);
  for (let itemIndex = 0; itemIndex < regularItems.length; itemIndex += 1) {
    await maybeYield(itemIndex, options);
    const item = regularItems[itemIndex];
    const ref = getItemRef(item);
    const extra = getField(item, 'extra') || item.extra || '';
    const citationKey = parseCitationKey(extra);
    if (!citationKey) {
      const newKey = makeCitationKey(item, existing);
      const actionID = `citation-missing-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'citationKeys', 'review', 'Add citation key', [ref], [
        { kind: 'appendExtraLine', itemRef: ref, line: `Citation Key: ${newKey}` }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'info', [ref], 'Missing citation key', 'The item has no pinned citation key in Extra.', {}, [actionID]));
      continue;
    }
    existing.add(citationKey);
    if (!/^[A-Za-z0-9:_-]+$/.test(citationKey)) {
      const newKey = makeCitationKey(item, existing);
      const actionID = `citation-malformed-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'citationKeys', 'review', 'Add replacement citation key', [ref], [
        { kind: 'appendExtraLine', itemRef: ref, line: `Citation Key: ${newKey}` }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'warning', [ref], 'Malformed citation key', 'The pinned citation key contains unsupported characters.', { citationKey }, [actionID]));
    }
    if (!keyGroups.has(citationKey)) keyGroups.set(citationKey, []);
    keyGroups.get(citationKey).push(ref);
  }
  for (const [citationKey, refs] of keyGroups) {
    if (refs.length < 2) continue;
    const actionID = `citation-duplicate-${citationKey}`;
    actions.push(makeAction(actionID, 'citationKeys', 'safe', 'Report duplicate citation key', refs, [
      { kind: 'reportOnly', itemRefs: refs, reason: `duplicate citation key: ${citationKey}` }
    ]));
    issues.push(makeIssue(`issue-${actionID}`, 'citationKeys', 'warning', refs, 'Duplicate citation key', 'Multiple items have the same pinned citation key.', { citationKey }, [actionID]));
  }
}

async function addOrganizationIssues(items, issues, actions, options) {
  const reviewCollectionName = options.reviewCollectionName || DEFAULT_REVIEW_COLLECTION;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    await maybeYield(itemIndex, options);
    const item = items[itemIndex];
    const ref = getItemRef(item);
    if (isRegularItemSnapshot(item) && getCollections(item).length === 0) {
      const actionID = `organization-unfiled-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'organization', 'safe', 'Add to review collection', [ref], [
        { kind: 'addToReviewCollection', itemRef: ref, collectionName: reviewCollectionName }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'organization', 'info', [ref], 'Unfiled item', 'The item is not in any collection.', { collectionName: reviewCollectionName }, [actionID]));
    }
    const lowerTags = getTags(item).map((tag) => tag.toLowerCase().trim());
    if (isRegularItemSnapshot(item) && getCollections(item).length === 0 && lowerTags.some((tag) => /^(import|imported|new import|inbox)$/.test(tag))) {
      const actionID = `organization-import-inbox-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'organization', 'safe', 'Tag import inbox candidate for review', [ref], [
        { kind: 'addTags', itemRef: ref, tags: [reviewCollectionName] }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'organization', 'info', [ref], 'Import inbox candidate', 'The item is unfiled and has import/inbox tagging.', { reviewTag: reviewCollectionName }, [actionID]));
    }
    if (isAttachmentLike(item) && (item.parentItemID === null || item.parentItemID === undefined)) {
      const actionID = `organization-standalone-${itemRefKey(ref)}`;
      actions.push(makeAction(actionID, 'organization', 'info', 'Report standalone attachment', [ref], [
        { kind: 'reportOnly', itemRef: ref, reason: 'standalone attachment' }
      ]));
      issues.push(makeIssue(`issue-${actionID}`, 'organization', 'info', [ref], 'Standalone attachment', 'The attachment is not attached to a parent item.', {}, [actionID]));
    }
  }
}

async function createHealthScan({ items = [], scope = {}, options = {} } = {}) {
  const issues = [];
  const actions = [];
  const collector = makeCollector(options);
  const issueSink = { push: (issue) => collector.addIssue(issues, issue) };
  const actionSink = { push: (action) => collector.addAction(actions, action) };

  addMetadataIssues(items, issues, actions, collector);
  await addDuplicateIssues(items, issueSink, actionSink, options);
  await addAttachmentIssues(items, issueSink, actionSink, options);
  await addTagIssues(items, issueSink, actionSink, options);
  await addCitationKeyIssues(items, issueSink, actionSink, options);
  await addOrganizationIssues(items, issueSink, actionSink, options);
  return createRepairPlan({
    id: options.id || `health-${Date.now()}`,
    scope: normalizeScope(scope, items),
    issues,
    actions,
    truncated: collector.stats.truncated,
    totalIssues: collector.stats.totalIssues,
    totalActions: collector.stats.totalActions
  });
}

const healthApi = {
  ALLOWED_ACTION_KINDS,
  createRepairPlan,
  validateRepairPlan,
  createHealthScan,
  findDuplicateCandidateGroups,
  normalizeDoi,
  parseCitationKey,
  attachmentFingerprint
};

if (typeof module !== 'undefined' && module.exports) module.exports = healthApi;
root.PaperReconcilerCore = { ...(root.PaperReconcilerCore || {}), ...healthApi };
})(typeof globalThis !== 'undefined' ? globalThis : this);
