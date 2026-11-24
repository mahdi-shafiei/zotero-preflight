const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The design documents and the sources cite each other by path and line, and those citations
// rot: an audit found "stale status rows", and a known failure is that a
// decision record pointing at a deleted component sends the next planner into a wall. 178 such
// references exist across the repository and nothing checked any of them.
//
// This checks the ones CI can see. **The authority is gitignored, so it cannot be this check's
// corpus** -- a test that scanned `docs/` would read 118 references locally and silently nothing in
// CI, which is the trap of a gate that silently reads less than it claims. The authority's own scan
// stays a separate recorded command.
//
// The corpus was widened, because the first version read only `plugin/`, `tests/` and
// `scripts/` -- and the eight references CI itself follows live outside all three: one in `ci.yml`,
// two in each of the other three workflows, one in `package.json`. (An earlier count said seven, from the four
// workflows alone.) Measured on `e36a293`: a reference to a verify script that is not in the tree,
// planted in `.github/workflows/ci.yml`, left this file **6 pass / 0 fail**. The planted path
// cannot be quoted here -- this file is itself in the corpus, so the quotation would be read as a
// reference and the check would red on its own comment, which is how this was found. Every
// workflow reaches `scripts/verify-xpi.sh` by path and `package.json` reaches
// `scripts/package-xpi.sh`, so a rename there breaks the gate itself -- the one place a broken
// reference is not merely stale.
//
// The corpus is now the union of two rules, and it is a union so that neither rule's blind spot
// survives:
//
//   `git ls-files`            every tracked file, whatever its type. 24 references live in the 16
//                             files the directory walk never opened; 319 in the 136 together.
//   the directory walk        source files under plugin/, tests/ and scripts/ that are not tracked
//                             YET. An index-driven corpus cannot see an unstaged new file, and a
//                             file's first minutes are when its references are least checked.
//
// It is deliberately NOT a walk of the repository root. Local editor and tool directories are
// present here and neither tracked nor ignored, so a root walk would read locally what CI cannot --
// the same asymmetry the `docs/` exclusion above exists to avoid.

const REPO_ROOT = path.join(__dirname, '..');

// Longest-first, with a trailing guard. `js` BEFORE `json` was a real bug: it made every
// `manifest.json` parse as `manifest.js`, producing seven spurious findings and mis-sorting the
// authority's corpus. The control below pins the ordering, because the injected-missing-file
// control passed with the bug in place -- it exercised detection while the fault was in parsing.
const EXTENSIONS = '(?:json|xhtml|yml|ftl|js|sh|md|svg)';
// Owned = a directory this repository has, or `core/<name>.js` / `modules/<name>.js`, as the
// sub-scripts cite their own siblings. Zotero's own paths (`chrome/content/zotero/...`,
// `modules/utilities/utilities.js`) are external citations by design and are not this check's
// business -- classifying them as broken is what the first version of this scan did.
const REFERENCE_RX = new RegExp(
  `(?:(?:plugin|tests|scripts|docs|\\.github)/[A-Za-z0-9_./-]+\\.${EXTENSIONS}`
  + `|(?:core|modules)/[A-Za-z0-9_-]+\\.${EXTENSIONS})(?![A-Za-z0-9])(?::(\\d+))?`,
  'g'
);

/**
 * Every repo-owned path reference in a piece of text, with its line number when one is cited.
 *
 * Pure, so the controls can drive it over text they construct rather than over the tree.
 */
function referencesIn(text) {
  const found = [];
  for (const [index, line] of text.split('\n').entries()) {
    for (const match of line.matchAll(REFERENCE_RX)) {
      found.push({ reference: match[0].split(':')[0], line: match[1] ? Number(match[1]) : null, at: index + 1 });
    }
  }
  return found;
}

// Cited on purpose to prove a missing path fails loudly -- duvet's `exception` category, with its
// justification in the citing test's own name ("runScript fails loudly on a path that is not
// there"). Listed here rather than pattern-matched, so adding one is a decision.
const DELIBERATELY_ABSENT = new Set([
  'plugin/does-not-exist.js',
  // Cited by "XPI verifier refuses an entry that is in no source file at all": the verifier's
  // correspondence check has to be shown refusing an archive entry that the tree does not have,
  // so the citing test needs a path that is deliberately absent from it.
  'modules/not-in-the-tree.js'
]);

function resolveReference(reference) {
  for (const base of ['', 'plugin']) {
    const candidate = path.join(REPO_ROOT, base, reference);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function scan(sources) {
  const broken = [];
  for (const { file, text } of sources) {
    for (const { reference, line, at } of referencesIn(text)) {
      if (DELIBERATELY_ABSENT.has(reference)) continue;
      const resolved = resolveReference(reference);
      if (!resolved) {
        broken.push(`${file}:${at} cites ${reference}, which is not in the tree`);
        continue;
      }
      if (line === null) continue;
      const total = fs.readFileSync(resolved, 'utf8').split('\n').length;
      if (line > total) broken.push(`${file}:${at} cites ${reference}:${line}, but that file has ${total} lines`);
    }
  }
  return broken;
}

// Every file the index holds. Fails loudly rather than returning nothing, because an empty corpus
// is the one failure this check cannot detect from its own output: a scan of nothing passes. So
// this check needs a git checkout, which is what `npm test` runs in both here and in CI; outside
// one it reds rather than quietly reading less.
function trackedFiles() {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const files = listed.split('\0').filter(Boolean);
  if (files.length < 2) throw new Error(`git ls-files returned ${files.length} paths; the corpus rule is broken`);
  return files;
}

// Named, so the corpus cannot quietly stop containing them. These are the files whose references
// CI itself follows -- the four workflows reach `scripts/verify-xpi.sh`, `package.json` reaches
// `scripts/package-xpi.sh` -- plus the README, which describes how to run the gate.
const NAMED_CORPUS_MEMBERS = Object.freeze([
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
  '.github/workflows/zotero-e2e.yml',
  '.github/workflows/zotero-smoke.yml',
  'package.json',
  'README.md',
]);

function trackedSources() {
  const seen = new Set();
  const sources = [];
  const add = (relative) => {
    if (seen.has(relative)) return;
    seen.add(relative);
    sources.push({ file: relative, text: fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8') });
  };

  for (const relative of trackedFiles()) add(relative);

  // The second rule: source files under these three directories whether or not they are tracked
  // yet. A file created and not yet `git add`ed is exactly where a reference rots unobserved.
  const walk = (dir, filter) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, filter);
      else if (filter(entry.name)) add(path.relative(REPO_ROOT, full));
    }
  };
  walk(path.join(REPO_ROOT, 'plugin'), (name) => name.endsWith('.js'));
  walk(path.join(REPO_ROOT, 'tests'), (name) => name.endsWith('.js'));
  walk(path.join(REPO_ROOT, 'scripts'), (name) => name.endsWith('.sh'));
  return sources;
}

// The control that was missing: the one that exercises PARSING rather than detection.
//
// It has to carry its own evidence, because a control over the SHIPPED pattern alone cannot fail.
// Measured while writing this: the misparse needs BOTH faults at once -- `js` ahead of `json` AND
// no trailing guard. Either one alone is sufficient protection, since with the guard in place
// a truncated `plugin/manifest` + `.js` is rejected (the next character is `o`) and the engine
// backtracks into `json`. "Longest-first plus a trailing guard" overstates the fix: the two
// are redundant, and what must never happen is losing both. So this asserts the broken combination
// really does misparse, and that the shipped one does not.
test('CONTROL: the extension misparse is real, and the shipped pattern does not have it', () => {
  const pattern = (extensions, guarded) => new RegExp(
    `(?:plugin|tests)/[A-Za-z0-9_./-]+\\.${extensions}${guarded ? '(?![A-Za-z0-9])' : ''}`,
    'g'
  );
  const probe = "require('../plugin/manifest.json')";
  assert.equal(
    probe.match(pattern('(?:js|json|sh)', false))?.[0],
    `plugin/manifest${'.'}js`,
    'the hazard must be reproducible, or this control is testing nothing'
  );
  for (const [extensions, guarded] of [['(?:json|js|sh)', false], ['(?:js|json|sh)', true], [EXTENSIONS, true]]) {
    assert.equal(
      probe.match(pattern(extensions, guarded))?.[0],
      'plugin/manifest.json',
      `either defence alone is enough: ${extensions} guarded=${guarded}`
    );
  }
});

test('CONTROL: the shipped scan reads each extension to its real boundary', () => {
  for (const [text, expected] of [
    ["require('../plugin/manifest.json')", 'plugin/manifest.json'],
    ['`plugin/core/health.js`', 'plugin/core/health.js'],
    ['`plugin/chrome/content/repair-plan-dialog.xhtml`', 'plugin/chrome/content/repair-plan-dialog.xhtml'],
    ['`.github/workflows/ci.yml`', '.github/workflows/ci.yml'],
    ['`plugin/locale/en-US/paper-reconciler.ftl`', 'plugin/locale/en-US/paper-reconciler.ftl']
  ]) {
    const [first] = referencesIn(text);
    assert.ok(first, `nothing parsed out of ${text}`);
    assert.equal(first.reference, expected, `wrong extension boundary in ${text}`);
  }
});

test('CONTROL: the scan reports a missing file and a line past the end of one', () => {
  // Assembled, never written contiguously: a literal path here would be a reference in this very
  // file, and the scan reads this file. Same shape as a `pkill -f` pattern matching its own
  // command line.
  const CORE = `plugin/${'core'}/`;
  const broken = scan([{ file: 'synthetic.js', text: [
    `// \`${CORE}definitely-not-here.js\``,
    `// \`${CORE}health.js:999999\``,
    `// \`${CORE}health.js:1\` is fine`
  ].join('\n') }]);

  assert.equal(broken.length, 2, `expected both failures, got: ${broken.join(' | ')}`);
  assert.match(broken[0], /definitely-not-here\.js, which is not in the tree/);
  assert.match(broken[1], /health\.js:999999, but that file has \d+ lines/);
});

test('CONTROL: Zotero\'s own paths are external citations, not broken references', () => {
  const ZOTERO = `chrome/content/${'zotero'}/xpcom`;
  const broken = scan([{ file: 'synthetic.js', text: [
    `// \`${ZOTERO}/data/item.js:442\``,
    `// \`${'modules'}/utilities/utilities.js:435\``,
    `// \`${'xpcom'}/duplicates.js:283\``
  ].join('\n') }]);

  assert.deepEqual(broken, [], 'the host\'s source is cited by design and must not be scanned');
});

// A corpus floor, because a scan that finds nothing passes: name what the
// check read and fail when it reads less than it should.
test('CONTROL: the scan reads the corpus it claims to, and finds the references known to be there', () => {
  const sources = trackedSources();
  const read = new Set(sources.map(({ file }) => file));

  // Derived, not a snapshot: a recorded count is a measurement that can only ratchet, and the
  // thing worth asserting is that nothing in the index was skipped.
  const missing = trackedFiles().filter((file) => !read.has(file));
  assert.deepEqual(missing, [], `tracked files the scan did not read: ${missing.join(', ')}`);

  const all = sources.flatMap(({ text }) => referencesIn(text).map((one) => one.reference));
  assert.ok(all.length >= 40, `expected many references, found ${all.length}`);
  for (const known of ['plugin/manifest.json', 'plugin/core/health.js']) {
    assert.ok(all.includes(known), `the scan should find ${known}: ${[...new Set(all)].sort().join(', ')}`);
  }
});

// The control for the widened corpus, and the one assertion in this file that was false before it. It is
// about corpus MEMBERSHIP rather than about any particular reference: every path these seven files
// cite is also cited from `plugin/`, `tests/` or `scripts/`, so no found-reference assertion can
// tell the two corpora apart. What distinguishes them is which files were opened at all.
test('CONTROL: the files whose references CI follows are in the corpus, and each supplies some', () => {
  const sources = trackedSources();
  const byFile = new Map(sources.map(({ file, text }) => [file, text]));

  for (const member of NAMED_CORPUS_MEMBERS) {
    const text = byFile.get(member);
    assert.ok(text !== undefined, `${member} is not in the corpus, so its references go unchecked`);
    assert.ok(
      referencesIn(text).length > 0,
      `${member} supplies no reference, so its membership proves nothing -- has it been rewritten?`
    );
  }
});

test('every repo-owned file reference in tracked source resolves, and every cited line exists', () => {
  const broken = scan(trackedSources());
  assert.deepEqual(
    broken,
    [],
    `broken references in tracked files, and in untracked source under plugin/, tests/ and `
    + `scripts/ (the authority under docs/ is gitignored and not covered `
    + `here):\n  ${broken.join('\n  ')}`
  );
});
