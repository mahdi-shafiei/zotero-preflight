const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { itemRef, itemRefKey } = require('../plugin/core/duplicates');
const { isDuplicateMergeCandidate, duplicatePdfChange } = require('../plugin/core/health');
const { saveInsideTransaction } = require('../plugin/core/common');
const { isComparableZoteroItem } = require('../plugin/modules/duplicates');

// Four concerns were each implemented more than once under more than one name, which a sweep
// keyed on identical function names could not see. The decision for each, and the reason:
//
//   itemRef / getItemRef          -> core/duplicates.js's. It is the already-exported contract and
//                                   is null-safe; making it throw instead would be a behaviour
//                                   change beyond consolidation, and validateRepairPlan rejects a
//                                   keyless ref at the plan boundary where it actually matters.
//   itemRefKey / refKey           -> core/duplicates.js's, which THROWS. A ref with no key is a
//                                   malformed plan; createRepairPlan validates by default, so the
//                                   throw is unreachable in practice. The copies that returned
//                                   'local:undefined' or 'local:unknown' are what let a keyless ref
//                                   render in the dialog and then throw at apply -- preview and
//                                   apply disagreeing, which is this plugin's recurring defect.
//   saveItem / saveInsideTransaction -> one function taking an optional identity set, which is the
//                                   superset: the merge applier needs the identities for its undo
//                                   count, the others do not.
//   the candidacy predicates      -> core's isDuplicateMergeCandidate, which correctly refuses an
//                                   attachment. The standalone command's extra requirement -- that
//                                   the item be a live Zotero item exposing getField -- is about its
//                                   INPUT, not about candidacy, so it stays as its own check.
//
// The two PDF planners agreed on every measured input, including which attachment survives when
// the sizes are swapped, so that pair is a rename rather than a decision.

const PLUGIN_DIR = path.join(__dirname, '..', 'plugin');

function definitionsOf(name) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        const source = fs.readFileSync(full, 'utf8');
        const rx = new RegExp(`^(?:async )?function ${name}\\s*\\(`, 'm');
        if (rx.test(source)) found.push(path.relative(PLUGIN_DIR, full));
      }
    }
  };
  walk(PLUGIN_DIR);
  return found;
}

test('CONTROL: the definition sweep can find a function that exists', () => {
  assert.deepEqual(definitionsOf('sanitizeFieldText'), ['core/common.js']);
  assert.deepEqual(definitionsOf('noSuchFunctionAnywhere'), []);
});

test('each of these concerns has exactly one implementation', () => {
  for (const [name, owner] of [
    ['itemRef', 'core/duplicates.js'],
    ['itemRefKey', 'core/duplicates.js'],
    ['saveInsideTransaction', 'core/common.js'],
    ['duplicatePdfChange', 'core/health.js'],
    // A fifth, and the one with the sharpest tell: the arXiv Atom parse had two implementations
    // chosen by host capability -- a DOM one guarded by `typeof DOMParser === 'undefined'` and a
    // regex one as its fallback. Node has no DOMParser and Zotero does, so the suite exercised
    // only the fallback while the product ran only the DOM path. The tested implementation was
    // never the shipped one, and nothing could have noticed them diverging.
    ['parseArxivAtomMetadata', 'core/arxiv.js']
  ]) {
    assert.deepEqual(definitionsOf(name), [owner], `${name} must be defined once, in ${owner}`);
  }
});

test('the names those concerns were also hiding under are gone', () => {
  for (const name of ['getItemRef', 'refKey', 'saveItem', 'duplicatePdfEvidence', 'parseArxivAtomWithDom', 'parseArxivAtomWithRegex']) {
    assert.deepEqual(definitionsOf(name), [], `${name} should have been consolidated away`);
  }
});

test('itemRef is null-safe, which is the behaviour that was already exported', () => {
  assert.deepEqual(itemRef({ key: 'AAAA', libraryID: 3 }), { key: 'AAAA', libraryID: 3 });
  assert.deepEqual(itemRef({ key: 'AAAA' }), { key: 'AAAA', libraryID: null });
  assert.deepEqual(itemRef(null), { key: undefined, libraryID: null });
  assert.deepEqual(itemRef(undefined), { key: undefined, libraryID: null });
});

test('itemRefKey throws on a ref with no key, in every caller', () => {
  assert.equal(itemRefKey({ key: 'AAAA', libraryID: 3 }), '3:AAAA');
  assert.equal(itemRefKey({ key: 'AAAA' }), 'local:AAAA');
  assert.throws(() => itemRefKey({ libraryID: 1 }), /requires a key/);
  assert.throws(() => itemRefKey({}), /requires a key/);
});

test('saveInsideTransaction records an identity only when it is given a set', async () => {
  const saved = new Set();
  let saves = 0;
  const item = { key: 'AAAA', libraryID: 1, save: async () => { saves += 1; } };
  await saveInsideTransaction(item, saved);
  assert.equal(saves, 1);
  assert.deepEqual([...saved], ['1:AAAA']);
  await saveInsideTransaction(item);
  assert.equal(saves, 2, 'saves without a set too');
  await assert.rejects(() => saveInsideTransaction({ key: 'B' }), /does not expose save/);
  await assert.rejects(() => saveInsideTransaction(null), /does not expose save/);
});

// The measured disagreement: the scan refused an attachment and the standalone command accepted it.
test('an attachment is never a merge candidate, in either command', () => {
  const attachment = {
    key: 'AAAA',
    libraryID: 1,
    itemType: 'attachment',
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getField: () => 'something'
  };
  assert.equal(isDuplicateMergeCandidate(attachment), false);
  assert.equal(isComparableZoteroItem(attachment), false);
});

test('CONTROL: a regular item is a candidate in both, and a deleted one in neither', () => {
  const regular = {
    key: 'AAAA', libraryID: 1, itemType: 'journalArticle',
    isRegularItem: () => true, isTopLevelItem: () => true, getField: () => 'T'
  };
  assert.equal(isDuplicateMergeCandidate(regular), true);
  assert.equal(isComparableZoteroItem(regular), true);
  const deleted = { ...regular, deleted: true };
  assert.equal(isDuplicateMergeCandidate(deleted), false);
  assert.equal(isComparableZoteroItem(deleted), false);
});

// The standalone command's own requirement, which is about its input rather than about candidacy:
// it drives live Zotero items and cannot read a plain snapshot.
test('the standalone command still refuses an item it cannot read', () => {
  const snapshot = { key: 'AAAA', libraryID: 1, itemType: 'journalArticle', title: 'T' };
  assert.equal(isComparableZoteroItem(snapshot), false, 'no getField, so the command cannot read it');
  assert.equal(isDuplicateMergeCandidate(snapshot), true, 'but it is a candidate as far as candidacy goes');
});

test('the one PDF planner keeps the largest attachment of an identical-text group', () => {
  const text = 'Results. Growth increased significantly across every replicate measured in this experiment, with the control group left unchanged throughout the window.';
  const parent = (key, attachments) => ({ key, libraryID: 1, attachments });
  const change = duplicatePdfChange([
    parent('P1', [{ key: 'A1', libraryID: 1, contentType: 'application/pdf', size: 100, text }]),
    parent('P2', [{ key: 'A2', libraryID: 1, contentType: 'application/pdf', size: 900, text }])
  ]);
  assert.equal(change.kind, 'mergeAttachmentMetadata');
  assert.equal(change.keep.key, 'A2');
  assert.deepEqual(change.trash.map((ref) => ref.key), ['A1']);
});
