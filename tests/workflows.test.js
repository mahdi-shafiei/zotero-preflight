const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { updateManifestText } = require('../scripts/lib/update-manifest.js');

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
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));

  execFileSync('bash', ['scripts/package-xpi.sh'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, DIST_DIR: distDir }
  });

  const version = require('../package.json').version;
  const xpiPath = path.join(distDir, `zotero-preflight-${version}.xpi`);
  const checksumPath = `${xpiPath}.sha256`;
  const updatePath = path.join(distDir, 'update.json');
  assert.equal(fs.existsSync(xpiPath), true);
  assert.equal(fs.existsSync(checksumPath), true);
  assert.equal(fs.existsSync(updatePath), true);

  // A release also carries the plugin under a name with no version in it, so one link --
  // releases/latest/download/zotero-preflight.xpi -- always offers the newest build. It is the
  // same file, byte for byte, as the versioned one update.json points at.
  const fixedPath = path.join(distDir, 'zotero-preflight.xpi');
  assert.equal(fs.existsSync(fixedPath), true, 'the fixed-name XPI is built');
  assert.ok(fs.readFileSync(fixedPath).equals(fs.readFileSync(xpiPath)), 'and is the versioned XPI');

  const archiveList = execFileSync('unzip', ['-l', xpiPath], { encoding: 'utf8' });
  assert.match(archiveList, /\bmanifest\.json\b/);
  assert.match(archiveList, /\bbootstrap\.js\b/);
  assert.match(archiveList, /\bprefs\.js\b/);
  assert.match(archiveList, /\bpreferences\.xhtml\b/);
  assert.match(archiveList, /\blocale\/en-US\/preflight\.ftl\b/);
  assert.match(archiveList, /\bicons\/preflight\.svg\b/);
  assert.match(archiveList, /\bchrome\/content\/run-progress\.xhtml\b/);
  assert.match(archiveList, /\bchrome\/content\/run-progress\.css\b/);
  assert.match(archiveList, /\bchrome\/content\/repair-plan-dialog\.xhtml\b/);
  assert.match(archiveList, /\bmodules\/dialog-utils\.js\b/);
  assert.match(archiveList, /\bmodules\/run-progress\.js\b/);
  assert.match(archiveList, /\bmodules\/notice-batcher\.js\b/);
  assert.match(archiveList, /\bmodules\/notice-delivery\.js\b/);
  assert.doesNotMatch(archiveList, /\bprogress-dialog\./, 'the old progress window is gone');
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
    update_link: `https://github.com/mahdi-shafiei/zotero-preflight/releases/download/v${version}/zotero-preflight-${version}.xpi`,
    update_hash: `sha256:${checksum}`,
    applications: {
      zotero: {
        strict_min_version: '10.0',
        strict_max_version: '10.0.*',
      },
    },
  });

});

// The checksum is published beside the XPI, so it must check the XPI where a downloader has it:
// in the same folder, under its bare name. Recording the build path (dist/...) made
// `sha256sum -c` fail on every downloaded copy of v0.1.1 and v0.2.0 although the hash was right.
test('the checksum file names the XPI alone, so sha256sum -c works beside a download', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  execFileSync('bash', ['scripts/package-xpi.sh'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, DIST_DIR: distDir }
  });

  const version = require('../package.json').version;
  const name = `zotero-preflight-${version}.xpi`;
  const recorded = fs.readFileSync(path.join(distDir, `${name}.sha256`), 'utf8').trim().split(/\s+/);
  assert.equal(recorded[1], name);
  const verdict = execFileSync('sha256sum', ['-c', `${name}.sha256`], { cwd: distDir, encoding: 'utf8' });
  assert.match(verdict, new RegExp(`^${name.replace(/\./g, '\\.')}: OK$`, 'm'));
});

test('CI workflow tests and uploads XPI artifact with read-only permissions', () => {
  const workflow = read('.github/workflows/ci.yml');

  assertIncludes(workflow, 'pull_request:');
  assertIncludes(workflow, 'branches: [main]');
  assertIncludes(workflow, 'permissions:');
  assertIncludes(workflow, 'contents: read');
  assert.doesNotMatch(workflow, /contents:\s*write/);
  assertIncludes(workflow, 'npm test');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'name: zotero-preflight-xpi');
  assertIncludes(workflow, 'dist/*.xpi');
  assertIncludes(workflow, 'dist/update.json');
});

/** The text of one top-level job of a workflow: its key line through the line before the next job. */
function jobText(workflow, job) {
  const lines = workflow.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  assert.notEqual(start, -1, `the workflow has a ${job} job`);
  const end = lines.findIndex((line, index) => index > start && /^  [A-Za-z_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** The ids of every top-level job of a workflow, read from the lines under `jobs:`. */
function jobIds(workflow) {
  const lines = workflow.split('\n');
  const jobs = lines.indexOf('jobs:');
  assert.notEqual(jobs, -1, 'the workflow has jobs');
  return lines.slice(jobs + 1).filter((line) => /^  [A-Za-z_-]+:\s*$/.test(line)).map((line) => line.trim().slice(0, -1));
}

// main's ruleset requires the one check `required`, so a job it does not wait for is a job a pull
// request can merge past while it fails. Every other job must be in its needs.
test('the required job waits for every other CI job and runs whatever they did', () => {
  const workflow = read('.github/workflows/ci.yml');
  const required = jobText(workflow, 'required');
  assertIncludes(required, 'name: required');
  assertIncludes(required, 'if: always()');
  assertIncludes(required, 're-actors/alls-green@');
  const needs = required.match(/needs: \[([^\]]*)\]/);
  assert.ok(needs, 'required lists its needs');
  const others = jobIds(workflow).filter((id) => id !== 'required').sort();
  assert.deepEqual(needs[1].split(',').map((id) => id.trim()).sort(), others);
  // Only a merge that repeats a proven pull request may stand work down: every job but the one
  // that decides it, named in the order the workflow runs them.
  const skippable = jobIds(workflow).filter((id) => id !== 'required' && id !== 'already_tested');
  assert.ok(skippable.length >= 4, `the skippable jobs were read (${skippable})`);
  assertIncludes(required, `allowed-skips: \${{ github.event_name == 'push' && '${skippable.join(', ')}' || '' }}`);
});

// A tag can be moved to other code; a commit cannot. Each action is pinned by its full commit,
// with the release it is in a comment beside it, as the avitai repositories pin theirs.
test('every workflow pins each action it uses by commit', () => {
  const dir = path.join(repoRoot, '.github/workflows');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.yml'));
  assert.ok(files.length >= 4, 'the four workflows are read');
  let seen = 0;
  for (const name of files) {
    for (const line of read(`.github/workflows/${name}`).split('\n')) {
      const use = line.match(/^\s*(?:- )?uses:\s*(\S+)(.*)$/);
      if (!use || use[1].startsWith('./')) continue;
      seen += 1;
      assert.match(use[1], /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${line.trim()}`);
      assert.match(use[2], /^ # v\d/, `${name}: ${line.trim()} names its release`);
    }
  }
  assert.ok(seen >= 10, `the pinned uses were found (${seen})`);
});

// No push publishes: the tag names the merged commit, and the release is started from it by hand.
test('the release runs the whole of CI on the tagged commit and publishes what CI built', () => {
  const workflow = read('.github/workflows/release.yml');
  const on = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\njobs:'));
  assertIncludes(on, 'workflow_dispatch:');
  assert.doesNotMatch(on, /push:|tags:|release:/);
  assertIncludes(workflow, 'permissions: {}');
  assertIncludes(jobText(workflow, 'validate'), 'uses: ./.github/workflows/ci.yml');

  const publish = jobText(workflow, 'publish');
  assertIncludes(publish, 'needs: validate');
  assertIncludes(publish, 'contents: write');
  assert.doesNotMatch(jobText(workflow, 'validate'), /write/);
  assert.doesNotMatch(publish, /npm run package:xpi|npm test/, 'nothing is built twice');
  assertIncludes(publish, 'name: zotero-preflight-xpi');
  assertIncludes(publish, 'test "$GITHUB_REF_TYPE" = tag');
  assertIncludes(publish, 'test "$version" = "$tag"');
  assertIncludes(publish, 'test -f dist/update.json');
  assertIncludes(publish, 'GH_TOKEN: ${{ github.token }}');
  assert.ok(publish.indexOf('bash scripts/verify-xpi.sh') < publish.indexOf('gh release create'),
    'the downloaded XPI is verified before it is published');
});

/**
 * The `run:` script of the release workflow's "Publish release" step, dedented, so the test
 * executes the workflow's own commands rather than a copy of them.
 */
function publishStepScript() {
  const lines = read('.github/workflows/release.yml').split('\n');
  const start = lines.findIndex((line) => /- name: Publish release\s*$/.test(line));
  assert.notEqual(start, -1, 'the release workflow has a "Publish release" step');
  const runLine = lines.findIndex((line, index) => index > start && /^\s+run:/.test(line));
  assert.notEqual(runLine, -1, 'the publish step has a run command');
  const inline = lines[runLine].match(/^\s+run:\s*(?!\|)(\S.*)$/);
  if (inline) return inline[1];
  const body = [];
  for (const line of lines.slice(runLine + 1)) {
    if (line.trim() && !line.startsWith(' '.repeat(10))) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

/** Runs the publish step for a tag with a stand-in `gh` that records its arguments. */
function publishArgumentsFor(t, tag) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-gh-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const record = path.join(bin, 'args');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${record}"\n`, { mode: 0o755 });
  execFileSync('bash', ['-euo', 'pipefail', '-c', publishStepScript()], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REF_NAME: tag }
  });
  return fs.readFileSync(record, 'utf8').trim().split('\n');
}

// releases/latest is "the most recent non-prerelease, non-draft release" (GitHub REST docs), and
// both update_url and the README's download link go through it. A beta published as an ordinary
// release would become latest and be offered to every user, so a hyphenated version must be
// published as a prerelease -- and a plain one must not be.
test('a plain version tag is published as a full release with every dist file', (t) => {
  const args = publishArgumentsFor(t, 'v0.2.0');
  assert.deepEqual(args.slice(0, 3), ['release', 'create', 'v0.2.0']);
  assert.ok(args.includes('--generate-notes'));
  assert.ok(args.includes('--verify-tag'), 'a release is only made for a tag that exists');
  assert.ok(!args.includes('--prerelease'), JSON.stringify(args));
});

test('a hyphenated version tag is published as a prerelease, kept out of releases/latest', (t) => {
  const args = publishArgumentsFor(t, 'v0.2.0-beta.1');
  assert.deepEqual(args.slice(0, 3), ['release', 'create', 'v0.2.0-beta.1']);
  assert.ok(args.includes('--prerelease'), JSON.stringify(args));
});

// A glob publishes whatever the artifact holds. The release names the four files the build writes
// and the verifier checks, so nothing else in dist/ can reach the release page.
test('the release publishes the four built files by name and nothing else', (t) => {
  const version = require('../package.json').version;
  const published = publishArgumentsFor(t, `v${version}`).filter((arg) => arg.startsWith('dist/'));
  assert.deepEqual(published.sort(), [
    `dist/zotero-preflight-${version}.xpi`,
    `dist/zotero-preflight-${version}.xpi.sha256`,
    'dist/update.json',
    'dist/zotero-preflight.xpi',
  ].sort());
  assert.doesNotMatch(publishStepScript(), /dist\/\*/, 'no glob decides what is published');
});

test('XPI verifier checks archive layout and update manifest hash', () => {
  const script = read('scripts/verify-xpi.sh');

  assertIncludes(script, 'unzip -l');
  assertIncludes(script, 'manifest.json');
  assertIncludes(script, 'bootstrap.js');
  assertIncludes(script, 'prefs.js');
  assertIncludes(script, 'preferences.xhtml');
  assertIncludes(script, 'locale/en-US/preflight.ftl');
  assertIncludes(script, 'icons/preflight.svg');
  assertIncludes(script, 'chrome/content/run-progress.xhtml');
  assertIncludes(script, 'chrome/content/run-progress.css');
  assertIncludes(script, 'chrome/content/repair-plan-dialog.xhtml');
  assertIncludes(script, 'modules/dialog-utils.js');
  assertIncludes(script, 'modules/run-progress.js');
  assertIncludes(script, 'modules/notice-batcher.js');
  assertIncludes(script, 'modules/notice-delivery.js');
  assertIncludes(script, 'modules/repair-plan-dialog.js');
  assertIncludes(script, 'modules/e2e-driver.js');
  assertIncludes(script, 'sha256sum');
  assertIncludes(script, 'update_manifest="${dist_dir}/update.json"');
  // The output directory is overridable so the suite never deletes the gate's artifact.
  assertIncludes(script, 'dist_dir="${DIST_DIR:-dist}"');
});

test('XPI verifier passes a fresh build and refuses a fixed-name XPI that is not the release build', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  const env = { ...process.env, DIST_DIR: distDir };
  execFileSync('bash', ['scripts/package-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  execFileSync('bash', ['scripts/verify-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });

  // CONTROL: the download link must never serve something other than what update.json hashes.
  fs.appendFileSync(path.join(distDir, 'zotero-preflight.xpi'), 'tampered');
  assert.throws(
    () => execFileSync('bash', ['scripts/verify-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env }),
    (error) => /zotero-preflight\.xpi/.test(`${error.stderr}`)
  );
});

// A build missing a required file must be refused with that file named. The check used to end the
// script at the first failing grep under `set -e`, so the gate exited 1 with no output at all.
function verifyWithout(t, entries) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  const env = { ...process.env, DIST_DIR: distDir };
  execFileSync('bash', ['scripts/package-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  const version = require('../package.json').version;
  execFileSync('zip', ['-qd', path.join(distDir, `zotero-preflight-${version}.xpi`), ...entries], { stdio: 'pipe' });
  try {
    execFileSync('bash', ['scripts/verify-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  } catch (error) {
    return { status: error.status, stderr: `${error.stderr}` };
  }
  return { status: 0, stderr: '' };
}

test('XPI verifier names a required file missing from the build', (t) => {
  const { status, stderr } = verifyWithout(t, ['modules/run-progress.js']);

  assert.notEqual(status, 0);
  assert.match(stderr, /^XPI is missing required file: modules\/run-progress\.js$/m);
});

// A broken packaging rule usually drops several files; one run names the whole set rather than one
// per rerun.
test('XPI verifier names every required file missing from the build in one run', (t) => {
  const { status, stderr } = verifyWithout(t, ['bootstrap.js', 'modules/run-progress.js']);

  assert.notEqual(status, 0);
  assert.match(stderr, /^XPI is missing required file: bootstrap\.js$/m);
  assert.match(stderr, /^XPI is missing required file: modules\/run-progress\.js$/m);
});

// Asserting the shell source text pinned the implementation: three separate literals in this
// file broke on one refactor of the same script. This proves the behaviour the name claims,
// and exercises DIST_DIR, so it survives any rewrite that keeps the contract.
test('package script clears stale build artifacts before creating a new XPI', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));

  const stale = path.join(distDir, 'zotero-preflight-0.0.1-stale.xpi');
  fs.writeFileSync(stale, 'stale');

  execFileSync('bash', ['scripts/package-xpi.sh'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: { ...process.env, DIST_DIR: distDir }
  });

  assert.equal(fs.existsSync(stale), false, 'a stale artifact must not survive a rebuild');
  const version = require('../package.json').version;
  assert.equal(fs.existsSync(path.join(distDir, `zotero-preflight-${version}.xpi`)), true);
  assert.equal(fs.existsSync(path.join(distDir, 'update.json')), true);
});

test('Zotero smoke script is opt-in and bounded by disposable profile variables', () => {
  const script = read('scripts/smoke-zotero.sh');

  assertIncludes(script, 'ZOTERO_BIN');
  assertIncludes(script, 'ZOTERO_PROFILE');
  assertIncludes(script, 'timeout');
  assertIncludes(script, 'ZOTERO_SMOKE_LOG');
  assertIncludes(script, 'Preflight started');
  assertIncludes(script, 'grep');
  assertIncludes(script, 'preflight-');
  assertIncludes(script, '-ZoteroDebugText');
  // The refusals live in the shared library, and tests/zotero-scripts.test.js runs this script
  // against each input it must refuse; here it is enough that it calls the library for its prefix.
  assertIncludes(script, 'source scripts/lib/disposable-zotero.sh');
  assertIncludes(script, 'pr_prepare_disposable_profile preflight-smoke');
  // The startup marker alone passed while every command was broken; the wiring report is the
  // one further thing this script can check without seeding items or driving a command.
  assertIncludes(script, 'Preflight wiring check failed');
});

test('CI workflow verifies XPI without requiring Zotero GUI runner', () => {
  const ci = read('.github/workflows/ci.yml');
  const release = read('.github/workflows/release.yml');

  assertIncludes(ci, 'bash scripts/verify-xpi.sh');
  assertIncludes(release, 'bash scripts/verify-xpi.sh');
  assert.doesNotMatch(ci, /smoke-zotero\.sh/);
});

// zoteroplugins.org grades a listed plugin from its release XPI; CI runs the same check on the XPI
// it built. The check is third-party code, so it runs apart from the job that builds and uploads
// the artifact the release publishes, on a downloaded copy, with no token permissions.
test('CI fails an XPI the plugin catalogue would grade B or C, away from the release artifact', () => {
  const workflow = read('.github/workflows/ci.yml');
  const grader = 'uses: iliasbeshimov/zoteroplugins.org@';
  for (const id of jobIds(workflow).filter((job) => job !== 'catalogue_grade')) {
    assert.ok(!jobText(workflow, id).includes(grader), `${id} does not run the catalogue check`);
  }
  const grade = jobText(workflow, 'catalogue_grade');
  assertIncludes(grade, 'needs: [already_tested, package]');
  assertIncludes(grade, 'permissions: {}');
  assert.doesNotMatch(grade, /upload-artifact/);
  const download = grade.indexOf('uses: actions/download-artifact@');
  const check = grade.indexOf(grader);
  assert.ok(download >= 0 && check > download, 'download, then grade');
  assertIncludes(grade, 'name: zotero-preflight-xpi');
  assertIncludes(grade, 'xpi: dist/zotero-preflight-*.xpi');
  assertIncludes(grade, 'fail-on: B');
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
  assertIncludes(workflow, 'ZOTERO_SMOKE_LOG: ${{ runner.temp }}/preflight-zotero-smoke.log');
});

test('Zotero e2e workflow downloads Zotero onto a hosted runner and seeds a disposable profile', () => {
  const workflow = read('.github/workflows/zotero-e2e.yml');
  const ci = read('.github/workflows/ci.yml');

  assertIncludes(workflow, 'workflow_dispatch:');
  assertIncludes(workflow, 'runs-on: ubuntu-latest');
  assert.doesNotMatch(workflow, /self-hosted/);
  assertIncludes(workflow, 'channel=release&platform=linux-x86_64');
  assertIncludes(workflow, 'preflight-e2e.XXXXXX');
  assertIncludes(workflow, 'npm run package:xpi');
  assertIncludes(workflow, 'bash scripts/run-zotero-e2e.sh');
  assertIncludes(workflow, 'mktemp -d');
  assertIncludes(workflow, 'ZOTERO_PROFILE: ${{ steps.profile.outputs.path }}');
  assertIncludes(workflow, 'ZOTERO_E2E_LOG: ${{ runner.temp }}/preflight-zotero-e2e.log');
  assertIncludes(workflow, 'PREFLIGHT_E2E_RESULT: ${{ runner.temp }}/preflight-zotero-e2e-result.json');
  assert.doesNotMatch(ci, /run-zotero-e2e\.sh/);
});

test('Zotero e2e script is opt-in and refuses non-disposable paths before launch', () => {
  const script = read('scripts/run-zotero-e2e.sh');

  assertIncludes(script, 'ZOTERO_BIN');
  assertIncludes(script, 'ZOTERO_PROFILE');
  assertIncludes(script, 'PREFLIGHT_E2E=1');
  assertIncludes(script, 'PREFLIGHT_E2E_PROFILE');
  assertIncludes(script, 'PREFLIGHT_E2E_DATA_DIR');
  assertIncludes(script, 'PREFLIGHT_E2E_RESULT');
  assertIncludes(script, 'source scripts/lib/disposable-zotero.sh');
  assertIncludes(script, 'pr_prepare_disposable_profile preflight-e2e');
  assertIncludes(script, '-ZoteroDebugText');
});

// Every reference the verifier checked before this group was written BY THE BUILD: package-xpi.sh
// regenerates the .sha256, the fixed-name copy and update.json around whatever it has just
// packaged, so each of those checks is satisfied by construction and none of them can tell an XPI
// built from this tree from one built from another tree. A verifier's references have to have an
// origin the artefact cannot influence, and here the only such anchor is plugin/ itself.
//
// Measured 2026-11-24: a smoke leg was run on a deliberately broken tree (a bogus name added to
// bootstrap's required-wiring list), the source was restored from a saved copy, and `git status
// --porcelain` read 0 lines -- dist/ is gitignored, so that proof could not see it. The packaged
// bootstrap.js still carried the break, and verify-xpi.sh passed over it.
function buildThen(t, mutate) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  const env = { ...process.env, DIST_DIR: distDir };
  execFileSync('bash', ['scripts/package-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  const version = require('../package.json').version;
  const xpi = path.join(distDir, `zotero-preflight-${version}.xpi`);

  // Rewriting an entry invalidates the recorded checksum, which would refuse the build for the
  // wrong reason and prove nothing about correspondence. Re-record it, exactly as the build does,
  // so every check the verifier already made still passes and only the new one can fail.
  mutate(xpi, distDir);
  fs.copyFileSync(xpi, path.join(distDir, 'zotero-preflight.xpi'));
  const digest = execFileSync('sha256sum', [path.basename(xpi)], { cwd: distDir, encoding: 'utf8' });
  fs.writeFileSync(`${xpi}.sha256`, digest);
  const manifest = require('../plugin/manifest.json');
  const update = updateManifestText(manifest, digest.split(' ')[0]);
  fs.writeFileSync(path.join(distDir, 'update.json'), update);
  return runVerifier(env);
}

/** Runs verify-xpi.sh with `env`, returning its exit status and stderr instead of throwing. */
function runVerifier(env) {
  try {
    execFileSync('bash', ['scripts/verify-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  } catch (error) {
    return { status: error.status, stderr: `${error.stderr}` };
  }
  return { status: 0, stderr: '' };
}

/**
 * Packages a build, lets `alter` change dist/ after the build wrote it, and runs the verifier. The
 * XPI itself is left alone, so only a check on the files published beside it can refuse the build.
 */
function verifyAfter(t, alter) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  const env = { ...process.env, DIST_DIR: distDir };
  execFileSync('bash', ['scripts/package-xpi.sh'], { cwd: repoRoot, stdio: 'pipe', env });
  alter(distDir, require('../package.json').version);
  return runVerifier(env);
}

/** Rewrites the single update entry of dist/update.json, in the build's own formatting. */
function editUpdateEntry(distDir, edit) {
  const file = path.join(distDir, 'update.json');
  const update = JSON.parse(fs.readFileSync(file, 'utf8'));
  const addonID = require('../plugin/manifest.json').applications.zotero.id;
  edit(update.addons[addonID].updates[0]);
  fs.writeFileSync(file, `${JSON.stringify(update, null, 2)}\n`);
}

// Writes `relativePath` into the archive with the given content, replacing any entry already there.
function putInArchive(xpi, relativePath, content) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-stage-'));
  const target = path.join(staging, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  execFileSync('zip', ['-q', xpi, relativePath], { cwd: staging, stdio: 'pipe' });
  fs.rmSync(staging, { recursive: true, force: true });
}

test('XPI verifier refuses an entry whose content differs from the source tree', (t) => {
  // core/arxiv.js on purpose: it is not in the verifier's required_files list, so a pass here
  // could only come from the whole-tree comparison rather than from the enumerated presence check.
  const { status, stderr } = buildThen(t, (xpi) => {
    putInArchive(xpi, 'core/arxiv.js', 'this is not what the tree says\n');
  });
  assert.notEqual(status, 0, 'a build whose content disagrees with the tree must be refused');
  assert.match(stderr, /core\/arxiv\.js/);
});

test('XPI verifier refuses a build missing a source file nobody listed as required', (t) => {
  const { status, stderr } = buildThen(t, (xpi) => {
    execFileSync('zip', ['-qd', xpi, 'core/arxiv.js'], { stdio: 'pipe' });
  });
  assert.notEqual(status, 0, 'the comparison must cover every file in plugin/, not a chosen list');
  assert.match(stderr, /core\/arxiv\.js/);
});

test('XPI verifier refuses an entry that is in no source file at all', (t) => {
  const { status, stderr } = buildThen(t, (xpi) => {
    putInArchive(xpi, 'modules/not-in-the-tree.js', 'smuggled\n');
  });
  assert.notEqual(status, 0, 'an archive may not carry code the tree does not have');
  assert.match(stderr, /not-in-the-tree\.js/);
});

test('CONTROL: a build straight from the tree passes the correspondence check', (t) => {
  const { status, stderr } = buildThen(t, () => {});
  assert.equal(status, 0, `an untouched build must pass: ${stderr}`);
});

// Every file a release publishes has to be derived from the tagged tree, not only the XPI. The
// verifier used to read one field of update.json, its hash, so an update.json that sent Zotero to
// another download, or widened the Zotero versions it installs on, passed as long as the hash was
// left alone. The release artifact can be rewritten by any job of the run that built it, so each
// published byte is checked against what the tree produces.
test('XPI verifier refuses an update.json whose download link is not the release’s', (t) => {
  const { status, stderr } = verifyAfter(t, (distDir) => editUpdateEntry(distDir, (entry) => {
    entry.update_link = 'https://example.invalid/zotero-preflight.xpi';
  }));
  assert.notEqual(status, 0, 'an update.json naming another download must be refused');
  assert.match(stderr, /update\.json/);
});

test('XPI verifier refuses an update.json that widens the Zotero versions', (t) => {
  const { status, stderr } = verifyAfter(t, (distDir) => editUpdateEntry(distDir, (entry) => {
    entry.applications.zotero.strict_max_version = '*';
  }));
  assert.notEqual(status, 0, 'an update.json the manifest did not produce must be refused');
  assert.match(stderr, /update\.json/);
});

test('XPI verifier refuses a checksum file that names another file', (t) => {
  const { status, stderr } = verifyAfter(t, (distDir, version) => {
    const file = path.join(distDir, `zotero-preflight-${version}.xpi.sha256`);
    const [hash] = fs.readFileSync(file, 'utf8').split(/\s+/);
    fs.writeFileSync(file, `${hash}  something-else.xpi\n`);
  });
  assert.notEqual(status, 0, 'a checksum sha256sum -c cannot use beside the XPI must be refused');
  assert.match(stderr, /\.sha256/);
});

test('XPI verifier refuses a file in dist/ that the build does not write', (t) => {
  const { status, stderr } = verifyAfter(t, (distDir) => {
    fs.writeFileSync(path.join(distDir, 'extra-download.js'), 'smuggled\n');
  });
  assert.notEqual(status, 0, 'dist/ may hold the four built files and nothing else');
  assert.match(stderr, /extra-download\.js/);
});

test('CONTROL: an unaltered build passes the checks on the files beside the XPI', (t) => {
  const { status, stderr } = verifyAfter(t, () => {});
  assert.equal(status, 0, `an untouched build must pass: ${stderr}`);
});
