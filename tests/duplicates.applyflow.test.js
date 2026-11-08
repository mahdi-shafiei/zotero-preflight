const test = require('node:test');
const assert = require('node:assert/strict');

const { applyMergePlans } = require('../plugin/modules/duplicates-runtime');

function makePdfAttachment({
  id,
  key,
  parentItemID,
  text,
  size,
  fields = {},
  tags = []
}) {
  return {
    id,
    key,
    parentItemID,
    attachmentContentType: 'application/pdf',
    attachmentText: text,
    size,
    fields: { ...fields },
    tags: [...tags],
    getField(field) { return this.fields[field] || ''; },
    setField(field, value) { this.fields[field] = value; },
    getTags() { return this.tags.map((tag) => (typeof tag === 'string' ? { tag } : tag)); },
    addTag(tag, type) {
      if (!this.tags.some((existing) => (existing.tag || existing) === tag)) {
        this.tags.push(type === undefined ? tag : { tag, type });
      }
    },
    save: async function save() {
      this.calls.push(['save-attachment', this.key, this.parentItemID, Boolean(this.deleted), { ...this.fields }, this.tags.map((tag) => tag.tag || tag)]);
    },
    calls: []
  };
}

test('applyMergePlans uses in-transaction save and moves duplicates to trash', async () => {
  const calls = [];
  const items = {
    '1:A': {
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: (k, v) => calls.push(['set', 'A', k, v]),
      save: async () => calls.push(['save', 'A']),
      saveTx: async () => { throw new Error('saveTx must not be used inside runTx'); }
    },
    '1:B': {
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      save: async function save() { calls.push(['save', 'B', this.deleted]); },
      eraseTx: async () => { throw new Error('eraseTx must not be used for duplicate reconciliation'); }
    }
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    runTx: async (fn) => fn()
  });

  assert.deepEqual(calls, [['set', 'A', 'DOI', '10.1/x'], ['save', 'A'], ['save', 'B', true]]);
});

test('applyMergePlans reparents duplicate attachments and notes before trashing duplicate', async () => {
  const calls = [];
  const childrenByID = new Map([
    [100, {
      key: 'ATT',
      parentItemID: 20,
      save: async function save() { calls.push(['save-child', this.key, this.parentItemID]); }
    }],
    [101, {
      key: 'NOTE',
      parentItemID: 20,
      save: async function save() { calls.push(['save-child', this.key, this.parentItemID]); }
    }]
  ]);
  const items = {
    '1:A': {
      id: 10,
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: (k, v) => calls.push(['set', 'A', k, v]),
      save: async () => calls.push(['save', 'A'])
    },
    '1:B': {
      id: 20,
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [100],
      getNotes: () => [101],
      save: async function save() { calls.push(['save', 'B', this.deleted]); }
    }
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    getItemByID: (id) => childrenByID.get(id),
    runTx: async (fn) => fn()
  });

  assert.deepEqual(calls, [
    ['set', 'A', 'DOI', '10.1/x'],
    ['save', 'A'],
    ['save-child', 'ATT', 10],
    ['save-child', 'NOTE', 10],
    ['save', 'B', true]
  ]);
});

test('applyMergePlans keeps the larger duplicate PDF, merges metadata, and trashes smaller PDF', async () => {
  const calls = [];
  const textA = 'A study about duplicate PDF detection. '.repeat(12);
  const textB = '  a STUDY about duplicate pdf detection\n'.repeat(12);
  const smaller = makePdfAttachment({
    id: 100,
    key: 'PDFSMALL',
    parentItemID: 10,
    text: textA,
    size: 100,
    fields: { title: 'Accepted Manuscript', url: 'https://example.test/pdf', note: 'smaller note' },
    tags: [{ tag: 'reviewed', type: 1 }]
  });
  const larger = makePdfAttachment({
    id: 101,
    key: 'PDFLARGE',
    parentItemID: 20,
    text: textB,
    size: 200,
    fields: { title: '', note: 'larger note' },
    tags: ['publisher']
  });
  smaller.calls = calls;
  larger.calls = calls;
  const childrenByID = new Map([[100, smaller], [101, larger]]);
  const items = {
    '1:A': {
      id: 10,
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [...childrenByID.values()].filter((item) => item.parentItemID === 10).map((item) => item.id),
      setField: (k, v) => calls.push(['set', 'A', k, v]),
      save: async () => calls.push(['save-parent', 'A'])
    },
    '1:B': {
      id: 20,
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [101],
      save: async function save() { calls.push(['save-parent', 'B', this.deleted]); }
    }
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    getItemByID: (id) => childrenByID.get(id),
    runTx: async (fn) => fn()
  });

  assert.equal(larger.parentItemID, 10);
  assert.equal(larger.deleted, undefined);
  assert.equal(larger.fields.title, 'Accepted Manuscript');
  assert.equal(larger.fields.url, 'https://example.test/pdf');
  assert.equal(larger.fields.note, 'larger note\n\nsmaller note');
  assert.deepEqual(larger.tags.map((tag) => tag.tag || tag).sort(), ['publisher', 'reviewed']);
  assert.equal(smaller.deleted, true);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'save-attachment').map((call) => call.slice(0, 4)),
    [
      ['save-attachment', 'PDFLARGE', 10, false],
      ['save-attachment', 'PDFLARGE', 10, false],
      ['save-attachment', 'PDFSMALL', 10, true]
    ]
  );
});

test('applyMergePlans skips PDF dedupe when attachment text cannot be read', async () => {
  const calls = [];
  const survivorPdf = makePdfAttachment({
    id: 100,
    key: 'PDFA',
    parentItemID: 10,
    text: 'same content '.repeat(20),
    size: 100
  });
  const unreadablePdf = makePdfAttachment({
    id: 101,
    key: 'PDFB',
    parentItemID: 20,
    text: '',
    size: 200
  });
  survivorPdf.calls = calls;
  unreadablePdf.calls = calls;
  const childrenByID = new Map([[100, survivorPdf], [101, unreadablePdf]]);
  const items = {
    '1:A': {
      id: 10,
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [...childrenByID.values()].filter((item) => item.parentItemID === 10).map((item) => item.id),
      setField: () => {},
      save: async () => calls.push(['save-parent', 'A'])
    },
    '1:B': {
      id: 20,
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [101],
      save: async function save() { calls.push(['save-parent', 'B', this.deleted]); }
    }
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    getItemByID: (id) => childrenByID.get(id),
    getAttachmentText: async (attachment) => {
      if (attachment.key === 'PDFB') throw new Error('index unavailable');
      return attachment.attachmentText;
    },
    runTx: async (fn) => fn()
  });

  assert.equal(unreadablePdf.parentItemID, 10);
  assert.equal(unreadablePdf.deleted, undefined);
  assert.deepEqual(calls.at(-1), ['save-parent', 'B', true]);
});

test('applyMergePlans rejects attachment or note items before writing', async () => {
  const calls = [];
  const items = {
    '1:A': {
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: () => calls.push(['set']),
      save: async () => calls.push(['save'])
    },
    '1:B': {
      key: 'B',
      libraryID: 1,
      isRegularItem: () => false,
      isTopLevelItem: () => true,
      save: async () => calls.push(['save-b'])
    }
  };

  await assert.rejects(
    () => applyMergePlans([
      { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
    ], {
      getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
      runTx: async (fn) => fn()
    }),
    /regular top-level/
  );
  assert.deepEqual(calls, []);
});

function makeMergePair({ survivorKey, survivorID, duplicateKey, duplicateID, calls }) {
  return {
    [`1:${survivorKey}`]: {
      id: survivorID,
      key: survivorKey,
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: (k, v) => calls.push(['set', survivorKey, k, v]),
      save: async () => calls.push(['save', survivorKey])
    },
    [`1:${duplicateKey}`]: {
      id: duplicateID,
      key: duplicateKey,
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      save: async function save() { calls.push(['save', duplicateKey, this.deleted]); }
    }
  };
}

test('applyMergePlans stages exactly one undo action for the whole merge inside the transaction', async () => {
  const calls = [];
  const items = {
    ...makeMergePair({ survivorKey: 'A', survivorID: 10, duplicateKey: 'B', duplicateID: 20, calls }),
    ...makeMergePair({ survivorKey: 'C', survivorID: 30, duplicateKey: 'D', duplicateID: 40, calls })
  };

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } },
    { survivor: { key: 'C', libraryID: 1 }, mergeFrom: [{ key: 'D', libraryID: 1 }], updates: { DOI: '10.1/y' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    runTx: async (fn) => {
      calls.push(['tx:start']);
      await fn();
      calls.push(['tx:end']);
    },
    stageUndoAction: (action, actionArgs) => calls.push(['stage', action, actionArgs])
  });

  // Both plans share one transaction, so they share one undo entry labelled with
  // every item the merge wrote: two survivors plus two trashed duplicates.
  assert.deepEqual(calls.filter((call) => call[0] !== 'set' && call[0] !== 'save'), [
    ['tx:start'],
    ['stage', 'paper-reconciler-undo-merge-duplicates', { count: 4 }],
    ['tx:end']
  ]);
});

test('applyMergePlans counts reparented children and trashed duplicate PDFs in the undo label', async () => {
  const calls = [];
  const childrenByID = new Map([
    [100, { key: 'ATT', parentItemID: 20, save: async function save() { calls.push(['save-child', this.key]); } }],
    [101, { key: 'NOTE', parentItemID: 20, save: async function save() { calls.push(['save-child', this.key]); } }]
  ]);
  const items = {
    '1:A': {
      id: 10,
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: (k, v) => calls.push(['set', 'A', k, v]),
      save: async () => calls.push(['save', 'A'])
    },
    '1:B': {
      id: 20,
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [100],
      getNotes: () => [101],
      save: async function save() { calls.push(['save', 'B', this.deleted]); }
    }
  };

  const staged = [];
  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    getItemByID: (id) => childrenByID.get(id),
    runTx: async (fn) => fn(),
    stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
  });

  // survivor A, children ATT and NOTE, trashed duplicate B
  assert.deepEqual(staged, [['paper-reconciler-undo-merge-duplicates', { count: 4 }]]);
});

test('applyMergePlans stages nothing when a plan is rejected before writing', async () => {
  const staged = [];
  const items = {
    '1:A': {
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: () => {},
      save: async () => {}
    },
    '1:B': {
      key: 'B',
      libraryID: 1,
      isRegularItem: () => false,
      isTopLevelItem: () => true,
      save: async () => {}
    }
  };

  await assert.rejects(
    () => applyMergePlans([
      { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
    ], {
      getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
      runTx: async (fn) => fn(),
      stageUndoAction: (action, actionArgs) => staged.push([action, actionArgs])
    }),
    /regular top-level/
  );
  assert.deepEqual(staged, []);
});

test('applyMergePlans merges normally when the runtime exposes no stageUndoAction', async () => {
  const calls = [];
  const items = makeMergePair({ survivorKey: 'A', survivorID: 10, duplicateKey: 'B', duplicateID: 20, calls });

  await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    runTx: async (fn) => fn()
  });

  assert.deepEqual(calls, [['set', 'A', 'DOI', '10.1/x'], ['save', 'A'], ['save', 'B', true]]);
});

// applyRepairPlan de-duplicates the merge's writes against its own by identity, so it needs the
// identities and not only a count. Nothing asserted that this side produces them: dropping
// savedItemKeys from the return left the whole suite green, because the health-runtime tests stub
// applyMergePlans. This covers the producing half of that contract.
test('applyMergePlans reports the identities of every item it wrote, not just how many', async () => {
  const calls = [];
  const items = {
    ...makeMergePair({ survivorKey: 'A', survivorID: 10, duplicateKey: 'B', duplicateID: 20, calls }),
    ...makeMergePair({ survivorKey: 'C', survivorID: 30, duplicateKey: 'D', duplicateID: 40, calls })
  };

  const result = await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: { DOI: '10.1/x' } },
    { survivor: { key: 'C', libraryID: 1 }, mergeFrom: [{ key: 'D', libraryID: 1 }], updates: { DOI: '10.1/y' } }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    runTx: async (fn) => fn()
  });

  assert.equal(result.savedItemCount, 4);
  assert.deepEqual([...result.savedItemKeys].sort(), ['1:A', '1:B', '1:C', '1:D']);
  // The count and the identities must describe the same set, or the caller silently falls back
  // to summing and double-counts items both paths wrote.
  assert.equal(result.savedItemKeys.length, result.savedItemCount);
});

test('applyMergePlans identities cover reparented children and trashed duplicate PDFs', async () => {
  const calls = [];
  const childrenByID = new Map([
    [100, { key: 'ATT', libraryID: 1, parentItemID: 20, save: async function save() { calls.push(['save-child', this.key]); } }],
    [101, { key: 'NOTE', libraryID: 1, parentItemID: 20, save: async function save() { calls.push(['save-child', this.key]); } }]
  ]);
  const items = {
    '1:A': {
      id: 10,
      key: 'A',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      setField: () => {},
      save: async () => {}
    },
    '1:B': {
      id: 20,
      key: 'B',
      libraryID: 1,
      isRegularItem: () => true,
      isTopLevelItem: () => true,
      getAttachments: () => [100],
      getNotes: () => [101],
      save: async () => {}
    }
  };

  const result = await applyMergePlans([
    { survivor: { key: 'A', libraryID: 1 }, mergeFrom: [{ key: 'B', libraryID: 1 }], updates: {} }
  ], {
    getItemByRef: (ref) => items[`${ref.libraryID}:${ref.key}`],
    getItemByID: (id) => childrenByID.get(id),
    runTx: async (fn) => fn()
  });

  assert.deepEqual([...result.savedItemKeys].sort(), ['1:A', '1:ATT', '1:B', '1:NOTE']);
  assert.equal(result.savedItemCount, 4);
});
