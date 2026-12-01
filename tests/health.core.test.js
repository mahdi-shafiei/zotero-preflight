const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ALLOWED_ACTION_KINDS,
  createHealthScan,
  createRepairPlan,
  findDuplicateCandidateGroups,
  validateRepairPlan
} = require('../plugin/core/health');

test('createRepairPlan validates schema and summarizes issues by category', () => {
  const plan = createRepairPlan({
    id: 'scan-1',
    scope: { kind: 'selection', libraryID: 1, itemCount: 2 },
    issues: [
      {
        id: 'issue-1',
        category: 'metadata',
        severity: 'warning',
        itemRefs: [{ key: 'A', libraryID: 1 }],
        title: 'Missing DOI',
        detail: 'The item has no DOI.',
        evidence: { field: 'DOI' },
        actionIDs: ['action-1']
      },
      {
        id: 'issue-2',
        category: 'tags',
        severity: 'info',
        itemRefs: [{ key: 'B', libraryID: 1 }],
        title: 'Tag whitespace',
        detail: 'A tag has surrounding whitespace.',
        evidence: { tag: ' review ' },
        actionIDs: ['action-2']
      }
    ],
    actions: [
      {
        id: 'action-1',
        category: 'metadata',
        risk: 'safe',
        label: 'Report missing DOI',
        itemRefs: [{ key: 'A', libraryID: 1 }],
        changes: [{ kind: 'reportOnly', reason: 'missing DOI' }]
      },
      {
        id: 'action-2',
        category: 'tags',
        risk: 'safe',
        label: 'Normalize tag whitespace',
        itemRefs: [{ key: 'B', libraryID: 1 }],
        changes: [
          { kind: 'removeTags', itemRef: { key: 'B', libraryID: 1 }, tags: [' review '] },
          { kind: 'addTags', itemRef: { key: 'B', libraryID: 1 }, tags: ['review'] }
        ]
      }
    ]
  });

  assert.deepEqual(plan.summary, {
    issueCount: 2,
    actionCount: 2,
    byCategory: { metadata: 1, tags: 1 }
  });
  assert.equal(validateRepairPlan(plan), true);
});

test('validateRepairPlan rejects unsafe action kinds', () => {
  const unsafe = createRepairPlan({
    id: 'scan-unsafe',
    scope: { kind: 'selection', libraryID: 1, itemCount: 1 },
    issues: [],
    actions: [
      {
        id: 'erase',
        category: 'attachments',
        risk: 'dangerous',
        label: 'Erase file',
        itemRefs: [{ key: 'A', libraryID: 1 }],
        changes: [{ kind: 'eraseTx', itemRef: { key: 'A', libraryID: 1 } }]
      }
    ],
    validate: false
  });

  assert.throws(() => validateRepairPlan(unsafe), /unsupported repair action kind: eraseTx/);
  assert.equal(ALLOWED_ACTION_KINDS.includes('eraseTx'), false);
});

test('createHealthScan reports metadata, tag, citation-key, duplicate, attachment, and organization issues', async () => {
  const longText = 'A paper about content duplicate detection. '.repeat(10);
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    options: { reviewCollectionName: 'Paper Reconciler Review' },
    items: [
      {
        key: 'A',
        id: 10,
        libraryID: 1,
        itemType: 'journalArticle',
        title: 'Same Paper',
        DOI: ' DOI:10.1000/ABC ',
        date: '',
        publicationTitle: '',
        extra: 'Citation Key: dup',
        tags: [' review ', 'https://example.test'],
        collections: [],
        attachments: [
          { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: longText, size: 100 }
        ]
      },
      {
        key: 'B',
        id: 20,
        libraryID: 1,
        itemType: 'journalArticle',
        title: 'Same Paper',
        DOI: '10.1000/abc',
        date: '2024',
        publicationTitle: 'Journal',
        extra: 'Citation Key: dup',
        tags: [],
        collections: [1],
        attachments: [
          { key: 'PB', id: 101, parentItemID: 20, contentType: 'application/pdf', text: longText.toUpperCase(), size: 200 }
        ]
      },
      {
        key: 'C',
        id: 30,
        libraryID: 1,
        itemType: 'attachment',
        title: 'Standalone PDF',
        attachmentContentType: 'application/pdf',
        parentItemID: null,
        tags: [],
        collections: []
      }
    ]
  });

  const categories = new Set(plan.issues.map((issue) => issue.category));
  assert.ok(categories.has('metadata'));
  assert.ok(categories.has('tags'));
  assert.ok(categories.has('citationKeys'));
  assert.ok(categories.has('duplicates'));
  assert.ok(categories.has('attachments'));
  assert.ok(categories.has('organization'));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'setFields' && change.fields.DOI === '10.1000/abc')));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'mergeDuplicateItems')));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'mergeAttachmentMetadata')));
  assert.equal(validateRepairPlan(plan), true);
});

test('findDuplicateCandidateGroups uses identifier/title buckets instead of all-pairs comparison', () => {
  const items = [];
  for (let i = 0; i < 100000; i += 1) {
    items.push({
      key: `K${i}`,
      libraryID: 1,
      title: `Unique Paper ${i}`,
      DOI: `10.1000/${i}`,
      date: '2024'
    });
  }
  items.push({ key: 'D1', libraryID: 1, title: 'Shared', DOI: '10.999/shared', date: '2024' });
  items.push({ key: 'D2', libraryID: 1, title: 'Shared', DOI: '10.999/shared', date: '2025' });

  const groups = findDuplicateCandidateGroups(items, { maxBucketSize: 100 });

  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['D1', 'D2']);
});

test('findDuplicateCandidateGroups honors duplicate threshold option', () => {
  // Three content words, or the title earns no weight and both thresholds return 0.
  const items = [
    { key: 'A', libraryID: 1, title: 'Shared Discriminating Title', DOI: '', date: '2024' },
    { key: 'B', libraryID: 1, title: 'Shared Discriminating Title', DOI: '', date: '2024' }
  ];

  assert.equal(findDuplicateCandidateGroups(items, { threshold: 8 }).length, 1);
  assert.equal(findDuplicateCandidateGroups(items, { threshold: 9 }).length, 0);
});

test('findDuplicateCandidateGroups indexes available abstracts without all-pairs comparison', () => {
  const abstract = 'This abstract has enough content to safely identify the same record across differently titled Zotero items. '.repeat(2);
  const items = [
    { key: 'A', libraryID: 1, title: 'Working paper title', DOI: '', date: '2021', abstractNote: abstract },
    { key: 'B', libraryID: 1, title: 'Journal paper title', DOI: '', date: '2024', abstractNote: abstract.toUpperCase() },
    { key: 'C', libraryID: 1, title: 'Different item', DOI: '', date: '2024', abstractNote: 'Different abstract '.repeat(20) }
  ];

  const groups = findDuplicateCandidateGroups(items, { maxBucketSize: 100 });

  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['A', 'B']);
});

test('metadata health reports OpenAlex mismatches and preprint publication candidates', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [
      {
        key: 'A',
        libraryID: 1,
        title: 'Published paper',
        DOI: '10.1000/published',
        openAlexDoi: '10.1000/different',
        date: '2024',
        publicationTitle: 'Journal',
        // A link a reader follows to the preprint. Zotero's own `arXiv:` line in Extra records where
        // the work was posted and is not reported (tests/venue-and-provenance.test.js).
        url: 'https://arxiv.org/abs/2401.12345',
        tags: [],
        collections: [1],
        attachments: []
      }
    ]
  });

  const metadataIssues = plan.issues.filter((issue) => issue.category === 'metadata');
  assert.ok(metadataIssues.some((issue) => /OpenAlex mismatch/i.test(issue.title)));
  assert.ok(metadataIssues.some((issue) => /preprint/i.test(issue.title)));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'reportOnly' && /OpenAlex DOI/i.test(change.reason))));
});

test('organization health reports import-inbox candidates', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [
      {
        key: 'A',
        libraryID: 1,
        title: 'Imported paper',
        DOI: '10.1000/imported',
        date: '2024',
        publicationTitle: 'Journal',
        tags: ['imported'],
        collections: [],
        attachments: []
      }
    ]
  });

  assert.ok(plan.issues.some((issue) => issue.category === 'organization' && /import inbox/i.test(issue.title)));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'addTags' && change.tags.includes('Paper Reconciler Review'))));
});

test('createHealthScan yields during large scans without dropping issues', async () => {
  let yieldCount = 0;
  const items = Array.from({ length: 55 }, (_, index) => ({
    key: `I${index}`,
    libraryID: 1,
    title: `Paper ${index}`,
    DOI: '',
    date: '',
    publicationTitle: '',
    tags: [],
    collections: []
  }));

  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    options: {
      yieldEvery: 10,
      onYield: async () => { yieldCount += 1; }
    },
    items
  });

  assert.equal(yieldCount >= 5, true);
  assert.equal(plan.issues.some((issue) => issue.title === 'Missing DOI'), true);
});

test('createHealthScan caps retained issues and actions for very noisy large scans', async () => {
  const items = Array.from({ length: 50 }, (_, index) => ({
    key: `NOISY${index}`,
    libraryID: 1,
    title: '',
    DOI: '',
    date: '',
    publicationTitle: '',
    tags: [' https://example.test '],
    collections: []
  }));

  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    options: { maxIssues: 25, maxActions: 25 },
    items
  });

  // The caps are per rule (tests/cap-shared-by-rule.test.js): a whole-plan budget let the rules
  // that run first crowd out every later one. So the bound is per rule, and the plan as a whole is
  // bounded by the number of rules times the cap.
  const perRule = new Map();
  for (const action of plan.actions) {
    const rule = `${action.category} / ${action.label}`;
    perRule.set(rule, (perRule.get(rule) || 0) + 1);
  }
  for (const [rule, count] of perRule) assert.ok(count <= 25, `${rule} kept ${count}`);
  assert.ok(plan.actions.length <= 25 * plan.summary.byRule.length);
  assert.ok(plan.issues.length <= 25 * plan.summary.byRule.length);
  assert.equal(plan.truncated, true);
  assert.equal(plan.summary.truncated, true);
});
