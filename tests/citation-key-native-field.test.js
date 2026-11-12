const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// Zotero 10 has a real `citationKey` item field, and the citation-key rule read only Extra.
//
// From Zotero's own source, as shipped in 10.0.6's omni.ja: the bundled global schema (version 44)
// lists `citationKey` on 37 of its 40 item types -- every type but annotation, attachment and note
// -- and maps the CSL variable `citation-key` onto it. Zotero.Schema.migrateExtraFields moves a
// `Citation Key:` line out of Extra into that field after a schema update, and
// Zotero.Utilities.Internal.extractExtraFields promotes an Extra value only while the field is
// empty: the field is authoritative, and a line in Extra is the spelling it had before the field
// existed.
//
// Measured on the maintainer's library copy (184,924 regular, non-deleted records; global schema
// 44): 12,430 carry the native field, 155 carry a `Citation Key:` line in Extra, 109 carry both,
// and 54 of those 109 already hold two different keys. Reading Extra alone, the rule offered "Add
// citation key" on every one of the 12,321 records whose only key was native, and the write it
// offered -- a second key in Extra -- is exactly how a record ends up holding two.

const VALID_CITATION_KEY = /^[A-Za-z0-9:_-]+$/;

const record = (key, fields = {}) => ({
  key,
  id: key,
  libraryID: 1,
  itemType: 'journalArticle',
  deleted: false,
  title: `A distinct paper about subject ${key}`,
  date: '2024',
  DOI: `10.1/${key.toLowerCase()}`,
  publicationTitle: 'Journal',
  extra: '',
  citationKey: '',
  tags: [],
  collections: [1],
  ...fields
});

async function citationActions(items) {
  const plan = await createHealthScan({ items, scope: { kind: 'selection', libraryID: 1 } });
  return {
    actions: plan.actions.filter((action) => action.category === 'citationKeys'),
    issues: plan.issues.filter((issue) => issue.category === 'citationKeys')
  };
}

const writes = (actions) => actions.flatMap((action) => action.changes.filter((change) => change.kind !== 'reportOnly'));

test('a record whose key is in the native field is not offered another one', async () => {
  const { actions, issues } = await citationActions([record('A', { citationKey: 'smithDeepLearning2024' })]);
  assert.deepEqual(writes(actions), [], 'nothing may be written to a record that already has a key');
  assert.equal(issues.length, 0);
});

test('a missing key is proposed for the native field, not appended to Extra', async () => {
  const { actions, issues } = await citationActions([record('A')]);
  const changes = writes(actions);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, 'setFields');
  assert.deepEqual(Object.keys(changes[0].fields), ['citationKey']);
  assert.match(changes[0].fields.citationKey, VALID_CITATION_KEY);
  assert.equal(changes[0].overwrite, false, 'filling a blank field is not a replacement');
  assert.equal(actions[0].risk, 'review', 'still previewed and unticked by default');
  assert.equal(issues.length, 1);
  assert.match(issues[0].title, /missing/i);
});

test('CONTROL: a key held only in Extra still counts as a key', async () => {
  const { actions, issues } = await citationActions([record('A', { extra: 'Citation Key: smith2024' })]);
  assert.deepEqual(writes(actions), []);
  assert.equal(issues.length, 0);
});

test('a duplicate is found across the two places a key can live', async () => {
  const { actions, issues } = await citationActions([
    record('A', { citationKey: 'smith2024' }),
    record('B', { extra: 'Citation Key: smith2024' })
  ]);
  const duplicate = issues.find((issue) => /duplicate/i.test(issue.title));
  assert.ok(duplicate, 'one key in the field and the same key in Extra is a duplicate');
  assert.equal(duplicate.evidence.citationKey, 'smith2024');
  assert.deepEqual(writes(actions), [], 'a duplicate is reported, never rewritten');
});

// Zotero's precedence, not a choice made here: extractExtraFields leaves the Extra line in place
// once the field holds a value, so the field is the key Zotero uses.
test('when both places hold a key, the native field is the one judged', async () => {
  const { actions, issues } = await citationActions([
    record('A', { citationKey: 'smith2024', extra: 'Citation Key: bad key!' })
  ]);
  assert.deepEqual(writes(actions).filter((change) => change.kind === 'setFields'), [], 'the field key is kept');
  assert.equal(issues.filter((issue) => issue.title === 'Malformed citation key').length, 0, 'the Extra key is not judged');
  // Beside a well-formed field key, a malformed Extra key is superseded rather than a conflict
  // (citation-key-extra-line.test.js).
  assert.deepEqual(issues.map((issue) => issue.title), ['Superseded malformed citation key line']);
});

test('a malformed native key is offered a replacement, previewed as one', async () => {
  const { actions, issues } = await citationActions([record('A', { citationKey: 'bad key!' })]);
  const changes = writes(actions);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, 'setFields');
  assert.match(changes[0].fields.citationKey, VALID_CITATION_KEY);
  assert.equal(changes[0].overwrite, true, 'replacing a value the record has must say so in the preview');
  assert.match(issues[0].title, /malformed/i);
  assert.equal(issues[0].evidence.citationKey, 'bad key!');
});

test('a malformed key held only in Extra is replaced by filling the empty native field', async () => {
  const { actions } = await citationActions([record('A', { extra: 'Citation Key: bad key!' })]);
  const changes = writes(actions);
  // The second change removes the replaced line from Extra (citation-key-extra-line.test.js).
  assert.deepEqual(changes.map((change) => change.kind), ['setFields', 'removeExtraLines']);
  assert.equal(changes[0].overwrite, false, 'the native field is empty, so nothing is replaced');
});

test('a key the plugin wrote is not re-proposed on the next scan', async () => {
  const first = await citationActions([record('A'), record('B', { extra: 'Citation Key: bad key!' })]);
  const written = new Map(writes(first.actions)
    .filter((change) => change.kind === 'setFields')
    .map((change) => [change.itemRef.key, change.fields.citationKey]));
  assert.equal(written.size, 2);
  // B's malformed line went with the same action that wrote its new key.
  const second = await citationActions([
    record('A', { citationKey: written.get('A') }),
    record('B', { citationKey: written.get('B') })
  ]);
  assert.deepEqual(writes(second.actions), []);
  assert.deepEqual(second.issues, []);
});

test('a proposed key avoids one already held in the native field elsewhere', async () => {
  const { actions } = await citationActions([
    record('A', { title: 'Hydrogen exchange rates in algae', date: '2026', citationKey: 'hydrogen-exchange-rates-2026' }),
    record('B', { title: 'Hydrogen exchange rates in algae', date: '2026', DOI: '10.1/other' })
  ]);
  const proposed = writes(actions).map((change) => change.fields.citationKey);
  assert.equal(proposed.length, 1);
  assert.notEqual(proposed[0], 'hydrogen-exchange-rates-2026');
});

// The rule was the only producer of `appendExtraLine`, so the kind went with it. A plan carrying
// one is refused at validation rather than applied by a runtime branch nothing exercises.
test('a plan that appends to Extra is no longer a valid repair plan', () => {
  const { validateRepairPlan, ALLOWED_ACTION_KINDS } = require('../plugin/core/health');
  assert.equal(ALLOWED_ACTION_KINDS.includes('appendExtraLine'), false);
  const plan = {
    id: 'p', scope: { kind: 'selection', libraryID: 1 }, issues: [],
    actions: [{
      id: 'a', category: 'citationKeys', risk: 'review', label: 'Add citation key',
      itemRefs: [{ libraryID: 1, key: 'A' }],
      changes: [{ kind: 'appendExtraLine', itemRef: { libraryID: 1, key: 'A' }, line: 'Citation Key: x' }]
    }]
  };
  assert.throws(() => validateRepairPlan(plan), /unsupported repair action kind: appendExtraLine/);
});
