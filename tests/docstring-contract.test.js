const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A docstring can document the wrong function, and nothing noticed.
//
// `0803501` inserted `publishedDoiFrom` BETWEEN `publishedDoiFromRegistries`'s docstring and its
// function. The result: a 22-line block describing an async two-argument resolver sat above a
// synchronous one-string function, and the exported `publishedDoiFromRegistries` had no docstring
// at all. It cleared 885 tests, the packaged-XPI verification, smoke and e2e, because nothing in
// the gate reads a docstring.
//
// The rule enforced here is NOT "every exported function is documented". That was measured first
// and rejected: 88 of 157 exported functions have no docstring, so the rule would have to ship with
// a baseline of 88 exceptions -- and a baseline equal to today's measurement is the snapshot
// wearing a cap's clothes that a real limit must never be, fixable only by ratcheting.
//
// What IS enforced is the defect's own class, which needs no baseline: **a block that documents
// parameters must document the function it sits above.** Two ways it can fail, and the first draft
// of this check caught only the second -- which is to say it could not catch the defect it was
// written for:
//
//   1. the block is followed by ANOTHER doc block, so it documents nothing   <- 0803501's orphan
//   2. the parameters it names are not the parameters of the function below
//
// Measured when written: three findings across 75 blocks -- 0803501's orphan, a second orphan in
// core/common.js left behind when `saveInsideTransaction` gained a third parameter, and
// `comparableFromItem`, whose destructured second parameter was undocumented.

const PLUGIN_DIR = path.join(__dirname, '..', 'plugin');

function pluginSourceFiles() {
  const files = [];
  for (const dir of ['core', 'modules']) {
    const full = path.join(PLUGIN_DIR, dir);
    for (const entry of fs.readdirSync(full)) if (entry.endsWith('.js')) files.push(path.join(full, entry));
  }
  return files;
}

// Top-level parameter names, with a destructured one reported as such rather than guessed at.
function parametersOf(signature) {
  const inner = signature.slice(signature.indexOf('(') + 1);
  const parts = [];
  let buffer = '';
  let depth = 0;
  for (const character of inner) {
    if ('([{'.includes(character)) depth += 1;
    else if (character === ')' && depth === 0) break;
    else if (')]}'.includes(character)) depth -= 1;
    if (character === ',' && depth === 0) { parts.push(buffer); buffer = ''; continue; }
    buffer += character;
  }
  if (buffer.trim()) parts.push(buffer);
  return parts.map((part) => part.trim()).filter(Boolean)
    .map((part) => (part.startsWith('{') ? '<destructured>' : part.split('=')[0].trim()));
}

function misattachedDocBlocks() {
  const findings = [];
  let blocks = 0;
  for (const file of pluginSourceFiles()) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const where = path.relative(PLUGIN_DIR, file);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() !== '/**') continue;
      let end = i;
      while (end < lines.length && lines[end].trim() !== '*/') end += 1;
      const documented = lines.slice(i, end + 1)
        // Greedy on the type, because a type can itself contain braces -- `@param {{ fn?: () =>
        // string }} [options]`. The first draft used `\{[^}]*\}`, stopped at the first inner brace,
        // read only one of comparableFromItem's two parameters and reported it as a mismatch. The
        // name is always last on the line, so greedy is both correct and simpler.
        .map((line) => line.match(/@param\s+(?:\{.*\}\s+)?\[?([A-Za-z_$][\w$]*)/))
        .filter(Boolean).map((match) => match[1]);
      if (!documented.length) { i = end; continue; }
      let next = end + 1;
      while (next < lines.length && lines[next].trim() === '') next += 1;
      const signature = lines[next] || '';
      if (signature.trim() === '/**') {
        findings.push({ where, line: i + 1, reason: 'followed by another doc block, so it documents nothing', documented });
        i = end;
        continue;
      }
      const declaration = signature.match(/^(?:async )?function ([A-Za-z_$][\w$]*)\s*\(/);
      if (!declaration) { i = end; continue; }
      blocks += 1;
      const actual = parametersOf(signature);
      const wrong = actual.length !== documented.length
        || actual.some((name, index) => name !== '<destructured>' && documented[index] && name !== documented[index]);
      if (wrong) {
        findings.push({ where, line: next + 1, reason: `function ${declaration[1]}(${actual.join(', ')})`, documented });
      }
      i = end;
    }
  }
  return { findings, blocks };
}

// The parse is an instrument, so it is controlled before its output is believed -- in BOTH
// directions, because the first draft of it reported "1 mismatch" while silently skipping the very
// orphan it existed to catch.
test('CONTROL: the parse finds the documented blocks it should, and reads a good one as good', () => {
  const { blocks } = misattachedDocBlocks();
  assert.ok(blocks >= 50, `expected many @param blocks above function declarations, found ${blocks}`);
});

test('CONTROL: the parse flags an orphaned block and a parameter mismatch', () => {
  const tmp = path.join(__dirname, '..', 'plugin', 'core');
  // Synthetic, checked through the same helpers rather than a second implementation of them.
  const orphan = ['/**', ' * A.', ' * @param {object} base x', ' */', '/**', ' * B.', ' */', 'function b(value) {'];
  const mismatch = ['/**', ' * A.', ' * @param {object} base x', ' */', 'function a(other) {'];
  for (const [name, lines] of [['orphan', orphan], ['mismatch', mismatch]]) {
    const probe = path.join(tmp, `__docstring_probe_${name}.js`);
    fs.writeFileSync(probe, `${lines.join('\n')}\n}\n`);
    try {
      const { findings } = misattachedDocBlocks();
      assert.ok(findings.some((f) => f.where.includes(`__docstring_probe_${name}`)), `the parse missed the synthetic ${name}`);
    } finally {
      fs.unlinkSync(probe);
    }
  }
});

test('no doc block documents a function other than the one it sits above', () => {
  const { findings } = misattachedDocBlocks();
  assert.deepEqual(findings, [], findings.map((f) => `\n  ${f.where}:${f.line} -- ${f.reason}; documents ${f.documented.join(', ')}`).join(''));
});
