const test = require('node:test');
const assert = require('node:assert/strict');

const { isSupplementaryRecord } = require('../plugin/core/health');

// A supplementary DOI suffix is a PUBLISHER convention, not a general one, and treating it as
// general is what produced both of this recogniser's errors. ACS deposits
// 10.1021/acs.jcim.6c00286.s001 for supporting information and IEEE deposits
// 10.1109/tpami.2026.3726307/mm1 for video; eLife deposits 10.7554/elife.12345.sa1 for a decision
// letter. But 10.1198/tech.2004.s749 is a real Technometrics ARTICLE whose own identifier happens
// to end in .s749, and a suffix-only rule held it out of duplicate candidacy silently -- a missed
// merge with no finding to explain it.
//
// Digit count cannot separate them: ACS's .s001 and Technometrics' .s749 are both three digits.
// The registrant prefix can, so each suffix is anchored to the publisher that uses it.
//
// Widening .s\d{3,} to .s\d+ in an earlier commit made the false-positive class larger, and the
// corpus check that reported zero did not catch it because records with such DOIs are rare in a
// type:article sample. Anchoring removes the class rather than resizing it.

const item = (doi, title = 'Flux shifts in green algae') => ({
  key: 'K',
  libraryID: 1,
  itemType: 'journalArticle',
  getField: (field) => ({ title, DOI: doi }[field] || '')
});

test('a publisher supplementary suffix is recognised, on that publisher', () => {
  for (const doi of [
    '10.1021/acs.jcim.6c00286.s001',
    '10.1021/jacs.5c01234.s002',
    '10.1109/tpami.2026.3726307/mm1',
    '10.1109/access.2026.1234567/mm12',
    '10.7554/elife.12345.sa1',
    '10.7554/elife.12345.2.sa2'
  ]) {
    assert.equal(isSupplementaryRecord(item(doi)), true, `must recognise: ${doi}`);
  }
});

// The documented false positive, and the reason the rule has to be anchored.
test('a real article whose own DOI ends in a suffix-like string is not supplementary', () => {
  for (const doi of [
    '10.1198/tech.2004.s749',
    '10.1088/2632-2153/ae7d85',
    '10.1038/s41586-025-08628-5',
    '10.1016/j.cell.2020.01.003',
    '10.5555/mm2024'
  ]) {
    assert.equal(isSupplementaryRecord(item(doi)), false, `must not flag: ${doi}`);
  }
});

test('CONTROL: a DOI-less or empty record is not supplementary by DOI', () => {
  assert.equal(isSupplementaryRecord(item('')), false);
  assert.equal(isSupplementaryRecord(item(undefined)), false);
});

// The title route is publisher-agnostic and stays, because it is what catches the records whose
// publisher mints no special suffix at all.
test('the title route still recognises a supplementary record on any publisher', () => {
  assert.equal(isSupplementaryRecord(item('10.9999/unknown.123', 'Supporting information')), true);
  assert.equal(isSupplementaryRecord(item('10.9999/unknown.123', 'Appendix A. Supplementary data')), true);
  assert.equal(isSupplementaryRecord(item('', 'Data Supplement')), true);
});

test('CONTROL: the title route still leaves research about something supplementary alone', () => {
  assert.equal(isSupplementaryRecord(item('10.9999/unknown.123', 'Supplementary motor area activation')), false);
});

// A DOI the plugin stores may carry the resolver prefix or a case difference; the recogniser
// normalizes first, and that must keep working for the anchored patterns.
test('the anchored patterns apply after DOI normalization', () => {
  assert.equal(isSupplementaryRecord(item('https://doi.org/10.1021/ACS.JCIM.6C00286.S001')), true);
  assert.equal(isSupplementaryRecord(item('doi:10.7554/eLife.12345.sa1')), true);
});
