const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

// The three scripts that launch a real Zotero refuse anything that is not unmistakably a throwaway
// profile, before they launch it. These run each script for real, with inputs it must refuse, and
// read the refusal -- the refusals live in one shared library, so a script that stops sourcing it,
// or a library that loses a check, fails here rather than at someone's own Zotero.

const SCRIPTS = [
  { file: 'scripts/smoke-zotero.sh', prefix: 'paper-reconciler-smoke' },
  { file: 'scripts/run-zotero-e2e.sh', prefix: 'paper-reconciler-e2e' },
  { file: 'scripts/benchmark-zotero.sh', prefix: 'paper-reconciler-bench', env: { BENCH_SIZE: '10' } }
];

function tempDir(t, name) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-script-test-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return name ? path.join(parent, name) : parent;
}

// A stand-in Zotero install: an executable that would only print if it were ever launched.
function fakeZotero(t) {
  const dir = tempDir(t, 'zotero-install');
  fs.mkdirSync(dir);
  const bin = path.join(dir, 'zotero');
  fs.writeFileSync(bin, '#!/usr/bin/env bash\necho LAUNCHED\n', { mode: 0o755 });
  return { dir, bin };
}

function refusal(script, env) {
  try {
    execFileSync('bash', [script], { cwd: repoRoot, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return { stderr: `${error.stderr}`, stdout: `${error.stdout}` };
  }
  assert.fail(`${script} accepted inputs it must refuse`);
}

for (const { file, prefix, env = {} } of SCRIPTS) {
  test(`${file} refuses a profile that is not named as disposable`, (t) => {
    const { bin } = fakeZotero(t);
    const { stderr, stdout } = refusal(file, { ...env, ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'abcd.default') });
    assert.match(stderr, new RegExp(`disposable ${prefix} profile`));
    assert.doesNotMatch(stdout, /LAUNCHED/);
  });

  test(`${file} refuses a profile that is not empty`, (t) => {
    const { bin } = fakeZotero(t);
    const profile = tempDir(t, `${prefix}.nonempty`);
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, 'prefs.js'), '');
    const { stderr, stdout } = refusal(file, { ...env, ZOTERO_BIN: bin, ZOTERO_PROFILE: profile });
    assert.match(stderr, /empty disposable profile/);
    assert.doesNotMatch(stdout, /LAUNCHED/);
  });

  test(`${file} refuses a data directory outside the profile`, (t) => {
    const { bin } = fakeZotero(t);
    const { stderr } = refusal(file, {
      ...env,
      ZOTERO_BIN: bin,
      ZOTERO_PROFILE: tempDir(t, `${prefix}.outside`),
      ZOTERO_DATA_DIR: tempDir(t, 'Zotero')
    });
    assert.match(stderr, /ZOTERO_DATA_DIR must live inside/);
  });

  // A disposable profile launched beside a running Zotero can reach that Zotero instead of starting
  // its own. The guard looks for any running process whose executable is in the same install.
  test(`${file} refuses to launch while that Zotero install is running`, async (t) => {
    const { dir, bin } = fakeZotero(t);
    const running = path.join(dir, 'zotero-bin');
    fs.copyFileSync(fs.realpathSync('/bin/sleep'), running);
    fs.chmodSync(running, 0o755);
    const child = spawn(running, ['30'], { stdio: 'ignore' });
    t.after(() => child.kill());
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { stderr, stdout } = refusal(file, { ...env, ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, `${prefix}.busy`) });
    assert.match(stderr, /running/);
    assert.match(stderr, new RegExp(`${child.pid}`));
    assert.doesNotMatch(stdout, /LAUNCHED/);
  });
}

test('the benchmark needs exactly one of BENCH_SIZE and BENCH_SOURCE_DB', (t) => {
  const { bin } = fakeZotero(t);
  const none = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'paper-reconciler-bench.none') });
  assert.match(none.stderr, /BENCH_SIZE or BENCH_SOURCE_DB/);
  const both = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'paper-reconciler-bench.both'),
    BENCH_SIZE: '10',
    BENCH_SOURCE_DB: '/nonexistent/zotero.sqlite'
  });
  assert.match(both.stderr, /BENCH_SIZE or BENCH_SOURCE_DB/);
});

// Runs the benchmark to completion against the stand-in Zotero, which writes no result, so the run
// always fails after its launch -- by which point everything copied into the profile is in place.
// A run that reaches its launch must not depend on how busy the machine running the tests is, so it
// reads a quiet load unless the test supplies one.
function runBenchmark(env) {
  const quiet = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paper-reconciler-load-')), 'loadavg');
  fs.writeFileSync(quiet, '0.10 0.10 0.10 1/500 12345\n');
  try {
    execFileSync('bash', ['scripts/benchmark-zotero.sh'], { cwd: repoRoot, env: { ...process.env, BENCH_LOADAVG_FILE: quiet, ...env }, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stderr: '', stdout: '' };
  } catch (error) {
    return { status: error.status, stderr: `${error.stderr}`, stdout: `${error.stdout}` };
  } finally {
    fs.rmSync(path.dirname(quiet), { recursive: true, force: true });
  }
}

function sourceLibrary(t, files) {
  const dir = tempDir(t, 'source-data');
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

// Found by the first apply over a real library copy after the transaction fix: only zotero.sqlite
// was copied, so Zotero 10 started with an empty content index and rebuilt it for the whole
// library in the background (fulltext.js, startQueueDrain), in transactions every timed change had
// to wait behind. A person's library has its index; the copy must too.
test('the benchmark copies the full-text index that sits beside the source database', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database', 'fulltext.sqlite': 'content index' });
  const profile = tempDir(t, 'paper-reconciler-bench.withindex');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite') });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.equal(fs.readFileSync(path.join(profile, 'zotero-data', 'zotero.sqlite'), 'utf8'), 'main database');
  assert.equal(fs.readFileSync(path.join(profile, 'zotero-data', 'fulltext.sqlite'), 'utf8'), 'content index');
});

test('CONTROL: a source with no full-text index beside it is copied alone', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const profile = tempDir(t, 'paper-reconciler-bench.noindex');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite') });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.equal(fs.existsSync(path.join(profile, 'zotero-data', 'fulltext.sqlite')), false);
});

test('the benchmark refuses a full-text index with an unfinished write-ahead log or journal', (t) => {
  for (const pending of ['fulltext.sqlite-wal', 'fulltext.sqlite-journal']) {
    const { bin } = fakeZotero(t);
    const source = sourceLibrary(t, { 'zotero.sqlite': 'main database', 'fulltext.sqlite': 'content index', [pending]: 'unfinished' });
    const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
      ZOTERO_BIN: bin,
      ZOTERO_PROFILE: tempDir(t, `paper-reconciler-bench.${pending.replace(/\W/g, '')}`),
      BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite')
    });
    assert.match(stderr, new RegExp(pending.replace('.', '\\.')));
    assert.doesNotMatch(stdout, /LAUNCHED/);
  }
});

// Found 2026-11-12: runs launched while another job held 8-12 of the 24 hardware threads came out
// 2-3x slower, through shared memory bandwidth, cache and turbo clocks rather than waiting for a
// core, so no accounting can correct them. The benchmark refuses to time anything on a busy
// machine. The load average is read from a file the test can supply.
function loadFile(t, oneMinute) {
  const file = path.join(tempDir(t), 'loadavg');
  fs.writeFileSync(file, `${oneMinute} 1.00 1.00 1/500 12345\n`);
  return file;
}

test('the benchmark refuses to start on a busy machine', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'paper-reconciler-bench.busy'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: '8',
    BENCH_LOADAVG_FILE: loadFile(t, '21.21')
  });
  assert.match(stderr, /busy/);
  assert.match(stderr, /21\.21/);
  assert.match(stderr, /limit 8/);
  assert.doesNotMatch(stdout, /LAUNCHED/);
});

test('CONTROL: a quiet machine passes the check and reaches the launch', (t) => {
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'paper-reconciler-bench.quiet'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: '8',
    BENCH_LOADAVG_FILE: loadFile(t, '1.27')
  });
  assert.doesNotMatch(run.stderr, /busy/);
  assert.match(run.stderr, /wrote no seed result/, 'the run reached its launch');
});

test('the benchmark refuses a load limit that is not a number', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'paper-reconciler-bench.badlimit'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: 'eight'
  });
  assert.match(stderr, /BENCH_MAX_LOAD must be a number/);
});
