const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function assertIncludes(haystack, needle) {
  assert.ok(haystack.includes(needle), `expected file to include ${needle}`);
}

test('package script builds installable XPI from plugin root only', (t) => {
  // Build into a directory of this test's own. Sharing the gate's dist/ meant `npm test`
  // deleted the artifact `verify-xpi.sh` checks, so the declared gate only passed in one
  // order and failed silently in any other.
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));

  execFileSync('bash', ['scripts/package-xpi.sh'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, DIST_DIR: distDir }
  });

  const version = require('../package.json').version;
  const xpiPath = path.join(distDir, `paper-reconciler-${version}.xpi`);
  const checksumPath = `${xpiPath}.sha256`;
  const updatePath = path.join(distDir, 'update.json');
  assert.equal(fs.existsSync(xpiPath), true);
  assert.equal(fs.existsSync(checksumPath), true);
  assert.equal(fs.existsSync(updatePath), true);

  const archiveList = execFileSync('unzip', ['-l', xpiPath], { encoding: 'utf8' });
  assert.match(archiveList, /\bmanifest\.json\b/);
  assert.match(archiveList, /\bbootstrap\.js\b/);
  assert.match(archiveList, /\bprefs\.js\b/);
  assert.match(archiveList, /\bpreferences\.xhtml\b/);
  assert.match(archiveList, /\blocale\/en-US\/paper-reconciler\.ftl\b/);
  assert.match(archiveList, /\bicons\/paper-reconciler\.svg\b/);
  assert.match(archiveList, /\bchrome\/content\/progress-dialog\.xhtml\b/);
  assert.match(archiveList, /\bchrome\/content\/repair-plan-dialog\.xhtml\b/);
  assert.match(archiveList, /\bmodules\/dialog-utils\.js\b/);
  assert.match(archiveList, /\bmodules\/progress-dialog\.js\b/);
  assert.match(archiveList, /\bmodules\/repair-plan-dialog\.js\b/);
  assert.match(archiveList, /\bmodules\/e2e-driver\.js\b/);
  assert.doesNotMatch(archiveList, /\bplugin\/manifest\.json\b/);
  assert.doesNotMatch(archiveList, /\btests\//);
  assert.doesNotMatch(archiveList, /\bREADME\.md\b/);

  const manifest = require('../plugin/manifest.json');
  const checksum = fs.readFileSync(checksumPath, 'utf8').split(/\s+/)[0];
  const updateManifest = JSON.parse(fs.readFileSync(updatePath, 'utf8'));
  const updates = updateManifest.addons[manifest.applications.zotero.id].updates;
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], {
    version,
    update_link: `https://github.com/mahdi-shafiei/paper-reconciler/releases/download/v${version}/paper-reconciler-${version}.xpi`,
    update_hash: `sha256:${checksum}`,
    applications: {
      zotero: {
        strict_min_version: '10.0',
        strict_max_version: '10.0.*',
      },
    },
  });

});

test('CI workflow tests and uploads XPI artifact with read-only permissions', () => {
  const workflow = read('.github/workflows/ci.yml');

  assertIncludes(workflow, 'pull_request:');
  assertIncludes(workflow, 'branches: [main]');
  assertIncludes(workflow, 'permissions:');
  assertIncludes(workflow, 'contents: read');
  assert.doesNotMatch(workflow, /contents:\s*write/);
  assertIncludes(workflow, 'actions/checkout@v6');
  assertIncludes(workflow, 'actions/setup-node@v6');
  assertIncludes(workflow, 'npm test');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'actions/upload-artifact@v7');
  assertIncludes(workflow, 'dist/*.xpi');
  assertIncludes(workflow, 'dist/update.json');
});

test('release workflow is tag-gated and publishes XPI with explicit write permission', () => {
  const workflow = read('.github/workflows/release.yml');

  assertIncludes(workflow, "tags: ['v*']");
  assertIncludes(workflow, 'contents: write');
  assertIncludes(workflow, 'npm test');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'test "$version" = "$tag"');
  assertIncludes(workflow, 'test -f dist/update.json');
  assertIncludes(workflow, 'gh release create "$GITHUB_REF_NAME" dist/* --generate-notes');
  assertIncludes(workflow, 'GH_TOKEN: ${{ github.token }}');
});

test('XPI verifier checks archive layout and update manifest hash', () => {
  const script = read('scripts/verify-xpi.sh');

  assertIncludes(script, 'unzip -l');
  assertIncludes(script, 'manifest.json');
  assertIncludes(script, 'bootstrap.js');
  assertIncludes(script, 'prefs.js');
  assertIncludes(script, 'preferences.xhtml');
  assertIncludes(script, 'locale/en-US/paper-reconciler.ftl');
  assertIncludes(script, 'icons/paper-reconciler.svg');
  assertIncludes(script, 'chrome/content/progress-dialog.xhtml');
  assertIncludes(script, 'chrome/content/repair-plan-dialog.xhtml');
  assertIncludes(script, 'modules/dialog-utils.js');
  assertIncludes(script, 'modules/progress-dialog.js');
  assertIncludes(script, 'modules/repair-plan-dialog.js');
  assertIncludes(script, 'modules/e2e-driver.js');
  assertIncludes(script, 'sha256sum');
  assertIncludes(script, 'update_manifest="${dist_dir}/update.json"');
  // The output directory is overridable so the suite never deletes the gate's artifact.
  assertIncludes(script, 'dist_dir="${DIST_DIR:-dist}"');
});

// Asserting the shell source text pinned the implementation: three separate literals in this
// file broke on one refactor of the same script. This proves the behaviour the name claims,
// and exercises DIST_DIR, so it survives any rewrite that keeps the contract.
test('package script clears stale build artifacts before creating a new XPI', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));

  const stale = path.join(distDir, 'paper-reconciler-0.0.1-stale.xpi');
  fs.writeFileSync(stale, 'stale');

  execFileSync('bash', ['scripts/package-xpi.sh'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, DIST_DIR: distDir }
  });

  assert.equal(fs.existsSync(stale), false, 'a stale artifact must not survive a rebuild');
  const version = require('../package.json').version;
  assert.equal(fs.existsSync(path.join(distDir, `paper-reconciler-${version}.xpi`)), true);
  assert.equal(fs.existsSync(path.join(distDir, 'update.json')), true);
});

test('Zotero smoke script is opt-in and bounded by disposable profile variables', () => {
  const script = read('scripts/smoke-zotero.sh');

  assertIncludes(script, 'ZOTERO_BIN');
  assertIncludes(script, 'ZOTERO_PROFILE');
  assertIncludes(script, 'timeout');
  assertIncludes(script, 'ZOTERO_SMOKE_LOG');
  assertIncludes(script, 'Paper Reconciler started');
  assertIncludes(script, 'grep');
  assertIncludes(script, 'paper-reconciler-');
  assertIncludes(script, '-ZoteroDebugText');
  assertIncludes(script, 'empty disposable profile');
  assertIncludes(script, 'ZOTERO_DATA_DIR must live inside');
  // The startup marker alone passed while every command was broken; the wiring report is the
  // one further thing this script can check without seeding items or driving a command.
  assertIncludes(script, 'Paper Reconciler wiring check failed');
});

test('CI workflow verifies XPI without requiring Zotero GUI runner', () => {
  const ci = read('.github/workflows/ci.yml');
  const release = read('.github/workflows/release.yml');

  assertIncludes(ci, 'bash scripts/verify-xpi.sh');
  assertIncludes(release, 'bash scripts/verify-xpi.sh');
  assert.doesNotMatch(ci, /smoke-zotero\.sh/);
});

test('Zotero smoke workflow downloads Zotero onto a hosted runner and uses a disposable profile', () => {
  const workflow = read('.github/workflows/zotero-smoke.yml');

  assertIncludes(workflow, 'workflow_dispatch:');
  // A hosted runner fetches Zotero itself, so no dedicated hardware has to be provisioned.
  assertIncludes(workflow, 'runs-on: ubuntu-latest');
  assert.doesNotMatch(workflow, /self-hosted/);
  assertIncludes(workflow, 'channel=release&platform=linux-x86_64');
  assertIncludes(workflow, 'ZOTERO_BIN=$bin');
  assertIncludes(workflow, 'xvfb');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'bash scripts/smoke-zotero.sh');
  assertIncludes(workflow, 'mktemp -d');
  assertIncludes(workflow, 'ZOTERO_PROFILE: ${{ steps.profile.outputs.path }}');
  assertIncludes(workflow, 'ZOTERO_SMOKE_LOG: ${{ runner.temp }}/paper-reconciler-zotero-smoke.log');
});

test('Zotero e2e workflow downloads Zotero onto a hosted runner and seeds a disposable profile', () => {
  const workflow = read('.github/workflows/zotero-e2e.yml');
  const ci = read('.github/workflows/ci.yml');

  assertIncludes(workflow, 'workflow_dispatch:');
  assertIncludes(workflow, 'runs-on: ubuntu-latest');
  assert.doesNotMatch(workflow, /self-hosted/);
  assertIncludes(workflow, 'channel=release&platform=linux-x86_64');
  assertIncludes(workflow, 'paper-reconciler-e2e.XXXXXX');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'bash scripts/run-zotero-e2e.sh');
  assertIncludes(workflow, 'mktemp -d');
  assertIncludes(workflow, 'ZOTERO_PROFILE: ${{ steps.profile.outputs.path }}');
  assertIncludes(workflow, 'ZOTERO_E2E_LOG: ${{ runner.temp }}/paper-reconciler-zotero-e2e.log');
  assertIncludes(workflow, 'PAPER_RECONCILER_E2E_RESULT: ${{ runner.temp }}/paper-reconciler-zotero-e2e-result.json');
  assert.doesNotMatch(ci, /run-zotero-e2e\.sh/);
});

test('Zotero e2e script is opt-in and refuses non-disposable paths before launch', () => {
  const script = read('scripts/run-zotero-e2e.sh');

  assertIncludes(script, 'ZOTERO_BIN');
  assertIncludes(script, 'ZOTERO_PROFILE');
  assertIncludes(script, 'PAPER_RECONCILER_E2E=1');
  assertIncludes(script, 'PAPER_RECONCILER_E2E_PROFILE');
  assertIncludes(script, 'PAPER_RECONCILER_E2E_DATA_DIR');
  assertIncludes(script, 'PAPER_RECONCILER_E2E_RESULT');
  assertIncludes(script, 'empty disposable profile');
  assertIncludes(script, 'ZOTERO_DATA_DIR must live inside');
  assertIncludes(script, 'paper-reconciler-e2e');
  assertIncludes(script, '-ZoteroDebugText');
});
