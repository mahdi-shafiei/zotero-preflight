const test = require('node:test');
const assert = require('node:assert/strict');

// The title floor moved to core/common.js, which every module loads first, because the OpenAlex
// title gate needs it too and Zotero loads core/openalex.js before core/duplicates.js.
const {
  normalizeComparisonText,
  sanitizeFieldText,
  isDiscriminatingTitle,
  MIN_DISCRIMINATING_TITLE_WORDS,
  CONTINUA_MIN_TITLE_LENGTH
} = require('../plugin/core/common');
const {
  isDiscriminatingAbstract,
  MIN_DISCRIMINATING_ABSTRACT_LENGTH,
  CONTINUA_MIN_ABSTRACT_LENGTH,
  groupDuplicates
} = require('../plugin/core/duplicates');

// The comparison key kept only [a-z0-9], so every title and abstract written in a non-Latin
// script normalized to the empty string and earned no weight at all. Both floors were also
// expressed in Latin-specific units: the title floor counts space-separated words, which a script
// written without spaces cannot satisfy, and the abstract floor's 80 characters is calibrated to
// Latin information density.
//
// The thresholds below are derived from a corpus of 4,800 OpenAlex records (1,181 English, 493
// Russian, 1,042 Chinese, 670 Japanese after filtering each record by the script of its own text,
// because OpenAlex's `language` field marks the publication language and its stored title and
// abstract are often English). Measured there:
//
//   * median normalized abstract length: en 1089, ru 590, zh 160, ja 184 characters -- Chinese is
//     6.8x denser than English, far from the 3x a single hand-picked sample had suggested.
//   * an abstract becomes uniquely identifying at ~60 characters in English and ~8 in Chinese or
//     Japanese, a 7.5x ratio that agrees with the density ratio independently.
//   * 80 / 6.8 = 11.8, and the length that retains the same fraction of Japanese abstracts as 80
//     retains of English is ~11. Both land at 12.
//   * generic CJK titles -- 前言, 目次, 書評, 编者按, はじめに, 編集後記 -- measure 2 to 4 characters,
//     while specific ones measure 7 and up, so 6 separates them.
//
// Distinct-character count was tried as a single script-neutral unit and rejected on measurement:
// "introduction" carries 8 distinct characters while the specific Chinese title 氢气交换的速率
// carries 7, so no distinct-character floor separates generic from specific across scripts. The
// word floor does separate them perfectly for space-separated scripts (0 of 18 generic titles
// pass), which is why it is kept there rather than replaced.

const ZH_TITLE = '氢气交换的速率';
const JA_TITLE = '脳血管病患者血清脂蛋白水平の観察';
const RU_TITLE = 'Скорость обмена водорода';
const ZH_ABSTRACT = '本研究考察了氢气在藻类培养中的交换速率，并在三个月内重复测量了生长指标。';

test('the comparison key keeps letters and digits of every script', () => {
  assert.equal(normalizeComparisonText(ZH_TITLE), ZH_TITLE);
  assert.equal(normalizeComparisonText(RU_TITLE), RU_TITLE.toLowerCase());
  assert.equal(normalizeComparisonText('معدل التبادل'), 'معدل التبادل');
});

// The whole point of the previous behaviour being a defect: non-Latin text was not merely
// unmatched, it was erased.
test('non-Latin text is no longer erased', () => {
  assert.notEqual(normalizeComparisonText(ZH_TITLE), '');
  assert.notEqual(normalizeComparisonText(RU_TITLE), '');
});

test('CONTROL: Latin text normalizes exactly as before', () => {
  assert.equal(normalizeComparisonText('Flux shifts in Chlamydomonas reinhardtii'), 'flux shifts in chlamydomonas reinhardtii');
  assert.equal(normalizeComparisonText('Méthodes de culture'), 'methodes de culture');
  assert.equal(normalizeComparisonText('CO₂ fixation'), 'co2 fixation');
  assert.equal(normalizeComparisonText('Søren work'), 'soren work');
  assert.equal(normalizeComparisonText('significant at p<0.05 and n>30'), 'significant at p 0 05 and n 30');
});

test('sanitizeFieldText still does not fold or reduce, because it feeds a write path', () => {
  assert.equal(sanitizeFieldText(ZH_TITLE), ZH_TITLE);
  assert.equal(sanitizeFieldText('Séance studies'), 'Séance studies');
});

test('the derived thresholds are the ones the corpus produced', () => {
  assert.equal(MIN_DISCRIMINATING_TITLE_WORDS, 3);
  assert.equal(MIN_DISCRIMINATING_ABSTRACT_LENGTH, 80);
  assert.equal(CONTINUA_MIN_TITLE_LENGTH, 6);
  assert.equal(CONTINUA_MIN_ABSTRACT_LENGTH, 12);
});

test('a title in a script without word separators is judged by length, not word count', () => {
  assert.equal(isDiscriminatingTitle(normalizeComparisonText(ZH_TITLE)), true);
  assert.equal(isDiscriminatingTitle(normalizeComparisonText(JA_TITLE)), true);
});

// The class the title floor exists to reject, in both kinds of script.
test('generic titles are still rejected, in every script', () => {
  for (const generic of ['Preface', 'Editorial', 'Introduction', 'Contents', 'Errata', 'News', 'Book Reviews']) {
    assert.equal(isDiscriminatingTitle(normalizeComparisonText(generic)), false, `must reject ${generic}`);
  }
  for (const generic of ['前言', '目次', '書評', '编者按', 'はじめに', '編集後記']) {
    assert.equal(isDiscriminatingTitle(normalizeComparisonText(generic)), false, `must reject ${generic}`);
  }
});

test('CONTROL: the word floor still governs space-separated scripts', () => {
  assert.equal(isDiscriminatingTitle(normalizeComparisonText('Two words')), false);
  assert.equal(isDiscriminatingTitle(normalizeComparisonText('Three short words')), true);
  assert.equal(isDiscriminatingTitle(normalizeComparisonText(RU_TITLE)), true);
  assert.equal(isDiscriminatingTitle(normalizeComparisonText('Два слова')), false);
});

test('an abstract in a script without word separators clears the derived floor', () => {
  assert.equal(isDiscriminatingAbstract(normalizeComparisonText(ZH_ABSTRACT)), true);
});

test('boilerplate abstracts are still rejected, in every script', () => {
  for (const boilerplate of ['No abstract available', 'Abstract not available.', '摘要なし', '本文无摘要', '前言']) {
    assert.equal(isDiscriminatingAbstract(normalizeComparisonText(boilerplate)), false, `must reject ${boilerplate}`);
  }
});

test('CONTROL: the 80-character floor still governs Latin abstracts', () => {
  assert.equal(isDiscriminatingAbstract('a'.repeat(79)), false);
  assert.equal(isDiscriminatingAbstract('a'.repeat(80)), true);
});

// What the change buys at the level that matters.
test('two records with the same non-Latin title and year now group', () => {
  const a = { key: 'A', title: ZH_TITLE, year: '2026', abstractNote: ZH_ABSTRACT };
  const b = { key: 'B', title: ZH_TITLE, year: '2026', abstractNote: ZH_ABSTRACT };
  assert.equal(groupDuplicates([a, b]).length, 1);
});

test('CONTROL: two unrelated non-Latin records still do not group', () => {
  const a = { key: 'A', title: ZH_TITLE, year: '2026' };
  const b = { key: 'B', title: JA_TITLE, year: '2026' };
  assert.equal(groupDuplicates([a, b]).length, 0);
});

// A mixed-script title was previously stripped back to its Latin fragment, which then often fell
// under the word floor; it now keeps both halves.
test('a mixed-script title keeps both of its halves', () => {
  const normalized = normalizeComparisonText('氢气 exchange rates');
  assert.equal(normalized, '氢气 exchange rates');
  assert.equal(isDiscriminatingTitle(normalized), true);
});
