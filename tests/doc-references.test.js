const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The design documents and the sources cite each other by path and line, and those citations
// rot: an audit found "stale status rows", and a known failure is that a
// decision record pointing at a deleted component sends the next planner into a wall. 178 such
// references exist across the repository and nothing checked any of them.
//
// This checks the ones CI can see. **The authority is gitignored, so it cannot be this check's
// corpus** -- a test that scanned `docs/` would read 118 references locally and silently nothing in
// CI, which is the trap of a gate that silently reads less than it claims. The authority's own scan
// stays a separate recorded command. What runs here is `plugin/`, `tests/` and `scripts/`, which
// are tracked, and the floor below is what stops the corpus shrinking to nothing unnoticed.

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
const DELIBERATELY_ABSENT = new Set(['plugin/does-not-exist.js']);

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

function trackedSources() {
  const sources = [];
  const walk = (dir, filter) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, filter);
      else if (filter(entry.name)) sources.push({ file: path.relative(REPO_ROOT, full), text: fs.readFileSync(full, 'utf8') });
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
  assert.ok(sources.length >= 80, `expected the tracked corpus, read ${sources.length} files`);

  const all = sources.flatMap(({ text }) => referencesIn(text).map((one) => one.reference));
  assert.ok(all.length >= 40, `expected many references, found ${all.length}`);
  for (const known of ['plugin/manifest.json', 'plugin/core/health.js']) {
    assert.ok(all.includes(known), `the scan should find ${known}: ${[...new Set(all)].sort().join(', ')}`);
  }
});

test('every repo-owned file reference in tracked source resolves, and every cited line exists', () => {
  const broken = scan(trackedSources());
  assert.deepEqual(
    broken,
    [],
    `broken references in plugin/, tests/ and scripts/ (the authority under docs/ is gitignored and `
    + `not covered here):\n  ${broken.join('\n  ')}`
  );
});
