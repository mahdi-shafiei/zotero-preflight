var PaperReconciler = {
  initialized: false,

  async startup() {
    if (this.initialized) return;
    this.initialized = true;

    Services.scriptloader.loadSubScript('chrome://paper-reconciler/content/modules/arxiv.js', this);
    Services.scriptloader.loadSubScript('chrome://paper-reconciler/content/modules/duplicates.js', this);

    Zotero.debug('Paper Reconciler started');
  },

  shutdown() {
    this.initialized = false;
    Zotero.debug('Paper Reconciler stopped');
  },

  confirmMergePreview(message) {
    return Services.prompt.confirm(null, 'Paper Reconciler', message);
  },

  async onReconcileSelectedItems() {
    const pane = Zotero.getActiveZoteroPane();
    if (!pane) return;

    const items = pane.getSelectedItems();
    if (!items?.length) {
      Zotero.alert(null, 'Paper Reconciler', 'Select at least one item first.');
      return;
    }

    const hydrated = await Promise.all(items.map((item) => this.enrichArxivMetadata(item)));
    const groups = this.findDuplicateGroups(hydrated);
    const plans = this.buildMergePlans(groups);
    const preview = this.previewMergePlans(plans);
    const accepted = this.confirmMergePreview(preview);

    Zotero.debug(`Paper Reconciler found ${groups.length} potential duplicate groups`);
    Zotero.debug(`Paper Reconciler merge preview accepted: ${accepted}`);
  }
};

function install() { }
function uninstall() { }
function startup() { PaperReconciler.startup(); }
function shutdown() { PaperReconciler.shutdown(); }
