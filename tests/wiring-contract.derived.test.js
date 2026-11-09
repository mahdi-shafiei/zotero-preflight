const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// bootstrap.js's requiredCoreMembers states its own criterion: the names listed are the ones
// destructured off the shared namespace at LOAD time, because those break their module on first
// use if the namespace is missing them while startup still succeeds. The list was maintained by
// hand against that criterion and drifted from it -- 21 of 29 such names were outside it, and a
// later change added four more without checking the population the comment names. A contract
// whose criterion is stated but not enforced is the shape this very check exists to catch.
//
// So the criterion is enforced here: the destructures are parsed out of the sources, and the list
// has to cover them.

const PLUGIN_DIR = path.join(__dirname, '..', 'plugin');
const NAMESPACE_SOURCES = /^const \{([^}]*)\} = (?:core|common|health|duplicatesCore)\b/gm;

function pluginSourceFiles() {
  const files = [];
  for (const dir of ['core', 'modules']) {
    const full = path.join(PLUGIN_DIR, dir);
    for (const entry of fs.readdirSync(full)) {
      if (entry.endsWith('.js')) files.push(path.join(full, entry));
    }
  }
  return files;
}

function loadTimeDestructures() {
  const found = new Map();
  for (const file of pluginSourceFiles()) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(NAMESPACE_SOURCES)) {
      for (const name of match[1].split(',').map((part) => part.trim()).filter(Boolean)) {
        if (!found.has(name)) found.set(name, []);
        found.get(name).push(path.relative(PLUGIN_DIR, file));
      }
    }
  }
  return found;
}

function declaredRequiredCoreMembers() {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, 'bootstrap.js'), 'utf8');
  const block = source.match(/requiredCoreMembers: \[([\s\S]*?)\]/);
  assert.ok(block, 'bootstrap.js must declare requiredCoreMembers');
  return new Set(
    block[1].split(',').map((part) => part.trim().replace(/^'|'$/g, '')).filter(Boolean)
  );
}

// The parse is an instrument, so it is controlled before its output is believed: it has to find
// names this repository is known to destructure at load time.
test('CONTROL: the parse finds known load-time destructures', () => {
  const found = loadTimeDestructures();
  for (const known of ['isBlank', 'sanitizeFieldText', 'normalizeComparisonText', 'groupDuplicates']) {
    assert.ok(found.has(known), `the parse should find ${known}`);
  }
  assert.ok(found.size >= 20, `expected many load-time names, found ${found.size}`);
});

test('every load-time destructured name is in requiredCoreMembers', () => {
  const found = loadTimeDestructures();
  const declared = declaredRequiredCoreMembers();
  const missing = [...found]
    .filter(([name]) => !declared.has(name))
    .map(([name, files]) => `${name} (${files.join(', ')})`);
  assert.deepEqual(missing, [], `destructured at load time but not required by the startup check:\n  ${missing.join('\n  ')}`);
});

// Every required name must actually resolve on the merged namespace, or the check it drives would
// report a failure on a healthy startup.
// The core modules are read from bootstrap's own load list rather than repeated here. A
// hand-copied list is the drift this file exists to catch, and it drifted the moment a new core
// module was added: `declined.js` resolved nowhere while every other check passed.
function declaredCoreModules() {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, 'bootstrap.js'), 'utf8');
  return [...source.matchAll(/'core\/([a-zA-Z-]+)\.js'/g)].map((match) => match[1]);
}

test('CONTROL: the core module list is read from bootstrap and is not empty', () => {
  const modules = declaredCoreModules();
  assert.ok(modules.includes('common'), JSON.stringify(modules));
  assert.ok(modules.length >= 7, `expected the whole load list, got ${modules.length}`);
});

test('every required member resolves on the merged core namespace', () => {
  const namespace = {};
  for (const module of declaredCoreModules()) {
    Object.assign(namespace, require(path.join(PLUGIN_DIR, 'core', `${module}.js`)));
  }
  const unresolved = [...declaredRequiredCoreMembers()].filter((name) => namespace[name] === undefined);
  assert.deepEqual(unresolved, [], `required but absent from the namespace: ${unresolved.join(', ')}`);
});
