const test = require('node:test');
const assert = require('node:assert/strict');

const { createDuplicateRepairPlan } = require('../plugin/modules/duplicates');

function makeItem({ key, id, title, DOI = '', date = '', libraryID = 1, attachments = [] }) {
  return {
    key,
    id,
    libraryID,
    attachments,
    getField(field) {
      return { title, DOI, date, year: date }[field] || '';
    },
    isRegularItem: () => true,
    isTopLevelItem: () => true
  };
}

test('createDuplicateRepairPlan previews existing merge behavior including PDF cleanup evidence', async () => {
  const longText = 'Duplicate PDF content. '.repeat(20);
  const survivor = makeItem({
    key: 'A',
    id: 10,
    title: 'Same',
    DOI: '10.1/x',
    attachments: [
      { key: 'PA', id: 100, parentItemID: 10, contentType: 'application/pdf', text: longText, size: 100 }
    ]
  });
  const duplicate = makeItem({
    key: 'B',
    id: 20,
    title: 'Same',
    DOI: '10.1/x',
    attachments: [
      { key: 'PB', id: 101, parentItemID: 20, contentType: 'application/pdf', text: longText.toUpperCase(), size: 200 }
    ]
  });

  const plan = await createDuplicateRepairPlan([survivor, duplicate], { scope: { kind: 'selection', libraryID: 1 } });

  assert.equal(plan.summary.issueCount, 1);
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].changes[0].kind, 'mergeDuplicateItems');
  assert.deepEqual(plan.actions[0].changes[0].survivor, { key: 'A', libraryID: 1 });
  assert.deepEqual(plan.actions[0].changes[0].mergeFrom, [{ key: 'B', libraryID: 1 }]);
  assert.ok(plan.actions[0].changes.some((change) => change.kind === 'mergeAttachmentMetadata'));
  assert.ok(plan.issues[0].detail.includes('Duplicate group'));
});

test('createDuplicateRepairPlan does not create actions for singleton selections', async () => {
  const plan = await createDuplicateRepairPlan([
    makeItem({ key: 'A', id: 10, title: 'Only', DOI: '10.1/only' })
  ], { scope: { kind: 'selection', libraryID: 1 } });

  assert.deepEqual(plan.summary, {
    issueCount: 0,
    actionCount: 0,
    byCategory: {}
  });
});
