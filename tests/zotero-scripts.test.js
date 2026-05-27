const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runScript(script, env) {
  return spawnSync('bash', [script], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8'
  });
}

test('smoke script rejects a non-empty profile before Zotero can launch', () => {
  const profile = tempDir('paper-reconciler-smoke.');
  fs.writeFileSync(path.join(profile, 'existing-profile-file'), 'do not touch');

  const result = runScript('scripts/smoke-zotero.sh', {
    ZOTERO_BIN: '/bin/true',
    ZOTERO_PROFILE: profile
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty disposable profile/);
});

test('smoke script rejects a data dir outside the disposable profile before launch', () => {
  const profile = tempDir('paper-reconciler-smoke.');
  const outside = tempDir('paper-reconciler-outside-data.');

  const result = runScript('scripts/smoke-zotero.sh', {
    ZOTERO_BIN: '/bin/true',
    ZOTERO_PROFILE: profile,
    ZOTERO_DATA_DIR: outside
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ZOTERO_DATA_DIR must live inside/);
});

test('e2e script rejects a non-disposable profile name before launch', () => {
  const profile = tempDir('ordinary-zotero-profile.');

  const result = runScript('scripts/run-zotero-e2e.sh', {
    ZOTERO_BIN: '/bin/true',
    ZOTERO_PROFILE: profile
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /disposable paper-reconciler-e2e profile/);
});

test('e2e script rejects a non-empty disposable profile before launch', () => {
  const profile = tempDir('paper-reconciler-e2e.');
  fs.writeFileSync(path.join(profile, 'existing-profile-file'), 'do not touch');

  const result = runScript('scripts/run-zotero-e2e.sh', {
    ZOTERO_BIN: '/bin/true',
    ZOTERO_PROFILE: profile
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty disposable profile/);
});

