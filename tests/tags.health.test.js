const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

test('tag health proposes safe normalization and reports noisy tags', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [
      {
        key: 'A',
        id: 10,
        libraryID: 1,
        title: 'Paper',
        DOI: '10.1/a',
        date: '2024',
        publicationTitle: 'Journal',
        tags: [' review ', 'Review', 'machine-learning', 'Machine Learning', '', 'https://example.test', { tag: 'automatic', type: 1 }],
        collections: [1],
        attachments: []
      }
    ]
  });

  const tagIssues = plan.issues.filter((issue) => issue.category === 'tags');
  assert.ok(tagIssues.some((issue) => /whitespace/i.test(issue.title)));
  assert.ok(tagIssues.some((issue) => /case/i.test(issue.title)));
  assert.ok(tagIssues.some((issue) => /near/i.test(issue.title)));
  assert.ok(tagIssues.some((issue) => /empty/i.test(issue.title)));
  assert.ok(tagIssues.some((issue) => /URL/i.test(issue.title)));
  assert.ok(tagIssues.some((issue) => /automatic/i.test(issue.title)));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'removeTags')));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'addTags')));
});
