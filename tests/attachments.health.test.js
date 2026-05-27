const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

test('attachment health reports duplicate PDFs, missing files, standalone PDFs, and short indexed text', async () => {
  const longText = 'The same paper content. '.repeat(20);
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [
      {
        key: 'A',
        id: 10,
        libraryID: 1,
        title: 'A',
        DOI: '10.1/a',
        date: '2024',
        publicationTitle: 'Journal',
        tags: [],
        collections: [1],
        attachments: [
          { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: longText, size: 100, fileExists: true },
          { key: 'PB', id: 101, parentItemID: 10, contentType: 'application/pdf', text: longText.toUpperCase(), size: 200, fileExists: true },
          { key: 'PC', id: 102, parentItemID: 10, contentType: 'application/pdf', text: 'too short', size: 20, fileExists: false },
          { key: 'PD', id: 103, parentItemID: 10, contentType: 'application/pdf', text: '', size: 30, fileExists: true }
        ]
      },
      {
        key: 'S',
        id: 20,
        libraryID: 1,
        itemType: 'attachment',
        title: 'Standalone',
        attachmentContentType: 'application/pdf',
        parentItemID: null,
        tags: []
      }
    ]
  });

  const attachmentIssues = plan.issues.filter((issue) => issue.category === 'attachments');
  assert.ok(attachmentIssues.some((issue) => /duplicate PDF/i.test(issue.title)));
  assert.ok(attachmentIssues.some((issue) => /missing file/i.test(issue.title)));
  assert.ok(attachmentIssues.some((issue) => /standalone PDF/i.test(issue.title)));
  assert.ok(attachmentIssues.some((issue) => /full-text/i.test(issue.title)));
  assert.ok(attachmentIssues.some((issue) => /missing full-text/i.test(issue.title)));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'mergeAttachmentMetadata')));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'reportOnly' && /missing file/i.test(change.reason))));
});
