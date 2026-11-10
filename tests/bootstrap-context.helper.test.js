const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  repoRoot,
  runScript,
  runSubScript,
  makeBootstrapContext
} = require('./helpers/bootstrap-context');

// Coverage for the harness itself, now that it is shared rather than private to one suite.
//
// The first test below is the one that used to open tests/bootstrap.runtime.test.js, moved here
// unchanged: it guards runSubScript, so it belongs beside runSubScript. The rest are new, and they
// exist because a shared helper is depended on by suites that cannot see inside it -- what used to
// be one file's private setup is now a contract.

// Guards the harness itself. Everything below depends on runSubScript reproducing Zotero's
// scope split, and nothing else would notice if it stopped: with correct module tails the suite
// passes whether or not the two objects are distinct, which is precisely how the original defect
// stayed invisible through 182 green tests and a passing smoke run. Assert the split directly.
test('a module loaded the way Zotero loads one sees the target as this, not as globalThis', () => {
  const context = makeBootstrapContext();
  runScript(context, 'plugin/bootstrap.js');
  const target = {};

  runSubScript(context, target, 'tests/fixtures/scope-probe.js');

  assert.ok(target.scopeProbe, 'the module must write its exports onto the load target');
  assert.equal(target.scopeProbe.thisIsTarget, true);
  assert.equal(
    target.scopeProbe.thisIsGlobalThis,
    false,
    'top-level `this` and `globalThis` must be different objects, as they are in Zotero'
  );
  assert.equal(
    target.scopeProbe.globalHasZotero,
    true,
    'globalThis must still be the sandbox global that carries Zotero, not an empty object'
  );
  // The tail every module uses must resolve to the target. This is the assertion that fails if
  // anyone restores `typeof globalThis !== "undefined" ? globalThis : this`.
  assert.equal(
    target.scopeProbe.resolvedRootIsTarget,
    false,
    'resolving the export target as globalThis must NOT yield the load target -- if this is true '
    + 'the harness has collapsed the two scopes and can no longer catch the globalThis tail'
  );
});

// ------------------------------------------------------------------ the move itself

// The helper sits one directory deeper than the suite it came from, so repoRoot had to gain a
// path segment. That is the only line of the moved code that changed, and this is what says it
// still names the same directory -- a wrong repoRoot would make every runScript path silently
// resolve somewhere else.
test('repoRoot is the repository root, which is what every relative path is resolved against', () => {
  assert.equal(repoRoot, path.resolve(__dirname, '..'));
  assert.equal(path.basename(repoRoot), 'paper-reconciler');
  // Anchored on files the gate itself names, so this fails if the helper ever points at a subtree.
  for (const marker of ['package.json', 'plugin/bootstrap.js', 'scripts/verify-xpi.sh']) {
    assert.ok(require('node:fs').existsSync(path.join(repoRoot, marker)), marker);
  }
});

// ------------------------------------------------------------------ makeBootstrapContext

test('the context carries the Zotero host surface bootstrap reads at startup', () => {
  const context = makeBootstrapContext();

  assert.equal(context.rootURI, 'resource://paper-reconciler/');
  for (const name of ['debug', 'alert', 'getMainWindow', 'getMainWindows', 'getActiveZoteroPane']) {
    assert.equal(typeof context.Zotero[name], 'function', `Zotero.${name}`);
  }
  for (const name of ['MenuManager', 'ItemFields', 'PreferencePanes', 'Prefs', 'DB']) {
    assert.equal(typeof context.Zotero[name], 'object', `Zotero.${name}`);
  }
  for (const name of ['io', 'prompt', 'wm', 'ww', 'scriptloader']) {
    assert.equal(typeof context.Services[name], 'object', `Services.${name}`);
  }
  assert.deepEqual([...context.menuCalls], []);
  assert.deepEqual([...context.ftlCalls], []);
  assert.deepEqual([...context.chromeCalls], []);
});

// The prefix behaviour is the whole reason this fake exists rather than a lookup table: Zotero's
// Prefs.get prefixes 'extensions.zotero.' unless the caller passes global:true. A fake without it
// reported every preference in the pane as readable while none of them was.
test('Prefs.get models the prefix, so a caller that omits global:true reads nothing', () => {
  const { Prefs } = makeBootstrapContext().Zotero;

  assert.equal(Prefs.get('extensions.paperReconciler.duplicateThreshold', true), 12);
  assert.equal(Prefs.get('extensions.paperReconciler.requestTimeoutMs', true), 8000);
  assert.equal(Prefs.get('extensions.paperReconciler.showReplacementMetadata', true), true);
  assert.equal(
    Prefs.get('extensions.paperReconciler.duplicateThreshold'),
    undefined,
    'without global:true the key is prefixed and must miss, as it does in Zotero'
  );
});

test('chromeRegistration is off by default and adds Components when asked for', () => {
  assert.equal(makeBootstrapContext().Components, undefined);
  assert.equal(makeBootstrapContext({ chromeRegistration: false }).Components, undefined);

  const withChrome = makeBootstrapContext({ chromeRegistration: true });
  assert.equal(typeof withChrome.Components.classes, 'object');
  assert.equal(withChrome.Components.interfaces.amIAddonManagerStartup, 'amIAddonManagerStartup');
});

// Two contexts must not share recording arrays. They used to be built per call inside one suite;
// shared across suites, a leaked array would make one suite's assertions depend on another's.
test('CONTROL: each context gets its own recording arrays', () => {
  const first = makeBootstrapContext();
  const second = makeBootstrapContext();

  first.menuCalls.push(['probe']);
  assert.deepEqual([...second.menuCalls], [], 'a second context must not see the first one\'s calls');
  assert.notEqual(first.Zotero, second.Zotero);
  assert.notEqual(first.mockWindow, second.mockWindow);
});

// ------------------------------------------------------------------ runScript

test('runScript loads a repository file into the context it is given', () => {
  const context = makeBootstrapContext();

  runScript(context, 'plugin/bootstrap.js');

  assert.equal(typeof context.PaperReconciler, 'object');
  assert.equal(typeof context.PaperReconciler.startup, 'function');
});

// It accepts a plain object as well as a vm context (`vm.isContext` decides), and both suites and
// future callers rely on that -- a plain object is the cheaper setup when no host fake is needed.
test('runScript accepts a plain object and contextifies it', () => {
  const bare = { console };

  runScript(bare, 'tests/fixtures/scope-probe.js');

  assert.ok(bare.scopeProbe, 'the plain object must have been contextified and written to');
});

test('runScript fails loudly on a path that is not there', () => {
  assert.throws(
    () => runScript(makeBootstrapContext(), 'plugin/does-not-exist.js'),
    (error) => {
      assert.equal(error.code, 'ENOENT');
      assert.match(`${error.message}`, /does-not-exist\.js/);
      return true;
    }
  );
});
