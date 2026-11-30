const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { isHighConfidenceTitleMatch } = require('../plugin/core/openalex');
const { runSubScript } = require('./helpers/bootstrap-context');

// The OpenAlex title gate accepted a work on an equal title and a compatible year whenever either
// side had no author names: "no information, so do not block" (8ffc3ab). For a title that
// identifies a paper that is the right rule. For a title that does not -- a tool name, "Preface",
// "README" -- it accepts whichever work OpenAlex happens to file under that word.
//
// Measured on the 2026-11-29 audit of 1,870 library records a DOI pipeline had resolved by title:
// a list record titled "SPADE" (the cytometry tool, Nature Protocols 2016) carried the DOI,
// authors and abstract of SPAdes (the 2012 genome assembler); "Seurat", "rakaia", "abstract" and
// "Pro-1" were resolved the same way. Every one of those titles fails isDiscriminatingTitle, and
// every one of them reached the item with no author to contradict the match.
//
// So the absent-information rule now holds only for a discriminating title. Below the floor the
// authors are the evidence, and absent evidence does not match.

const WORK = (title, names, year = 2012) => ({
  display_name: title,
  publication_year: year,
  authorships: names.map((name) => ({ author: { display_name: name } }))
});
const ITEM = (title, creators, year = '2012') => ({ title, year, creators });

test('a one-word title with no creators does not match a work of that title', () => {
  assert.equal(isHighConfidenceTitleMatch(ITEM('SPADE', []), WORK('SPADE', ['Anton Bankevich'])), false);
});

test('a one-word title matches when the authors genuinely overlap', () => {
  assert.equal(isHighConfidenceTitleMatch(ITEM('SPADE', ['Peng Qiu']), WORK('SPADE', ['Peng Qiu'])), true);
  assert.equal(isHighConfidenceTitleMatch(ITEM('SPADE', ['Peng Qiu']), WORK('SPADE', ['Anton Bankevich'])), false);
});

test('a one-word title does not match a work that lists no authors', () => {
  assert.equal(isHighConfidenceTitleMatch(ITEM('SPADE', ['Peng Qiu']), WORK('SPADE', [])), false);
});

test('a generic title in a script without spaces needs authors too', () => {
  assert.equal(isHighConfidenceTitleMatch(ITEM('前言', []), WORK('前言', ['张素贞'])), false);
});

// The rule 8ffc3ab recorded survives where it was right: a title specific enough to identify a
// paper still matches when one side simply has no names.
test('CONTROL: a discriminating title still matches with no creators on either side', () => {
  const title = 'Hydrogen exchange rates in algae';
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, []), WORK(title, ['Kaiming He'])), true);
  assert.equal(isHighConfidenceTitleMatch(ITEM(title, ['Kaiming He']), WORK(title, [])), true);
});

// Zotero loads core/openalex.js BEFORE core/duplicates.js (bootstrap.js's script list) and the
// module reads its helpers off the shared namespace when it loads. A gate that took
// isDiscriminatingTitle from duplicates would find it missing in Zotero while every test above,
// which loads through require, stayed green. So the gate is exercised here exactly as Zotero has
// it at that point: common, preprints and openalex loaded, duplicates not yet.
test('the gate works with only the modules Zotero has loaded before core/openalex.js', () => {
  const context = vm.createContext({ console });
  const target = {};
  for (const script of ['plugin/core/common.js', 'plugin/core/preprints.js', 'plugin/core/openalex.js']) {
    runSubScript(context, target, script);
  }
  const core = target.PaperReconcilerCore;
  assert.equal(typeof core.isDiscriminatingTitle, 'function', 'the floor must be loaded before openalex');
  assert.equal(core.isHighConfidenceTitleMatch(ITEM('SPADE', []), WORK('SPADE', ['Anton Bankevich'])), false);
  assert.equal(
    core.isHighConfidenceTitleMatch(ITEM('Hydrogen exchange rates in algae', []), WORK('Hydrogen exchange rates in algae', ['A B'])),
    true
  );
});
