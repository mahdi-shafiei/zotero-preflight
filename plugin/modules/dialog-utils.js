((root) => {
function ensureTrailingSlash(value = '') {
  const text = `${value || ''}`;
  return text && !text.endsWith('/') ? `${text}/` : text;
}

/**
 * Where a dialog's XHTML lives, preferring a registered chrome URI over the packaged path.
 *
 * A chrome registration is what a Zotero 10 preference pane and dialog want; the rootURI path is
 * the fallback for a build without one. Returns "" for a blank file name so a caller opens
 * nothing rather than the extension's root.
 *
 * @param {object} [options] rootURI, chromeURI, fileName, contentPath
 * @returns {string} the URL, or "" when there is no file to open
 */
function resolveDialogURL({ rootURI = '', chromeURI = '', fileName = '', contentPath = 'chrome/content/' } = {}) {
  const cleanFileName = `${fileName || ''}`.replace(/^\/+/, '');
  if (!cleanFileName) return '';
  const chromeBase = ensureTrailingSlash(chromeURI);
  if (chromeBase) return `${chromeBase}${cleanFileName}`;
  return `${ensureTrailingSlash(rootURI)}${ensureTrailingSlash(contentPath)}${cleanFileName}`;
}

function getMainWindow(windowServices = {}) {
  if (windowServices.mainWindow?.openDialog) return windowServices.mainWindow;
  const zotero = windowServices.Zotero;
  if (typeof zotero?.getMainWindow === 'function') {
    const win = zotero.getMainWindow();
    if (win?.openDialog) return win;
  }
  const services = windowServices.Services || windowServices;
  if (typeof services?.wm?.getMostRecentWindow === 'function') {
    const win = services.wm.getMostRecentWindow('navigator:browser');
    if (win?.openDialog) return win;
  }
  return null;
}

function getWindowWatcher(windowServices = {}) {
  const services = windowServices.Services || windowServices;
  return services?.ww || null;
}

/**
 * Open one of the plugin's dialogs, through whichever window service the host offers.
 *
 * Three routes in order: the main window, then a window watcher. `io` is the object the dialog
 * reads its input from and writes its answer to, and on the watcher route it is given a
 * `wrappedJSObject` self-reference -- without it the dialog sees an Xray wrapper and the answer
 * never comes back (the cross-realm trap).
 *
 * @param {object} [options] rootURI, chromeURI, fileName, name, features, io, windowServices
 * @returns {{url: string, window: object|null, opener: string|null}} opener names the route taken
 */
function openAddonDialog({
  rootURI = '',
  chromeURI = '',
  fileName = '',
  name = '',
  features = 'chrome,centerscreen',
  io = null,
  windowServices = {}
} = {}) {
  const url = resolveDialogURL({ rootURI, chromeURI, fileName });
  if (!url) return { url, window: null, opener: null };

  const mainWindow = getMainWindow(windowServices);
  if (typeof mainWindow?.openDialog === 'function') {
    return {
      url,
      window: mainWindow.openDialog(url, name, features, io),
      opener: 'mainWindow'
    };
  }

  const windowWatcher = getWindowWatcher(windowServices);
  if (typeof windowWatcher?.openWindow === 'function') {
    if (io && typeof io === 'object' && !io.wrappedJSObject) io.wrappedJSObject = io;
    return {
      url,
      window: windowWatcher.openWindow(null, url, name, features, io),
      opener: 'windowWatcher'
    };
  }

  return { url, window: null, opener: null };
}

const api = {
  openAddonDialog,
  resolveDialogURL
};

root.PaperReconcilerDialogUtils = api;
Object.assign(root, api);
if (typeof module !== 'undefined' && module.exports) module.exports = api;
// `this` at a sub-script's top level is the object Zotero's loadSubScript was given --
// bootstrap passes the PaperReconciler object, and bootstrap reads these exports back off
// it. Do not resolve this as `globalThis`: measured on Zotero 10.0.1, a loaded sub-script's
// globalThis is the plugin's sandbox global, a DIFFERENT object, so the exports landed where
// nothing read them and every command failed on first use while startup still succeeded.
})(typeof module !== 'undefined' && module.exports ? module.exports : this);
