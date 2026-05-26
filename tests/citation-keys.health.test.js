const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

test('citation-key health reports duplicate, missing, and malformed keys', async () => {
  const plan = await createHealthScan({
    scope: { kind: 'selection', libraryID: 1 },
    items: [
      {
        key: 'A',
        id: 10,
        libraryID: 1,
        title: 'Alpha Study',
        DOI: '10.1/a',
        date: '2024',
        publicationTitle: 'Journal',
        extra: 'Citation Key: duplicate',
        tags: [],
        collections: [1]
      },
      {
        key: 'B',
        id: 20,
        libraryID: 1,
        title: 'Beta Study',
        DOI: '10.1/b',
        date: '2024',
        publicationTitle: 'Journal',
        extra: 'Citation Key: duplicate',
        tags: [],
        collections: [1]
      },
      {
        key: 'C',
        id: 30,
        libraryID: 1,
        title: 'Gamma Study',
        DOI: '10.1/c',
        date: '2024',
        publicationTitle: 'Journal',
        extra: '',
        tags: [],
        collections: [1]
      },
      {
        key: 'D',
        id: 40,
        libraryID: 1,
        title: 'Delta Study',
        DOI: '10.1/d',
        date: '2024',
        publicationTitle: 'Journal',
        extra: 'Citation Key: bad key!',
        tags: [],
        collections: [1]
      }
    ]
  });

  const citationIssues = plan.issues.filter((issue) => issue.category === 'citationKeys');
  assert.ok(citationIssues.some((issue) => /duplicate/i.test(issue.title)));
  assert.ok(citationIssues.some((issue) => /missing/i.test(issue.title)));
  assert.ok(citationIssues.some((issue) => /malformed/i.test(issue.title)));
  assert.ok(plan.actions.some((action) => action.changes.some((change) => change.kind === 'appendExtraLine' && /^Citation Key:/.test(change.line))));
});
