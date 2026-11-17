const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoticeDelivery } = require('../plugin/modules/notice-delivery');
const { zoteroNotifier } = require('../tests/helpers/zotero-notifier');

// How a held batch reaches Zotero's UI: as ONE commit, which is what
// `Zotero.Notifier.commit` is for -- it takes an array of queues and merges every type and event
// across all of them in the host's own order (notifier.js:330-359).
//
// This file replaces 14 tests about an idle-period schedule for one-item commits. That design was
// measured on a 184,918-row library and the schedule was never the lever: 5,898 one-item commits
// cost 366.9 s of re-sorting, un-pacing them read 380.1 s, and batching them differently read
// 698.6 s. One merged commit sorts the list once, measured at ~2.0 s for 7,147 items.

/** A delivery whose commits each cost `costMs` on a clock only this test advances. */
function delivery({ costMs = 7 } = {}) {
  const Notifier = zoteroNotifier();
  let clock = 1_000;
  const commits = [];
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    commits.push([].concat(queues));
    clock += costMs;
    return commit([].concat(queues));
  };
  const api = createNoticeDelivery({ Notifier, now: () => clock });
  return { api, Notifier, commits };
}

function itemQueue(api, Notifier, ids, { event = 'modify', type = 'item', data = null } = {}) {
  const queue = api.createQueue();
  Notifier.queue(event, type, ids, data, queue);
  return queue;
}

const simple = ({ event, type, ids }) => `${event} ${type} ${ids.join(',')}`;

test('a batch of several changes is delivered as one commit, naming every item once', async () => {
  const { api, Notifier, commits } = delivery();
  const queues = [1, 2, 3].map((id) => itemQueue(api, Notifier, [id]));

  const reported = await api.deliver(queues);

  // The whole point: one notice naming three items, not three notices naming one.
  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 1,2,3']);
  assert.equal(commits.length, 1, 'one commit, whatever the batch holds');
  assert.deepEqual(commits[0], queues, 'every held queue goes in that one commit');
  assert.equal(reported.commits, 1);
});

test('the delivery reports what its commit cost', async () => {
  const { api, Notifier } = delivery({ costMs: 42 });
  const reported = await api.deliver([itemQueue(api, Notifier, [1, 2])]);
  assert.equal(reported.mergedMs, 42);
});

test('an empty batch commits nothing, and says it committed nothing', async () => {
  const { api, Notifier, commits } = delivery();
  const reported = await api.deliver([]);
  assert.deepEqual(commits, []);
  assert.deepEqual(Notifier.triggers, []);
  assert.deepEqual(reported, { mergedMs: 0, commits: 0 });
});

test('the ids of one notice arrive in change order', async () => {
  const { api, Notifier } = delivery();
  const queues = [9, 4, 7, 4].map((id) => itemQueue(api, Notifier, [id]));
  await api.deliver(queues);
  // 4 twice: the host drops the repeat, and the order is the order the changes committed in.
  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 9,4,7']);
});

test('types and events are left to the host to order, across the whole batch', async () => {
  const { api, Notifier } = delivery();
  const queues = [
    itemQueue(api, Notifier, [1], { event: 'add', type: 'collection-item' }),
    itemQueue(api, Notifier, [2], { event: 'modify' }),
    itemQueue(api, Notifier, [3], { event: 'add' }),
    itemQueue(api, Notifier, [4], { event: 'add', type: 'tag' })
  ];

  await api.deliver(queues);

  // Zotero's own commit order -- item before collection-item before tag, add before modify
  // (notifier.js:382-383). The plugin used to re-implement this order to split the batch; now it
  // hands the queues over and the host orders them.
  assert.deepEqual(Notifier.triggers.map(simple), [
    'add item 3',
    'modify item 2',
    'add collection-item 1',
    'add tag 4'
  ]);
});

test('a queue\'s own options travel with it, because the queue itself is committed', async () => {
  const { api, Notifier, commits } = delivery();
  const queue = new Notifier.Queue({ skipAutoSync: true });
  Notifier.queue('modify', 'item', [5], null, queue);

  await api.deliver([queue]);

  assert.deepEqual(commits[0][0].options, { skipAutoSync: true });
  assert.equal(Notifier.triggers[0].data.skipAutoSync, true);
});

test('CONTROL: the plugin itself never reads the queue\'s private structure', async () => {
  // The split used to read `Queue._queue[type][event]`, and an e2e leg pinned that structure so a
  // Zotero release which changed it failed the gate. Nothing in the plugin reads it now -- the
  // host's own commit does, which is its structure to read, so the two have to be told apart
  // rather than simply counted.
  const { api, Notifier } = delivery();
  let insideHostCommit = false;
  const readsByThePlugin = [];
  const commit = Notifier.commit;
  Notifier.commit = async (queues) => {
    insideHostCommit = true;
    try { return await commit(queues); } finally { insideHostCommit = false; }
  };
  const queue = itemQueue(api, Notifier, [11]);
  const watched = new Proxy(queue, {
    get(target, key) {
      if (key === '_queue' && !insideHostCommit) readsByThePlugin.push(key);
      return target[key];
    }
  });

  const reported = await api.deliver([watched]);

  assert.deepEqual(readsByThePlugin, [], 'the plugin reached into Queue._queue');
  assert.equal(reported.commits, 1);
  assert.deepEqual(Notifier.triggers.map(simple), ['modify item 11'], 'and the notice still went out');
});
