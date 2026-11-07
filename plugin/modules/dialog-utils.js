((root) => {
function ensureTrailingSlash(value = '') {
  const text = `${value || ''}`;
  return text && !text.endsWith('/') ? `${text}/` : text;
}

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
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
