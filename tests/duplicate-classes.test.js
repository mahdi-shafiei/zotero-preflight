const test = require('node:test');
const assert = require('node:assert/strict');

const {
  EVIDENCE_TIERS,
  MAX_DUPLICATE_SET_SIZE,
  DUPLICATE_CLASS_WORDING,
  recordVerdict,
  classifyDuplicateGroup,
  duplicateClassWording
} = require('../plugin/core/duplicate-classes');

// Measured on the maintainer's library: 2,540 of the 2,545 duplicate sets Zotero flags span more than
// one item type, and Zotero's merge pane refuses every one of them
// (`pane.item.duplicates.onlySameItemType`). Detection, display and selection are all type-blind --
// only merging is not -- so these sets are shown to the user and cannot be acted on.
//
// This module says what a group IS. It does not decide what to write: the TIER it reports is what
// the plan builder gates a write on: where a registry can answer, a heuristic must not decide, so
// an authority settles a question the registries can answer rather than a heuristic guessing it.
//
//   tier 1 REGISTRAR  the record's own DOI prefix was minted by a preprint server's registrar.
//                     That is the registrar stating what the identifier is, not an inference.
//   tier 2 LINKAGE    a registry confirms preprint X was published as Y (arXiv's `arxiv:doi`,
//                     Crossref, OpenAlex). Needs a lookup, so it is supplied, never assumed.
//   tier 3 INFERRED   read off the record's other fields. Enough to report, never enough to write.
//
// Absence is never promotion: no linkage means unknown, not "unpublished"
// (`core/arxiv.js:62` -- "Absence here is not evidence that there is no published version").

const item = (itemType, fields = {}) => ({ key: fields.key || 'K', libraryID: 1, itemType, ...fields });

// ------------------------------------------------------------------ one record at a time

test('a registrar DOI prefix is tier 1, whatever the declared type says', () => {
  const verdict = recordVerdict(item('conferencePaper', { DOI: '10.48550/arXiv.2206.14858' }));
  assert.equal(verdict.says, 'preprint');
  assert.equal(verdict.tier, EVIDENCE_TIERS.REGISTRAR);
  assert.match(verdict.why.join(' '), /registrar/i);
});

// The distinction that decides the repair. Library-wide, 3,654 records typed journalArticle or
// conferencePaper carry a preprint-registrar DOI -- but 2,017 of them also carry a real venue,
// volume or pages. Those are published papers holding the arXiv DOI the user captured: the TYPE is
// right and the DOI is the preprint's, which is the opposite repair. Only the 1,637 with no
// published evidence are mis-typing candidates.
test('CONTROL: a registrar DOI plus a real venue is a published paper, not a mis-typed one', () => {
  const verdict = recordVerdict(item('conferencePaper', {
    DOI: '10.48550/arXiv.2206.14858',
    proceedingsTitle: 'Advances in Neural Information Processing Systems',
    pages: '1-12'
  }));
  assert.equal(verdict.says, 'published');
  assert.notEqual(verdict.says, 'preprint');
});

// The Connector's signature, visible in the data: it writes publicationTitle "arXiv" on a record it
// also types journalArticle. A server name is not a journal.
test('a venue that names a preprint server is not a venue', () => {
  const verdict = recordVerdict(item('journalArticle', {
    DOI: '10.48550/arXiv.1703.03864',
    publicationTitle: 'arXiv'
  }));
  assert.equal(verdict.says, 'preprint');
  assert.equal(verdict.tier, EVIDENCE_TIERS.REGISTRAR);
});

// bioRxiv's records name their publisher, Cold Spring Harbor Laboratory, and capture tools write it
// into the venue field. Over a 5,891-record collection, 64 journalArticle records carry it as their
// venue ("Cold Spring Harbor Laboratory", "... Press", "... Preprints"), and every one holds a dated
// bioRxiv DOI: the publisher's name stands where a journal's would, as "arXiv" does above.
test('bioRxiv\'s publisher named as the venue is not a venue', () => {
  for (const venue of ['Cold Spring Harbor Laboratory', 'Cold Spring Harbor Laboratory Press', 'Cold Spring Harbor Laboratory Preprints']) {
    const verdict = recordVerdict(item('journalArticle', { DOI: '10.1101/2023.03.15.532863', publicationTitle: venue }));
    assert.equal(verdict.says, 'preprint', venue);
    assert.equal(verdict.tier, EVIDENCE_TIERS.REGISTRAR, venue);
  }
});

test('CONTROL: a Cold Spring Harbor journal or symposium is a real venue', () => {
  for (const venue of ['Cold Spring Harbor Perspectives in Biology', 'Cold Spring Harbor Symposia on Quantitative Biology']) {
    const verdict = recordVerdict(item('journalArticle', { DOI: '10.1101/2023.03.15.532863', publicationTitle: venue }));
    assert.equal(verdict.says, 'published', venue);
  }
});

test('a code-host url with no paper evidence is software, at tier 3', () => {
  const verdict = recordVerdict(item('computerProgram', { url: 'https://github.com/acme/thing' }));
  assert.equal(verdict.says, 'software');
  assert.equal(verdict.tier, EVIDENCE_TIERS.INFERRED);
});

// The trap the measurement surfaced before any code was written: Zenodo is a general-purpose
// repository and this library's computerProgram records carry 10.5281 DOIs. Reading that prefix as
// preprint evidence would turn "never merge" into "fix the type and merge".
test('CONTROL: a Zenodo DOI does not make a software record a preprint', () => {
  const verdict = recordVerdict(item('computerProgram', {
    DOI: '10.5281/zenodo.21703792',
    url: 'https://github.com/acme/thing'
  }));
  assert.equal(verdict.says, 'software');
});

test('a record with nothing to go on says so rather than guessing', () => {
  const verdict = recordVerdict(item('document', {}));
  assert.equal(verdict.says, 'unknown');
  assert.equal(verdict.tier, EVIDENCE_TIERS.NONE);
});

test('a preprint-typed record carrying preprint evidence needs no correction', () => {
  const verdict = recordVerdict(item('preprint', { DOI: '10.48550/arXiv.2206.14858' }));
  assert.equal(verdict.says, 'preprint');
  assert.equal(verdict.contradicted, false);
});

test('a conferencePaper that is really a preprint is marked contradicted', () => {
  const verdict = recordVerdict(item('conferencePaper', { DOI: '10.48550/arXiv.2206.14858' }));
  assert.equal(verdict.contradicted, true);
});

// ------------------------------------------------------------------ the group

test('a same-type group is left exactly as it was', () => {
  const group = classifyDuplicateGroup([
    item('journalArticle', { key: 'A', DOI: '10.1038/x', publicationTitle: 'Nature' }),
    item('journalArticle', { key: 'B', DOI: '10.1038/x', publicationTitle: 'Nature' })
  ]);
  assert.equal(group.kind, 'sameType');
  assert.equal(group.mergeable, true);
  assert.deepEqual(group.typeChanges, []);
});

// 1,137 conferencePaper and 500 journalArticle records in this library are preprints wearing
// another type. Fixing the type is a tier-1 proposal; the merge follows on the next scan, once the
// group is same-type, because applyAction saves the touched items AFTER running every change
// (health-runtime.js:212) and a merge in the same action would see an unsaved type.
test('a mis-typed member yields a type correction and no merge', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2205.13504' }),
    item('conferencePaper', { key: 'B', DOI: '10.48550/arXiv.2205.13504' })
  ]);
  assert.equal(group.kind, 'wrongType');
  assert.equal(group.mergeable, false, 'the merge is a separate action on a later scan');
  assert.equal(group.typeChanges.length, 1);
  assert.deepEqual(
    { from: group.typeChanges[0].fromType, to: group.typeChanges[0].toType, tier: group.typeChanges[0].tier },
    { from: 'conferencePaper', to: 'preprint', tier: EVIDENCE_TIERS.REGISTRAR }
  );
});

test('a preprint beside a genuinely published version converts no type, without linkage', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2009.04544' }),
    item('journalArticle', { key: 'B', DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'Journal of Computational Physics' })
  ]);
  assert.equal(group.kind, 'preprintAndPublished');
  assert.equal(group.mergeable, false);
  assert.deepEqual(group.typeChanges, [], 'its repair is a merge into the published record');
  assert.equal(group.tier, EVIDENCE_TIERS.INFERRED);
});

// The published record is kept and the preprint merged into it (core/duplicate-classes.js
// MERGE_OFFER_KINDS.merges), so a confirmed linkage raises the tier and converts nothing: turning the
// preprint into a second published record is the two-step repair that merge replaced.
test('with the linkage confirmed, the same group is tier 2 and still converts no type', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2009.04544' }),
    item('journalArticle', { key: 'B', DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'Journal of Computational Physics' })
  ], { confirmedPublishedDois: new Set(['10.1016/j.jcp.2022.111722']) });

  assert.equal(group.kind, 'preprintAndPublished');
  assert.equal(group.tier, EVIDENCE_TIERS.LINKAGE);
  assert.deepEqual(group.typeChanges, []);
});

// Class C, 405 sets. The code is a distinct artifact of the same work, so no amount of evidence
// makes this a merge -- and a software member vetoes the whole group, because merging the set would
// take the software with it.
test('a software member makes the whole group unmergeable, and proposes no type change', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2304.04662' }),
    item('journalArticle', { key: 'B', DOI: '10.1088/2632-2153/acdb30', publicationTitle: 'Machine Learning: Science and Technology' }),
    item('computerProgram', { key: 'C', url: 'https://github.com/acme/selformer' })
  ], { confirmedPublishedDois: new Set(['10.1088/2632-2153/acdb30']) });

  assert.equal(group.kind, 'distinctArtifact');
  assert.equal(group.mergeable, false);
  assert.deepEqual(group.typeChanges, [], 'not even a confirmed linkage converts anything here');
});

test('CONTROL: a group nothing can be said about is unclassified, not forced into a class', () => {
  const group = classifyDuplicateGroup([
    item('document', { key: 'A' }),
    item('webpage', { key: 'B' })
  ]);
  assert.equal(group.kind, 'unclassified');
  assert.equal(group.mergeable, false);
  assert.deepEqual(group.typeChanges, []);
});

test('every member is reported with its own verdict, so a preview can explain itself', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2205.13504' }),
    item('conferencePaper', { key: 'B', DOI: '10.48550/arXiv.2205.13504' })
  ]);
  assert.equal(group.members.length, 2);
  for (const member of group.members) {
    assert.equal(typeof member.declaredType, 'string');
    assert.equal(typeof member.says, 'string');
    assert.ok(Array.isArray(member.why));
  }
});

test('CONTROL: an empty or single-member group is never a finding', () => {
  for (const members of [[], [item('journalArticle', {})]]) {
    const group = classifyDuplicateGroup(members);
    assert.equal(group.kind, 'sameType');
    assert.deepEqual(group.typeChanges, []);
  }
});

// A conversion must never target the type the record already has, which would write nothing and
// preview a change that is not one.
test('CONTROL: no type change is proposed that targets the declared type', () => {
  const group = classifyDuplicateGroup([
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.1' }),
    item('preprint', { key: 'B', DOI: '10.48550/arXiv.1' })
  ]);
  for (const change of group.typeChanges) {
    assert.notEqual(change.fromType, change.toType);
  }
});

// ------------------------------------------------------------------ the match key

// The linkage is matched by DOI, and the two sides of that comparison arrive from different
// places: the item's DOI is whatever Zotero stored, and the set's members are whatever the
// supplier handed over. Zotero stores a DOI in several forms -- bare, `doi:`-prefixed, or as a
// doi.org URL, in any case -- and a registry answers in its own. So BOTH sides have to go through
// one key function, or the set silently never matches and tier 2 reports instead of proposing,
// which is the defect this work exists to fix: a registry-linked pair reported, never offered. A
// mismatch here is invisible: it looks exactly like "no registry knew".
const linkedPair = (itemDoi, setDoi) => classifyDuplicateGroup([
  item('preprint', { key: 'A', DOI: '10.48550/arXiv.2009.04544' }),
  item('journalArticle', { key: 'B', DOI: itemDoi, publicationTitle: 'Journal of Computational Physics' })
], { confirmedPublishedDois: new Set([setDoi]) });

test('a linkage is matched whichever form either side stores the DOI in', () => {
  const forms = [
    ['10.1016/j.jcp.2022.111722', '10.1016/j.jcp.2022.111722'],
    ['https://doi.org/10.1016/J.JCP.2022.111722', '10.1016/j.jcp.2022.111722'],
    ['http://dx.doi.org/10.1016/j.jcp.2022.111722', '10.1016/j.jcp.2022.111722'],
    ['doi:10.1016/j.jcp.2022.111722', '10.1016/j.jcp.2022.111722'],
    ['10.1016/J.JCP.2022.111722', '10.1016/j.jcp.2022.111722'],
    // And the other direction: a caller that hands over a registry's answer verbatim.
    ['10.1016/j.jcp.2022.111722', 'https://doi.org/10.1016/j.jcp.2022.111722'],
    ['10.1016/j.jcp.2022.111722', '10.1016/J.JCP.2022.111722'],
    ['10.1016/j.jcp.2022.111722', '  10.1016/j.jcp.2022.111722  ']
  ];
  for (const [itemDoi, setDoi] of forms) {
    const group = linkedPair(itemDoi, setDoi);
    assert.equal(group.tier, EVIDENCE_TIERS.LINKAGE, `item ${itemDoi} / set ${setDoi}`);
  }
});

// The control the forgiving half needs: a key that matched everything would promote every
// preprint-beside-published group to tier 2 on no evidence at all.
test('CONTROL: the key does not collapse DOIs that differ', () => {
  const distinct = [
    '10.1016/j.jcp.2022.111723',
    '10.1016/j.jcp.2022.11172',
    '10.1017/j.jcp.2022.111722',
    // A version suffix is part of the identifier, not noise: core/health's normalizeDoi strips a
    // bioRxiv-shaped version and deliberately keeps any other trailing vN
    // (tests/ported-rules.test.js). Stripping it here would match two different registrations.
    '10.1016/j.jcp.2022.111722v1',
    ''
  ];
  for (const setDoi of distinct) {
    const group = linkedPair('10.1016/j.jcp.2022.111722', setDoi);
    assert.equal(group.tier, EVIDENCE_TIERS.INFERRED, setDoi || '(empty)');
  }
});

// ------------------------------------------------------------------ the words a person reads

// A refused group's kind is a machine name. The health scan once put it straight into the preview,
// which read "preprintAndPublished; not offered as a merge" while the Reconcile Duplicates command
// said the same verdict in words. One table now holds the words for every kind, and both commands
// read it. The kind itself stays in the evidence, where a reader who wants it can see it.
//
// One fixture per class the classifier REFUSES to merge, reached through the classifier itself:
// a kind added later with no wording is caught here by reaching it, not by a list someone keeps.
const REFUSED_GROUPS = {
  distinctArtifact: () => [
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2304.04662' }),
    item('computerProgram', { key: 'B', url: 'https://github.com/acme/selformer' })
  ],
  wrongType: () => [
    item('preprint', { key: 'A', DOI: '10.48550/arXiv.2205.13504' }),
    item('conferencePaper', { key: 'B', DOI: '10.48550/arXiv.2205.13504' })
  ],
  preprintAndPublished: () => [
    item('preprint', { key: 'A', DOI: '10.1016/j.jcp.2022.111722' }),
    item('journalArticle', { key: 'B', DOI: '10.1016/j.jcp.2022.111722', publicationTitle: 'Journal of Computational Physics' })
  ],
  dataDefect: () => Array.from({ length: MAX_DUPLICATE_SET_SIZE + 1 }, (_, n) => (
    item('journalArticle', { key: `D${n}`, DOI: '10.48550/arXiv.2505.06589' })
  )),
  unclassified: () => [item('document', { key: 'A' }), item('webpage', { key: 'B' })]
};

// A camelCase token is what an internal kind looks like in prose. Proven on the string that
// shipped, so a regex that matched nothing could not pass the checks below by accident.
const MACHINE_NAME_RX = /\b[a-z]+[A-Z][A-Za-z]*\b/;

test('CONTROL: the machine-name check catches the wording the scan used to show', () => {
  assert.match('preprintAndPublished; not offered as a merge', MACHINE_NAME_RX);
  assert.doesNotMatch('Preprint beside a published version', MACHINE_NAME_RX);
});

for (const [kind, build] of Object.entries(REFUSED_GROUPS)) {
  test(`a refused ${kind} group has words of its own for a person`, () => {
    const classified = classifyDuplicateGroup(build());
    assert.equal(classified.kind, kind, 'the fixture must reach the class it is named for');
    assert.equal(classified.mergeable, false);

    assert.ok(Object.hasOwn(DUPLICATE_CLASS_WORDING, kind), `${kind} would fall back to another class's words`);
    const wording = duplicateClassWording(kind);
    for (const text of [wording.title, wording.why]) {
      assert.ok(text.trim().length > 0);
      assert.doesNotMatch(text, MACHINE_NAME_RX, `${kind}: "${text}"`);
    }
  });
}

test('no two classes share a title, so the preview can tell them apart', () => {
  const titles = Object.keys(REFUSED_GROUPS).map((kind) => duplicateClassWording(kind).title);
  assert.equal(new Set(titles).size, titles.length, titles.join(' | '));
});

test('a kind with no wording reads as the different-types report rather than as its name', () => {
  assert.deepEqual(duplicateClassWording('notAKind'), duplicateClassWording('unclassified'));
});
