const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

// A release is refused unless CHANGELOG.md names its version and nothing merged is still listed
// as unreleased. Without this, tagging the version package.json already carried would ship every
// change under "Unreleased" with no entry of its own -- which is where the project stood when
// this check was written: 0.1.2 had a dated section and was never tagged, while the move to
// Zotero 10 sat under Unreleased.

function changelog(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-changelog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'CHANGELOG.md');
  fs.writeFileSync(file, text);
  return file;
}

function check(version, file) {
  return execFileSync('bash', ['scripts/check-changelog.sh', version, file], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: 'pipe'
  });
}

function refusal(version, file) {
  try {
    check(version, file);
  } catch (error) {
    return `${error.stderr}`;
  }
  assert.fail(`expected ${version} to be refused`);
}

const RELEASED = [
  '# Changelog',
  '',
  '## Unreleased',
  '',
  '## 0.2.0 - 2026-11-12',
  '',
  '### Changed',
  '',
  '- Retargeted the plugin at Zotero 10.',
  '',
  '## 0.1.1 - 2026-05-27',
  '',
  '- Fixed the preference pane.',
  ''
].join('\n');

test('a version with its own dated section and nothing left unreleased passes', (t) => {
  check('0.2.0', changelog(t, RELEASED));
});

test('an empty Unreleased heading may stay, and may also be absent', (t) => {
  check('0.2.0', changelog(t, RELEASED.replace('## Unreleased\n\n', '')));
});

test('a prerelease version needs its own section, matched exactly', (t) => {
  const text = RELEASED.replace('## 0.2.0 - 2026-11-12', '## 0.2.0-beta.1 - 2026-11-12');
  check('0.2.0-beta.1', changelog(t, text));
  assert.match(refusal('0.2.0', changelog(t, text)), /0\.2\.0/);
});

test('a version with no section is refused, naming the version', (t) => {
  assert.match(refusal('0.3.0', changelog(t, RELEASED)), /0\.3\.0/);
});

// CONTROL for the substring trap: "10.2.0" and "0.2.01" both contain "0.2.0".
test('CONTROL: a heading that merely contains the version does not count', (t) => {
  const text = RELEASED.replace('## 0.2.0 - 2026-11-12', '## 10.2.0 - 2026-11-12\n\n## 0.2.01 - 2026-11-12');
  assert.match(refusal('0.2.0', changelog(t, text)), /0\.2\.0/);
});

test('a section heading without a date is refused', (t) => {
  const text = RELEASED.replace('## 0.2.0 - 2026-11-12', '## 0.2.0');
  assert.match(refusal('0.2.0', changelog(t, text)), /0\.2\.0/);
});

test('a version listed twice is refused', (t) => {
  const text = RELEASED.replace('## 0.1.1 - 2026-05-27', '## 0.2.0 - 2026-05-27');
  assert.match(refusal('0.2.0', changelog(t, text)), /more than once|twice|2/);
});

test('entries still under Unreleased refuse the release', (t) => {
  const text = RELEASED.replace('## Unreleased\n', '## Unreleased\n\n### Added\n\n- Undo for applied repairs.\n');
  assert.match(refusal('0.2.0', changelog(t, text)), /Unreleased/);
});

test('the release workflow runs the check with the package version before it publishes', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const checkAt = workflow.indexOf('bash scripts/check-changelog.sh "$version"');
  assert.notEqual(checkAt, -1, 'release.yml runs the CHANGELOG check');
  const publishAt = workflow.indexOf('gh release create');
  assert.notEqual(publishAt, -1, 'release.yml publishes');
  assert.ok(checkAt < publishAt, 'and runs the check before publishing');
});
