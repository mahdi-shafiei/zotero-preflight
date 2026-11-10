((root) => {
const FINAL_STATUSES = new Set(['updates', 'unchanged', 'unsupported', 'failed', 'cancelled', 'complete']);
const DIALOG_FEATURES = 'chrome,dialog=no,centerscreen,resizable=yes,width=760,height=420';

function dialogUtils() {
  return root.PaperReconcilerDialogUtils || (typeof require !== 'undefined' ? require('./dialog-utils') : {});
}

function getZotero(windowServices = {}) {
  return windowServices?.Zotero || root.Zotero || null;
}

function pluralizeItemCount(count) {
  return count === 1 ? '1 selected item' : `${count} selected items`;
}

function openNativeProgressWindow({ title = 'Paper Reconciler', items = [], windowServices = null } = {}) {
  const zotero = getZotero(windowServices);
  if (typeof zotero?.ProgressWindow !== 'function') return null;
  try {
    const progressWindow = new zotero.ProgressWindow({ closeOnClick: false });
    progressWindow.changeHeadline?.(title);
    progressWindow.addDescription?.(`Preparing ${pluralizeItemCount(items.length)}...`);
    progressWindow.show?.();
    return {
      progressWindow,
      setMessage(message) {
        if (message) progressWindow.addDescription?.(message);
      },
      finish(message) {
        if (message) progressWindow.addDescription?.(message);
        progressWindow.startCloseTimer?.(8000);
      },
      close() {
        progressWindow.close?.();
      }
    };
  } catch (_error) {
    return null;
  }
}

/**
 * A stable row key for an item, falling back when it has none.
 *
 * Library-qualified for the same reason plan refs are: two libraries can hold the same key.
 *
 * @param {object} [item]
 * @param {string} [fallback]
 * @returns {string}
 */
function itemKey(item = {}, fallback = 'unknown') {
  const key = item.key || fallback;
  return `${item.libraryID ?? 'local'}:${key}`;
}

function itemTitle(item = {}, fallback = '') {
  if (typeof item.getDisplayTitle === 'function') return item.getDisplayTitle() || fallback;
  if (typeof item.getField === 'function') return item.getField('title') || fallback;
  return item.title || fallback;
}

/**
 * How many rows sit in each status, and the totals the dialog shows.
 *
 * @param {object} [model]
 * @returns {object} total, plus a count per status
 */
function progressCounts(model = {}) {
  const byStatus = {};
  const allStatuses = Object.values(model.statusByKey || {});
  for (const status of allStatuses) {
    byStatus[status] = (byStatus[status] || 0) + 1;
  }
  return {
    total: model.summary?.total || allStatuses.length,
    completed: allStatuses.filter((status) => FINAL_STATUSES.has(status)).length,
    byStatus
  };
}

function refreshSummary(model = {}) {
  const counts = progressCounts(model);
  model.summary = {
    ...(model.summary || {}),
    total: counts.total,
    completed: counts.completed,
    byStatus: counts.byStatus
  };
  model.updatedAt = Date.now();
  return model;
}

/**
 * The model a progress dialog renders: one row per item, every one pending.
 *
 * Capped at `maxVisibleRows`, because a library scan has more items than any window can draw and
 * the summary still counts them all.
 *
 * @param {object} [options] id, title, items, maxVisibleRows
 * @returns {object} the model
 */
function createProgressDialogModel({ id = `progress-${Date.now()}`, title = 'Paper Reconciler', items = [], maxVisibleRows = 500 } = {}) {
  const visibleItems = items.slice(0, Math.max(1, Number(maxVisibleRows) || 500));
  const statusByKey = {};
  const rows = visibleItems.map((item, index) => {
    const key = itemKey(item, `item-${index + 1}`);
    statusByKey[key] = 'pending';
    return {
      key,
      title: itemTitle(item, key),
      status: 'pending',
      message: ''
    };
  });

  for (let index = visibleItems.length; index < items.length; index += 1) {
    statusByKey[itemKey(items[index], `item-${index + 1}`)] = 'pending';
  }

  return refreshSummary({
    id,
    title,
    rows,
    statusByKey,
    summary: {
      total: items.length,
      hiddenRows: Math.max(0, items.length - visibleItems.length)
    },
    cancelled: false,
    closed: false
  });
}

/**
 * Record one item's new status on the model, in place.
 *
 * In place because the dialog holds a reference to this object across the realm boundary; a new
 * object would leave the window rendering the old one.
 *
 * @param {object} [model]
 * @param {object} [update] key or item, and status
 * @returns {object} the model
 */
function updateProgressDialogModel(model = {}, update = {}) {
  const key = update.key || itemKey(update.item || {}, update.fallbackKey || 'unknown');
  const status = update.status || 'pending';
  model.statusByKey = model.statusByKey || {};
  model.statusByKey[key] = status;
  const row = (model.rows || []).find((candidate) => candidate.key === key);
  if (row) {
    row.status = status;
    row.message = update.message || '';
  }
  return refreshSummary(model);
}

/**
 * Open the progress dialog, with Zotero's own progress window beside it where there is one.
 *
 * `io` carries the model and the cancel flag, and gets a `wrappedJSObject` self-reference so the
 * dialog can write the flag back across the realm boundary (the cross-realm trap).
 *
 * @param {object} [options] id, title, items, maxVisibleRows, rootURI, chromeURI, windowServices
 * @returns {object} the model and the cancel handle
 */
function openProgressDialog({ id, title, items = [], maxVisibleRows, rootURI = '', chromeURI = '', windowServices = null } = {}) {
  const model = createProgressDialogModel({ id, title, items, maxVisibleRows });
  const io = { model, cancelled: false, closed: false };
  io.wrappedJSObject = io;
  const nativeProgress = openNativeProgressWindow({ title, items, windowServices });
  const opened = dialogUtils().openAddonDialog?.({
    rootURI,
    chromeURI,
    fileName: 'progress-dialog.xhtml',
    name: 'paper-reconciler-progress-dialog',
    features: DIALOG_FEATURES,
    io,
    windowServices
  }) || { url: '', window: null, opener: null };
  if (nativeProgress && !opened.opener) opened.opener = 'nativeProgressWindow';
  return {
    io,
    opened,
    update(update) {
      updateProgressDialogModel(io.model, update);
      nativeProgress?.setMessage?.(update.message || update.status || '');
    },
    finish(message = '') {
      io.model.message = message;
      io.model.finished = true;
      io.model.updatedAt = Date.now();
      nativeProgress?.finish?.(message);
    },
    isCancelled() {
      return io.cancelled === true || io.model.cancelled === true;
    },
    close() {
      io.closed = true;
      io.model.closed = true;
      io.model.updatedAt = Date.now();
      nativeProgress?.close?.();
    }
  };
}

const api = {
  createProgressDialogModel,
  itemKey,
  openProgressDialog,
  progressCounts,
  updateProgressDialogModel
};

Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
