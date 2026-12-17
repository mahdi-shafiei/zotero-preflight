const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The plugin is named Preflight. Its former name may appear only in CHANGELOG.md, which records
// releases published under it. Every other surface (manifest, menus, window titles, preferences,
// element ids, scripts, workflows, docs and tests) carries the current name, so a leftover is a
// defect rather than a style choice.
//
// The former name is assembled from pieces, so this file does not match itself.

const REPO_ROOT = path.join(__dirname, '..');
const join = (...parts) => parts.join('');
const FORMER_NAME = new RegExp(join('pa', 'per', '[-_ .]?', 'recon', 'ciler'), 'i');
const HISTORY_FILES = new Set(['CHANGELOG.md']);

function publishedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT, encoding: 'utf8'
  });
  return [...new Set(listed.split('\0').filter(Boolean))]
    .filter((relative) => fs.existsSync(path.join(REPO_ROOT, relative)));
}

function read(relative) {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

test('the former-name pattern matches each form it was written in', () => {
  for (const form of [
    join('Paper', ' Reconciler'), join('Paper', 'Reconciler', 'Core'), join('paper', 'Reconciler'),
    join('paper', '-reconciler', '.xpi'), join('PAPER', '_RECONCILER', '_E2E')
  ]) {
    assert.match(form, FORMER_NAME);
  }
  assert.doesNotMatch('Reconcile Duplicates', FORMER_NAME);
  assert.doesNotMatch('PreflightCore', FORMER_NAME);
});

test('no published file outside the changelog carries the former name', () => {
  const files = publishedFiles();
  let scanned = 0;
  const findings = [];
  for (const relative of files) {
    if (FORMER_NAME.test(relative)) findings.push(`${relative}: the path`);
    if (HISTORY_FILES.has(relative)) continue;
    const buffer = fs.readFileSync(path.join(REPO_ROOT, relative));
    if (buffer.subarray(0, 8000).includes(0)) continue;
    scanned += 1;
    buffer.toString('utf8').split('\n').forEach((line, index) => {
      if (FORMER_NAME.test(line)) findings.push(`${relative}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.ok(scanned > 200, `only ${scanned} text files scanned`);
  for (const required of ['README.md', 'plugin/bootstrap.js', 'tests/product-name.test.js']) {
    assert.ok(files.includes(required), `${required} is not in the scanned corpus`);
  }
  assert.deepEqual(findings, []);
});

test('the manifest names the plugin, its id and its update manifest', () => {
  const manifest = JSON.parse(read('plugin/manifest.json'));
  assert.equal(manifest.name, 'Preflight for Zotero');
  assert.equal(manifest.applications.zotero.id, 'zotero-preflight@mahdi-shafiei.github.io');
  assert.equal(
    manifest.applications.zotero.update_url,
    'https://github.com/mahdi-shafiei/zotero-preflight/releases/latest/download/update.json'
  );
});

test('the menu root and both windows carry the name', () => {
  assert.match(read('plugin/locale/en-US/preflight.ftl'), /^preflight-menu-root =\n {4}\.label = Preflight$/m);
  assert.match(read('plugin/chrome/content/repair-plan-dialog.xhtml'), /title="Preflight Repair Plan"/);
  assert.match(read('plugin/chrome/content/run-progress.xhtml'), /title="Preflight Progress"/);
});

test('every preference default lives under the extensions.preflight branch', () => {
  const keys = [...read('plugin/prefs.js').matchAll(/^pref\("([^"]+)"/gm)].map((match) => match[1]);
  assert.ok(keys.length >= 10, `only ${keys.length} preference defaults read`);
  for (const key of keys) assert.match(key, /^extensions\.preflight\.[A-Za-z]+$/);
});

test('packaging publishes zotero-preflight.xpi', () => {
  const script = read('scripts/package-xpi.sh');
  assert.match(script, /zotero-preflight-\$\{version\}\.xpi/);
  assert.match(script, /"\$\{dist_dir\}\/zotero-preflight\.xpi"/);
});
