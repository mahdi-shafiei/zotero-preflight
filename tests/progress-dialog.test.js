const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createProgressDialogModel,
  openProgressDialog,
  progressCounts,
  updateProgressDialogModel
} = require('../plugin/modules/progress-dialog');

function makeItem(index) {
  return {
    key: `K${index}`,
    libraryID: 1,
    getDisplayTitle: () => `Paper ${index}`
  };
}

test('createProgressDialogModel caps visible rows while preserving total counts', () => {
  const model = createProgressDialogModel({
    id: 'openalex',
    title: 'Checking OpenAlex metadata',
    items: Array.from({ length: 5 }, (_, index) => makeItem(index + 1)),
    maxVisibleRows: 3
  });

  assert.equal(model.id, 'openalex');
  assert.equal(model.summary.total, 5);
  assert.equal(model.summary.hiddenRows, 2);
  assert.deepEqual(model.rows.map((row) => row.key), ['1:K1', '1:K2', '1:K3']);
  assert.deepEqual(progressCounts(model).byStatus, { pending: 5 });
});

test('updateProgressDialogModel updates row state and aggregate counters', () => {
  const model = createProgressDialogModel({
    items: [makeItem(1), makeItem(2)]
  });

  updateProgressDialogModel(model, { item: makeItem(1), status: 'checking', message: 'Looking up DOI' });
  updateProgressDialogModel(model, { item: makeItem(2), status: 'updates', message: '2 changes found' });

  assert.deepEqual(model.rows.map((row) => [row.status, row.message]), [
    ['checking', 'Looking up DOI'],
    ['updates', '2 changes found']
  ]);
  assert.deepEqual(model.summary.byStatus, { checking: 1, updates: 1 });
  assert.equal(model.summary.completed, 1);
});

test('openProgressDialog returns a controller backed by shared dialog state', () => {
  const calls = [];
  const controller = openProgressDialog({
    id: 'openalex',
    title: 'Checking OpenAlex metadata',
    items: [makeItem(1)],
    rootURI: 'resource://paper-reconciler/',
    windowServices: {
      ww: {
        openWindow(_parent, url, name, features, io) {
          calls.push([url, name, features, io.model.title]);
          io.windowOpened = true;
        }
      }
    }
  });

  controller.update({ item: makeItem(1), status: 'failed', message: 'Network timeout' });
  assert.deepEqual(calls, [[
    'resource://paper-reconciler/chrome/content/progress-dialog.xhtml',
    'paper-reconciler-progress-dialog',
    'chrome,dialog=no,centerscreen,resizable=yes,width=760,height=420',
    'Checking OpenAlex metadata'
  ]]);
  assert.equal(controller.io.windowOpened, true);
  assert.equal(controller.io.model.rows[0].status, 'failed');
  assert.equal(controller.isCancelled(), false);
  controller.io.cancelled = true;
  assert.equal(controller.isCancelled(), true);
  controller.close();
  assert.equal(controller.io.closed, true);
});

test('openProgressDialog prefers the Zotero main window and registered chrome URL', () => {
  const calls = [];
  const controller = openProgressDialog({
    id: 'openalex',
    title: 'Checking OpenAlex metadata',
    items: [makeItem(1)],
    rootURI: 'resource://paper-reconciler/',
    chromeURI: 'chrome://paper-reconciler/content/',
    windowServices: {
      Zotero: {
        getMainWindow() {
          return {
            openDialog(url, name, features, io) {
              calls.push(['openDialog', url, name, features, io.model.title]);
              io.openedFromMainWindow = true;
            }
          };
        }
      },
      Services: {
        ww: {
          openWindow() {
            throw new Error('Services.ww.openWindow should only be a fallback');
          }
        }
      }
    }
  });

  assert.deepEqual(calls, [[
    'openDialog',
    'chrome://paper-reconciler/content/progress-dialog.xhtml',
    'paper-reconciler-progress-dialog',
    'chrome,dialog=no,centerscreen,resizable=yes,width=760,height=420',
    'Checking OpenAlex metadata'
  ]]);
  assert.equal(controller.io.openedFromMainWindow, true);
});

test('openProgressDialog shows a native Zotero progress window fallback when custom dialog cannot open', () => {
  const calls = [];
  function ProgressWindow() {
    this.changeHeadline = (text) => calls.push(['headline', text]);
    this.addDescription = (text) => calls.push(['description', text]);
    this.show = () => calls.push(['show']);
    this.startCloseTimer = (ms) => calls.push(['timer', ms]);
  }

  const controller = openProgressDialog({
    id: 'openalex',
    title: 'Checking OpenAlex metadata',
    items: [makeItem(1)],
    windowServices: {
      Zotero: {
        ProgressWindow
      }
    }
  });

  controller.update({ item: makeItem(1), status: 'checking', message: 'Looking up OpenAlex metadata' });
  controller.finish('OpenAlex preview ready.');

  assert.equal(controller.opened.opener, 'nativeProgressWindow');
  assert.deepEqual(calls, [
    ['headline', 'Checking OpenAlex metadata'],
    ['description', 'Preparing 1 selected item...'],
    ['show'],
    ['description', 'Looking up OpenAlex metadata'],
    ['description', 'OpenAlex preview ready.'],
    ['timer', 8000]
  ]);
});

test('openProgressDialog shows native Zotero progress even when the custom dialog opens', () => {
  const calls = [];
  function ProgressWindow() {
    this.changeHeadline = (text) => calls.push(['headline', text]);
    this.addDescription = (text) => calls.push(['description', text]);
    this.show = () => calls.push(['show']);
  }

  const controller = openProgressDialog({
    id: 'openalex',
    title: 'Checking OpenAlex metadata',
    items: [makeItem(1)],
    chromeURI: 'chrome://paper-reconciler/content/',
    windowServices: {
      Zotero: {
        ProgressWindow,
        getMainWindow() {
          return {
            openDialog(_url, _name, _features, io) {
              io.customDialogOpened = true;
              return { closed: false };
            }
          };
        }
      }
    }
  });

  controller.update({ item: makeItem(1), status: 'checking', message: 'Looking up OpenAlex metadata' });

  assert.equal(controller.io.customDialogOpened, true);
  assert.deepEqual(calls, [
    ['headline', 'Checking OpenAlex metadata'],
    ['description', 'Preparing 1 selected item...'],
    ['show'],
    ['description', 'Looking up OpenAlex metadata']
  ]);
});
