const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The product's contract is that nothing is written to a library without a preview. Every write
// the plugin makes therefore goes through a repair plan the user has seen, and is applied by
// modules/health-runtime.js (and, for a merge, modules/duplicates-runtime.js). A module that calls
// Zotero's write methods anywhere else is a writer the preview never sees.
//
// One existed: modules/openalex-update.js exported updateItemsFromOpenAlex, which looked records up
// and wrote them item by item with no plan. No command called it -- every command uses the
// previewed createOpenAlexUpdateRepairPlan -- but it stayed loaded and exported.
const WRITE_CALL_RX = /\.(setField|setCreators|setType|save|saveTx|renameAttachmentFile|relinkAttachmentFile)\(|\brenameFileFromParent\(/;

// Each file allowed to write, and why.
const WRITERS = Object.freeze({
  'plugin/modules/health-runtime.js': 'the applier of every repair plan',
  'plugin/modules/duplicates-runtime.js': 'the merge applier the plan applier delegates to',
  'plugin/modules/file-rename-runtime.js': 'makes the file renames a plan listed, after the plan applier has committed their changes',
  'plugin/core/common.js': 'saveInsideTransaction and setAttachmentField, which the appliers call',
  'plugin/bootstrap.js': 'host functions the merge applier calls (relations, the review collection)',
  'plugin/modules/e2e-driver.js': 'seeds a disposable test library before the e2e legs',
  'plugin/modules/bench-driver.js': 'seeds a disposable benchmark library'
});

const ROOT = path.join(__dirname, '..');

function sourceFiles(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(relative);
    return entry.name.endsWith('.js') ? [relative] : [];
  });
}

const writing = sourceFiles('plugin').filter((file) => WRITE_CALL_RX.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));

test('only the appliers, and the harnesses that seed disposable libraries, write to Zotero items', () => {
  assert.deepEqual(writing.filter((file) => !(file in WRITERS)), []);
});

// The pattern is an instrument, so each kind of write it must catch is listed and checked. A file
// rename writes too -- the attachment's path and the file on disk -- and Zotero's own entry point,
// renameFileFromParent, is an ES-module export called without a receiver (renameFiles.mjs:159).
test('CONTROL: the write pattern catches each kind of write to an item or its file', () => {
  const writes = ["item.setField('title', t)", 'item.setCreators(c)', 'item.setType(2)', 'item.save()', 'item.saveTx()',
    "attachment.renameAttachmentFile('a.pdf')", 'attachment.relinkAttachmentFile(path)', 'renameFileFromParent(attachment)'];
  for (const call of writes) assert.match(call, WRITE_CALL_RX, call);
  assert.doesNotMatch("item.getField('title')", WRITE_CALL_RX);
});

// The list must not outlive its reason: a file listed here that no longer writes is an exemption
// nobody needs, and it is also the check that the scan above reads anything at all.
test('CONTROL: every file allowed to write does write', () => {
  assert.deepEqual(Object.keys(WRITERS).filter((file) => !writing.includes(file)), []);
});
