const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
//
// Identity comes from what the root holds, never from the checkout folder's name: a clone or a git
// worktree may be called anything, and asserting the folder name failed in every worktree.
test('repoRoot is the repository root, which is what every relative path is resolved against', () => {
  assert.equal(repoRoot, path.resolve(__dirname, '..'));
  // Anchored on files the gate itself names, so this fails if the helper ever points at a subtree.
  for (const marker of ['package.json', 'plugin/bootstrap.js', 'scripts/verify-xpi.sh']) {
    assert.ok(fs.existsSync(path.join(repoRoot, marker)), marker);
  }
  // And on whose package.json it is, so a root that merely has the same layout does not pass.
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'paper-reconciler');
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

// ------------------------------------------------------------------ the host fakes

// Each fake below models one behaviour of the real Zotero that a test depends on. A fake that
// tolerates what Zotero refuses blesses a broken call -- this repository has lost a whole feature
// to that twice -- so the modelled behaviour is asserted here rather than assumed by its users.
const {
  makeZotero10Pane,
  makeZotero10UndoContext,
  makeZoteroDB,
  openForeignTransaction,
  wiringContext,
  contextWithPrefs,
  contextWithDeclinedStore,
  scannedPlan,
  withItemTypeSchema,
  withVenueFields,
  venueItem,
  DECLINABLE_ACTION
} = require('./helpers/bootstrap-context');

// Zotero 10 keeps the singular selection getters and makes them throw. A permissive mock would let
// a regression to a singular getter pass.
test('makeZotero10Pane throws on the singular getters Zotero 10 removed', () => {
  const pane = makeZotero10Pane({ collections: ['c'], libraryIDs: [1], items: ['i'] });

  assert.deepEqual(pane.getSelectedCollections(), ['c']);
  assert.deepEqual(pane.getSelectedLibraryIDs(), [1]);
  assert.deepEqual(pane.getSelectedItems(), ['i']);
  assert.throws(() => pane.getSelectedCollection(), /use getSelectedCollections/);
  assert.throws(() => pane.getSelectedLibraryID(), /use getSelectedLibraryIDs/);
});

test('makeZotero10Pane defaults every selection to empty', () => {
  const pane = makeZotero10Pane();
  assert.deepEqual(pane.getSelectedItems(), []);
  assert.deepEqual(pane.getSelectedCollections(), []);
  assert.deepEqual(pane.getSelectedLibraryIDs(), []);
});

// db.js:589 -- inTransaction() is global, and db.js:609 -- requireTransaction() throws once no
// transaction is open. A fake that tied either to the caller would hide the race it exists for.
test('makeZoteroDB reports any open transaction and refuses work outside one', async () => {
  const db = makeZoteroDB();

  assert.equal(db.inTransaction(), false);
  assert.throws(() => db.requireTransaction(), /Not in transaction/);
  const id = await db.executeTransaction(async () => db.requireTransaction());
  assert.match(id, /^tx/);
  assert.equal(db.inTransaction(), false, 'the id must clear on commit');
  await assert.rejects(() => db.executeTransaction(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(db.inTransaction(), false, 'the id must clear on rollback');
});

// db.js:453-461 -- a transaction started while another is open waits for it, and gets its own id.
test('makeZoteroDB makes a second transaction wait for the open one', async () => {
  const db = makeZoteroDB();
  const foreign = await openForeignTransaction(db);
  const order = [];

  assert.equal(db.inTransaction(), true, 'a foreign transaction is visible to everyone');
  const second = db.executeTransaction(async () => { order.push(db.requireTransaction()); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, [], 'the second transaction must not start inside the first');

  foreign.release();
  await foreign.done;
  await second;
  assert.equal(order.length, 1);
  assert.notEqual(order[0], foreign.id);
});

// The real wait times out after 30s; a call from inside a transaction's own callback can never be
// served, so the fake has to fail the same way rather than tolerate nesting.
test('makeZoteroDB times out a transaction nested in its own callback', async () => {
  const db = makeZoteroDB({ waitTimeoutMs: 20 });

  await assert.rejects(
    () => db.executeTransaction(async () => db.executeTransaction(async () => 'nested')),
    { name: 'TimeoutError' }
  );
  assert.equal(db.inTransaction(), false, 'the outer id must clear after the inner rejection');
  assert.equal(await db.executeTransaction(async () => 'value'), 'value', 'it still returns');
});

// Zotero.UndoHistory.stageAction calls Zotero.DB.requireTransaction, which throws outside one.
test('makeZotero10UndoContext stages only inside a transaction', async () => {
  const context = makeZotero10UndoContext();

  assert.throws(() => context.Zotero.UndoHistory.stageAction('a', {}), /Not in transaction/);
  await context.Zotero.DB.executeTransaction(async () => {
    context.Zotero.UndoHistory.stageAction('paper-reconciler-undo', { count: 1 });
  });
  assert.deepEqual(context.undoCalls, [['paper-reconciler-undo', { count: 1 }]]);
  assert.equal(context.Zotero.DB.inTransaction(), false);
});

test('makeZotero10UndoContext records localization calls with copied arrays', () => {
  const context = makeZotero10UndoContext();

  context.Zotero.ftl.addResourceIds(['a.ftl']);
  context.Zotero.ftl.removeResourceIds(['a.ftl']);

  assert.deepEqual(context.localizationCalls, [['add', ['a.ftl']], ['remove', ['a.ftl']]]);
});

test('wiringContext captures the debug lines startup writes', () => {
  const { context, debugLines } = wiringContext();

  context.Zotero.debug('a line');
  assert.deepEqual(debugLines, ['a line']);
});

// The prefix is the behaviour: a value under the branch-prefixed key belongs to nobody.
test('contextWithPrefs serves the pane key and refuses the branch-prefixed one', () => {
  const key = 'extensions.paperReconciler.duplicateThreshold';

  assert.equal(contextWithPrefs({ [key]: 42 }).getNumericPref('duplicateThreshold', 10), 42);
  assert.equal(
    contextWithPrefs({ [`extensions.zotero.${key}`]: 77 }).getNumericPref('duplicateThreshold', 10),
    10,
    'the branch-prefixed key is not this plugin\'s preference'
  );
});

test('contextWithDeclinedStore reports a missing file as NotFoundError and persists a write', async () => {
  const { context, files } = contextWithDeclinedStore();

  await assert.rejects(
    () => context.IOUtils.readUTF8('/data/absent.json'),
    (error) => {
      assert.equal(error.name, 'NotFoundError', 'the store distinguishes absence by this name');
      return true;
    }
  );
  await context.IOUtils.writeUTF8('/data/x.json', '{"a":1}');
  assert.equal(await context.IOUtils.readUTF8('/data/x.json'), '{"a":1}');
  assert.deepEqual(Object.keys(files), ['/data/x.json'], 'the backing map is the one handed back');
});

test('scannedPlan describes the one declinable action, by its id', () => {
  const plan = scannedPlan();

  assert.deepEqual(plan.actions, [DECLINABLE_ACTION]);
  assert.deepEqual([...plan.issues[0].actionIDs], [DECLINABLE_ACTION.id]);
  assert.equal(plan.summary.actionCount, 1);
});

// The base-field rule, which is what the type-change plan is computed from.
test('withItemTypeSchema answers the three schema questions Zotero answers', () => {
  const { Zotero } = withItemTypeSchema(makeBootstrapContext());
  const preprint = Zotero.ItemTypes.getID('preprint');
  const journal = Zotero.ItemTypes.getID('journalArticle');

  assert.equal(typeof preprint, 'number');
  assert.ok(Zotero.ItemFields.getItemTypeFields(preprint).includes('genre'));
  assert.ok(!Zotero.ItemFields.getItemTypeFields(journal).includes('genre'));
  // repository is based on publisher, and journalArticle holds publisher -- so the value moves.
  assert.equal(Zotero.ItemFields.getBaseIDFromTypeAndField(preprint, 'repository'), 'publisher');
  assert.equal(Zotero.ItemFields.getFieldIDFromTypeAndBase(journal, 'publisher'), 'publisher');
  // genre is based on type, which journalArticle does not hold -- so the value is dropped.
  assert.equal(Zotero.ItemFields.getBaseIDFromTypeAndField(preprint, 'genre'), 'type');
  assert.ok(!Zotero.ItemFields.getFieldIDFromTypeAndBase(journal, 'type'));
  assert.equal(Zotero.ItemTypes.getID('nonsense'), null);
});

test('withVenueFields maps a venue per type and denies one to a type without', () => {
  const { Zotero } = withVenueFields(makeBootstrapContext());
  const base = 'publicationTitle';

  assert.equal(Zotero.ItemFields.getFieldIDFromTypeAndBase(11, base), 'publicationTitle');
  assert.equal(Zotero.ItemFields.getFieldIDFromTypeAndBase(32, base), 'proceedingsTitle');
  assert.equal(Zotero.ItemFields.getFieldIDFromTypeAndBase(2, base), false, 'a book has no venue');
  assert.equal(Zotero.ItemFields.getFieldIDFromTypeAndBase(11, 'title'), false, 'only the venue base');
});

// getField's third argument is includeBaseMapped, and a type whose venue lives elsewhere answers
// only when the mapping is asked for. A fake that answered either way would hide an unmapped read.
test('venueItem answers a base-mapped venue only when the mapping is requested', () => {
  const conference = venueItem({ itemTypeID: 32, venue: 'Proceedings', venueFieldName: 'proceedingsTitle' });
  assert.equal(conference.getField('publicationTitle'), '');
  assert.equal(conference.getField('publicationTitle', false, true), 'Proceedings');

  const journal = venueItem({ itemTypeID: 11, venue: 'Nature', venueFieldName: 'publicationTitle' });
  assert.equal(journal.getField('publicationTitle'), 'Nature', 'a literal field needs no mapping');
  assert.equal(journal.getField('title', false, true), '', 'it answers about the venue only');
});
