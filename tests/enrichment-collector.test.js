const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// itemRef/itemRefKey are core/duplicates', not core/common's. Importing them from common here is
// what caught the same gap in the module under test: in Zotero one namespace holds both, so only
// Node can tell a short require from a complete one.
const { itemRef, itemRefKey } = require('../plugin/core/duplicates');
const arxivModule = require('../plugin/modules/arxiv');

// The published-DOI supplier -- the loop that fills `confirmedPublishedDois` -- lived inline in bootstrap's
// duplicate command, which is why it had no host coverage and no unit coverage either: the e2e
// driver calls createDuplicateRepairPlan directly and never reaches a command handler. Nothing
// measured whether the set it builds is keyed the way the classifier reads it.
//
// So the loop is a named function now, and these are its contract. The behaviours below are the
// ones its comment in bootstrap already claimed and nothing checked: a failed lookup must not drop
// the item from detection, and absence must not be recorded as a denial.

const { collectDuplicateEnrichment } = arxivModule;

// A runner with the shape runBoundedTasks has, so the collector is exercised through the same
// contract bootstrap hands it rather than through a direct map.
const serialRunner = (calls = []) => async (tasks, worker, options = {}) => {
  calls.push(options);
  for (const task of tasks) await worker(task);
};

const item = (key) => ({ key, libraryID: 1, itemType: 'journalArticle', getField: () => '' });

test('CONTROL: the collector keys each answer the way the comparison reads it', async () => {
  const items = [item('AAAAAAAA'), item('BBBBBBBB')];
  const { enrichment } = await collectDuplicateEnrichment(items, {
    enrich: async (one) => ({ title: `from registry for ${one.key}` }),
    runTasks: serialRunner()
  });

  assert.equal(enrichment.size, 2);
  for (const one of items) {
    const key = itemRefKey(itemRef(one));
    assert.ok(enrichment.has(key), `no entry under ${key}: ${[...enrichment.keys()].join(', ')}`);
    assert.equal(enrichment.get(key).title, `from registry for ${one.key}`);
  }
});

test('a published DOI a registry confirmed reaches the confirmed set', async () => {
  const { confirmedPublishedDois } = await collectDuplicateEnrichment([item('AAAAAAAA')], {
    enrich: async () => ({ publishedDoi: '10.5555/published' }),
    runTasks: serialRunner()
  });

  assert.deepEqual([...confirmedPublishedDois], ['10.5555/published']);
});

// core/arxiv.js:62's rule, which the classifier depends on: no answer means the group is reported,
// never recorded as having no published version.
test('absence is not a denial: an answer with no published DOI leaves the set empty', async () => {
  const { enrichment, confirmedPublishedDois } = await collectDuplicateEnrichment([item('AAAAAAAA')], {
    enrich: async () => ({ title: 'a title and nothing else' }),
    runTasks: serialRunner()
  });

  assert.equal(confirmedPublishedDois.size, 0);
  assert.equal(enrichment.size, 1, 'the metadata is still enrichment, it just confirms no linkage');
});

// The behaviour bootstrap's comment claims in full: a failed lookup leaves the item compared on
// the library's own fields, which is what every item without an arXiv identifier is compared on.
test('a lookup that throws does not remove the item from detection', async () => {
  const errors = [];
  const { enrichment, confirmedPublishedDois } = await collectDuplicateEnrichment(
    [item('AAAAAAAA'), item('BBBBBBBB')],
    {
      enrich: async (one) => {
        if (one.key === 'AAAAAAAA') throw new Error('registry refused');
        return { publishedDoi: '10.5555/published' };
      },
      runTasks: serialRunner(),
      onError: (one, error) => errors.push(`${one.key}: ${error.message}`)
    }
  );

  assert.deepEqual(errors, ['AAAAAAAA: registry refused']);
  assert.equal(enrichment.size, 1, 'the one that failed contributes nothing');
  assert.equal(enrichment.has(itemRefKey(itemRef(item('BBBBBBBB')))), true, 'and the other is unaffected');
  assert.deepEqual([...confirmedPublishedDois], ['10.5555/published']);
});

test('an answer of null is skipped rather than keyed as an empty entry', async () => {
  const { enrichment } = await collectDuplicateEnrichment([item('AAAAAAAA')], {
    enrich: async () => null,
    runTasks: serialRunner()
  });

  assert.equal(enrichment.size, 0);
});

test('the concurrency it is given is the concurrency the runner is asked for', async () => {
  const calls = [];
  await collectDuplicateEnrichment([item('AAAAAAAA')], {
    enrich: async () => ({}),
    runTasks: serialRunner(calls),
    concurrency: 4
  });

  assert.deepEqual(calls, [{ concurrency: 4 }]);
});

// Without an onError the collector must still swallow the failure, because the caller that forgets
// one must not get a command that dies on a single bad lookup.
test('a failure with no onError given is still not fatal', async () => {
  const { enrichment } = await collectDuplicateEnrichment([item('AAAAAAAA')], {
    enrich: async () => { throw new Error('registry refused'); },
    runTasks: serialRunner()
  });

  assert.equal(enrichment.size, 0);
});

// And the wiring: bootstrap must now CALL this rather than keep its own copy of the loop. A second
// implementation left behind is the failure this repository already has a test family for, and
// here it would mean the host still runs code no test reaches.
const BOOTSTRAP = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'bootstrap.js'), 'utf8');

test('bootstrap collects the enrichment through the one implementation', () => {
  assert.match(BOOTSTRAP, /collectDuplicateEnrichment\(/, 'bootstrap must call the collector');
  assert.doesNotMatch(
    BOOTSTRAP,
    /confirmedPublishedDois\s*=\s*new Set\(\)/,
    'bootstrap must not build the confirmed set itself any more'
  );
  assert.doesNotMatch(
    BOOTSTRAP,
    /confirmedPublishedDois\.add\(/,
    'nor fill it inline, which is the loop that was extracted'
  );
});

test('the collector is a name startup checks for, like every other module method', () => {
  const block = BOOTSTRAP.match(/requiredModuleMethods: \[([\s\S]*?)\]/);
  assert.ok(block, 'bootstrap.js must declare requiredModuleMethods');
  const declared = block[1].split(',').map((part) => part.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.ok(
    declared.includes('collectDuplicateEnrichment'),
    `read off \`this\` but not required at startup: ${declared.join(', ')}`
  );
});
