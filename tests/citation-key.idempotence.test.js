const test = require('node:test');
const assert = require('node:assert/strict');

const { createHealthScan } = require('../plugin/core/health');

// The contract nothing asserted: a citation key the plugin WRITES must pass the plugin's own
// validity check. It did not. Keeping letters of every script in the comparison key made
// makeCitationKey emit keys like `氢气交换的速率-2026`, which addCitationKeyIssues then judges
// malformed against /^[A-Za-z0-9:_-]+$/ -- so the next scan proposes `氢气交换的速率-2026-2`, also
// malformed, and every scan after that proposes another suffix. Unbounded churn, previewed each
// time, in a path that appends a line to the item's Extra field.
//
// A citation key is a BibTeX and LaTeX interchange value, where non-ASCII keys are poorly
// supported and Zotero's own Better BibTeX transliterates, so the fix is for the generator to emit
// ASCII rather than for the validity check to accept more. A title that leaves nothing after that
// falls back to `item-<year>`, which is uninformative but valid and stable -- the behaviour before
// the comparison key started keeping every script.

const VALID_CITATION_KEY = /^[A-Za-z0-9:_-]+$/;

const snapshot = (key, title, extra = '') => ({
  key,
  id: Number(key.replace(/\D/g, '')) || 1,
  libraryID: 1,
  deleted: false,
  itemType: 'journalArticle',
  isRegularItem: () => true,
  isTopLevelItem: () => true,
  getField: (field) => ({ title, date: '2026-01-01', extra }[field] || ''),
  getTags: () => [],
  getCollections: () => []
});

const TITLES = {
  latin: 'Hydrogen exchange rates in algae',
  accented: 'Méthodes de culture avancées',
  chinese: '氢气交换的速率',
  japanese: '水素交換速度の測定',
  cyrillic: 'Скорость обмена водорода',
  mixed: '氢气 exchange rates in algae'
};

async function proposedKeys(items) {
  const plan = await createHealthScan({ items, scope: { kind: 'selection', libraryID: 1 } });
  return plan.actions
    .filter((action) => action.category === 'citationKeys')
    .flatMap((action) => action.changes
      .filter((change) => change.kind === 'appendExtraLine')
      .map((change) => change.line.replace(/^Citation Key:\s*/, '')));
}

test('every citation key the plugin proposes passes its own validity check', async () => {
  const items = Object.entries(TITLES).map(([name, title], index) => snapshot(`K${index}0000000`, title, ''));
  const keys = await proposedKeys(items);
  assert.equal(keys.length, items.length, 'one key proposed per keyless item');
  for (const key of keys) {
    assert.match(key, VALID_CITATION_KEY, `the plugin must not write a key it calls malformed: ${key}`);
  }
});

// The test that would have caught the defect: apply what the first scan proposed, scan again, and
// nothing further may be proposed for those items.
test('a second scan proposes no further citation key, in any script', async () => {
  const items = Object.entries(TITLES).map(([name, title], index) => snapshot(`K${index}0000000`, title, ''));
  const keys = await proposedKeys(items);
  const keyed = items.map((item, index) => snapshot(item.key, item.getField('title'), `Citation Key: ${keys[index]}`));
  const second = await proposedKeys(keyed);
  assert.deepEqual(second, [], `a key the plugin wrote was re-proposed: ${second.join(', ')}`);
});

test('an accented Latin title yields an informative ASCII key', async () => {
  const keys = await proposedKeys([snapshot('A0000000', TITLES.accented)]);
  assert.deepEqual(keys, ['methodes-de-culture-2026']);
});

// Romanising CJK or Cyrillic would need a transliteration table this repository has no basis to
// invent; the fallback is the pre-existing one, valid and stable.
test('a title with no ASCII content falls back to a stable placeholder key', async () => {
  const keys = await proposedKeys([
    snapshot('A0000000', TITLES.chinese),
    snapshot('B0000000', TITLES.cyrillic)
  ]);
  assert.deepEqual(keys, ['item-2026', 'item-2026-2']);
});

test('a mixed-script title keeps its ASCII half', async () => {
  const keys = await proposedKeys([snapshot('A0000000', TITLES.mixed)]);
  assert.deepEqual(keys, ['exchange-rates-in-2026']);
});

test('CONTROL: a Latin title produces the same key as before', async () => {
  const keys = await proposedKeys([snapshot('A0000000', TITLES.latin)]);
  assert.deepEqual(keys, ['hydrogen-exchange-rates-2026']);
});

test('CONTROL: a malformed existing key is still reported and replaced', async () => {
  const plan = await createHealthScan({
    items: [snapshot('A0000000', TITLES.latin, 'Citation Key: bad key!')],
    scope: { kind: 'selection', libraryID: 1 }
  });
  const issues = plan.issues.filter((issue) => /malformed/i.test(issue.title));
  assert.equal(issues.length, 1);
  const replacement = plan.actions
    .flatMap((action) => action.changes)
    .find((change) => change.kind === 'appendExtraLine');
  assert.match(replacement.line.replace(/^Citation Key:\s*/, ''), VALID_CITATION_KEY);
});
