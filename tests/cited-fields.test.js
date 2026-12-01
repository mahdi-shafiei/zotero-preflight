const test = require('node:test');
const assert = require('node:assert/strict');

const { CITED_FIELDS, citedFieldsOf } = require('../plugin/core/cited-fields');
const { deriveCitedFields, STANDARDS_REQUIRED } = require('../scripts/cited-fields');
const measurement = require('./fixtures/cited-fields-measurement.json');

// The table of cited fields is the rule applied to a measurement (scripts/cited-fields.js), so it is
// derived again here: an edit to either the table or the rule that the other does not share fails.

test('the measurement holds every citable type, rendered through 17 styles', () => {
  assert.equal(measurement.styles.length, 17);
  assert.equal(Object.keys(measurement.types).length, 37);
  const title = measurement.types.journalArticle.fields.find((entry) => entry.field === 'title');
  assert.equal(title.styles, 17, 'every style prints an article\'s title');
});

test('the table is the rule applied to the measurement', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(CITED_FIELDS)), deriveCitedFields(measurement));
});

test('a field most styles print is cited, and one no style prints is not', () => {
  assert.ok(citedFieldsOf('journalArticle').fields.includes('volume'));
  assert.ok(!citedFieldsOf('journalArticle').fields.includes('ISSN'));
  assert.ok(!citedFieldsOf('book').fields.includes('language'));
});

test('a field most standards require is cited where no style can print it', () => {
  const styles = (field) => measurement.types.patent.fields.find((entry) => entry.field === field).styles;
  assert.equal(styles('assignee'), 0, 'no CSL mapping, so no style prints it');
  assert.ok(citedFieldsOf('patent').fields.includes('assignee'));
  assert.ok(citedFieldsOf('patent').fields.includes('country'));
  assert.ok(citedFieldsOf('conferencePaper').fields.includes('conferenceName'));
});

test('a field is named as its type names it, with its base field beside it', () => {
  assert.ok(citedFieldsOf('thesis').fields.includes('university'));
  assert.equal(citedFieldsOf('thesis').baseFields.university, 'publisher');
  assert.equal(citedFieldsOf('bookSection').baseFields.bookTitle, 'publicationTitle');
});

test('CONTROL: the rule refuses a required field its type does not have', () => {
  const doctored = { styles: measurement.styles, types: { patent: { fields: [], roles: [] } } };
  assert.ok(STANDARDS_REQUIRED.patent.assignee);
  assert.throws(() => deriveCitedFields(doctored), /patent has no field assignee/);
});

test('a type the table does not hold has no cited fields', () => {
  assert.deepEqual(citedFieldsOf('note'), { fields: [], baseFields: {}, roles: [] });
});
