var PaperReconciler = {
  initialized: false,
  rootURI: '',
  scripts: [
    'core/common.js',
    'core/preprints.js',
    'core/openalex.js',
    'core/arxiv.js',
    'core/duplicates.js',
    'core/metadata.js',
    'modules/arxiv.js',
    'modules/duplicates.js',
    'modules/duplicates-runtime.js',
    'modules/openalex-update.js'
  ],
  menuIDs: [],

  async startup({ rootURI = '' } = {}) {
    if (this.initialized) return;
    this.initialized = true;
    this.rootURI = rootURI;

    for (const script of this.scripts) {
      Services.scriptloader.loadSubScript(`${this.rootURI}${script}`, this);
    }

    this.registerOpenAlexMenu();
    Zotero.debug('Paper Reconciler started');
  },

  shutdown() {
    this.unregisterMenus();
    this.initialized = false;
    Zotero.debug('Paper Reconciler stopped');
  },

  registerOpenAlexMenu() {
    if (!Zotero.MenuManager?.registerMenu || this.menuIDs.length) return;
    const menuID = Zotero.MenuManager.registerMenu({
      pluginID: 'paper-reconciler@example.com',
      menuID: 'paper-reconciler-update-openalex',
      target: 'main/library/item',
      menus: [
        {
          menuType: 'menuitem',
          label: 'Update Metadata from OpenAlex',
          onCommand: () => this.onUpdateSelectedItemsFromOpenAlex()
        }
      ]
    });
    if (menuID) this.menuIDs.push(menuID);
  },

  unregisterMenus() {
    if (!Zotero.MenuManager?.unregisterMenu) {
      this.menuIDs = [];
      return;
    }
    for (const menuID of this.menuIDs) {
      Zotero.MenuManager.unregisterMenu(menuID);
    }
    this.menuIDs = [];
  },

  confirmMergePreview(message) {
    return Services.prompt.confirm(null, 'Paper Reconciler', message);
  },

  runZoteroTransaction(fn) {
    if (Zotero.DB?.executeTransaction) return Zotero.DB.executeTransaction(fn);
    return fn();
  },

  resolveZoteroField(item, field) {
    try {
      const itemFields = Zotero.ItemFields;
      if (!itemFields?.getID) return field;
      const fieldID = itemFields.getID(field);
      const mapped = itemFields.getFieldIDFromTypeAndBase?.(item.itemTypeID, field)
        || itemFields.getFieldIDFromTypeAndBase?.(item.itemTypeID, fieldID);
      return mapped || fieldID || field;
    } catch (error) {
      Zotero.debug(`Paper Reconciler field mapping failed for ${field}: ${error}`);
      return field;
    }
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

    if (!accepted || !plans.length) return;

    const selectedByRef = new Map(items.map((item) => [this.PaperReconcilerCore.itemRefKey(this.PaperReconcilerCore.itemRef(item)), item]));
    await this.applyMergePlans(plans, {
      getItemByRef: (ref) => selectedByRef.get(this.PaperReconcilerCore.itemRefKey(ref)),
      getItemByID: (id) => Zotero.Items.get(id),
      runTx: (fn) => this.runZoteroTransaction(fn)
    });
  },

  async onUpdateSelectedItemsFromOpenAlex() {
    const pane = Zotero.getActiveZoteroPane();
    if (!pane) return;

    const items = pane.getSelectedItems();
    if (!items?.length) {
      Zotero.alert(null, 'Paper Reconciler', 'Select at least one item first.');
      return;
    }

    const summary = await this.updateItemsFromOpenAlex(items, {
      overwrite: true,
      fetchOpenAlexMetadataForItem: (metadata) => this.PaperReconcilerCore.fetchOpenAlexMetadataForItem(metadata),
      resolveField: (item, field) => this.resolveZoteroField(item, field),
      runTx: (fn) => this.runZoteroTransaction(fn)
    });

    Zotero.debug(`Paper Reconciler OpenAlex metadata update: ${JSON.stringify(summary)}`);
    Zotero.alert(
      null,
      'Paper Reconciler',
      `OpenAlex metadata update complete.\nUpdated: ${summary.updated}\nSkipped: ${summary.skipped}\nFailed: ${summary.failed}`
    );
  }
};

function install() { }
function uninstall() { }
function startup(data, reason) { PaperReconciler.startup(data, reason); }
function shutdown(data, reason) { PaperReconciler.shutdown(data, reason); }
