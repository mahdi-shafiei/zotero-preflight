const test = require('node:test');
const assert = require('node:assert/strict');

const { applyRepairPlan } = require('../plugin/modules/health-runtime');

// A listed file rename is made after its change has committed and the apply's notices are out,
// and only for a change that was ticked and applied. Each rename's outcome is kept on that
// change's result, which is what the closing summary reports.

const ref = (key) => ({ libraryID: 1, key });

function item(key) {
  return { key, libraryID: 1, fields: {}, setField(f, v) { this.fields[f] = v; }, getField(f) { return this.fields[f] ?? ''; }, async save() {} };
}

const rename = (key) => ({ recordRef: ref(key), attachmentRef: ref(`${key}-PDF`), from: `${key} old.pdf`, to: `${key} new.pdf`, retitles: false });

function fix(key, { listed = true } = {}) {
  return {
    id: `fix-${key}`, category: 'metadata', risk: 'safe', label: key, itemRefs: [ref(key)],
    changes: [{ kind: 'setFields', itemRef: ref(key), fields: { title: 'New' } }],
    ...(listed ? { fileRenames: [rename(key)], fileRenameSkips: [] } : {})
  };
}

function runtimeFor(keys, events, renameListedFile) {
  const items = new Map(keys.map((key) => [key, item(key)]));
  return {
    getItemByRef: (r) => items.get(r.key) || null,
    discardUnsavedChanges: async () => {},
    createNotifierQueue: () => ({ size: 1 }),
    deliverNotices: async () => { events.push('notices delivered'); },
    renameListedFile: renameListedFile || (async (listed) => { events.push(`rename ${listed.recordRef.key}`); return { ...listed, renamed: true }; })
  };
}

const planOf = (actions) => ({ id: 'p', scope: { kind: 'selection' }, issues: [], actions });

test('listed renames run after the apply\'s notices are delivered, and each outcome is on its change\'s result', async () => {
  const events = [];
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), fix('B')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime: runtimeFor(['A', 'B'], events) });
  assert.deepEqual(events, ['notices delivered', 'rename A', 'rename B']);
  assert.deepEqual(summary.results.map((r) => r.fileRenames.map((f) => [f.to, f.renamed])), [[['A new.pdf', true]], [['B new.pdf', true]]]);
  assert.equal(summary.renamedFiles, 2);
});

test('nothing is renamed for a change that was not ticked, or that failed', async () => {
  const events = [];
  const runtime = runtimeFor(['A', 'B'], events);
  const broken = { ...fix('B'), changes: [{ kind: 'setFields', itemRef: ref('MISSING'), fields: { title: 'x' } }] };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), broken, fix('C')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime });
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), ['rename A']);
  assert.equal(summary.failed, 1);
  assert.equal(summary.results[1].fileRenames, undefined);
});

test('a rename the host did not make is counted as not renamed, with its reason', async () => {
  const events = [];
  const runtime = runtimeFor(['A'], events, async (listed) => ({ ...listed, renamed: false, reason: 'a file of that name is already in its folder' }));
  const summary = await applyRepairPlan({ plan: planOf([fix('A')]), selectedActionIDs: ['fix-A'], runtime });
  assert.equal(summary.renamedFiles, 0);
  assert.equal(summary.results[0].fileRenames[0].reason, 'a file of that name is already in its folder');
});

test('a host that cannot rename reports every listed rename as not made, and the change still applies', async () => {
  const runtime = { ...runtimeFor(['A'], []), renameListedFile: undefined };
  const summary = await applyRepairPlan({ plan: planOf([fix('A')]), selectedActionIDs: ['fix-A'], runtime });
  assert.equal(summary.applied, 1);
  assert.equal(summary.results[0].fileRenames[0].renamed, false);
  assert.match(summary.results[0].fileRenames[0].reason, /cannot rename/);
});

test('CONTROL: a change with no listed rename calls nothing and reports no renames', async () => {
  const events = [];
  const summary = await applyRepairPlan({ plan: planOf([fix('A', { listed: false })]), selectedActionIDs: ['fix-A'], runtime: runtimeFor(['A'], events) });
  assert.deepEqual(events, ['notices delivered']);
  assert.equal(summary.results[0].fileRenames, undefined);
  assert.equal(summary.renamedFiles, 0);
});

// A rename the preview listed and the apply did not make is an outcome the user must hear: the
// change already reads "applied" when its renames run, so the summary lists each one not made, and
// the progress window is told after the renames of each change, with that change's result.
test('a listed rename not made is on the summary with its reason, and reported with its change once its renames ran', async () => {
  const events = [];
  const notMade = async (listed) => (listed.recordRef.key === 'A'
    ? { ...listed, renamed: false, reason: 'Zotero left it named "x.pdf"' }
    : { ...listed, renamed: true });
  const runtime = {
    ...runtimeFor(['A', 'B'], [], notMade),
    reportProgress: ({ phase, action, result }) => events.push([phase, action.id, (result?.fileRenames || []).map((f) => f.renamed)])
  };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), fix('B')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime });
  assert.deepEqual(summary.renamesNotMade, [
    { actionID: 'fix-A', from: 'A old.pdf', to: 'A new.pdf', reason: 'Zotero left it named "x.pdf"' }
  ]);
  assert.equal(summary.renamedFiles, 1);
  assert.deepEqual(events, [
    ['started', 'fix-A', []], ['finished', 'fix-A', []],
    ['started', 'fix-B', []], ['finished', 'fix-B', []],
    ['renamed', 'fix-A', [false]], ['renamed', 'fix-B', [true]]
  ]);
});

test('CONTROL: an apply whose listed renames were all made lists none as not made', async () => {
  const summary = await applyRepairPlan({ plan: planOf([fix('A')]), selectedActionIDs: ['fix-A'], runtime: runtimeFor(['A'], []) });
  assert.deepEqual(summary.renamesNotMade, []);
  assert.equal(summary.renamedFiles, 1);
});

// Stop is read between steps, and once read no further write is made: a rename the preview listed
// and the apply has not yet made is one of them.
const STOPPED_RENAME = 'the apply was stopped before this rename';

test('Stop asked while the renames run: the renames after it are not made, each says why, and the run is stopped', async () => {
  const events = [];
  let stop = false;
  const runtime = {
    ...runtimeFor(['A', 'B'], events, async (listed) => { events.push(`rename ${listed.recordRef.key}`); stop = true; return { ...listed, renamed: true }; }),
    isStopRequested: () => stop
  };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), fix('B')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime });
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), ['rename A']);
  assert.deepEqual(summary.results.map((r) => [r.status, r.fileRenames[0].renamed, r.fileRenames[0].reason]),
    [['applied', true, undefined], ['applied', false, STOPPED_RENAME]]);
  assert.equal(summary.stopped, true);
  assert.deepEqual(summary.renamesNotMade.map((r) => r.reason), [STOPPED_RENAME]);
});

test('Stop asked during a change: the change finishes, and its listed rename is not made', async () => {
  const events = [];
  let stop = false;
  const runtime = {
    ...runtimeFor(['A', 'B'], events),
    reportProgress: ({ phase, action }) => { if (phase === 'started' && action.id === 'fix-A') stop = true; },
    isStopRequested: () => stop
  };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), fix('B')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime });
  assert.deepEqual(summary.results.map((r) => r.status), ['applied', 'skipped']);
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), []);
  assert.deepEqual([summary.results[0].fileRenames[0].renamed, summary.results[0].fileRenames[0].reason], [false, STOPPED_RENAME]);
  assert.equal(summary.stopped, true);
});

test('CONTROL: a run nobody stopped makes every listed rename and is not stopped', async () => {
  const events = [];
  const runtime = { ...runtimeFor(['A', 'B'], events), isStopRequested: () => false };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), fix('B')]), selectedActionIDs: ['fix-A', 'fix-B'], runtime });
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), ['rename A', 'rename B']);
  assert.equal(summary.stopped, false);
});

// A change that fails and cannot be put back stops the apply as Stop does: nothing after it is
// attempted, and a listed rename of an earlier change is a write after it.
test('a failed change that cannot be put back stops the renames too: none is made, each says why, and the run is stopped', async () => {
  const events = [];
  const runtime = runtimeFor(['A', 'C'], events);
  runtime.discardUnsavedChanges = async () => { throw new Error('reload failed'); };
  const broken = { ...fix('B'), changes: [{ kind: 'setFields', itemRef: ref('MISSING'), fields: { title: 'x' } }] };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), broken, fix('C')]), selectedActionIDs: ['fix-A', 'fix-B', 'fix-C'], runtime });
  assert.deepEqual(summary.results.map((r) => r.status), ['applied', 'failed', 'skipped']);
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), [], 'no file is renamed after the apply stopped');
  assert.deepEqual([summary.results[0].fileRenames[0].renamed, summary.results[0].fileRenames[0].reason], [false, STOPPED_RENAME]);
  assert.equal(summary.stopped, true);
});

test('CONTROL: a failed change that is put back stops nothing, and the earlier change\'s rename is made', async () => {
  const events = [];
  const broken = { ...fix('B'), changes: [{ kind: 'setFields', itemRef: ref('MISSING'), fields: { title: 'x' } }] };
  const summary = await applyRepairPlan({ plan: planOf([fix('A'), broken, fix('C')]), selectedActionIDs: ['fix-A', 'fix-B', 'fix-C'], runtime: runtimeFor(['A', 'C'], events) });
  assert.deepEqual(summary.results.map((r) => r.status), ['applied', 'failed', 'applied']);
  assert.deepEqual(events.filter((e) => e.startsWith('rename')), ['rename A', 'rename C']);
  assert.equal(summary.stopped, false);
});
