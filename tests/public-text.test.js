const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The repository is public, so its text must stand on its own. A public reader can't follow a
// pointer into a gitignored planning document or a maintainer's machine, and the maintainer's
// private details don't belong in the tree. This check reads every file git would publish
// (tracked files plus untracked files that are not ignored) and fails on any line that carries one
// of the markers below.
//
// The patterns are assembled from pieces, so this file does not match itself.

const REPO_ROOT = path.join(__dirname, '..');

const join = (...parts) => parts.join('');
const SECTION_SIGN = String.fromCharCode(0xa7);

// Each marker: what it catches, and the pattern. Every pattern is checked against a planted line
// below, so a marker that has stopped matching fails here rather than passing silently.
const MARKERS = Object.freeze([
  { name: 'a section citation into a private planning document', rx: new RegExp(SECTION_SIGN) },
  { name: 'a citation of the planning document by name', rx: new RegExp(join('\\bblue', 'print\\b'), 'i') },
  { name: 'a numbered section of a private plan', rx: new RegExp(join('\\bsec', 'tions? [A-Z]{1,2}\\d'), 'i') },
  { name: 'a numbered rule of a private standard', rx: /\bRule (?:[013-9]|[1-9]\d)\b/ },
  { name: 'a private rules file', rx: new RegExp(join('engin', 'eering\\.md|(?:gate-cor', 'pus|proving-ab', 'sence|shared-mach', 'ine|commit-hyg', 'iene)(?:\\.md|\\b)')) },
  { name: 'an assistant tool or its configuration', rx: new RegExp(join('cla', 'ude|co', 'dex|\\.age', 'nts/'), 'i') },
  { name: 'the maintainer\'s machine tooling', rx: new RegExp(join('agent-', 'heavy|/home/', 'mahdi|/mnt/', 'ssd2|memory-', 'bank')) },
  { name: 'the maintainer\'s first name', rx: new RegExp(join('MAH', 'DI')) },
  { name: 'a private sibling repository', rx: new RegExp(join('paper-', 'discovery')) },
  { name: 'a gitignored document', rx: new RegExp(join('docs/', 'internal')) },
  { name: 'a private decision note', rx: new RegExp(join('(?:^|\\s)\\(own', 'er[,:]|own', 'er\'s deci', 'sion')) }
]);

const PLANTED = Object.freeze([
  join('see ', SECTION_SIGN, 'AK'),
  join('as the blue', 'print says'),
  join('see sec', 'tion B7 for why'),
  join('Rule ', '20 says'),
  join('engin', 'eering.md forbids'),
  join('a ~/.cla', 'ude path'),
  join('run under agent-', 'heavy'),
  join('measured on MAH', 'DI\'s library'),
  join('ported from paper-', 'discovery'),
  join('docs/', 'internal/SPEC.md'),
  join('(own', 'er, 2026-12-10)')
]);

/**
 * Every marker a piece of text carries, with the line it is on.
 *
 * @param {string} text the text to scan
 * @returns {{line: number, marker: string, text: string}[]} one entry per marker per line
 */
function findMarkers(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const marker of MARKERS) {
      if (marker.rx.test(line)) found.push({ line: index + 1, marker: marker.name, text: line.trim() });
    }
  });
  return found;
}

function publishedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT, encoding: 'utf8'
  });
  return [...new Set(listed.split('\0').filter(Boolean))]
    .filter((relative) => fs.existsSync(path.join(REPO_ROOT, relative)));
}

function isText(buffer) {
  return !buffer.subarray(0, 8000).includes(0);
}

test('every marker matches its planted line, and only that one', () => {
  assert.equal(PLANTED.length, MARKERS.length);
  PLANTED.forEach((line, index) => {
    const names = findMarkers(line).map((entry) => entry.marker);
    assert.deepEqual(names, [MARKERS[index].name], line);
  });
  assert.deepEqual(findMarkers('Rule 2: no function above complexity 10'), []);
  // Only the file is private: the word is ordinary English, and it appears in real paper titles.
  assert.deepEqual(findMarkers('Metabolic engineering of novel lignin'), []);
  // Code that names a variable `owner` is not a decision note.
  assert.deepEqual(findMarkers('assert.ok(owner, `no kept action`);'), []);
});

test('no published text file carries a private marker', () => {
  const files = publishedFiles();
  let scanned = 0;
  const findings = [];
  for (const relative of files) {
    const buffer = fs.readFileSync(path.join(REPO_ROOT, relative));
    if (!isText(buffer)) continue;
    scanned += 1;
    for (const entry of findMarkers(buffer.toString('utf8'))) {
      findings.push(`${relative}:${entry.line} ${entry.marker}: ${entry.text}`);
    }
  }
  // A corpus floor: a scan that reads nothing passes, so name what it must have read.
  assert.ok(scanned > 200, `only ${scanned} text files scanned`);
  for (const required of ['README.md', 'plugin/bootstrap.js', 'tests/public-text.test.js']) {
    assert.ok(files.includes(required), `${required} is not in the scanned corpus`);
  }
  assert.deepEqual(findings, []);
});

module.exports = { findMarkers };
