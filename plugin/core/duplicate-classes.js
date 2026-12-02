((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  // ./arxiv for extractArxivId, which sharedKeyOf derives the id with when a caller's items do
  // not carry the field. A short require here would fail ONLY under Node.
  // ./link-identity for linkConflicts, which refuses a group whose member's own link contradicts
  // its DOI; it loads before this file in bootstrap's script list.
  ? { ...require('./common'), ...require('./preprints'), ...require('./duplicates'), ...require('./openalex'), ...require('./arxiv'), ...require('./link-identity') }
  : root.PaperReconcilerCore;
const { isBlank, isPreprintDoi, preprintSourceFromDoi, isServerNameVenue, itemRef, doiIdentityKey,
  normalizeComparisonText, isDiscriminatingAbstract, extractArxivId, linkConflicts,
  MERGE_OFFER_LABEL, MERGES_LABEL, mergeOfferRisk, crossTypeMergeRisk } = core;

// What a flagged duplicate group IS, so a caller can tell the three repairs apart.
//
// Measured on a library of 184,922 ITEMS CONSIDERED -- not trashed, not an attachment, note or
// annotation: Zotero flags 2,545 duplicate sets and 2,540 of them
// span more than one item type. Its detection, display and selection are all type-blind
// (`xpcom/duplicates.js:283`, `getSearchObject` inserting `findAll(true)`,
// `collectionViewItemTree.jsx:1891` selecting the whole set via `getSetItemsByItemID`, which is
// `findAllInSet` (`xpcom/duplicates.js:90`)) while its merge pane refuses a
// mixed-type set outright (`pane.item.duplicates.onlySameItemType`). So the user is shown these
// sets and has no way to act on them, and a plugin that merges them blindly would be wrong for a
// sixth of them.
//
// THIS MODULE DECIDES NOTHING ABOUT WRITES. It reports a class and an evidence TIER, and the plan
// builder gates proposals on the tier. That split exists because where a registry can
// answer a question, a heuristic must not pretend to.

const EVIDENCE_TIERS = Object.freeze({
  // The record's own DOI prefix was minted by a preprint server's registrar. Not an inference: it
  // is the registrar's statement about the identifier. Corroborated in this library -- of 51,927
  // items with a 10.48550 DOI, 95% also carry an arxiv.org url.
  REGISTRAR: 1,
  // A registry states that preprint X was published as Y: arXiv's `arxiv:doi`
  // (`core/arxiv.js:72`), Crossref's relation, OpenAlex. Requires a lookup, so it is always
  // SUPPLIED by the caller and never assumed here.
  LINKAGE: 2,
  // Read off the record's other fields. Enough to report a finding, never enough to write one.
  INFERRED: 3,
  // Nothing to go on.
  NONE: 0
});

const CODE_HOST_RX = /(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sourceforge\.net|huggingface\.co)/i;
const PAPER_TYPES = Object.freeze(['journalArticle', 'conferencePaper']);
const VENUE_FIELDS = Object.freeze(['publicationTitle', 'proceedingsTitle', 'conferenceName']);
const LOCATOR_FIELDS = Object.freeze(['volume', 'issue', 'pages']);

function field(item = {}, name) {
  try {
    if (typeof item.getField === 'function') {
      const value = item.getField(name);
      if (!isBlank(value)) return `${value}`;
    }
  } catch (_error) { /* a stub that throws is the same as one that has nothing */ }
  const direct = item[name] ?? item.fields?.[name];
  return isBlank(direct) ? '' : `${direct}`;
}

function venueText(item) {
  for (const name of VENUE_FIELDS) {
    const value = field(item, name).trim();
    // A server's name, or bioRxiv's publisher, is not a venue (core/preprints.js isServerNameVenue).
    if (value && !isServerNameVenue(value)) return value;
  }
  return '';
}

// What a venue and a locator each say, as the verdict's `why` lines.
function publishedEvidence(venue, locator) {
  const lines = [];
  if (venue) lines.push(`venue "${venue}"`);
  if (locator) lines.push('volume, issue or pages');
  return lines;
}

/**
 * What a single record is, judged against its own fields, with the tier of that judgement.
 *
 * `contradicted` is the question the type repair turns on: does the declared type disagree with
 * what the record's own evidence says it is.
 *
 * @param {object} item a Zotero item or a health snapshot
 * @returns {{says: string, tier: number, contradicted: boolean, declaredType: string, why: string[]}}
 */
function recordVerdict(item = {}) {
  const declaredType = `${item.itemType || field(item, 'itemType') || ''}`;
  const doi = field(item, 'DOI').trim();
  const url = field(item, 'url');
  const why = [];

  const registrar = isPreprintDoi(doi) ? preprintSourceFromDoi(doi) : null;
  const venue = venueText(item);
  const locator = LOCATOR_FIELDS.some((name) => !isBlank(field(item, name)));
  const codeHost = CODE_HOST_RX.test(url);

  // Published evidence first, because it is what distinguishes the 2,017 records that merely CARRY
  // a preprint DOI from the 1,637 that are mis-typed. A venue or a locator is the publisher's own
  // statement that this is the published record, and it outranks the identifier the user captured.
  // The DOI travels on the verdict so the group classifier can match it against a registry's
  // confirmed linkage without re-reading the item or, worse, searching the `why` strings. It is
  // keyed with the SAME function the supplied set is keyed with (core/openalex.js's
  // doiIdentityKey): this had its own one-line normalizer, which did not strip the `doi:` prefix
  // Zotero also stores, so such a record matched nothing and the group reported instead of
  // proposing -- indistinguishable, from the outside, from no registry knowing.
  const normalizedDoi = doiIdentityKey(doi);

  if (venue || locator) {
    why.push(...publishedEvidence(venue, locator));
    return { says: 'published', tier: EVIDENCE_TIERS.INFERRED, contradicted: !PAPER_TYPES.includes(declaredType), declaredType, doi: normalizedDoi, why };
  }

  if (registrar) {
    why.push(`DOI prefix is ${registrar}'s registrar`);
    return { says: 'preprint', tier: EVIDENCE_TIERS.REGISTRAR, contradicted: declaredType !== 'preprint', declaredType, doi: normalizedDoi, why };
  }

  if (codeHost) {
    why.push('url is a code host, with no venue or locator');
    return { says: 'software', tier: EVIDENCE_TIERS.INFERRED, contradicted: false, declaredType, doi: normalizedDoi, why };
  }

  // A DOI that is not a preprint registrar's is weak evidence of publication on its own -- it says
  // somebody registered it, not who or what. Reported, never written on.
  if (doi) {
    why.push('a DOI from no preprint registrar');
    return { says: 'published', tier: EVIDENCE_TIERS.INFERRED, contradicted: false, declaredType, doi: normalizedDoi, why };
  }

  return { says: 'unknown', tier: EVIDENCE_TIERS.NONE, contradicted: false, declaredType, doi: normalizedDoi, why };
}

/**
 * How many records a set of duplicates can plausibly hold.
 *
 * A DECISION about duplicate sets, not a measurement of any library: a library holds a handful of
 * copies of one work, not eleven. That distinction is stated because a cap
 * equal to what something measured on the day it was written is a snapshot that can only ratchet.
 *
 * The measured distribution corroborates it rather than defining it. Over the 184,802 REGULAR
 * ITEMS the pipeline scores -- 120 fewer than the "items considered" above, which is why the two
 * numbers in this file differ:
 * 6,478 pairs, 322 threes, 31 fours, 5 fives, 1 six, 1 seven, 1 nine, then 6 groups of eleven or
 * more -- nothing at eight or ten, and the largest group NOT explained by a single shared key
 * holds 9.
 */
const MAX_DUPLICATE_SET_SIZE = 10;

/**
 * The one value holding this group together, when a single value is all there is.
 *
 * Checked DOI first because a shared DOI scores 10 against a threshold of 10 and so groups records
 * on sight. A key counts only when MORE records carry it than a duplicate set can hold: that is
 * the statement being made -- not "this group is big" but "this identifier is carried by more
 * records than it could possibly identify".
 *
 * @param {object[]} items the group's members
 * @returns {{field: string, value: string, count: number}|null}
 */
function sharedKeyOf(items = []) {
  const keyed = (read) => {
    const counts = new Map();
    for (const item of items) {
      const value = read(item);
      if (!value) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    if (counts.size !== 1) return null;
    const [[value, count]] = [...counts];
    return count > MAX_DUPLICATE_SET_SIZE ? { value, count } : null;
  };

  const doi = keyed((item) => doiIdentityKey(field(item, 'DOI')));
  if (doi) return { field: 'DOI', ...doi };

  // Giving the health scan its arXiv ids created a bucket key this function could
  // not explain -- an oversized group held together by one shared id would have fallen through to
  // the same-type branch and come back MERGEABLE. The evidence that it is the same defect as the
  // DOI case was the two ids then held by more than ten candidates: one covered **528 records with
  // 454 distinct titles** across six item types -- the same optimal-transport bibliography the
  // 113-record DOI group came from, every entry stamped with the citing paper's identifier -- and
  // the other 61 records with 60 titles. The shared value is wrong on all but one of them, which
  // is true of the DOI case as well.
  //
  // Both populations came from prose, so ignoring ids written in prose took them away. Measured at
  // `08fb641` -- `classifyDuplicateGroup` over every group `findDuplicateCandidateGroups` forms
  // from the health scan's 184,534 candidates -- **one** id is now held by more than ten of them,
  // `2505.06589` at **75** records with **75** distinct titles across five item types, and the
  // second fell from 61 candidates to **1**. This branch fires on nothing in that library: **7**
  // `dataDefect` groups, **0** keyed on `arxivId`, all seven keyed on a DOI -- three of them the
  // 113-, 109- and 75-member groups the same bibliography still forms through
  // `10.48550/arxiv.2505.06589`, which is the DOI branch above doing this branch's job.
  //
  // A guard with no live instance in this library is a guard still waiting for its population, and
  // it is not a reason to drop the branch: those ids are still being written into libraries, and
  // MERGEABLE is the one outcome that must never come back here. It does mean the branch is held
  // by its tests rather than by this library, which is where to look when it changes.
  //
  // DERIVED, not just read, for the reason the arXiv id key taught one layer down: the id is a field on
  // the health scan's snapshot and is absent from a live Zotero item, so a rule reading only the
  // field would catch one command and not the other.
  //
  // After the DOI and before the abstract: a DOI is the stronger statement and was the rule first,
  // so a group sharing both reports the DOI.
  const arxiv = keyed((item) => {
    const carried = `${field(item, 'arxivId')}`.toLowerCase().trim();
    if (carried) return carried;
    return extractArxivId({ url: field(item, 'url'), extra: field(item, 'extra') }) || '';
  });
  if (arxiv) return { field: 'arxivId', ...arxiv };

  const abstract = keyed((item) => {
    const normalized = normalizeComparisonText(field(item, 'abstractNote'));
    return isDiscriminatingAbstract(normalized) ? normalized : '';
  });
  return abstract ? { field: 'abstractNote', ...abstract } : null;
}

function isKeySet(value) {
  return Boolean(value) && typeof value.has === 'function' && typeof value.size === 'number';
}

function refOf(item) {
  try { return itemRef(item || {}); } catch (_error) { return { key: item?.key, libraryID: item?.libraryID ?? null }; }
}

/**
 * The class of a flagged duplicate group, and the type corrections it would take to make it
 * mergeable.
 *
 * Returns `typeChanges` only where the evidence reaches the tier that justifies a write:
 *   * a member whose declared type is contradicted at tier 1 -> correct that member's type
 *   * a preprint beside a published version -> none. Its repair is a merge into the published
 *     record with no type change (MERGE_OFFER_KINDS.merges), so a confirmed linkage raises only the
 *     tier (tier 2), which the finding's evidence records.
 *
 * `mergeable` is false for every class but `sameType`. That is deliberate and is not a limitation
 * of the classifier: `applyAction` saves the items a change touched only AFTER running every change
 * in the action (`modules/health-runtime.js:212`), so a merge sharing an action with a setItemType
 * would be handed an item whose new type is still unsaved. The type repair is therefore its own
 * action and the merge is offered on the next scan, once the group is same-type and Zotero itself
 * would accept it.
 *
 * @param {object[]} items the group's members
 * @param {object} [options] confirmedPublishedDois: a Set of DOIs a registry has tied to a preprint
 * @returns {{kind: string, tier: number, mergeable: boolean, members: object[], typeChanges: object[]}}
 */
function classifyDuplicateGroup(items = [], { confirmedPublishedDois = null } = {}) {
  const members = (items || []).map((item, index) => ({
    index,
    ref: refOf(item),
    ...recordVerdict(item)
  }));

  const result = (kind, tier, mergeable, typeChanges = []) => ({ kind, tier, mergeable, members, typeChanges });

  if (members.length < 2) return result('sameType', EVIDENCE_TIERS.NONE, true);

  // Before every other branch, and before the same-type one in particular. A group this large held
  // together by one value is a defect in the library's data, not a set of duplicates -- and if it
  // were allowed to reach the same-type branch it would come back MERGEABLE, which is the one
  // outcome that must never happen here. Measured: 113 records carrying one arXiv DOI produced 112
  // tier-1 `-> preprint` proposals, because the venue safeguard cannot fire on records that have
  // no venue (none of the 113 had one).
  const defect = dataDefectClass(items, result);
  if (defect) return defect;
  if (hasConflictingLinkEvidence(items)) return result('conflictingEvidence', EVIDENCE_TIERS.NONE, false);
  const declaredTypes = new Set(members.map((m) => m.declaredType));
  // The years decide only a group that would otherwise merge: a preprint and its journal record
  // routinely share the journal's DOI years apart, and their own class says so (see
  // hasYearGapOnSharedDoi).
  if (declaredTypes.size === 1) return classifySameType(items, members, result);
  return classifyMixedTypes(members, confirmedPublishedDois, result);
}

// A group whose members declare one type: mergeable, unless a shared DOI's years or the members'
// own DOIs say the records are not one record.
function classifySameType(items, members, result) {
  if (hasYearGapOnSharedDoi(items)) return result('conflictingEvidence', EVIDENCE_TIERS.NONE, false);
  return classifyDepositBesidePublished(members, result) || result('sameType', EVIDENCE_TIERS.NONE, true);
}

// A member whose OWN link names a different work than its DOI (core/link-identity.js). A shared
// DOI groups two records on sight, and an earlier decision recorded the pair-sized case -- two different
// papers carrying one DOI -- as an upstream problem with nothing to do here. The 2026-11-29 audit
// of 1,870 records a pipeline had resolved by title is that case at scale: 75 held another paper's
// DOI, and the scan offered to merge such a record into the genuine record of the paper whose DOI
// it carried, in a row identical to a real duplicate's. So such a group is now
// reported, not offered.
//
// Decided for the group, here, rather than as a veto on one pair in the scorer. Groups are
// connected components, so vetoing an edge can split a clique larger than MAX_DUPLICATE_SET_SIZE
// into pieces small enough to reach the same-type branch as MERGEABLE -- the outcome dataDefect is
// decided first to prevent. Nothing is split here, and dataDefect still comes first.
function hasConflictingLinkEvidence(items) {
  return items.some((item) => linkConflicts({ DOI: field(item, 'DOI'), url: field(item, 'url'), extra: field(item, 'extra') }).length > 0);
}

// Every member carries one published DOI, and their years lie two or more apart. A DOI names one
// paper with one year, so two years that far apart on it mean one record holds another paper's
// identifier -- the audit's "Seurat" list record (2019, its list's link cut to an uninformative
// cell.com url) beside the 2010 paper whose DOI it held. One year apart is the online-first year
// beside the issue year and is not counted; a preprint DOI is exempt, as yearsTooFarApart exempts it,
// since a posting and its revisions share one. An earlier measurement found that a single contradiction fires on the
// data's own noise for the abstract route; for this one it measured nothing: of 861 merge offers on a
// 185,189-record library, the only one it refused was that planted pair. It is read only for a
// group of one item type: read for every group, it relabelled 32 mixed-type preprint and journal
// pairs on that library that were already refused under their own class.
function hasYearGapOnSharedDoi(items) {
  const dois = new Set(items.map((item) => doiIdentityKey(field(item, 'DOI'))));
  const [doi] = [...dois];
  if (dois.size !== 1 || !doi || isPreprintDoi(doi)) return false;
  const years = items.map((item) => Number.parseInt((`${field(item, 'date')}`.match(/(?:19|20)\d\d/) || [])[0], 10))
    .filter(Number.isFinite);
  return years.length > 1 && Math.max(...years) - Math.min(...years) >= 2;
}

function dataDefectClass(items, result) {
  if (items.length <= MAX_DUPLICATE_SET_SIZE) return null;
  const sharedKey = sharedKeyOf(items);
  return sharedKey ? { ...result('dataDefect', EVIDENCE_TIERS.NONE, false), sharedKey } : null;
}

// A group whose members declare more than one type.
function classifyMixedTypes(members, confirmedPublishedDois, result) {
  // A software member vetoes the group before anything else is considered. The code is a distinct
  // artifact of the same work, so merging the set would take the software with it -- 405 of this
  // library's sets. No tier of evidence turns this into a merge, which is why the veto comes first.
  if (members.some((m) => m.says === 'software')) {
    return result('distinctArtifact', EVIDENCE_TIERS.INFERRED, false);
  }

  const contradicted = members.filter((m) => m.contradicted && m.tier === EVIDENCE_TIERS.REGISTRAR);
  if (contradicted.length) {
    return result('wrongType', EVIDENCE_TIERS.REGISTRAR, false, contradicted
      .filter((m) => m.declaredType !== 'preprint')
      .map(typeChangeToPreprint));
  }

  const preprints = members.filter((m) => m.declaredType === 'preprint');
  const published = members.filter((m) => m.says === 'published' && PAPER_TYPES.includes(m.declaredType));
  if (preprints.length && published.length) return classifyPreprintBesidePublished(published, confirmedPublishedDois, result);

  return result('unclassified', EVIDENCE_TIERS.NONE, false);
}

// A member whose own preprint-registrar DOI contradicts its declared type, as the type repair
// that follows from it.
function typeChangeToPreprint(member) {
  return {
    index: member.index,
    ref: member.ref,
    fromType: member.declaredType,
    toType: 'preprint',
    tier: EVIDENCE_TIERS.REGISTRAR,
    why: member.why
  };
}

// A group of ONE declared type whose DOIs say otherwise: one member a preprint registrar's deposit,
// another a published DOI. That is a preprint beside its published version typed alike, and the
// same-type branch offered it as a plain merge. Measured 2026-11-30 on a collection holding every
// record Zotero flags as a duplicate: 4 of 166 merge offers had this shape, and two of them would
// have trashed the published record -- a Nature Communications and an IEEE DOI -- because both
// records read as preprints to the survivor ranking. A deposit whose own type contradicts its DOI
// (a conference paper carrying an arXiv DOI) is the wrong-type class, with its repair; otherwise the
// pair is the preprint-beside-published class, reported as that class is everywhere else.
function classifyDepositBesidePublished(members, result) {
  const deposits = members.filter((m) => m.says === 'preprint' && m.tier === EVIDENCE_TIERS.REGISTRAR);
  const published = members.filter((m) => m.says === 'published' && m.doi && !isPreprintDoi(m.doi));
  if (!deposits.length || !published.length) return null;
  const mistyped = deposits.filter((m) => m.contradicted);
  if (mistyped.length) return result('wrongType', EVIDENCE_TIERS.REGISTRAR, false, mistyped.map(typeChangeToPreprint));
  return result('preprintAndPublished', EVIDENCE_TIERS.INFERRED, false);
}

// The linkage decides the tier only: no type is converted, because the published record is kept and
// the preprint merged into it (MERGE_OFFER_KINDS.merges). Converting the preprint instead made a
// second published record, merged only on the next scan, and renamed the preprint's PDF.
function classifyPreprintBesidePublished(published, confirmedPublishedDois, result) {
  const confirmed = confirmedPublishedMember(published, confirmedPublishedDois);
  return result('preprintAndPublished', confirmed ? EVIDENCE_TIERS.LINKAGE : EVIDENCE_TIERS.INFERRED, false);
}

// The caller's set holds the published DOIs a registry tied to a preprint. Matched on the record's
// own normalized DOI -- never on the `why` text, which is prose for a human. Keyed here rather than
// trusting the caller's formatting: the set is the one half of this comparison that comes from
// outside the module, and a caller handing over a registry's answer verbatim -- a doi.org URL,
// mixed case -- must not silently match nothing.
function confirmedPublishedMember(published, confirmedPublishedDois) {
  const confirmedKeys = isKeySet(confirmedPublishedDois)
    ? new Set([...confirmedPublishedDois].map((value) => doiIdentityKey(`${value || ''}`)).filter(Boolean))
    : null;
  return confirmedKeys
    ? published.find((m) => m.doi && confirmedKeys.has(m.doi))
    : null;
}

// What each refused class means, in the words a person reads. The kind is a machine name and
// belongs in the evidence; this is what a preview shows in its place. Both commands that report a
// refused group read it -- the health scan's row and Reconcile Duplicates' -- so one verdict is
// worded once. `why` says what the class is and why it is not a merge, and nothing about what a
// particular command then does: the scan proposes no type change and consults no registry, so a
// sentence about either belongs to the command that does.
const DUPLICATE_CLASS_WORDING = Object.freeze({
  distinctArtifact: Object.freeze({
    title: 'Same work, different artifacts',
    why: 'These records describe one work in different forms -- the software or dataset is not a '
      + 'duplicate of the paper -- so merging them would discard a distinct record.'
  }),
  preprintAndPublished: Object.freeze({
    title: 'Preprint beside a published version',
    why: 'One record looks like a preprint of the other.'
  }),
  wrongType: Object.freeze({
    title: 'A record carries the wrong item type',
    why: 'One record\'s own identifier contradicts its item type, which is why Zotero will not '
      + 'merge this group.'
  }),
  dataDefect: Object.freeze({
    title: 'One value shared by more records than it can identify',
    why: 'These records were grouped because they share a single value, and there are more of '
      + 'them than any set of duplicates could hold -- so the shared value is wrong on some of '
      + 'them rather than the records being copies of one work.'
  }),
  conflictingEvidence: Object.freeze({
    title: 'A record\'s own link names another work',
    why: 'These records were grouped on an identifier one of them may not own: its own link names a '
      + 'different work than its DOI does, so merging could fold two different papers into one.'
  }),
  // Not the classifier's verdict: the library scan's, for duplicate groups it joined because they
  // share records (core/health.js joinOverlappingOffers) and that together exceed
  // MAX_DUPLICATE_SET_SIZE -- a chain through different values, which dataDefect cannot see.
  oversizedUnion: Object.freeze({
    title: 'Duplicate groups too large to merge as one',
    why: 'These records come from duplicate groups that share records. Together there are more of '
      + 'them than one set of duplicates can hold, so some of the links between them are wrong.'
  }),
  unclassified: Object.freeze({
    title: 'Duplicate records of different types',
    why: 'Zotero will not merge records of different item types, and nothing here says which '
      + 'type is wrong.'
  })
});

// A report's sentences follow what the scan offered, never the mechanism that formed the group, and
// promise nothing a later scan may not do. Measured 2026-12-02 over a 5,891-record collection, with
// the safe parts applied and the library scanned again: 10 of 11 joined groups had the rest offered,
// and one did not (its preprint and conference paper meet only in a group with their software).

// Why a joined group is reported while part of it is offered: that part is safe on its own and the
// whole could only be reviewed (core/health.js safePartsFirst, owner 2026-12-01: safe first).
const SAFE_PART_FIRST_REASON = 'Not offered as one merge yet: part of it is safe on its own and is offered first. Apply that merge and scan again, and the records left are checked again.';

// A joined group the classifier refuses (core/health.js joinOverlappingOffers): where it came from,
// and, when it is so, that a safe part of it is offered on its own.
const JOINED_GROUP_NOTE = 'These records come from duplicate groups that share records, and are judged as one group.';
const SAFE_PART_OFFERED_NOTE = 'Part of it is safe on its own and is offered as a merge.';

/**
 * The two kinds of merge offer, as both the library scan and Reconcile Duplicates make them: a
 * duplicate of one type, and a preprint merged into its published version (the "Merges" category,
 * owner 2026-11-30), which keeps the version of record and asks the cross-type conditions.
 *
 * A Merges offer is the preprintAndPublished class offered, so it is worded by that class's entry
 * above rather than by a second title for the same verdict.
 */
const MERGE_OFFER_KINDS = Object.freeze({
  duplicates: Object.freeze({ category: 'duplicates', label: MERGE_OFFER_LABEL, title: 'Duplicate records', why: '', risk: mergeOfferRisk, versionOfRecordFirst: false }),
  merges: Object.freeze({
    category: 'merges',
    label: MERGES_LABEL,
    title: DUPLICATE_CLASS_WORDING.preprintAndPublished.title,
    why: DUPLICATE_CLASS_WORDING.preprintAndPublished.why,
    risk: crossTypeMergeRisk,
    versionOfRecordFirst: true
  })
});

/**
 * The merge offer a duplicate group is made as, by its class alone, or null for a group that is
 * only reported. The library scan and Reconcile Duplicates both ask this, so the two commands
 * cannot answer opposite ways about one group.
 *
 * @param {{mergeable: boolean, kind: string}} classified classifyDuplicateGroup's verdict
 * @returns {object|null} one of MERGE_OFFER_KINDS, or null
 */
function mergeOfferKindOf(classified) {
  if (classified.mergeable) return MERGE_OFFER_KINDS.duplicates;
  return classified.kind === 'preprintAndPublished' ? MERGE_OFFER_KINDS.merges : null;
}

/**
 * The words a preview shows for a refused duplicate class.
 *
 * A kind with no entry reads as `unclassified`, whose words are true of any mixed-type group the
 * classifier refuses: the alternative is printing the machine name, which is what this replaced.
 *
 * @param {string} kind a `classifyDuplicateGroup` kind
 * @returns {{title: string, why: string}}
 */
function duplicateClassWording(kind) {
  return Object.hasOwn(DUPLICATE_CLASS_WORDING, kind)
    ? DUPLICATE_CLASS_WORDING[kind]
    : DUPLICATE_CLASS_WORDING.unclassified;
}

const duplicateClassesApi = {
  EVIDENCE_TIERS,
  MAX_DUPLICATE_SET_SIZE,
  DUPLICATE_CLASS_WORDING,
  recordVerdict,
  sharedKeyOf,
  classifyDuplicateGroup,
  duplicateClassWording,
  MERGE_OFFER_KINDS,
  mergeOfferKindOf,
  SAFE_PART_FIRST_REASON,
  JOINED_GROUP_NOTE,
  SAFE_PART_OFFERED_NOTE
};

if (typeof module !== 'undefined' && module.exports) module.exports = duplicateClassesApi;
// Extend the shared namespace in place rather than rebuilding it. Ten files capture this
// object once at load time, and a capture taken before a later core module loads would be
// frozen forever if this replaced the object instead of mutating it.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, duplicateClassesApi);
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(this);
