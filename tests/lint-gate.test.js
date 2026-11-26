const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The Rule 2 gate's own contract, checked without the linter installed: the two limits, the refusal
// of inline exceptions, the pinned linter kept out of the root package, and CI running it. A gate is
// a detector, so the test that matters is that nobody can loosen it quietly -- raising a limit, or
// re-allowing `eslint-disable`, has to fail here first.

const repoRoot = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

test('the ESLint config holds Rule 2 at complexity 10 and 50 lines, and honours no inline exceptions', () => {
  const config = read('eslint.config.mjs');
  assert.match(config, /complexity: \['error', 10\]/);
  assert.match(config, /'max-lines-per-function': \['error', \{ max: 50, skipBlankLines: true, skipComments: true \}\]/);
  assert.match(config, /noInlineConfig: true/);
});

test('the linter is pinned in its own package, and the root package still has no dependencies', () => {
  const lint = JSON.parse(read('tools/lint/package.json'));
  assert.match(lint.devDependencies.eslint, /^\d+\.\d+\.\d+$/, 'an exact version, never a range');
  const lock = JSON.parse(read('tools/lint/package-lock.json'));
  assert.equal(lock.packages['node_modules/eslint'].version, lint.devDependencies.eslint);

  const root = JSON.parse(read('package.json'));
  assert.equal(root.dependencies, undefined);
  assert.equal(root.devDependencies, undefined);
  assert.equal(fs.existsSync(path.join(repoRoot, 'package-lock.json')), false,
    'a root lockfile would make the release job, which holds a write token, install the linter');
  assert.equal(root.scripts.lint, 'bash scripts/lint.sh');
});

test('CI installs the pinned linter and fails on any finding', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /npm ci --prefix tools\/lint/);
  assert.match(ci, /run: npm run lint/);

  const script = read('scripts/lint.sh');
  assert.match(script, /git ls-files -- '\*\.js' '\*\.mjs' ':!tests\/' ':!tools\/'/, 'the corpus is every tracked file');
  assert.match(script, /results\.length !== expected/, 'a file the linter skipped is refused');
});
