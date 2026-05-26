const test = require('node:test');
const assert = require('node:assert/strict');

const { buildMetadataUpdatePlan, METADATA_UPDATE_FIELDS } = require('../plugin/core/metadata');

test('buildMetadataUpdatePlan writes only safe nonblank OpenAlex fields', () => {
  const plan = buildMetadataUpdatePlan(
    { title: 'Old', DOI: '', url: '', extra: 'curated' },
    {
      title: 'New',
      DOI: '10.1000/test',
      url: '',
      publicationTitle: 'Journal',
      extra: 'must not be changed',
      itemType: 'journalArticle',
      deleted: true
    },
    { overwrite: true }
  );

  assert.deepEqual(plan.fields, {
    title: 'New',
    DOI: '10.1000/test',
    publicationTitle: 'Journal'
  });
  assert.equal(plan.changed, true);
  assert.ok(METADATA_UPDATE_FIELDS.includes('DOI'));
  assert.equal(METADATA_UPDATE_FIELDS.includes('extra'), false);
});

test('buildMetadataUpdatePlan can preserve curated nonblank fields', () => {
  const plan = buildMetadataUpdatePlan(
    { title: 'Curated Title', DOI: '', publicationTitle: 'Local Journal' },
    { title: 'OpenAlex Title', DOI: '10.1000/test', publicationTitle: 'External Journal' },
    { overwrite: false }
  );

  assert.deepEqual(plan.fields, { DOI: '10.1000/test' });
  assert.equal(plan.changed, true);
});

test('buildMetadataUpdatePlan includes creators only when provided', () => {
  const plan = buildMetadataUpdatePlan(
    { title: 'Paper' },
    {
      title: 'Paper',
      creators: [
        { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }
      ]
    },
    { overwrite: true }
  );

  assert.deepEqual(plan.creators, [
    { firstName: 'Ada', lastName: 'Lovelace', creatorType: 'author' }
  ]);
  assert.equal(plan.changed, true);
});
