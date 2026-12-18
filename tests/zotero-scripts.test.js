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
  { file: 'scripts/smoke-zotero.sh', prefix: 'preflight-smoke' },
  { file: 'scripts/run-zotero-e2e.sh', prefix: 'preflight-e2e' },
  { file: 'scripts/benchmark-zotero.sh', prefix: 'preflight-bench', env: { BENCH_SIZE: '10' } }
];

function tempDir(t, name) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-script-test-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return name ? path.join(parent, name) : parent;
}

// A stand-in Zotero install: an executable that would only print if it were ever launched, plus
// whatever `body` adds.
function fakeZotero(t, body = '') {
  const dir = tempDir(t, 'zotero-install');
  fs.mkdirSync(dir);
  const bin = path.join(dir, 'zotero');
  fs.writeFileSync(bin, `#!/usr/bin/env bash\necho LAUNCHED\n${body}\n`, { mode: 0o755 });
  return { dir, bin };
}

// Some refusals come after the profile is prepared, which builds the XPI, so each run builds into a
// directory of its own rather than the repository's dist/ (see runBenchmark).
function refusal(script, env) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-dist-'));
  try {
    // Its own machine lock and heavy-job registry, for the same reason runBenchmark has them: a
    // refusal that happens AFTER the lock is taken would otherwise queue behind another session's
    // heavy job for the 1,800-second default. Measured the moment this was added -- the suite hung
    // past two minutes against a real shared hold, which is the lock working and the test wrong.
    const lock = path.join(distDir, 'machine.lock');
    // BENCH_MAX_LOAD pinned for the reason given in runBenchmark: unset, it is `nproc / 3`, so an
    // assertion about the limit measures the runner's core count. Both load callers here already
    // pass 8; this is so the next one cannot forget.
    execFileSync('bash', [script], { cwd: repoRoot, env: { ...process.env, DIST_DIR: distDir, BENCH_MACHINE_LOCK: lock, BENCH_LOCK_WAIT: '5', BENCH_HEAVY_JOBS_CMD: 'true', BENCH_MAX_LOAD: '8', ...env }, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    return { stderr: `${error.stderr}`, stdout: `${error.stdout}` };
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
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
    // A copy of bash, not of sleep. The guard matches on /proc/<pid>/exe, so the live process has
    // to BE a file inside the install -- and a copied binary is run under a different argv[0] than
    // its own name. coreutils on some images is a multi-call binary that dispatches on argv[0]:
    // run as `zotero-bin` it finds no applet, exits 127 at once (measured: exit 127, /proc/<pid>
    // gone), and the guard then correctly reports nothing running. bash ignores argv[0] here.
    // `sleep 30; :` rather than `sleep 30`, because bash exec's a lone command and the exe would
    // become sleep's path, outside the install (measured).
    const source = fs.realpathSync('/bin/bash');
    fs.copyFileSync(source, running);
    fs.chmodSync(running, 0o755);
    const child = spawn(running, ['-c', 'sleep 30; :'], { stdio: 'ignore' });
    t.after(() => child.kill());
    // The guard reads each process's /proc/<pid>/exe, so wait for the child to BE that executable
    // rather than for a fixed delay: a child that has not exec'd yet and a guard that never fires
    // are the same failure otherwise. Locally exec lands in about 1 ms.
    const exeOf = (pid) => {
      try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch (error) { return `unreadable (${error.code})`; }
    };
    const until = Date.now() + 2000;
    while (exeOf(child.pid) !== running && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Two things the guard needs, asserted separately: the process runs from inside the install,
    // and it is still there. Checking only the first let a binary that exec'd and immediately
    // exited read as a guard that failed to notice it.
    const copied = `copied ${source}; child ${child.exitCode === null ? 'running' : `exited ${child.exitCode}`}`;
    assert.equal(exeOf(child.pid), running, `the fake Zotero never became the running executable: ${copied}`);
    assert.equal(child.exitCode, null, `the fake Zotero exited instead of staying up: ${copied}`);
    assert.equal(child.signalCode, null, `the fake Zotero was signalled: ${copied}`);
    // The guard's own logic, run from here against the same /proc, immediately before the script
    // runs -- and reporting every step of it, because node reading /proc/<pid>/exe for one known
    // pid and bash enumerating /proc/[0-9]* are not the same measurement, and on a runner where
    // the guard did not fire the first succeeded while the second came back empty.
    const probe = execFileSync('bash', ['-c', `
      install="$(dirname "$(readlink -f "$1")")"
      pid_dir=$([ -d "/proc/$2" ] && echo present || echo absent)
      direct="$(readlink -v "/proc/$2/exe" 2>&1)" || direct="failed: $direct"
      entries=0
      matched=""
      for proc in /proc/[0-9]*; do
        entries=$((entries + 1))
        exe="$(readlink "$proc/exe" 2>/dev/null)" || continue
        case "$exe" in "$install"/zotero*) matched="$matched \${proc#/proc/}" ;; esac
      done
      case "$direct" in "$install"/zotero*) hit=yes ;; *) hit=no ;; esac
      printf 'install=%s\npid_dir=%s\ndirect=%s\nentries=%s\ncase_on_direct=%s\nmatched=%s\n' \
        "$install" "$pid_dir" "$direct" "$entries" "$hit" "$matched"
    `, '--', bin, String(child.pid)], { encoding: 'utf8' });
    const scanned = Object.fromEntries(probe.trim().split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1).trim()];
    }));
    const fateOf = () => (child.signalCode ? `killed by ${child.signalCode}`
      : child.exitCode === null ? 'still running' : `exited ${child.exitCode}`);
    assert.equal(
      scanned.matched,
      `${child.pid}`,
      `the guard's own scan missed the child: ${JSON.stringify(scanned)}; `
        + `the child is ${fateOf()}, node now reads its exe as ${exeOf(child.pid)}`
    );
    const { stderr, stdout } = refusal(file, { ...env, ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, `${prefix}.busy`) });
    // What the guard had to work with, for a failure on a machine that is not this one. The
    // child's exit status is the discriminator: a signal names a killer, an exit code says the
    // copied binary refused to run.
    const saw = `pid ${child.pid} ${fateOf()}, exe now ${exeOf(child.pid)}; the scan before the run saw ${JSON.stringify(scanned)}; stdout ${JSON.stringify(stdout)}`;
    assert.match(stderr, /running/, saw);
    assert.match(stderr, new RegExp(`${child.pid}`), saw);
    assert.doesNotMatch(stdout, /LAUNCHED/, saw);
  });
}

test('the benchmark needs exactly one of BENCH_SIZE, BENCH_SOURCE_DB and BENCH_SOURCE_DIR', (t) => {
  const { bin } = fakeZotero(t);
  const message = /exactly one of BENCH_SIZE, BENCH_SOURCE_DB or BENCH_SOURCE_DIR/;
  const none = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.none') });
  assert.match(none.stderr, message);
  const pairs = [
    { BENCH_SIZE: '10', BENCH_SOURCE_DB: '/nonexistent/zotero.sqlite' },
    { BENCH_SIZE: '10', BENCH_SOURCE_DIR: '/nonexistent' },
    { BENCH_SOURCE_DB: '/nonexistent/zotero.sqlite', BENCH_SOURCE_DIR: '/nonexistent' }
  ];
  for (const [i, pair] of pairs.entries()) {
    const both = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, `preflight-bench.both${i}`), ...pair });
    assert.match(both.stderr, message, JSON.stringify(pair));
  }
});

// --- fixtures: a whole data directory, built once --------------------------------------------

function fixtureDir(t, { fulltext = true, storage = true, fixtureJson = true } = {}) {
  const dir = tempDir(t, 'fixture');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'zotero.sqlite'), 'main database');
  if (fulltext) fs.writeFileSync(path.join(dir, 'fulltext.sqlite'), 'content index');
  if (storage) {
    fs.mkdirSync(path.join(dir, 'storage', 'ABCD1234'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'storage', 'ABCD1234', 'paper.pdf'), '');
    fs.writeFileSync(path.join(dir, 'storage', 'ABCD1234', '.zotero-ft-cache'), 'indexed text');
  }
  if (fixtureJson) fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify({ kind: 'synthetic', planted: { size: 1 } }));
  return dir;
}

test('a fixture directory is copied whole: both databases, storage, and its planted counts', (t) => {
  const { bin } = fakeZotero(t);
  const fixture = fixtureDir(t);
  const profile = tempDir(t, 'preflight-bench.fixture');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DIR: fixture });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  const data = path.join(profile, 'zotero-data');
  assert.equal(fs.readFileSync(path.join(data, 'zotero.sqlite'), 'utf8'), 'main database');
  assert.equal(fs.readFileSync(path.join(data, 'fulltext.sqlite'), 'utf8'), 'content index');
  assert.equal(fs.readFileSync(path.join(data, 'storage', 'ABCD1234', '.zotero-ft-cache'), 'utf8'), 'indexed text');
  assert.equal(fs.statSync(path.join(data, 'storage', 'ABCD1234', 'paper.pdf')).size, 0, 'a placeholder stays zero bytes');
  assert.ok(fs.existsSync(path.join(profile, 'bench-results', 'fixture.json')), 'the planted counts travel with the copy');
  assert.equal(fs.readFileSync(path.join(fixture, 'zotero.sqlite'), 'utf8'), 'main database', 'the fixture itself is untouched');
});

test('a fixture without a database, or with an unfinished write, is refused before launch', (t) => {
  const { bin } = fakeZotero(t);
  const empty = tempDir(t, 'empty-fixture');
  fs.mkdirSync(empty);
  const none = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.nodb'), BENCH_SOURCE_DIR: empty });
  assert.match(none.stderr, /holds no zotero\.sqlite/);
  assert.doesNotMatch(none.stdout, /LAUNCHED/);
  const open = fixtureDir(t);
  fs.writeFileSync(path.join(open, 'zotero.sqlite-wal'), 'unfinished');
  const wal = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.walfix'), BENCH_SOURCE_DIR: open });
  assert.match(wal.stderr, /zotero\.sqlite-wal/);
  assert.doesNotMatch(wal.stdout, /LAUNCHED/);
  // The full-text index beside it is checked the same way.
  const openIndex = fixtureDir(t);
  fs.writeFileSync(path.join(openIndex, 'fulltext.sqlite-journal'), 'unfinished');
  const journal = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.journalfix'), BENCH_SOURCE_DIR: openIndex });
  assert.match(journal.stderr, /fulltext\.sqlite-journal/);
  assert.doesNotMatch(journal.stdout, /LAUNCHED/);
});

// A cheap refusal, so it comes before the lock and the load settle: it was after them once, and on a
// loaded machine this test sat out a 300 s settle and was then refused for load, never reaching the
// room check. A busy load here makes that order fail fast rather than slowly.
// A fixture is finished only when its fixture.json is there: both builders write it last, after
// everything else is in place. A directory without one is an interrupted build, and measuring it
// would report numbers about a half-written library rather than fail.
test('a fixture directory without fixture.json is refused as unfinished, before launch', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.nojson'), BENCH_SOURCE_DIR: fixtureDir(t, { fixtureJson: false })
  });
  assert.match(stderr, /holds no fixture\.json/);
  assert.doesNotMatch(stdout, /LAUNCHED/);
});

test('a copy that would not fit beside the profile is refused before anything is copied', (t) => {
  const { bin } = fakeZotero(t);
  const profile = tempDir(t, 'preflight-bench.full');
  const busy = path.join(tempDir(t), 'loadavg');
  fs.writeFileSync(busy, '99.00 99.00 99.00 1/500 12345\n');
  const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DIR: fixtureDir(t),
    BENCH_LOADAVG_FILE: busy, BENCH_LOAD_SETTLE: '0',
    // More headroom than any disk has: the arithmetic must refuse, whatever this machine holds.
    BENCH_COPY_HEADROOM_BYTES: '1000000000000000000'
  });
  assert.match(stderr, /Not enough room beside/);
  assert.doesNotMatch(stdout, /LAUNCHED/);
  assert.equal(fs.existsSync(path.join(profile, 'zotero-data', 'zotero.sqlite')), false);
});

test('CONTROL: the same copy with ordinary headroom is not refused for room', (t) => {
  const { bin } = fakeZotero(t);
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.room'), BENCH_SOURCE_DIR: fixtureDir(t), BENCH_COPY_HEADROOM_BYTES: '0' });
  assert.doesNotMatch(run.stderr, /Not enough room/);
  assert.match(run.stderr, /wrote no measure result/);
});

test('attachments are opt-in, for a synthetic library only, and reach the seeding Zotero', (t) => {
  const { bin } = fakeZotero(t, 'echo "attachments: [$PREFLIGHT_BENCH_ATTACHMENTS]"');
  const bad = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.attbad'), BENCH_SIZE: '10', BENCH_ATTACHMENTS: 'yes' });
  assert.match(bad.stderr, /BENCH_ATTACHMENTS must be 0 or 1/);
  const copy = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.attcopy'), BENCH_SOURCE_DIR: fixtureDir(t), BENCH_ATTACHMENTS: '1' });
  assert.match(copy.stderr, /needs BENCH_SIZE/);
  const on = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.atton'), BENCH_SIZE: '10', BENCH_ATTACHMENTS: '1' });
  assert.match(on.stderr, /attachments: \[1\]/);
  const off = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.attoff'), BENCH_SIZE: '10' });
  assert.match(off.stderr, /attachments: \[0\]/);
});

test('a fixture build needs a synthetic size, a new or empty directory, and measures nothing', (t) => {
  const { bin } = fakeZotero(t);
  const out = tempDir(t, 'fixture-out');
  const copy = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.fxcopy'), BENCH_SOURCE_DIR: fixtureDir(t), BENCH_FIXTURE_OUT: out });
  assert.match(copy.stderr, /BENCH_FIXTURE_OUT builds a synthetic fixture/);
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'left-over'), '');
  const busy = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.fxbusy'), BENCH_SIZE: '10', BENCH_FIXTURE_OUT: out });
  assert.match(busy.stderr, /new or empty directory/);
  const apply = refusal('scripts/benchmark-zotero.sh', { ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.fxapply'), BENCH_SIZE: '10', BENCH_FIXTURE_OUT: tempDir(t, 'fx2'), BENCH_APPLY: '1' });
  assert.match(apply.stderr, /measures nothing/);
});

// A stand-in Zotero that does what a real run leaves behind: a result for its mode, and for a seed
// a data directory with both databases and a storage folder.
function workingZotero(t, { seedOk = true, leaveWal = false, unreadableFile = false } = {}) {
  return fakeZotero(t, [
    'data="$PREFLIGHT_BENCH_DATA_DIR"',
    'if [[ "$PREFLIGHT_BENCH_MODE" == seed ]]; then',
    '  mkdir -p "$data/storage/K1"; echo db > "$data/zotero.sqlite"; echo idx > "$data/fulltext.sqlite"',
    '  : > "$data/storage/K1/a.pdf"; echo text > "$data/storage/K1/.zotero-ft-cache"',
    leaveWal ? '  echo unfinished > "$data/zotero.sqlite-wal"' : '',
    unreadableFile ? '  echo bytes > "$data/storage/K1/b.pdf"; chmod 000 "$data/storage/K1/b.pdf"' : '',
    `  echo '{"ok": ${seedOk}, "seedMs": 5, "written": 10, "planted": {"size": 10, "seed": 1}, "attachments": {"queues": {"extraction": 0}, "states": {}, "placeholders": 1, "contents": 1, "drain": {"passes": 1, "stalledPasses": 0}}}' > "$PREFLIGHT_BENCH_RESULT"`,
    'else',
    '  echo \'{"ok": true, "runs": []}\' > "$PREFLIGHT_BENCH_RESULT"',
    'fi'
  ].join('\n'));
}

test('a fixture build copies the seeded data directory out, writes fixture.json, and stops', (t) => {
  const { bin } = workingZotero(t);
  const profile = tempDir(t, 'preflight-bench.build');
  const out = tempDir(t, 'built-fixture');
  // The machine lock is held by someone else for the whole run: a build is heavy work, so it must
  // not wait on it.
  const lock = path.join(tempDir(t), 'held.lock');
  fs.writeFileSync(lock, '');
  const holder = spawn('flock', ['-x', lock, 'sleep', '30'], { stdio: 'ignore' });
  t.after(() => holder.kill());
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SIZE: '10', BENCH_ATTACHMENTS: '1', BENCH_FIXTURE_OUT: out, BENCH_MACHINE_LOCK: lock, BENCH_LOCK_WAIT: '0' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'zotero.sqlite'), 'utf8'), 'db\n');
  assert.equal(fs.readFileSync(path.join(out, 'fulltext.sqlite'), 'utf8'), 'idx\n');
  assert.equal(fs.readFileSync(path.join(out, 'storage', 'K1', '.zotero-ft-cache'), 'utf8'), 'text\n');
  const fixture = JSON.parse(fs.readFileSync(path.join(out, 'fixture.json'), 'utf8'));
  assert.equal(fixture.kind, 'synthetic');
  assert.equal(fixture.size, 10);
  assert.equal(fixture.attachments, true);
  assert.equal(fixture.seed, 1);
  assert.equal(fixture.zotero, '', 'the stand-in has no application.ini, so no version: it still publishes');
  assert.deepEqual(fixture.planted, { size: 10, seed: 1 });
  assert.deepEqual(fixture.attachmentSeed.drain, { passes: 1, stalledPasses: 0 });
  assert.equal(fs.existsSync(path.join(profile, 'bench-results', 'measure.json')), false, 'nothing was measured');
  assert.equal(fs.existsSync(path.join(profile, 'zotero-data')), false, 'the profile copy is removed once the fixture holds it');
});

// The copy goes to a sibling and is renamed onto the final path only when complete, so a build
// killed mid-copy leaves no directory at the final path for a later run to mistake for a fixture.
test('a fixture build that dies during the copy leaves nothing at the final path', (t) => {
  // A copy that fails part-way: the seeded library holds a storage file the copy can stat but not
  // read, so it fails after the databases are copied.
  const { bin } = workingZotero(t, { unreadableFile: true });
  const out = tempDir(t, 'killed-fixture');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.killcopy'), BENCH_SIZE: '10', BENCH_FIXTURE_OUT: out });
  assert.notEqual(run.status, 0, 'the failed copy fails the build');
  assert.match(run.stderr, /EACCES/, 'and it failed in the copy, not before it');
  assert.equal(fs.existsSync(out), false, 'nothing at the final path');
  const siblings = fs.readdirSync(path.dirname(out)).filter((name) => name.startsWith(path.basename(out)));
  assert.deepEqual(siblings, [], 'no partial copy left beside it either');
});

test('CONTROL: a seed that did not succeed writes no fixture', (t) => {
  const { bin } = workingZotero(t, { seedOk: false });
  const out = tempDir(t, 'failed-fixture');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.buildfail'), BENCH_SIZE: '10', BENCH_FIXTURE_OUT: out });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /no fixture was written/);
  assert.equal(fs.existsSync(path.join(out, 'zotero.sqlite')), false);
});

test('a seeded library whose database was left open writes no fixture', (t) => {
  const { bin } = workingZotero(t, { leaveWal: true });
  const out = tempDir(t, 'open-fixture');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.buildwal'), BENCH_SIZE: '10', BENCH_FIXTURE_OUT: out });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /zotero\.sqlite-wal/);
  assert.equal(fs.existsSync(out), false, 'nothing at the final path');
  const siblings = fs.readdirSync(path.dirname(out)).filter((name) => name.startsWith(path.basename(out)));
  assert.deepEqual(siblings, []);
});

test('a run that reaches its report removes the library it copied in, unless asked to keep it', (t) => {
  const { bin } = workingZotero(t);
  const gone = tempDir(t, 'preflight-bench.cleanup');
  runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: gone, BENCH_SOURCE_DIR: fixtureDir(t) });
  assert.ok(fs.existsSync(path.join(gone, 'bench-results')), 'the results stay');
  assert.equal(fs.existsSync(path.join(gone, 'zotero-data')), false, 'the copied library is removed');
  const kept = tempDir(t, 'preflight-bench.keep');
  runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: kept, BENCH_SOURCE_DIR: fixtureDir(t), BENCH_KEEP_DATA: '1' });
  assert.ok(fs.existsSync(path.join(kept, 'zotero-data', 'zotero.sqlite')), 'kept when asked');
});

// Runs the benchmark to completion against the stand-in Zotero, which writes no result, so the run
// always fails after its launch -- by which point everything copied into the profile is in place.
// A run that reaches its launch must not depend on how busy the machine running the tests is, so it
// reads a quiet load unless the test supplies one.
// It builds the XPI into a directory of its own: test files run in parallel, and two of them
// rebuilding the repository's dist/ at once deleted each other's build mid-way (2026-11-13).
function runBenchmark(env) {
  const quiet = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-load-')), 'loadavg');
  fs.writeFileSync(quiet, '0.10 0.10 0.10 1/500 12345\n');
  const distDir = path.join(path.dirname(quiet), 'dist');
  // Its own machine lock and its own heavy-job registry. The real ones belong to the machine: a
  // test taking the shared lock would queue behind another session's 16-minute gate, and sixteen
  // tests taking it would serialise the suite. A private lock still exercises the locked path, so
  // the change is inside every one of these tests' corpus rather than outside it.
  const lock = path.join(path.dirname(quiet), 'machine.lock');
  // Its own load limit. The script defaults to `nproc / 3`, so a test that leaves it unset asserts
  // the CORE COUNT OF THE MACHINE IT RAN ON: 8 on this 24-thread desktop, 0.666667 on a 2-core CI
  // runner. Three settle tests were written against the desktop's 8 and went green here and red on
  // both Node versions in CI, with the limit as the only difference in the message. Pinning it here
  // rather than in each test is what stops the next one inheriting it -- every load fixture below
  // (9.63, 0.40, 0.10) is chosen against this 8. A test may still override it, and one asserts the
  // `nproc / 3` default itself by passing `BENCH_MAX_LOAD: undefined`.
  const vars = { ...process.env, BENCH_LOADAVG_FILE: quiet, DIST_DIR: distDir, BENCH_MACHINE_LOCK: lock, BENCH_LOCK_WAIT: '5', BENCH_HEAVY_JOBS_CMD: 'true', BENCH_MAX_LOAD: '8', ...env };
  // `undefined` reaches the child as the STRING "undefined", which the script rejects as not a
  // number -- so a test could not ask for a default by omitting a key. Dropping the key is how it asks.
  for (const [name, value] of Object.entries(vars)) if (value === undefined) delete vars[name];
  try {
    execFileSync('bash', ['scripts/benchmark-zotero.sh'], { cwd: repoRoot, env: vars, encoding: 'utf8', stdio: 'pipe' });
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
// BENCH_RESULT_DIR may be a directory an earlier run already wrote to. A launch that writes no
// result must fail, not have the earlier run's result read as its own.
test('the benchmark fails a launch that wrote no result, whatever an earlier run left in the result directory', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const results = tempDir(t);
  const stale = JSON.stringify({ ok: true, mode: 'measure', runs: [] });
  fs.writeFileSync(path.join(results, 'measure.json'), stale);
  fs.writeFileSync(path.join(results, 'measure.progress'), 'an earlier run\'s last step\n');
  const run = runBenchmark({
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'preflight-bench.stale'),
    BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite'),
    BENCH_RESULT_DIR: results
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /wrote no measure result/);
  assert.match(run.stderr, /No progress file was written/, 'the earlier run\'s progress is not shown as this one\'s');
});

test('the benchmark copies the full-text index that sits beside the source database', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database', 'fulltext.sqlite': 'content index' });
  const profile = tempDir(t, 'preflight-bench.withindex');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite') });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.equal(fs.readFileSync(path.join(profile, 'zotero-data', 'zotero.sqlite'), 'utf8'), 'main database');
  assert.equal(fs.readFileSync(path.join(profile, 'zotero-data', 'fulltext.sqlite'), 'utf8'), 'content index');
});

test('the scripts that launch Zotero build and install the XPI from DIST_DIR, leaving dist/ alone', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const profile = tempDir(t, 'preflight-bench.distdir');
  const distDir = tempDir(t, 'own-dist');
  const repoDist = path.join(repoRoot, 'dist');
  const before = fs.existsSync(repoDist) ? fs.statSync(repoDist).mtimeMs : null;
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite'), DIST_DIR: distDir });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  const version = require('../package.json').version;
  const built = path.join(distDir, `zotero-preflight-${version}.xpi`);
  assert.ok(fs.existsSync(built), 'built into DIST_DIR');
  // Byte-equal, not merely present: an install path still reading dist/ copies whatever stale XPI
  // an earlier build left there, and a presence check passed against exactly that.
  // From the manifest, not written here: the file must be named after the add-on id, so a
  // literal would keep passing while the real install path had moved.
  const addonID = require('../plugin/manifest.json').applications.zotero.id;
  const installed = path.join(profile, 'extensions', `${addonID}.xpi`);
  assert.ok(fs.readFileSync(installed).equals(fs.readFileSync(built)), 'installed the XPI built into DIST_DIR');
  assert.equal(fs.existsSync(repoDist) ? fs.statSync(repoDist).mtimeMs : null, before, 'dist/ untouched');
});

test('CONTROL: a source with no full-text index beside it is copied alone', (t) => {
  const { bin } = fakeZotero(t);
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const profile = tempDir(t, 'preflight-bench.noindex');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite') });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.equal(fs.existsSync(path.join(profile, 'zotero-data', 'fulltext.sqlite')), false);
});

// Found 2026-11-13: on a 389,224-item copy every change's commit took 380 ms to 2.5 s, growing with
// the library, while the main thread sat idle -- the time is in SQL, which a profile of the main
// thread cannot name. mozStorage logs each statement and its time when asked, for the measure run.
test('the benchmark asks mozStorage for each statement and its time when BENCH_SQL_LOG is set', (t) => {
  const { bin } = fakeZotero(t, 'echo "sql log: [$MOZ_LOG] [$MOZ_LOG_FILE]"');
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const profile = tempDir(t, 'preflight-bench.sqllog');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite'), BENCH_SQL_LOG: '1' });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.match(run.stderr, new RegExp(`sql log: \\[timestamp,mozStorage:5\\] \\[${profile}/bench-results/sql\\.log\\]`));
});

// Unset, not empty: Gecko names a child process's log after MOZ_LOG_FILE, so an empty value wrote
// `.child-1.moz_log` into the working directory of every run without BENCH_SQL_LOG (found
// 2026-11-13 in the worktree). The caller's own values are set here to show they are removed too.
test('CONTROL: without BENCH_SQL_LOG the measure run is launched with no SQL log variables at all', (t) => {
  const { bin } = fakeZotero(t, 'echo "sql log: [${MOZ_LOG-unset}] [${MOZ_LOG_FILE-unset}]"');
  const source = sourceLibrary(t, { 'zotero.sqlite': 'main database' });
  const profile = tempDir(t, 'preflight-bench.nosqllog');
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: profile, BENCH_SOURCE_DB: path.join(source, 'zotero.sqlite'), MOZ_LOG: 'timestamp,mozStorage:5', MOZ_LOG_FILE: '/tmp/inherited.log' });
  assert.match(run.stderr, /wrote no measure result/, 'the run reached its launch');
  assert.match(run.stderr, /sql log: \[unset\] \[unset\]/);
});

test('the benchmark refuses a full-text index with an unfinished write-ahead log or journal', (t) => {
  for (const pending of ['fulltext.sqlite-wal', 'fulltext.sqlite-journal']) {
    const { bin } = fakeZotero(t);
    const source = sourceLibrary(t, { 'zotero.sqlite': 'main database', 'fulltext.sqlite': 'content index', [pending]: 'unfinished' });
    const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
      ZOTERO_BIN: bin,
      ZOTERO_PROFILE: tempDir(t, `preflight-bench.${pending.replace(/\W/g, '')}`),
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
    ZOTERO_PROFILE: tempDir(t, 'preflight-bench.busy'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: '8',
    // The limit is what this test is about, so it declines the settle window. Without this it sat
    // through the 300 s default before refusing -- 302 s for one test, which is how the settle
    // wait was found to have changed a test it was not written for.
    BENCH_LOAD_SETTLE: '0',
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
    ZOTERO_PROFILE: tempDir(t, 'preflight-bench.quiet'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: '8',
    BENCH_LOADAVG_FILE: loadFile(t, '1.27')
  });
  assert.doesNotMatch(run.stderr, /busy/);
  assert.match(run.stderr, /wrote no seed result/, 'the run reached its launch');
});

test('with no BENCH_MAX_LOAD the limit is nproc/3, and the run says which number it used', (t) => {
  // The default had NO test, which is why three settle tests could assert this desktop's 8 and go
  // red on a 2-core runner. Reproduced before fixing: a fake `nproc` printing 2 produced, locally,
  // the identical message CI failed on -- `limit 0.666667`.
  //
  // The fixture is absurdly large on purpose. A load of 9.63 exceeds nproc/3 on this machine and
  // NOT on a 256-core one, so the obvious fixture would reintroduce the very dependency this test
  // exists to pin. 99999 refuses on anything below ~300,000 cores.
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'preflight-bench.defaultlimit'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: undefined,
    BENCH_LOAD_SETTLE: '0',
    BENCH_LOADAVG_FILE: loadFile(t, '99999.00 4.10 3.00 1/500 12345\n')
  });
  assert.notEqual(run.status, 0, 'a load of 99999 is over any machine\'s default limit');
  const reported = run.stderr.match(/limit ([0-9]+(?:\.[0-9]+)?)/);
  assert.ok(reported, `the refusal must name the limit it used: ${run.stderr}`);
  const cores = Number(execFileSync('nproc', { encoding: 'utf8' }).trim());
  // The tolerance is derived from the formatting, not from a failing run: the script prints the
  // limit with awk's %g, which keeps 6 significant digits, so 2/3 arrives as 0.666667 and differs
  // from the exact quotient by ~3.3e-7. It is not a measured fudge and must not be widened.
  assert.ok(
    Math.abs(Number(reported[1]) - cores / 3) < 1e-5,
    `the default limit must be nproc/3: nproc ${cores} wants ${cores / 3}, got ${reported[1]}`
  );
});

test('the benchmark refuses a load limit that is not a number', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin,
    ZOTERO_PROFILE: tempDir(t, 'preflight-bench.badlimit'),
    BENCH_SIZE: '10',
    BENCH_MAX_LOAD: 'eight'
  });
  assert.match(stderr, /BENCH_MAX_LOAD must be a number/);
});

// The benchmark's own 5.2 GB library copy drives the 1-minute load average up, and the gate that
// runs AFTER the copy then read that inflated load and refused the run: launched at load 2.05,
// refused at 15.97 before Zotero ever started. The gate's purpose is "do not measure while the
// machine is busy", and a load raised by the setup decays on its own, so after the copy it waits
// for the machine to come back rather than refusing the instant it is over. The gate BEFORE the
// copy still refuses immediately: an already-busy machine should cost nothing.
test('after the copy, an over-limit load is waited out rather than refused', (t) => {
  const file = path.join(tempDir(t), 'loadavg');
  fs.writeFileSync(file, '15.97 4.00 2.00 1/100 1\n');
  // Drop it under the limit shortly after the wait starts.
  const dropper = spawn('bash', ['-c', `sleep 1; printf '1.00 1.00 1.00 1/100 1\\n' > ${file}`]);
  t.after(() => dropper.kill());
  const out = execFileSync('bash', ['-c',
    `set -e; source scripts/lib/disposable-zotero.sh; loadavg_file=${file}; max_load=8; quiet_wait_s=10; quiet_poll_s=1; `
    + 'wait_for_quiet_machine; echo PROCEEDED'],
  { cwd: repoRoot, encoding: 'utf8' });
  assert.match(out, /PROCEEDED/);
});

test('a load that never comes down is refused after the wait, naming the wait', (t) => {
  const file = path.join(tempDir(t), 'loadavg');
  fs.writeFileSync(file, '15.97 4.00 2.00 1/100 1\n');
  let stderr = '';
  assert.throws(() => {
    execFileSync('bash', ['-c',
      `set -e; source scripts/lib/disposable-zotero.sh; loadavg_file=${file}; max_load=8; quiet_wait_s=2; quiet_poll_s=1; `
      + 'wait_for_quiet_machine; echo PROCEEDED'],
    { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' });
  }, (error) => { stderr = `${error.stderr}`; return true; });
  assert.match(stderr, /did not go quiet/);
  assert.match(stderr, /15\.97/);
  assert.doesNotMatch(stderr, /PROCEEDED/);
});

test('CONTROL: a quiet machine proceeds without waiting', (t) => {
  const file = path.join(tempDir(t), 'loadavg');
  fs.writeFileSync(file, '1.00 1.00 1.00 1/100 1\n');
  const started = Date.now();
  const out = execFileSync('bash', ['-c',
    `set -e; source scripts/lib/disposable-zotero.sh; loadavg_file=${file}; max_load=8; quiet_wait_s=30; quiet_poll_s=5; `
    + 'wait_for_quiet_machine; echo PROCEEDED'],
  { cwd: repoRoot, encoding: 'utf8' });
  assert.match(out, /PROCEEDED/);
  assert.ok(Date.now() - started < 3000, 'a quiet machine must not sleep');
});

// A disposable Zotero listening on the connector port (23119) takes whatever the machine sends to
// Zotero while it runs: a browser Connector save landed in a benchmark's throwaway library, queued
// a note for indexing mid-measurement, and was deleted with the profile.
test('a disposable profile starts Zotero without its local HTTP server', (t) => {
  const profile = tempDir(t);
  execFileSync('bash', ['-c',
    'set -e; source scripts/lib/disposable-zotero.sh; zotero_data_dir=/data; '
    + `ZOTERO_PROFILE=${profile} pr_write_user_js 'user_pref("example.extra", 1);'`],
  { cwd: repoRoot, encoding: 'utf8' });
  const prefs = new Map(fs.readFileSync(path.join(profile, 'user.js'), 'utf8').split('\n')
    .map((line) => /^user_pref\("([^"]+)", (.+)\);$/.exec(line))
    .filter(Boolean)
    .map(([, name, value]) => [name, value]));
  assert.equal(prefs.get('extensions.zotero.dataDir'), '"/data"', 'the writer produced the profile');
  assert.equal(prefs.get('example.extra'), '1', 'extra prefs still follow');
  assert.equal(prefs.get('extensions.zotero.httpServer.enabled'), 'false');
});

// gawk refuses its own builtin and keyword names as `-v` variables, fatally, while mawk accepts
// them: `-v load=` passed every local run and killed two CI legs. Any awk variable the scripts
// pass is checked against that list here, so the next collision fails in `npm test`.

// gawk 5 keywords and builtin function names (gawk manual, "Reserved names").
const GAWK_RESERVED = new Set([
  'load', 'include', 'namespace', 'func', 'function', 'BEGIN', 'END', 'BEGINFILE', 'ENDFILE',
  'and', 'asort', 'asorti', 'bindtextdomain', 'compl', 'dcgettext', 'dcngettext', 'extension',
  'fflush', 'gensub', 'intdiv', 'isarray', 'lshift', 'mkbool', 'mktime', 'or', 'patsplit',
  'rshift', 'strftime', 'strtonum', 'systime', 'typeof', 'xor'
]);

// One scanner for both the check and its control, so the control cannot drift from what the
// check actually runs.
function reservedAwkVars(text) {
  return [...text.matchAll(/awk[^\n]*?-v\s+([A-Za-z_][A-Za-z_0-9]*)=/g)]
    .map((match) => match[1])
    .filter((name) => GAWK_RESERVED.has(name));
}

test('no awk variable the scripts pass is a name gawk reserves', () => {
  const found = [];
  for (const entry of fs.readdirSync('scripts', { recursive: true })) {
    const full = path.join('scripts', entry);
    if (!full.endsWith('.sh') || !fs.statSync(full).isFile()) continue;
    for (const name of reservedAwkVars(fs.readFileSync(full, 'utf8'))) found.push(`${full}: -v ${name}=`);
  }
  assert.deepEqual(found, [], 'awk variables gawk will refuse');
});

test('CONTROL: the same scanner sees the name that cost the two CI legs', () => {
  assert.deepEqual(
    reservedAwkVars(`awk -v load="$x" -v max="$y" 'BEGIN { exit !(load > max) }'`),
    ['load']
  );
  assert.deepEqual(reservedAwkVars(`awk -v cur="$x" -v max="$y" 'BEGIN { exit !(cur > max) }'`), []);
});

// The report each script prints is a node program inside a heredoc, so `node --test` never parses
// it: a typo there passes the whole gate and fails after the benchmark has run. This extracts
// every such program and parses it. The delimiter is matched rather than quoted, by the rule that
// a scanner must not contain the thing it looks for.
function heredocPrograms(source) {
  const open = new RegExp(`<<[-'"]?${'NO' + 'DE'}['"]?\\s*$`);
  const close = new RegExp(`^${'NO' + 'DE'}\\s*$`);
  const programs = [];
  let current = null;
  for (const line of source.split('\n')) {
    if (current === null) {
      if (open.test(line)) current = [];
      continue;
    }
    if (close.test(line)) { programs.push(current.join('\n')); current = null; continue; }
    current.push(line);
  }
  return programs;
}

test('every node program a script embeds in a heredoc parses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heredoc-parse-'));
  const checked = [];
  try {
    for (const entry of fs.readdirSync('scripts', { recursive: true })) {
      const full = path.join('scripts', entry);
      if (!full.endsWith('.sh') || !fs.statSync(full).isFile()) continue;
      for (const [index, program] of heredocPrograms(fs.readFileSync(full, 'utf8')).entries()) {
        const file = path.join(dir, `${path.basename(full)}.${index}.js`);
        fs.writeFileSync(file, program);
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
        checked.push(`${full}#${index}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Without this the test passes by extracting nothing, which is the failure it exists to catch.
  assert.ok(checked.length > 0, 'no embedded program was found to parse, so nothing was checked');
});

test('CONTROL: the extractor finds the report program, and a broken one would not parse', () => {
  const source = fs.readFileSync(path.join('scripts', 'benchmark-zotero.sh'), 'utf8');
  const programs = heredocPrograms(source);
  assert.equal(programs.length, 1, 'one embedded program in the benchmark harness');
  assert.ok(programs[0].includes('items list re-sorts'), 'and it is the report, not some other block');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heredoc-control-'));
  try {
    const file = path.join(dir, 'broken.js');
    fs.writeFileSync(file, `${programs[0]}\nconst = ;\n`);
    assert.throws(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the machine lock -------------------------------------------------------------------------
//
// A measurement needs the machine to itself and the load check cannot give it that: it reports the
// machine's state at launch, and another job starting a second later is invisible to it.
// An earlier leg passed that check and was still refused by its own in-run controls. So the
// benchmark takes an advisory lock (`flock`) that cooperating heavy jobs take shared, and exits 75
// (EX_TEMPFAIL) when someone else holds it.

test('the benchmark holds the machine lock for the whole run, not only at its start', (t) => {
  // The point of the lock is that another session's job cannot START inside the window, so a check
  // that acquired and released would pass every other test here and protect nothing. The probe
  // therefore runs from INSIDE the measured launch: the fake Zotero asks for the same lock and must
  // be refused. A new request opens its own descriptor, so it conflicts even from a child.
  const marker = path.join(tempDir(t, 'lock-probe'), 'probe');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const { bin } = fakeZotero(t, `flock -n -x "$BENCH_MACHINE_LOCK" -c true; echo "rc=$?" > "${marker}"`);
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.held'), BENCH_SIZE: '10' });
  assert.match(run.stderr, /wrote no seed result/, 'the run reached its launch');
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'rc=1',
    'an exclusive request from inside the run was refused, so the lock was held throughout');
});

test('the benchmark refuses to start while another session holds the machine lock', (t) => {
  const dir = tempDir(t, 'lock-held');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'machine.lock');
  const ready = path.join(dir, 'ready');
  // A real holder, waited for by its own signal rather than by a sleep: a timing-based wait would
  // make this test pass when the holder had not yet taken the lock.
  const holder = spawn('flock', ['-x', lock, 'sh', '-c', `touch "${ready}"; sleep 10`], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* already gone */ } });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready) && Date.now() < deadline) execFileSync('sh', ['-c', 'sleep 0.05']);
  assert.ok(fs.existsSync(ready), 'the holder took the lock before the benchmark was run');
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.contended'),
    BENCH_SIZE: '10', BENCH_MACHINE_LOCK: lock, BENCH_LOCK_WAIT: '0'
  });
  assert.equal(run.status, 75, `exit 75 is "someone else has the machine"; got ${run.status}`);
});

test('the benchmark refuses to start while a declared heavy job is running', (t) => {
  // The scope registry, not the process table: three adversarial reviews found a false all-clear in
  // every check that inferred the machine's state from process names, CPU or working directories.
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.busy'), BENCH_SIZE: '10',
    BENCH_HEAVY_JOBS_CMD: "echo 'agent-substrax-20261119T102513-9999.scope loaded active running'"
  });
  assert.equal(run.status, 75);
  assert.match(run.stderr, /agent-substrax-20261119T102513-9999\.scope/, 'and it names the job');
});

test('CONTROL: a heavy-job check that could not run means not quiet, never clear', (t) => {
  // `if ! check` turns a check that FAILED TO RUN into "clear". The status is captured and compared
  // instead, and a non-zero one refuses: on a machine with no user bus, systemctl exits non-zero
  // and a run that read that as "nothing running" would measure against anything.
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.broken'), BENCH_SIZE: '10',
    BENCH_HEAVY_JOBS_CMD: 'echo "Failed to connect to bus" >&2; exit 1'
  });
  assert.equal(run.status, 75);
  assert.match(run.stderr, /could not list/i);
});

test('CONTROL: the lock can be declined explicitly, and the run says so rather than implying it held one', (t) => {
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.unlocked'),
    BENCH_SIZE: '10', BENCH_MACHINE_LOCK: 'none'
  });
  assert.match(run.stderr, /wrote no seed result/, 'the run reached its launch');
  assert.match(run.stdout, /lock: declined/i, 'a run with no lock must not read like a run that took one');
});

// --- settling after the lock hands over --------------------------------------------------------
//
// Measured 2026-11-19: a leg queued on the machine lock acquired it the instant another session's
// 15-minute job released, then the load gate read 9.63 against its limit of 8 and refused. The gate
// was right and the sequencing was wrong -- a 1-minute average cannot drop at the moment a job
// ends, so a queued measurement is refused by the load its predecessor left behind. Holding the
// lock EXCLUSIVELY is what makes waiting correct rather than optimistic: nothing else can start.

function loadFile(t, line) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'loadavg');
  fs.writeFileSync(file, line);
  return file;
}

test('a run that holds the lock waits for the load its predecessor left behind', (t) => {
  // The load falls while the run waits, which is what happens in practice as the previous job's
  // average decays. A run that refused on contact would never see it.
  const quiet = loadFile(t, '9.63 4.10 3.00 1/500 12345\n');
  const lock = path.join(path.dirname(quiet), 'settle.lock');
  // A DETACHED process drops the load, not a setTimeout. `execFileSync` blocks this thread, so a
  // JS timer cannot fire while the run is going: the first version of this test rewrote the file
  // only after the run had finished, and passed anyway because the write landed in the same second
  // the 30 s window expired. It took 31.8 s instead of the ~3 it should, which is what exposed it.
  //
  // The drop is keyed to the run TAKING THE LOCK, not to a fixed sleep, because the sleep raced the
  // script's own setup -- profile preparation, prefs, the XPI build -- and that setup is the
  // variable. Measured 2026-11-20: a `sleep 2` dropper lost the race on an idle machine, so the
  // fixture was already 0.40 when the settle first read it, the settle had nothing to wait for, and
  // the test failed while asserting a true invariant. It had passed twice earlier the same evening
  // under load, which is the signature: a timing assertion with no control over the timing.
  //
  // The lock is the right sequence point because `settle_machine` runs immediately after it and
  // polls once a second, so a drop 0.3 s later lands inside the wait rather than before it. The
  // poll loop is bounded, so a `flock` that cannot run at all degrades to the old fixed delay
  // instead of spinning.
  const falling = spawn('sh', ['-c',
    `for i in $(seq 1 600); do flock -n '${lock}' true 2>/dev/null || break; sleep 0.05; done; `
    + `sleep 0.3; printf '0.40 2.00 2.50 1/500 12345\n' > '${quiet}'`
  ], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-falling.pid, 'SIGKILL'); } catch { /* already gone */ } });
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.settle'),
    BENCH_SIZE: '10', BENCH_LOADAVG_FILE: quiet, BENCH_LOAD_SETTLE: '60',
    BENCH_MACHINE_LOCK: lock
  });
  assert.ok(run.stdout.includes('Settled after'), `it waited and then proceeded: ${run.stdout.slice(-200)}`);
  assert.match(run.stdout, /waiting for the machine to settle/i, 'it says it is waiting rather than failing');
  assert.match(run.stderr, /wrote no seed result/, 'and then it ran');
});

test('CONTROL: a load that never settles is still refused, with what it waited', (t) => {
  // The limit is not raised and not waived: a machine that stays busy fails, as it did before.
  const busy = loadFile(t, '9.63 4.10 3.00 1/500 12345\n');
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.nosettle'),
    BENCH_SIZE: '10', BENCH_LOADAVG_FILE: busy, BENCH_LOAD_SETTLE: '2'
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /too busy to measure on: 1-minute load 9\.63, limit 8/);
  assert.match(run.stderr, /waited 2 s/, 'and says how long it gave the machine');
});

test('CONTROL: a quiet machine is not delayed by the settle window', (t) => {
  const quiet = loadFile(t, '0.10 0.10 0.10 1/500 12345\n');
  const { bin } = fakeZotero(t);
  const run = runBenchmark({
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.alreadyquiet'),
    BENCH_SIZE: '10', BENCH_LOADAVG_FILE: quiet, BENCH_LOAD_SETTLE: '600'
  });
  assert.doesNotMatch(run.stdout, /waiting for the machine to settle/i, 'nothing to wait for');
  assert.match(run.stderr, /wrote no seed result/);
});

// BENCH_MAX_HARDWARE_CONCURRENCY emulates a smaller machine's reported core count through Gecko's
// dom.maxHardwareConcurrency (verified in Zotero 10.0.6: the main window and every worker then
// report it). The fake Zotero prints what the prepared profile's user.js says about it.
const SHOW_CORE_PREF = 'p=""; while [ $# -gt 0 ]; do if [ "$1" = -profile ]; then p="$2"; fi; shift; done; '
  + 'grep -h "maxHardwareConcurrency" "$p/user.js" >&2 || echo "no core-count pref" >&2';

test('the benchmark writes the core-count cap into the profile when asked', (t) => {
  const { bin } = fakeZotero(t, SHOW_CORE_PREF);
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.cores'), BENCH_SIZE: '10', BENCH_MAX_HARDWARE_CONCURRENCY: '2' });
  assert.match(run.stderr, /user_pref\("dom\.maxHardwareConcurrency", 2\);/);
});

test('the benchmark leaves the core count alone when not asked', (t) => {
  const { bin } = fakeZotero(t, SHOW_CORE_PREF);
  const run = runBenchmark({ ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.nocores'), BENCH_SIZE: '10' });
  assert.match(run.stderr, /no core-count pref/);
});

test('the benchmark refuses a core count that is not a positive whole number', (t) => {
  for (const bad of ['0', 'two', '2.5', '-1']) {
    const { bin } = fakeZotero(t);
    const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
      ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, `preflight-bench.badcores${bad.replace(/\W/g, '')}`), BENCH_SIZE: '10', BENCH_MAX_HARDWARE_CONCURRENCY: bad
    });
    assert.match(stderr, /BENCH_MAX_HARDWARE_CONCURRENCY must be a positive whole number/, `refused ${bad}`);
    assert.doesNotMatch(stdout, /LAUNCHED/);
  }
});

test('the benchmark refuses a no-text scan beside an apply', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.skipapply'), BENCH_SIZE: '10', BENCH_SKIP_TEXT: '1', BENCH_APPLY: '1'
  });
  assert.match(stderr, /BENCH_SKIP_TEXT=1 cannot be combined with BENCH_APPLY=1/);
  assert.doesNotMatch(stdout, /LAUNCHED/);
});

test('the benchmark refuses a no-text flag that is not 0 or 1', (t) => {
  const { bin } = fakeZotero(t);
  const { stderr, stdout } = refusal('scripts/benchmark-zotero.sh', {
    ZOTERO_BIN: bin, ZOTERO_PROFILE: tempDir(t, 'preflight-bench.skipbad'), BENCH_SIZE: '10', BENCH_SKIP_TEXT: 'yes'
  });
  assert.match(stderr, /BENCH_SKIP_TEXT must be 0 or 1/);
  assert.doesNotMatch(stdout, /LAUNCHED/);
});
