const test = require('node:test');
const assert = require('node:assert/strict');

const { mergeTags } = require('../plugin/core/common');

// mergeTags is how a duplicate attachment's tags reach the attachment being kept, on the apply
// path of a previewed merge. Its return value decides whether the kept attachment is saved, so a
// `true` for a tag the target already carried would save an unchanged item.

function taggedItem(tags, { canAdd = true, canRead = true } = {}) {
  const added = [];
  const item = { added };
  if (canRead) item.getTags = () => tags;
  if (canAdd) item.addTag = (name, type) => added.push([name, type]);
  return item;
}

test('a tag the target lacks is added with its type, and the merge reports a change', () => {
  const target = taggedItem([{ tag: 'kept' }]);
  const source = taggedItem([{ tag: 'kept' }, { tag: 'new', type: 1 }]);

  assert.equal(mergeTags(target, source), true);
  assert.deepEqual(target.added, [['new', 1]]);
});

test('CONTROL: tags the target already carries are not added and report no change', () => {
  const target = taggedItem([{ tag: 'a' }, { name: 'b' }, 'c']);
  const source = taggedItem([{ tag: 'a' }, { tag: 'b' }, { name: 'c' }]);

  assert.equal(mergeTags(target, source), false);
  assert.deepEqual(target.added, []);
});

test('a tag is read from `tag`, from `name`, or as a bare string, and added once', () => {
  const target = taggedItem([]);
  const source = taggedItem([{ name: 'by-name', type: 0 }, 'bare', { tag: 'by-tag' }, 'bare', null, '']);

  assert.equal(mergeTags(target, source), true);
  assert.deepEqual(target.added, [['by-name', 0], ['bare', undefined], ['by-tag', undefined]]);
});

test('a target that cannot list its tags is treated as having none', () => {
  const target = taggedItem([], { canRead: false });
  const source = taggedItem([{ tag: 'x' }]);

  assert.equal(mergeTags(target, source), true);
  assert.deepEqual(target.added, [['x', undefined]]);
});

test('CONTROL: nothing is merged when the source cannot list tags or the target cannot take them', () => {
  const unreadable = taggedItem([{ tag: 'x' }], { canRead: false });
  const readOnly = taggedItem([], { canAdd: false });

  assert.equal(mergeTags(taggedItem([]), unreadable), false);
  assert.equal(mergeTags(readOnly, taggedItem([{ tag: 'x' }])), false);
  assert.equal(mergeTags(null, taggedItem([{ tag: 'x' }])), false);
  assert.equal(mergeTags(taggedItem([]), undefined), false);
});

test('CONTROL: a source or target whose getTags returns nothing is an empty tag list', () => {
  const target = taggedItem(null);
  assert.equal(mergeTags(target, taggedItem(undefined)), false);
  assert.equal(mergeTags(target, taggedItem([{ tag: 'y' }])), true);
  assert.deepEqual(target.added, [['y', undefined]]);
});
