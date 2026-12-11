// Zotero 10 allows several collections, searches and libraries to be selected at once. A scan
// previews one scope, so a wider selection is refused rather than silently narrowed or widened:
// a preview that does not say what it covered is the one thing this plugin must not produce.
const MULTI_COLLECTION_SCAN_MESSAGE =
  'Several collections are selected. Paper Reconciler scans one collection at a time, so select a single collection first.';
const MULTI_LIBRARY_SCAN_MESSAGE =
  'Several libraries are selected. Paper Reconciler scans one library at a time, so select a single library first.';
// How many actions the text-prompt fallback lists. It is also the most that prompt can apply.
const PROMPT_PREVIEW_LIMIT = 50;

// A scan's phases as its progress window shows them, in the order createHealthScan runs them
// (core/health.js). The duplicate check counts buckets and pairs rather than records, so it has
// no honest count and is one indeterminate bar for all four of its sub-phases.
const SCAN_PHASES = Object.freeze([
  { id: 'load', label: 'Loading records', counted: true },
  { id: 'metadata', label: 'Checking metadata', counted: true },
  { id: 'duplicates', label: 'Checking for duplicates', counted: false },
  { id: 'attachments', label: 'Checking attachments', counted: true },
  { id: 'tags', label: 'Checking tags', counted: true },
  { id: 'citation-keys', label: 'Checking citation keys', counted: true },
  { id: 'organization', label: 'Checking collections', counted: true }
]);
// The phase names the scan yields with (maybeYield and runStepsYielding, core/health.js), by group.
const SCAN_PHASE_GROUP = Object.freeze({
  load: 'load',
  metadata: 'metadata',
  'duplicate-buckets': 'duplicates',
  'duplicate-scoring': 'duplicates',
  'duplicate-classes': 'duplicates',
  // The merge offers checked against their registrars, part of the duplicate check's one bar.
  'duplicate-registry': 'duplicates',
  duplicates: 'duplicates',
  attachments: 'attachments',
  tags: 'tags',
  'citation-keys': 'citation-keys',
  organization: 'organization'
});

// Thrown from a scan's yield when its progress window asked to stop; caught where the scan began.
class ScanStopped extends Error {
  constructor() {
    super('the scan was stopped');
    this.name = 'ScanStopped';
  }
}

// The outcomes of an OpenAlex lookup, as openalex-update.js reports them, each with a bar.
const OPENALEX_OUTCOMES = Object.freeze([
  { id: 'updates', label: 'Updates found' },
  { id: 'unchanged', label: 'Unchanged' },
  { id: 'unsupported', label: 'Not supported' },
  { id: 'failed', label: 'Failed' }
]);

// "N of M checked": the lookups that ended in an outcome, not those cancelled before they ran.
function describeOpenAlexLookups(view) {
  const count = (n) => Number(n || 0).toLocaleString('en-US');
  const by = Object.fromEntries(view.groups.map((group) => [group.id, group.done]));
  const checked = OPENALEX_OUTCOMES.reduce((sum, { id }) => sum + (by[id] || 0), 0);
  return `${count(checked)} of ${count(view.total)} checked · ${count(by.updates)} with updates · ${count(by.unchanged)} unchanged · ${count(by.failed)} failed`;
}

// The outcomes of a DOI registration check, as modules/doi-registration.js reports them.
const DOI_REGISTRATION_OUTCOMES = Object.freeze([
  { id: 'unregistered', label: 'Registered nowhere' },
  { id: 'registered', label: 'Registered' },
  { id: 'failed', label: 'Could not check' },
  { id: 'skipped', label: 'No DOI' }
]);

function describeDoiRegistrationChecks(view) {
  const count = (n) => Number(n || 0).toLocaleString('en-US');
  const by = Object.fromEntries(view.groups.map((group) => [group.id, group.done]));
  const checked = DOI_REGISTRATION_OUTCOMES.reduce((sum, { id }) => sum + (by[id] || 0), 0);
  return `${count(checked)} of ${count(view.total)} checked · ${count(by.unregistered)} registered nowhere · ${count(by.failed)} could not be checked`;
}

function openAlexItemTitle(item) {
  if (typeof item?.getDisplayTitle === 'function' && item.getDisplayTitle()) return item.getDisplayTitle();
  if (typeof item?.getField === 'function' && item.getField('title')) return item.getField('title');
  return item?.key || 'Untitled record';
}

function scanTitle(scope = {}) {
  if (scope.kind === 'library') return 'Scanning the library';
  if (scope.kind === 'collection') return 'Scanning the collection';
  return 'Scanning the selected items';
}

function emptyScanMessage(scope = {}) {
  const count = Number(scope.itemCount) || 0;
  const scanned = count === 1 ? 'the 1 scanned item' : `the ${count.toLocaleString('en-US')} scanned items`;
  return `No repair actions found for ${scanned}.`;
}

var PaperReconciler = {
  initialized: false,
  rootURI: '',
  // The add-on id Zotero passes into startup(), which is plugin/manifest.json's
  // applications.zotero.id. Everything this plugin registers with the host is keyed by it,
  // and Zotero matches an installed plugin to its update manifest by the same value --
  // AddonUpdateChecker.sys.mjs looks up update.json's `addons` object by the INSTALLED id --
  // so it is taken from the host rather than written here beside the manifest's copy.
  addonID: '',
  scripts: [
    'core/common.js',
    'core/preprints.js',
    'core/openalex.js',
    'core/arxiv.js',
    // After core/openalex.js, which it reads at load time; before the modules that read it.
    'core/registry.js',
    // Before core/duplicates.js, which reads it at load time.
    'core/cited-fields.js',
    'core/duplicates.js',
    // After core/preprints.js, core/openalex.js and core/arxiv.js, which it reads at load time, and
    // before core/duplicate-classes.js and core/health.js, which read it.
    'core/link-identity.js',
    // After core/duplicates.js, core/preprints.js and core/link-identity.js, which it reads at load time.
    'core/duplicate-classes.js',
    'core/metadata.js',
    'core/item-types.js',
    'core/health.js',
    'core/declined.js',
    // After core/duplicates.js, which it reads at load time.
    'core/file-renames.js',
    'core/patents.js',
    'modules/arxiv.js',
    'modules/registry-lookup.js',
    'modules/duplicates.js',
    'modules/duplicates-runtime.js',
    // Before health-runtime.js, which reads createNoticeBatcher off this object at load time.
    'modules/notice-batcher.js',
    'modules/notice-delivery.js',
    'modules/health-runtime.js',
    // After health-runtime.js and duplicates-runtime.js, whose previewRecordChanges it reads at load time.
    'modules/file-rename-runtime.js',
    'modules/dialog-utils.js',
    'modules/openalex-update.js',
    // After core/health.js, whose plan builders it reads at load time.
    'modules/doi-registration.js',
    'modules/run-progress.js',
    'modules/repair-plan-dialog.js',
    'modules/declined-store.js',
    // Before both drivers, which read its helpers at load time.
    'modules/disposable-run.js',
    'modules/e2e-driver.js',
    // After e2e-driver.js, whose preview opener it uses.
    'modules/bench-driver.js'
  ],
  menuIDs: [],
  preferencePaneIDs: [],
  localizationFile: 'paper-reconciler.ftl',
  // One table, so a new entry cannot be added without the error guard. Zotero 10 invokes menu
  // hooks with no try/catch (pluginAPI/menuManager.js), so anything escaping one is Zotero's
  // problem, not ours to leak.
  menuCommands: [
    { l10nID: 'paper-reconciler-menu-update-openalex', label: 'Update Metadata from OpenAlex', handler: 'onUpdateSelectedItemsFromOpenAlex' },
    { l10nID: 'paper-reconciler-menu-check-doi-registration', label: 'Check DOI Registration', handler: 'onCheckDoiRegistration' },
    { l10nID: 'paper-reconciler-menu-reconcile-duplicates', label: 'Reconcile Duplicates', handler: 'onReconcileSelectedItems' },
    { l10nID: 'paper-reconciler-menu-scan-selection', label: 'Scan Selected Items', handler: 'onScanSelectedItems' },
    { l10nID: 'paper-reconciler-menu-scan-collection', label: 'Scan Current Collection', handler: 'onScanCurrentCollection' },
    { l10nID: 'paper-reconciler-menu-scan-library', label: 'Scan Current Library', handler: 'onScanCurrentLibrary' }
  ],
  chromeNamespace: 'paper-reconciler',
  chromeURI: '',
  chromeHandle: null,

  async startup({ id = '', rootURI = '' } = {}) {
    if (this.initialized) return;
    this.initialized = true;
    this.addonID = id;
    this.rootURI = rootURI;
    this.registerChromeResources();

    for (const script of this.scripts) {
      Services.scriptloader.loadSubScript(`${this.rootURI}${script}`, this);
    }

    this.verifyModuleWiring();
    // The same Fluent file is needed by two different consumers: each main
    // window's DOM, and the Zotero.ftl bundle that formats undo labels.
    this.registerLocalizationForOpenMainWindows();
    this.registerUndoLocalization();
    this.registerMenus();
    await this.registerPreferences();
    Zotero.debug('Paper Reconciler started');
    this.startDisposableE2EIfRequested();
    this.startDisposableBenchIfRequested();
  },

  // Names this file reads off `this` or off the shared namespace, which only a loaded module can
  // supply. Derived from bootstrap's own call sites rather than from memory.
  requiredModuleMethods: [
    'annotateFileRenames',
    'applyMergePlans',
    'applyRepairPlan',
    'buildMergePlans',
    'collectDuplicateEnrichment',
    'createNoticeDelivery',
    'createDoiRegistrationPlan',
    'createOpenAlexUpdateRepairPlan',
    'enrichArxivMetadata',
    'findDuplicateGroups',
    'openRunProgressWindow',
    'createRepairPlanDialogModel',
    'forgetDeclinedKeys',
    'readDeclinedKeys',
    'recordDeclinedKeys',
    'openRepairPlanDialog',
    'mergePreviewLabels',
    'previewMergePlans',
    'writeSurvivorFields',
    'renameListedFile',
    'runBoundedTasks',
    'startDisposableBench',
    'startDisposableE2E'
  ],
  // Derived, not curated. The criterion is the one this list always claimed: every name a module
  // destructures off the shared namespace at LOAD time, because an absent one breaks that module
  // on first use while startup still succeeds -- the failure shape this whole check exists to
  // catch. Maintained by hand it drifted from its own criterion: 21 of the 29 qualifying names
  // were missing, and a later change added four more without checking the population. The list is
  // now enforced by tests/wiring-contract.derived.test.js, which parses the destructures out of
  // the sources and fails if one is not here, so it cannot drift again.
  //
  // createHealthScan is the one entry not destructured anywhere -- bootstrap calls it through the
  // namespace, and it is kept because that call is the plugin's main entry point.
  requiredCoreMembers: [
    'ATTACHMENT_METADATA_FIELDS',
    'CONTINUA_MIN_TITLE_LENGTH',
    'MAX_DUPLICATE_SET_SIZE',
    'MIN_DISCRIMINATING_TITLE_WORDS',
    'MERGE_UPDATE_FIELDS',
    'METADATA_UPDATE_FIELDS',
    'PDF_TEXT_FINGERPRINT_MIN_LENGTH',
    'attachmentFingerprint',
    'attachmentRef',
    'attachmentTextSignals',
    'buildMergePlan',
    'buildMetadataUpdatePlan',
    'comparableFromItem',
    'createHealthScan',
    'findDuplicateCandidateGroups',
    'classifyDuplicateGroup',
    'duplicateClassWording',
    'createRepairPlan',
    'declinedKeysFor',
    'describeMergeOffer',
    'describeMergeCarry',
    'mergeNoteHtml',
    'citedFieldsBeyondMerge',
    'citedFieldsOf',
    'keepsEverySurname',
    'surnamesAgree',
    'yearsAgree',
    'registryDoiOf',
    'mergeOfferRisk',
    'fileRenameTargets',
    'mergedAwayRefs',
    'movesAttachments',
    'fileRenameCandidate',
    'fileRenameDecision',
    'withFileRenames',
    'fileRenameRecheck',
    'describeFileRename',
    'describeFileRenameSkip',
    'FILE_RENAME_SKIP',
    'isMergeOffer',
    'MERGE_OFFER_LABEL',
    'MERGES_LABEL',
    'crossTypeMergeRisk',
    'mergeOfferKindOf',
    'arxivExtraLine',
    'arxivIdOfDoi',
    'SAFE_PART_FIRST_REASON',
    'JOINED_GROUP_NOTE',
    'SAFE_PART_OFFERED_NOTE',
    'registryVerdict',
    'mergeCorrectionChanges',
    'verifyAgainstRegistry',
    'registryCorrections',
    'replacesExistingValue',
    'acceptsIncomingCreators',
    'identityEvidence',
    'sleep',
    'describeVerification',
    'registryForOffers',
    'registryDoiOf',
    'crossrefWorkToRecord',
    'dataciteToRecord',
    'decodeDoiEscapes',
    'duplicatePdfChange',
    'filterDeclinedFromPlan',
    'enrichMetadataFromResolvers',
    'extractArxivId',
    'extractDoi',
    'extractPreprintContext',
    'extractYear',
    'extraWithoutLines',
    'ServiceUnavailableError',
    'sleep',
    'fetchJsonWithRetry',
    'fetchOpenAlexMetadata',
    'fetchOpenAlexMetadataForItem',
    'fetchUsptoPatentMetadata',
    'fetchPreprintMetadata',
    'fetchTextWithRetry',
    'getAttachmentField',
    'getField',
    'groupDuplicates',
    'connectedComponents',
    'hasContinuaScript',
    'hashText',
    'isBlank',
    'discardedFieldValues',
    'isDiscriminatingAbstract',
    'isDiscriminatingTitle',
    'isDuplicateMergeCandidate',
    'isPdf',
    'isTypeChangeSchema',
    'EVIDENCE_TIERS',
    'isPreprintDoi',
    'isPreprintLink',
    'isServerNameVenue',
    'isTestPrefixDoi',
    'isRecordMap',
    'isReportOnlyAction',
    'reportOnlyAction',
    'recordName',
    'ruleNameOf',
    'itemIdentity',
    'itemLabel',
    'itemRef',
    'itemRefKey',
    'linkConflicts',
    'maybeYield',
    'mergeAttachmentMetadata',
    'mergeGroupEntry',
    'mergeNonBlank',
    'normalizeComparableTitle',
    'normalizeComparisonText',
    'normalizePreprintDoi',
    'doiIdentityKey',
    'normalizeDoi',
    'pdfTextFingerprint',
    'pushReport',
    'preprintSourceFromDoi',
    'partitionDeclinedFromPlan',
    'publishedDoiFromRegistries',
    'planRecordsFromItems',
    'rawHashFingerprint',
    'safeResolve',
    'sameValue',
    'sanitizeFieldText',
    'saveInsideTransaction',
    'setAttachmentField',
    'recordVerdict',
    'typeChangeFieldPlan',
    'validateRepairPlan',
    'withRequestHeaders',
    'wordCharacterCount'
  ],
  requiredUndoActions: ['UNDO_ACTION_MERGE_DUPLICATES'],

  // Every defect here that survived into review was a contract asserted on only one side: module
  // exports landing on an object nothing read, a collaborator omitted from a runtime so an
  // optional call became a silent no-op, a namespace capture frozen before a later module loaded.
  // Each left startup succeeding and every command failing on first use. A test can only check
  // the wiring it was told to expect; this runs in the product, so it catches wiring nobody
  // expected to be wrong.
  //
  // It reports and returns. Whether to run degraded or refuse to work is a decision about
  // someone's library, so it is not made here.
  verifyModuleWiring() {
    const missing = [];

    for (const name of this.requiredModuleMethods) {
      if (typeof this[name] !== 'function') missing.push(name);
    }

    missing.push(...missingCoreMembers(this.PaperReconcilerCore, this.requiredCoreMembers));

    for (const name of this.requiredUndoActions) {
      const value = this[name];
      if (typeof value !== 'string' || !value.length) missing.push(name);
    }

    const report = { ok: missing.length === 0, missing };
    if (!report.ok) {
      Zotero.debug(`Paper Reconciler wiring check failed. Missing: ${missing.join(', ')}`);
      Zotero.debug('Paper Reconciler wiring: commands needing those will fail on use. A module most likely exported to the wrong object.');
    }
    return report;
  },

  shutdown() {
    this.unregisterUndoLocalization();
    this.unregisterLocalizationForOpenMainWindows();
    this.unregisterMenus();
    this.unregisterPreferences();
    this.unregisterChromeResources();
    this.initialized = false;
    Zotero.debug('Paper Reconciler stopped');
  },

  // Undo labels are formatted through Zotero.ftl rather than a window's own
  // l10n, so the plugin's Fluent file has to be registered on that bundle too --
  // the window registration alone would leave the Edit menu's label unresolved.
  registerUndoLocalization() {
    if (!Zotero.ftl?.addResourceIds) return false;
    Zotero.ftl.addResourceIds([this.localizationFile]);
    return true;
  },

  unregisterUndoLocalization() {
    if (!Zotero.ftl?.removeResourceIds) return false;
    Zotero.ftl.removeResourceIds([this.localizationFile]);
    return true;
  },

  // Zotero.UndoHistory.stageAction() requires an open transaction and throws
  // outside one. A missing undo label must never cost the user their repair, so
  // the transaction is checked here rather than letting the write roll back.
  stageUndoAction(action, actionArgs) {
    if (!this.canStageUndo('stageAction')) return false;
    Zotero.UndoHistory.stageAction(action, actionArgs);
    return true;
  },

  // Whether Zotero.UndoHistory offers `method` and a transaction is open for it to stage into.
  canStageUndo(method) {
    return typeof Zotero.UndoHistory?.[method] === 'function' && Boolean(Zotero.DB?.inTransaction?.());
  },

  /**
   * Stage an item or collection this transaction created as a change Zotero's Undo can reverse.
   *
   * Undo records only changes to objects that existed before (undoHistory.js:26-43, 10.0.10), so
   * an object created inside a repair survived its Undo. Zotero's own Items.trash records a
   * trashing by staging one change of `deleted` (items.js:1069-1086), as Collection.trash does for
   * a subcollection (collection.js:625-636); this stages the creation the same way, as `deleted`
   * from true to false, so Undo puts the object in the Trash and Redo takes it out. The record
   * names the object by Zotero's own objectType (dataObject.js:75), which Undo resolves to the
   * class holding it (undoHistory.js:421-424). Like stageUndoAction it stages nothing outside a
   * transaction, where Zotero would throw.
   *
   * @param {object} object a saved Zotero item or collection, created in the open transaction
   * @returns {boolean} whether the change was staged
   */
  stageUndoOfCreation(object) {
    if (!this.canStageUndo('stageChange')) return false;
    Zotero.UndoHistory.stageChange(creationUndoRecord(object));
    return true;
  },

  registerChromeResources() {
    if (this.chromeHandle) return true;
    try {
      const aomStartup = addonManagerStartup();
      if (!aomStartup?.registerChrome || !Services.io?.newURI) return false;
      const manifestURI = Services.io.newURI(`${this.rootURI}manifest.json`);
      this.chromeHandle = aomStartup.registerChrome(manifestURI, [
        ['content', this.chromeNamespace, `${this.rootURI}chrome/content/`]
      ]);
      this.chromeURI = `chrome://${this.chromeNamespace}/content/`;
      return true;
    } catch (error) {
      Zotero.debug(`Paper Reconciler chrome registration failed: ${error}`);
      return false;
    }
  },

  unregisterChromeResources() {
    if (!this.chromeHandle) return;
    try {
      this.chromeHandle.destruct();
    } catch (error) {
      Zotero.debug(`Paper Reconciler chrome unregistration failed: ${error}`);
    }
    this.chromeHandle = null;
    this.chromeURI = '';
  },

  registerMenus() {
    if (!Zotero.MenuManager?.registerMenu || this.menuIDs.length) return;
    const menuID = Zotero.MenuManager.registerMenu({
      pluginID: this.addonID,
      menuID: 'paper-reconciler-update-openalex',
      target: 'main/library/item',
      menus: [
        {
          menuType: 'submenu',
          l10nID: 'paper-reconciler-menu-root',
          menus: this.menuCommands.map(({ l10nID, label, handler }) => ({
            menuType: 'menuitem',
            l10nID,
            onCommand: () => this.runMenuCommand(label, () => this[handler]())
          }))
        }
      ]
    });
    if (menuID) this.menuIDs.push(menuID);
  },

  // Nothing a menu command does may escape: Zotero 10 calls onShowing and the menu hooks
  // without a try/catch, so an uncaught error surfaces inside menu construction rather than
  // as a failed command.
  async runMenuCommand(label, run) {
    try {
      return await run();
    } catch (error) {
      Zotero.debug(`Paper Reconciler "${label}" failed: ${error}`);
      try {
        Zotero.alert(null, 'Paper Reconciler', `${label} failed.\n\n${error?.message || error}`);
      } catch (_alertError) {
        // Reporting the failure must not fail into Zotero's menu machinery either.
      }
      return null;
    }
  },

  registerOpenAlexMenu() {
    this.registerMenus();
  },

  registerLocalizationForOpenMainWindows() {
    if (!Zotero.getMainWindows) return;
    for (const window of Zotero.getMainWindows()) {
      this.onMainWindowLoad({ window });
    }
  },

  unregisterLocalizationForOpenMainWindows() {
    if (!Zotero.getMainWindows) return;
    for (const window of Zotero.getMainWindows()) {
      this.onMainWindowUnload({ window });
    }
  },

  onMainWindowLoad({ window } = {}) {
    if (!window?.MozXULElement?.insertFTLIfNeeded) return false;
    window.MozXULElement.insertFTLIfNeeded(this.localizationFile);
    return true;
  },

  // Remove every matching link, not just the first. A stale localization link breaks
  // translateFragment and with it the item context menu, and insertFTLIfNeeded appends to the
  // document, so one left behind by a disable/re-enable cycle stays broken until restart.
  onMainWindowUnload({ window } = {}) {
    const selector = `[href="${this.localizationFile}"]`;
    const document = window?.document;
    const links = typeof document?.querySelectorAll === 'function'
      ? [...document.querySelectorAll(selector)]
      : [document?.querySelector?.(selector)];
    for (const link of links) {
      if (typeof link?.remove === 'function') link.remove();
    }
  },

  async registerPreferences() {
    if (!Zotero.PreferencePanes?.register || this.preferencePaneIDs.length) return;
    const paneID = await Zotero.PreferencePanes.register({
      pluginID: this.addonID,
      src: 'preferences.xhtml',
      label: 'Paper Reconciler',
      image: 'icons/paper-reconciler.svg',
      // The pane's own behaviour and styling. Zotero loads `scripts` into a sandbox BEFORE the
      // markup exists, and injects `stylesheets` as processing instructions on the Settings
      // document -- which is why preferences.js does nothing until its onload, and why every
      // rule in preferences.css is scoped to the pane's own root.
      scripts: ['preferences.js'],
      stylesheets: ['preferences.css'],
      // Renders a help button under the pane. It answers only for people who can reach the
      // repository, the same limitation the README's download link already carries.
      helpURL: 'https://github.com/mahdi-shafiei/paper-reconciler#readme'
    });
    if (paneID) this.preferencePaneIDs.push(paneID);
  },

  unregisterPreferences() {
    if (!Zotero.PreferencePanes?.unregister) {
      this.preferencePaneIDs = [];
      return;
    }
    for (const paneID of this.preferencePaneIDs) Zotero.PreferencePanes.unregister(paneID);
    this.preferencePaneIDs = [];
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

  // The preview whenever the dialog cannot open, so it carries what the dialog carries. It named
  // the action and the items' database keys and stopped there -- not the field, not the value, not
  // which record a merge would move to the trash. Built from the same model, so the two cannot
  // drift apart.
  //
  // The prompt lists at most PROMPT_PREVIEW_LIMIT actions, grouped by category, and numbers them in
  // that order. Whatever the user answers is resolved against this same list, so "2" is the action
  // printed as 2 and "all" is every action printed -- never one the prompt did not show.
  promptPreviewActions(plan) {
    const model = this.createRepairPlanDialogModel(plan, { maxActions: PROMPT_PREVIEW_LIMIT });
    return (model.groups || []).flatMap((group) => group.actions || []);
  },

  previewRepairPlan(plan) {
    if (!plan?.actions?.length) return 'No repair actions found.';
    const views = this.promptPreviewActions(plan);
    const lines = [...views.map(promptPreviewLine), ...promptPreviewNotes(plan, views)];
    return `${promptPreviewHeader(plan)}\n\n${lines.join('\n\n')}`;
  },

  // The fallback when the dialog cannot open. A blank answer applies nothing: it used to apply every
  // action in the plan, which made the default answer the widest write the plugin can make.
  confirmRepairPlanPreview(plan) {
    if (!plan?.actions?.length) return [];
    const shown = this.promptPreviewActions(plan).map((view) => view.id);
    if (typeof Services.prompt.prompt === 'function') {
      const input = { value: '' };
      const accepted = Services.prompt.prompt(
        null,
        'Paper Reconciler',
        `${this.previewRepairPlan(plan)}\n\nEnter the numbers of the actions to apply, separated by commas, or "all" for every action listed above. Leave blank to apply nothing.`,
        input,
        null,
        {}
      );
      if (!accepted) return [];
      return actionsNamedInAnswer(input.value, shown);
    }
    const accepted = Services.prompt.confirm(
      null,
      'Paper Reconciler',
      `${this.previewRepairPlan(plan)}\n\nApply every action listed above?`
    );
    return accepted ? shown : [];
  },

  // Returns { selected, dismissed }. Dismissals only ever come from the dialog's own button --
  // the prompt fallback has no way to express one, and unticking a row is not a decline.
  async selectRepairActions(plan, dismissed = null) {
    // A plan with no live actions is still worth opening when there is something to restore:
    // otherwise a user who dismissed everything has no way back to it.
    const hasRestorable = Boolean(dismissed?.actions?.length);
    if (!plan?.actions?.length && !hasRestorable) return { selected: [], dismissed: [], restored: [] };
    const answer = await repairDialogAnswer(this, plan, dismissed);
    if (answer) return answer;
    return { selected: this.confirmRepairPlanPreview(plan), dismissed: [], restored: [] };
  },

  // Read once per command, before the preview is built, so a finding the user has declined is
  // never shown again. Any failure reading the store yields an empty set, so a scan that cannot
  // read it shows everything rather than hiding anything; see modules/declined-store.js.
  async withoutDeclinedFindings(plan) {
    return (await this.partitionDeclined(plan)).plan;
  },

  // The same single read, returning both halves: the findings still on offer, and the ones this
  // user declined earlier so the preview can offer them back. One read rather than two, because
  // reading twice could disagree with itself if the file changed in between.
  /**
   * The findings still on offer and the declined ones, with the offered changes' file renames
   * listed on them (modules/file-rename-runtime.js), so the preview shows every rename the apply
   * may make.
   *
   * @param {object} plan a scanned repair plan
   * @param {Function} getItemByRef the live Zotero item for a plan's item ref
   * @returns {Promise<{plan: object, dismissed: object}>}
   */
  async partitionForPreview(plan, getItemByRef) {
    const { plan: offered, dismissed } = await this.partitionDeclined(plan);
    return { plan: await this.annotateFileRenames(offered, this.fileRenameHost(getItemByRef)), dismissed };
  },

  /**
   * What file-rename-runtime.js needs from Zotero: its rename preference and template, the plan's
   * item lookup, the apply's own field writers for previewing a change, the file system, and
   * Zotero's renameFileFromParent.
   *
   * @param {Function} getItemByRef the live Zotero item for a plan's item ref
   * @returns {object}
   */
  fileRenameHost(getItemByRef) {
    return {
      Zotero,
      getItemByRef,
      renamesOnMetadataChange: Zotero.Prefs.get('autoRenameFiles.onMetadataChange') === true,
      previewRuntime: {
        resolveField: (item, field) => this.resolveZoteroField(item, field),
        resolveItemTypeID: (typeName) => this.resolveZoteroItemTypeID(typeName),
        writeSurvivorFields: (survivor, plan) => this.writeSurvivorFields(survivor, plan)
      },
      pathExists: (path) => IOUtils.exists(path),
      siblingPath: (path, name) => PathUtils.join(PathUtils.parent(path), name),
      renameFileFromParent: (attachment) => zoteroRenameFiles().renameFileFromParent(attachment),
      yieldOptions: this.readApplyYieldOptions()
    };
  },

  // The apply's half: each rename the preview listed, made after its change commits.
  fileRenameApplyRuntime(getItemByRef) {
    return { renameListedFile: (rename) => this.renameListedFile(rename, this.fileRenameHost(getItemByRef)) };
  },

  async partitionDeclined(plan) {
    const nothing = { ...plan, issues: [], actions: [], summary: { issueCount: 0, actionCount: 0 } };
    try {
      const declined = await this.readDeclinedKeys(this);
      return this.PaperReconcilerCore.partitionDeclinedFromPlan(plan, declined);
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not read the declined store: ${error?.message || error}`);
      // Failing toward "nothing is declined": the plan is shown whole and nothing is offered for
      // restoring, which re-proposes at worst. The other direction hides repairs silently.
      return { plan, dismissed: nothing };
    }
  },

  // Forget the declines the user restored, so the next scan offers those findings again. Called
  // alongside rememberDismissed and failing the same way: logged, never thrown, because the
  // repairs the user chose have already been applied by this point.
  async restoreDismissed(dismissedPlan, restoredActionIDs) {
    if (!restoredActionIDs?.length) return 0;
    try {
      const keys = this.PaperReconcilerCore.declinedKeysFor(dismissedPlan, restoredActionIDs);
      const forgotten = await this.forgetDeclinedKeys(this, keys);
      Zotero.debug(`Paper Reconciler restored ${forgotten} dismissed finding${forgotten === 1 ? '' : 's'}`);
      return forgotten;
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not restore dismissals: ${error?.message || error}`);
      return 0;
    }
  },

  // Called after the repairs the user chose have already been applied, so a failure here is
  // logged and not thrown: losing a dismissal is a smaller harm than failing a command that
  // succeeded.
  async rememberDismissed(plan, dismissedActionIDs) {
    if (!dismissedActionIDs?.length) return 0;
    try {
      const keys = this.PaperReconcilerCore.declinedKeysFor(plan, dismissedActionIDs);
      const added = await this.recordDeclinedKeys(this, keys);
      Zotero.debug(`Paper Reconciler remembered ${added} dismissed finding${added === 1 ? '' : 's'}`);
      return added;
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not record dismissals: ${error?.message || error}`);
      return 0;
    }
  },

  // What both disposable drivers are handed. `Services` is passed in, as the dialog modules are, so
  // a driver does not depend on how a sub-script reaches it. Reading it off globalThis does in fact
  // work -- measured on Zotero 10.0.1, the sandbox global holds Services -- so this is consistency,
  // not a fix. What once stopped the e2e driver was that the modules were never on `this` at all;
  // see the module tails, which resolve to the loadSubScript target rather than to globalThis.
  driverOptions() {
    return {
      services: typeof Services !== 'undefined' ? Services : null,
      setTimeout: typeof setTimeout === 'function' ? setTimeout : null
    };
  },

  startDisposableE2EIfRequested() {
    if (typeof this.startDisposableE2E !== 'function') return false;
    return this.startDisposableE2E(this, this.driverOptions());
  },

  startDisposableBenchIfRequested() {
    if (typeof this.startDisposableBench !== 'function') return false;
    return this.startDisposableBench(this, this.driverOptions());
  },

  // The second argument is `global`, and it is not optional for a plugin. Zotero's Prefs.get does
  // `pref = global ? pref : ZOTERO_CONFIG.PREF_BRANCH + pref` with PREF_BRANCH 'extensions.zotero.'
  // (xpcom/prefs.js:250, resource/config.mjs:17), so passing a full key without it resolved every
  // read to 'extensions.zotero.extensions.paperReconciler.<key>' -- which nothing writes. The
  // defaults in plugin/prefs.js live at the full key, because Zotero.Plugins.setDefaultPrefs loads
  // it against Services.prefs.getDefaultBranch("") (plugins.js:508), and every input in
  // preferences.xhtml binds the full key too. Measured in Zotero 10 before the fix: with the pane's
  // key set to 42 and the prefixed one to 77, the plugin read 77.
  getPref(key, fallback) {
    try {
      const value = Zotero.Prefs?.get?.(`extensions.paperReconciler.${key}`, true);
      return value === undefined || value === null || value === '' ? fallback : value;
    } catch (_error) {
      return fallback;
    }
  },

  getNumericPref(key, fallback) {
    const value = Number(this.getPref(key, fallback));
    return Number.isFinite(value) ? value : fallback;
  },

  getBooleanPref(key, fallback) {
    const value = this.getPref(key, fallback);
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return fallback;
  },

  // How long any one registry request may take before it counts as unanswered. The single reader,
  // because the value has to reach three separate commands: the duplicate command's arXiv and
  // Crossref lookups, the OpenAlex updater, and the USPTO patent fetch.
  //
  // It was declared in prefs.js, given a number input in Settings with min="1000", read here into
  // readHealthOptions() -- and consumed by nothing. Every call used fetchBodyWithRetry's own
  // parameter default of 10000 instead, so raising it for a slow connection or lowering it to fail
  // faster changed nothing, invisibly, because the preference's default equalled that one.
  //
  // The default is repeated here rather than imported from common.js because bootstrap reads every
  // preference the same way; the two are asserted equal by tests/request-timeout.test.js.
  readRequestTimeoutMs() {
    return this.getNumericPref('requestTimeoutMs', 10000);
  },

  readHealthOptions() {
    return {
      duplicateThreshold: this.getNumericPref('duplicateThreshold', 10),
      maxDuplicateBucketSize: this.getNumericPref('maxDuplicateBucketSize', 500),
      duplicateWeights: {
        doi: this.getNumericPref('weightDoi', 10),
        arxivId: this.getNumericPref('weightArxivId', 9),
        title: this.getNumericPref('weightTitle', 6),
        year: this.getNumericPref('weightYear', 2),
        abstract: this.getNumericPref('weightAbstract', 10)
      },
      requestTimeoutMs: this.readRequestTimeoutMs(),
      attachmentTextTimeoutMs: this.getNumericPref('attachmentTextTimeoutMs', 5000),
      batchSize: this.getNumericPref('scanBatchSize', 500),
      yieldEvery: this.getNumericPref('scanYieldEvery', 10),
      maxIssues: this.getNumericPref('maxPreviewIssues', 5000),
      maxActions: this.getNumericPref('maxPreviewActions', 5000),
      showReplacements: this.getBooleanPref('showReplacementMetadata', false),
      // Which record a merge keeps, as stored. The planner reads a value it does not offer -- this
      // blank fallback included -- as the default (keptRecordPreference, core/duplicates.js), so
      // the default lives in one place, and reading it here needs no core, so the options stay
      // readable before the plugin has started, as every other preference is.
      keptRecord: `${this.getPref('keptRecord', '')}`,
      attachmentStageTitles: this.attachmentStageTitles(),
      onYield: async () => new Promise((resolve) => setTimeout(resolve, 0))
    };
  },

  /**
   * Zotero's own titles for a record's PDF, localised, for a Merges merge to tell a moved preprint
   * PDF apart (core/health.js preprintPdfRetitles): the generic ones -- "PDF", which Zotero gives a
   * record's only PDF (item.js:4427-4462, 10.0.6), "Full Text", its title for a found copy
   * (attachments.js:1935-1951), and "Full Text PDF", which older translators wrote -- and "Submitted
   * Version". Read through Zotero.getString, Fluent first and then the properties bundle
   * (intl.js:128-153). Null where the host has none, and then nothing is retitled.
   *
   * @returns {{generic: string[], submitted: string}|null}
   */
  attachmentStageTitles() {
    if (typeof Zotero?.getString !== 'function') return null;
    return {
      generic: [Zotero.getString('file-type-pdf'), Zotero.getString('attachment.fullText'), 'Full Text PDF'],
      submitted: Zotero.getString('attachment.submittedVersion')
    };
  },

  // The apply loop yields through the same settings as a scan, so one preference governs how
  // often Zotero gets a turn in both.
  readApplyYieldOptions() {
    const options = this.readHealthOptions();
    return { yieldEvery: options.yieldEvery, onYield: options.onYield };
  },

  // Always opens a transaction of the plugin's own, waiting for any open one to finish first
  // (xpcom/db.js:453-461). It never joins one: Zotero.DB.inTransaction() is true for ANY open
  // transaction, Zotero's own background ones included (db.js:589), so joining on it ran a repair
  // inside someone else's transaction, and once that one committed the remaining saves threw "Not
  // in transaction". Work nested inside a plugin transaction -- a merge delegated from a repair
  // action -- is joined by applyRepairPlan, the caller that opened it.
  runZoteroTransaction(fn) {
    if (!Zotero.DB?.executeTransaction) return fn();
    return Zotero.DB.executeTransaction(fn);
  },

  // The Zotero-backed answer to the three questions an item type change needs, in field NAMES.
  // Named for Zotero's own functions so the shape cannot drift -- only the data can.
  //
  // POSITIVE-CONTROLLED before it is handed out: the conversion this plugin offers is computed
  // once here, and anything short of a usable answer returns null. A scan without a schema offers
  // no conversion at all, which is the product rule rather than a degradation -- there is no
  // honest preview wording for a consequence nobody could compute, and nothing is written that a
  // human has not been shown.
  itemTypeSchema() {
    try {
      const itemTypes = Zotero.ItemTypes;
      const itemFields = Zotero.ItemFields;
      if (!hasItemSchemaApi(itemTypes, itemFields)) return null;
      const schema = zoteroTypeSchema(itemTypes, itemFields);
      const probe = this.PaperReconcilerCore?.typeChangeFieldPlan?.('preprint', 'journalArticle', schema);
      return probe ? schema : null;
    } catch (error) {
      Zotero.debug(`Paper Reconciler item-type schema unavailable: ${error}`);
      return null;
    }
  },

  // Zotero's setType takes an itemTypeID, not a name (xpcom/data/item.js:442). Same split as
  // resolveZoteroField: the plan carries names a human can read, the host resolves them.
  resolveZoteroItemTypeID(typeName) {
    try {
      return Zotero.ItemTypes?.getID?.(typeName) || null;
    } catch (error) {
      Zotero.debug(`Paper Reconciler item type lookup failed for ${typeName}: ${error}`);
      return null;
    }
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
    const items = selectedItemsOrAlert();
    if (!items) return;

    // One arXiv request at a time. Promise.all fired one per selected item simultaneously, with
    // no limit, which bursts a service whose API terms ask for a single connection at a time --
    // and a rate-limited lookup reads back as "no metadata" rather than as a failure, so the user
    // is told their library needs nothing. runBoundedTasks already existed, tested, and was called
    // by nothing. The 3-second inter-request delay arXiv also recommends is NOT implemented: that
    // guidance addresses bulk harvesting, and applying it here would make a 20-item selection take
    // a minute. The concurrency follows the scanBatchSize precedent and is a preference.
    //
    // What comes back is keyed metadata the comparison reads, not a mutated item: the enrichment
    // used to setField its answers onto the live items, so registry values -- including a title
    // that replaced a curated one -- were written when the merge saved the survivor, behind a
    // preview that listed only the merge plan's own updates.
    //
    // Tier 2's supplier. `confirmedPublishedDois` holds the published DOIs a registry tied
    // to a preprint -- arXiv's own `arxiv:doi`, or OpenAlex, which groups a preprint and its
    // published version as one work. The classifier proposes a conversion ONLY for a DOI in this
    // set, and nothing filled it, so every one of the preprint-beside-published groups reported
    // instead of offering the repair.
    //
    // It travels beside the enrichment rather than inside it because the merged metadata cannot
    // carry it: the enrichment fills blanks and never overrules the library, and a preprint in one
    // of these groups is generally ALREADY holding the published DOI -- neither core nor Zotero
    // groups a pair whose DOIs conflict -- so there is no blank to fill. No extra request is spent
    // on it either; it is read off the lookup this loop already makes.
    //
    // The loop itself is modules/arxiv.js's, so the e2e driver can run the same supplier over live
    // items -- it was inline here, where neither the driver nor a unit test could reach it.
    const { enrichment, confirmedPublishedDois } = await this.collectDuplicateEnrichment(items, {
      // The timeout rides on the resolver options: enrichMetadataFromResolvers binds whatever is
      // not one of its three overrides onto every registry call it makes.
      enrich: (item) => this.enrichArxivMetadata(item, { timeoutMs: this.readRequestTimeoutMs() }),
      runTasks: (tasks, worker, options) => this.runBoundedTasks(tasks, worker, options),
      concurrency: this.getNumericPref('arxivConcurrency', 1),
      onError: (item, error) => Zotero.debug(
        `Paper Reconciler arXiv enrichment failed for ${item?.key}: ${error?.message || error}`
      )
    });
    // This command used to build merge plans directly and confirm them with a one-line text
    // prompt, which is why it had no action a decline could be keyed on: it never built a
    // plan. It now goes through the same plan, preview and apply pipeline as the health scan and
    // the OpenAlex update, so a duplicate group gets per-row selection, a change description, and
    // a dismissal that persists -- and the classifier's verdict reaches the user, which matters
    // because 405 of this library's unmergeable groups must never be merged at all.
    //
    // previewRepairPlan remains the preview whenever the dialog cannot open, so the text path is
    // kept rather than dropped.
    const scanned = await this.createDuplicateRepairPlan(items, {
      ...this.readHealthOptions(),
      resolveRegistryRecords: (dois) => this.resolveRegistryRecords(dois),
      enrichment,
      confirmedPublishedDois,
      itemTypeSchema: this.itemTypeSchema(),
      scope: selectionScope(items)
    });
    const selectedByRef = new Map(items.map((item) => [this.PaperReconcilerCore.itemRefKey(this.PaperReconcilerCore.itemRef(item)), item]));
    const getItemByRef = (ref) => selectedByRef.get(this.PaperReconcilerCore.itemRefKey(ref));
    const { plan, dismissed: dismissedPlan } = await this.partitionForPreview(scanned, getItemByRef);
    Zotero.debug(`Paper Reconciler duplicate plan: ${plan.actions?.length || 0} actions over ${items.length} items`);
    if (!plan.actions?.length && !dismissedPlan.actions?.length) {
      Zotero.alert(null, 'Paper Reconciler', 'No duplicate groups found for the selected items.');
      return;
    }

    const { selected: selectedActionIDs, dismissed, restored } = await this.selectRepairActions(plan, dismissedPlan);
    await this.rememberDismissed(plan, dismissed);
    await this.restoreDismissed(dismissedPlan, restored);
    if (!selectedActionIDs.length) return;

    const summary = await this.applyWithProgress({
      plan,
      selectedActionIDs,
      runtime: this.repairApplyRuntime(getItemByRef),
      title: 'Applying duplicate repairs',
      done: 'Duplicate repairs complete'
    });
    Zotero.debug(`Paper Reconciler duplicate repairs: ${JSON.stringify(summary)}`);
  },

  async onUpdateSelectedItemsFromOpenAlex() {
    const items = selectedItemsOrAlert();
    if (!items) return;

    const runtime = openAlexUpdateRuntime(this);

    // The lookups' progress window: one bar per outcome, each out of every item looked up,
    // and the failed lookups listed with their message. Its Stop is the lookups' cancel.
    const progress = lookupProgressWindow(this, items, { title: 'Checking OpenAlex metadata', outcomes: OPENALEX_OUTCOMES, describe: describeOpenAlexLookups });
    runtime.reportProgress = lookupProgressReporter(progress, OPENALEX_OUTCOMES);
    runtime.isCancelled = () => progress?.isStopRequested() === true;

    const scannedOpenAlex = await this.createOpenAlexUpdateRepairPlan(items, runtime);
    const getItemByRef = (ref) => items.find((item) => this.PaperReconcilerCore.itemRefKey(this.PaperReconcilerCore.itemRef(item)) === this.PaperReconcilerCore.itemRefKey(ref));
    const { plan, dismissed: dismissedPlan } = await this.partitionForPreview(scannedOpenAlex, getItemByRef);
    if (runtime.isCancelled()) {
      this.endRun(progress, 'OpenAlex metadata lookup cancelled.');
      return;
    }
    if (!plan.actions?.length) {
      this.endRun(progress, 'No OpenAlex metadata updates found.');
      return;
    }
    // The preview takes over; the apply opens its own window.
    progress?.close();
    const { selected: selectedActionIDs, dismissed, restored } = await this.selectRepairActions(plan, dismissedPlan);
    await this.rememberDismissed(plan, dismissed);
    await this.restoreDismissed(dismissedPlan, restored);
    if (!selectedActionIDs.length) return;
    const summary = await this.applyWithProgress({
      plan,
      selectedActionIDs,
      runtime: { ...runtime, getItemByRef, ...this.fileRenameApplyRuntime(getItemByRef) },
      title: 'Applying OpenAlex updates',
      done: 'OpenAlex update complete'
    });

    Zotero.debug(`Paper Reconciler OpenAlex metadata update: ${JSON.stringify(summary)}`);
  },

  // Report-only: each record whose DOI doi.org has no record of, and each DOI it could not be asked
  // about (modules/doi-registration.js). Nothing is offered to apply, so the preview is the end.
  async onCheckDoiRegistration() {
    const items = selectedItemsOrAlert();
    if (!items) return;
    const progress = lookupProgressWindow(this, items, { title: 'Checking DOI registration', outcomes: DOI_REGISTRATION_OUTCOMES, describe: describeDoiRegistrationChecks });
    const runtime = {
      timeoutMs: this.readRequestTimeoutMs(),
      scope: selectionScope(items),
      reportProgress: lookupProgressReporter(progress, DOI_REGISTRATION_OUTCOMES),
      isCancelled: () => progress?.isStopRequested() === true
    };
    const checked = await this.createDoiRegistrationPlan(items, runtime);
    const { plan, dismissed: dismissedPlan } = await this.partitionDeclined(checked);
    if (runtime.isCancelled()) {
      this.endRun(progress, 'DOI registration check cancelled.');
      return;
    }
    if (!plan.actions?.length) {
      this.endRun(progress, 'No unregistered DOIs found.');
      return;
    }
    progress?.close();
    const { dismissed, restored } = await this.selectRepairActions(plan, dismissedPlan);
    await this.rememberDismissed(plan, dismissed);
    await this.restoreDismissed(dismissedPlan, restored);
  },

  async onScanSelectedItems() {
    const items = selectedItemsOrAlert();
    if (!items) return;
    return this.runHealthScanForItems(items, selectionScope(items));
  },

  readSelectedCollections() {
    const pane = Zotero.getActiveZoteroPane();
    const collections = pane?.getSelectedCollections?.();
    return Array.isArray(collections) ? collections.filter(Boolean) : [];
  },

  readSelectedLibraryIDs() {
    const pane = Zotero.getActiveZoteroPane();
    const libraryIDs = pane?.getSelectedLibraryIDs?.();
    const selected = Array.isArray(libraryIDs)
      ? libraryIDs.filter((libraryID) => libraryID !== null && libraryID !== undefined)
      : [];
    if (selected.length) return selected;
    const userLibraryID = Zotero.Libraries?.userLibraryID;
    return userLibraryID === null || userLibraryID === undefined ? [] : [userLibraryID];
  },

  async collectCollectionItems(collection) {
    if (!collection) return [];
    if (typeof collection.getChildItems === 'function') {
      const children = await collection.getChildItems();
      if (!children?.length) return [];
      if (typeof children[0] === 'number' && typeof Zotero.Items?.get === 'function') {
        return children.map((id) => Zotero.Items.get(id)).filter(Boolean);
      }
      return children;
    }
    if (Array.isArray(collection.items)) return collection.items;
    return [];
  },

  async collectCurrentLibraryItemIDs(libraryID = null) {
    const selectedLibraryID = libraryID ?? this.readSelectedLibraryIDs()[0] ?? null;
    if (!selectedLibraryID || typeof Zotero.Search !== 'function') return [];
    const search = new Zotero.Search();
    search.libraryID = selectedLibraryID;
    if (typeof search.addCondition === 'function') {
      search.addCondition('deleted', 'false');
    }
    return await search.search() || [];
  },

  // Zotero loads a library's item data in the background after startup -- Zotero.init loads
  // collections and searches and leaves items to be "loaded when libraries are first clicked on or
  // if otherwise necessary" (xpcom/zotero.js:760, Zotero 10.0.6). Until that load finishes an
  // item's getAttachments() throws "'childItems' not loaded for item (...)" and Zotero.Items.get
  // throws "Item <id> not yet loaded". On a library of 100,000 records or more the load was still
  // running when a scan started about 12 s after launch, and the scan threw. waitForDataLoad
  // (data/library.js:434) returns at once when the data is loaded, awaits a load in progress, and
  // starts one otherwise; Zotero's own items pane awaits it the same way (zoteroPane.js:1877).
  async waitForLibraryItemData(libraryID) {
    const library = Zotero.Libraries.get(libraryID);
    if (!library) throw new Error(`Paper Reconciler: Zotero has no library ${libraryID} to scan.`);
    if (!library.getDataLoaded('item')) {
      Zotero.debug(`Paper Reconciler: waiting for item data to load in library ${libraryID}`);
    }
    await library.waitForDataLoad('item');
  },

  async onScanCurrentCollection() {
    const collections = this.readSelectedCollections();
    if (collections.length > 1) {
      Zotero.alert(null, 'Paper Reconciler', MULTI_COLLECTION_SCAN_MESSAGE);
      return;
    }
    // Before the collection is read, not only before hydration: getChildItems() resolves its
    // member IDs through Zotero.Items.get, which already needs the item data.
    if (collections[0]) await this.waitForLibraryItemData(collections[0].libraryID);
    const items = await this.collectCollectionItems(collections[0]);
    if (!items?.length) {
      Zotero.alert(null, 'Paper Reconciler', 'Select a collection with items first.');
      return;
    }
    return this.runHealthScanForItems(items, { kind: 'collection', libraryID: items[0]?.libraryID ?? null, itemCount: items.length });
  },

  async onScanCurrentLibrary() {
    const libraryIDs = this.readSelectedLibraryIDs();
    if (libraryIDs.length > 1) {
      Zotero.alert(null, 'Paper Reconciler', MULTI_LIBRARY_SCAN_MESSAGE);
      return;
    }
    const libraryID = libraryIDs[0] ?? null;
    const itemIDs = await this.collectCurrentLibraryItemIDs(libraryID);
    if (!itemIDs?.length) {
      Zotero.alert(
        null,
        'Paper Reconciler',
        'No library items were found to scan.'
      );
      return;
    }
    // The search above is SQL and needs no loaded items; hydration reads each item's attachments.
    await this.waitForLibraryItemData(libraryID);
    return this.runHealthScanForItemIDs(itemIDs, { kind: 'library', libraryID, itemCount: itemIDs.length });
  },

  async runHealthScanForItems(items, scope) {
    return this.scanWithProgress(items.length, scope, (options) => this.hydrateHealthItems(items, options));
  },

  async runHealthScanForItemIDs(itemIDs, scope) {
    return this.scanWithProgress(itemIDs.length, scope, (options) => this.hydrateHealthItemIDs(itemIDs, options));
  },

  /**
   * Run a health scan with the progress window open: loading the records, then each of
   * the scan's phases, driven by the yields the scan already makes. Stop is read at every yield and
   * ends the scan there: no preview opens and nothing is written. The window closes before the
   * preview opens; an apply opens its own.
   *
   * @param {number} count how many records the scan reads
   * @param {object} scope the scan's scope
   * @param {Function} hydrate (options) => {snapshots, itemByRef}, loading the records
   * @returns {Promise<object|null>} the apply's summary, or null when nothing was applied
   */
  async scanWithProgress(count, scope, hydrate) {
    const base = this.readHealthOptions();
    const progress = typeof this.openRunProgressWindow === 'function'
      ? this.openRunProgressWindow({
        title: scanTitle(scope),
        groups: SCAN_PHASES.map(({ id, label, counted }) => ({ id, label, total: counted ? count : null })),
        estimate: false,
        phased: true,
        describe: () => `${Number(count).toLocaleString('en-US')} records`,
        rootURI: this.rootURI,
        chromeURI: this.chromeURI,
        windowServices: { Services: typeof Services !== 'undefined' ? Services : null, Zotero }
      })
      : null;
    const options = {
      ...base,
      onYield: async (index, phase) => {
        const group = SCAN_PHASE_GROUP[phase];
        if (group) progress?.progress(group, index);
        if (progress?.isStopRequested()) throw new ScanStopped();
        await base.onYield(index, phase);
      }
    };
    try {
      progress?.progress('load', 0);
      const { snapshots, itemByRef } = await hydrate(options);
      return await this.runHealthScanForSnapshots({ snapshots, itemByRef, scope, options, beforePreview: () => progress?.close() });
    } catch (error) {
      if (!(error instanceof ScanStopped)) {
        progress?.finish(`The scan failed: ${error?.message || error}`);
        throw error;
      }
      progress?.finish('Stopped. The scan ended before it finished; nothing was written.');
      return null;
    }
  },

  async runHealthScanForSnapshots({ snapshots, itemByRef, scope, options = this.readHealthOptions(), beforePreview = () => {} }) {
    const scanned = await this.PaperReconcilerCore.createHealthScan({
      items: snapshots,
      scope,
      options: { resolveRegistryRecords: (dois) => this.resolveRegistryRecords(dois), ...options }
    });
    const getItemByRef = (ref) => this.getMappedItem(itemByRef, ref);
    const { plan, dismissed: dismissedPlan } = await this.partitionForPreview(scanned, getItemByRef);
    // Said out loud, as the OpenAlex and duplicate commands already do: an empty scan used to end
    // with no window and no message, which reads as a command that never ran. A plan whose every
    // finding was dismissed still opens, because those findings can be restored there.
    beforePreview();
    if (!plan.actions?.length && !dismissedPlan?.actions?.length) {
      Zotero.alert(null, 'Paper Reconciler', emptyScanMessage(scope));
      return null;
    }
    const { selected: selectedActionIDs, dismissed, restored } = await this.selectRepairActions(plan, dismissedPlan);
    await this.rememberDismissed(plan, dismissed);
    await this.restoreDismissed(dismissedPlan, restored);
    if (!selectedActionIDs.length) return null;
    const summary = await this.applyWithProgress({
      plan,
      selectedActionIDs,
      runtime: this.repairApplyRuntime(getItemByRef),
      title: 'Applying repairs',
      done: 'Library health repairs complete'
    });
    return summary;
  },

  /**
   * Apply a plan with the progress window open: a bar per repair rule of the ticked
   * changes, every outcome reported as it happens, and the window's Stop read between changes.
   *
   * @param {object} options plan, selectedActionIDs, runtime, title, done (the closing summary's
   *   opening words)
   * @returns {Promise<object>} applyRepairPlan's summary
   */
  async applyWithProgress({ plan, selectedActionIDs, runtime, title, done }) {
    const ruleOf = (action) => this.PaperReconcilerCore.ruleNameOf(action || {});
    const progress = typeof this.openRunProgressWindow === 'function'
      ? this.openRunProgressWindow({
        title,
        groups: progressGroups(plan, selectedActionIDs, ruleOf),
        rootURI: this.rootURI,
        chromeURI: this.chromeURI,
        windowServices: { Services: typeof Services !== 'undefined' ? Services : null, Zotero }
      })
      : null;
    const recordTitle = (ref) => {
      const item = ref ? runtime.getItemByRef(ref) : null;
      return (typeof item?.getDisplayTitle === 'function' && item.getDisplayTitle()) || 'Untitled record';
    };
    const describeRename = (rename) => this.PaperReconcilerCore.describeFileRenameSkip(rename);
    const summary = await this.applyRepairPlan({
      plan,
      selectedActionIDs,
      runtime: progress
        ? {
          ...runtime,
          reportProgress: applyProgressReporter(progress, { ruleOf, recordTitle, describeRename }),
          isStopRequested: () => progress.isStopRequested()
        }
        : runtime
    });
    const stopped = (summary.results || []).some((result) => /stopped/.test(result.reason || ''));
    this.endRun(progress, (stopped
      ? `Stopped. Updated: ${summary.applied}; not applied: ${summary.skipped}; failed: ${summary.failed}.`
      : `${done}. Updated: ${summary.applied}; skipped: ${summary.skipped}; failed: ${summary.failed}.`)
      + renamesNotMadeLine(summary));
    return summary;
  },

  /**
   * End a run on its progress window's last line. Only when no window is on screen to say it --
   * one that never opened, or one the person closed before the run ended -- does the same line go
   * out as an alert, so a run never ends in silence and never says it twice.
   *
   * @param {object|null} progress openRunProgressWindow's handle, or null where there is none
   * @param {string} message how the run ended
   * @returns {void}
   */
  endRun(progress, message) {
    progress?.finish(message);
    const shown = progress?.opened?.window;
    if (!shown || shown.closed === true) Zotero.alert(null, 'Paper Reconciler', message);
  },

  getMappedItem(itemByRef, ref) {
    const value = itemByRef.get(this.PaperReconcilerCore.itemRefKey(ref));
    if (value && typeof value === 'object') return value;
    if ((typeof value === 'number' || typeof value === 'string') && typeof Zotero.Items?.get === 'function') {
      return Zotero.Items.get(value);
    }
    return null;
  },

  /**
   * The Zotero-backed runtime a health-shaped plan is applied with.
   *
   * One builder for the health scan and the duplicate command, which had two copies of it. The
   * copies are why a collaborator could be missing from both without anything noticing: an
   * applier branch that needs a host capability fails the action when the runtime lacks it, so
   * every capability an action kind needs has to be here.
   *
   * @param {Function} getItemByRef the live Zotero item for a plan's item ref
   * @returns {object} the runtime applyRepairPlan takes
   */
  repairApplyRuntime(getItemByRef) {
    return {
      ...this.readApplyYieldOptions(),
      getItemByRef,
      resolveField: (item, field) => this.resolveZoteroField(item, field),
      resolveItemTypeID: (typeName) => this.resolveZoteroItemTypeID(typeName),
      findOrCreateCollection: (libraryID, name) => this.findOrCreateCollection(libraryID, name),
      // Offered here, not inside the merge, so applyRepairPlan can record what a merge fetches by
      // id: the merge is handed the recorded lookup and uses it as it is.
      getItemByID: (id) => Zotero.Items.get(id),
      runTx: (fn) => this.runZoteroTransaction(fn),
      stageUndoAction: (action, actionArgs) => this.stageUndoAction(action, actionArgs),
      discardUnsavedChanges: (items) => this.discardUnsavedChanges(items),
      applyMergePlans: (plans, runtime) => this.applyMergePlans(plans, runtime),
      attachmentFingerprint: (item) => this.attachmentFingerprintNow(item),
      moveAttachmentChildren: (from, to, saveOptions) => this.moveAttachmentChildren(from, to, saveOptions),
      moveRelations: (from, to, saveOptions) => this.moveRelations(from, to, saveOptions),
      replaceNoteItemKey: (note, fromKey, toKey) => this.replaceNoteItemKey(note, fromKey, toKey),
      buildMergeNote: (survivor, values, duplicates) => this.buildMergeNote(survivor, values, duplicates),
      stageUndoOfCreation: (object) => this.stageUndoOfCreation(object),
      ...this.fileRenameApplyRuntime(getItemByRef),
      ...this.noticeDeliveryRuntime()
    };
  },

  /**
   * A live attachment's content fingerprint now, by exactly the route the scan took.
   *
   * The scan grouped duplicate PDFs by core/health.js attachmentFingerprint over the snapshot
   * zoteroAttachmentToHealthSnapshot builds; the apply re-checks those copies before trashing one,
   * so it builds the same snapshot and asks the same function. A text read that times out gives ''
   * and the apply refuses, which is the side to fail on.
   *
   * @param {object} item a Zotero attachment
   * @returns {Promise<string>} the fingerprint, or '' when there is none
   */
  async attachmentFingerprintNow(item) {
    const snapshot = await this.zoteroAttachmentToHealthSnapshot(item, this.readHealthOptions());
    return this.PaperReconcilerCore.attachmentFingerprint(snapshot) || '';
  },

  /**
   * Give a duplicate PDF's children and relations to the copy that is kept, before it is trashed.
   *
   * This is what Zotero's own merge does with a matched copy (chrome/content/zotero/mergeItems.mjs
   * doMerge, 10.0.9 :94-122), and the plugin did none of it: a trashed copy took its annotations
   * into the trash with it. Annotations move through Zotero's own Zotero.Items.moveChildItems
   * (xpcom/data/items.js:1018), with the same options doMerge passes. Relations move through
   * moveRelations below.
   *
   * @param {object} from the copy to be trashed
   * @param {object} to the copy that is kept
   * @param {object|null} [saveOptions] the applier's save options, for the items moveRelations saves
   * @returns {Promise<void>}
   */
  async moveAttachmentChildren(from, to, saveOptions = null) {
    await Zotero.Items.moveChildItems(from, to, { includeTrashed: true, skipEditCheck: true });
    await this.moveRelations(from, to, saveOptions);
  },

  /**
   * The registrars' records for a scan's merge offers (modules/registry-lookup.js).
   *
   * Handed to the scan as a resolver, because core does not fetch. Paced and batched within each
   * service's own stated limits, with this plugin's request timeout; a registrar that cannot be
   * reached leaves its DOIs unchecked, which the offer says.
   *
   * @param {string[]} dois the merge offers' DOIs
   * @returns {Promise<{records: Map, unchecked: Set}>}
   */
  resolveRegistryRecords(dois) {
    return this.lookupRegistryRecords(dois, { timeoutMs: this.readRequestTimeoutMs() });
  },

  /**
   * Point a moved note's links to the trashed record at the kept one.
   *
   * Zotero's own Zotero.Notes.replaceItemKey (xpcom/data/notes.js:318, 10.0.9), which its merge
   * calls on every note it moves (mergeItems.mjs:35). It edits the note in memory; the merge
   * saves it with the rest of the change, so it carries the change's notice options.
   *
   * @param {object} note a child note being moved
   * @param {string} fromKey the trashed record's key
   * @param {string} toKey the kept record's key
   * @returns {void}
   */
  replaceNoteItemKey(note, fromKey, toKey) {
    Zotero.Notes.replaceItemKey(note, fromKey, toKey);
  },

  // A kept value's name in the note: Zotero's own, for a creator role or for a field
  // (cachedTypes.js:310 and itemFields.js:143, 10.0.6).
  mergeNoteLabel({ field, kind }) {
    return kind === 'creator' ? Zotero.CreatorTypes.getLocalizedString(field) : Zotero.ItemFields.getLocalizedString(field);
  },

  /**
   * The child note that keeps what a merge would discard, on the kept record, unsaved.
   *
   * Zotero's own note item, field names (Zotero.ItemFields.getLocalizedString,
   * xpcom/data/itemFields.js:143, 10.0.6) and escaping (Zotero.Utilities.htmlSpecialChars), in the
   * shape core/duplicates.js mergeNoteHtml lays out. The merge saves it inside its transaction and
   * stages its creation for Undo (stageUndoOfCreation), so that Zotero's Undo of the merge puts it
   * in the Trash (modules/duplicates-runtime.js saveMergeNote says why).
   *
   * @param {object} survivor the kept record
   * @param {object[]} values the plan's dropped values (core/duplicates.js droppedValues)
   * @param {object[]} duplicates the records going to the Trash, which the values came from
   * @returns {object} the unsaved Zotero note
   */
  buildMergeNote(survivor, values, duplicates) {
    const titles = new Map(duplicates.map((item) => [item.key, item.getField('title')]));
    const note = new Zotero.Item('note');
    note.libraryID = survivor.libraryID;
    note.parentID = survivor.id;
    note.setNote(this.PaperReconcilerCore.mergeNoteHtml(
      values.map((value) => ({ ...value, fromName: titles.get(value.from.key) || '' })),
      { label: (value) => this.mergeNoteLabel(value), escape: (text) => Zotero.Utilities.htmlSpecialChars(text) }
    ));
    return note;
  },

  /**
   * Give a merged item's relations to the one that is kept, and record which it replaced.
   *
   * Zotero's moveRelations (mergeItems.mjs:433-480, 10.0.9), which that module does not export, so
   * it is ported here; a PDF merge and a record merge both use it. The merge-tracking relation it
   * adds is how Word, LibreOffice and note citations of the trashed item find the kept one
   * (integration.js:2844-2860, editorInstance.js:1525-1531). One deliberate difference: Zotero's
   * saves both items itself, and here the applier saves them with the rest of the change, so they
   * carry its notice options; an item re-pointed at the kept one is saved here with the same
   * options, through saveInsideTransaction, so it too says skipRenameFile.
   *
   * @param {object} from the item to be trashed
   * @param {object} to the item that is kept
   * @param {object|null} [saveOptions] the applier's save options, e.g. { notifierQueue }
   * @returns {Promise<void>}
   */
  async moveRelations(from, to, saveOptions = null) {
    const replaced = Zotero.Relations.replacedItemPredicate;
    const fromURI = Zotero.URI.getItemURI(from);
    const toURI = Zotero.URI.getItemURI(to);
    const relations = from.getRelations();
    for (const predicate of Object.keys(relations)) {
      for (const object of relations[predicate]) {
        if (object !== toURI) to.addRelation(predicate, object);
      }
    }
    // Merge-tracking relations leave the trashed copy, so a replaced object has one subject.
    for (const object of from.getRelationsByPredicate(replaced)) from.removeRelation(replaced, object);
    // Items in this library that point at the trashed copy point at the kept one instead. Another
    // library's are left to follow the merge-tracking relation, as Zotero leaves them.
    for (const relation of await Zotero.Relations.getByObject('item', fromURI)) {
      if (relation.predicate === replaced) continue;
      if (relation.subject.libraryID !== to.libraryID || relation.subject.id === to.id) continue;
      relation.subject.removeRelation(relation.predicate, fromURI);
      relation.subject.addRelation(relation.predicate, toURI);
      await this.PaperReconcilerCore.saveInsideTransaction(relation.subject, undefined, saveOptions);
    }
    to.addRelation(replaced, fromURI);
  },

  /**
   * The host side of notice batching: Zotero notifier queues, and their delivery.
   *
   * Empty -- so the apply notifies at each commit, as it always did -- where this Zotero offers no
   * notifier queues. The clock is Date.now: a delivery is timed in whole milliseconds, which is
   * finer than anything read off it.
   *
   * This used to require `requestIdleCallback` as well, because one-item notices were delivered in
   * idle periods. They are not delivered separately at all now: see createNoticeDelivery.
   *
   * @returns {object} createNotifierQueue, deliverNotices and now, or nothing
   */
  noticeDeliveryRuntime() {
    if (typeof Zotero.Notifier?.Queue !== 'function' || typeof Zotero.Notifier?.commit !== 'function') return {};
    const now = () => Date.now();
    const delivery = this.createNoticeDelivery({ Notifier: Zotero.Notifier, now });
    return {
      createNotifierQueue: () => delivery.createQueue(),
      deliverNotices: (queues) => delivery.deliver(queues),
      now
    };
  },

  /**
   * Put loaded items back as the database holds them, after a repair's transaction rolled back.
   *
   * A rollback leaves loaded items as the failed change left them (xpcom/undoHistory.js:394,
   * 10.0.6), and the next save of one writes whatever it still has changed. This is Zotero's own
   * recovery after a failed save, step for step: reload from the database, then clear the change
   * flags (Zotero.DataObject.prototype._recoverFromSaveError, xpcom/data/dataObject.js:1326-1329).
   * `_clearChanged` is internal to Zotero; the e2e leg checks the result on real items, so a
   * Zotero release that changes it fails the gate. An item that cannot do both is refused rather
   * than half put back -- applyRepairPlan then stops the apply.
   *
   * @param {object[]} items the Zotero items a failed change fetched
   * @returns {Promise<void>}
   */
  async discardUnsavedChanges(items) {
    for (const item of items) {
      if (typeof item?.reload !== 'function' || typeof item._clearChanged !== 'function') {
        throw new Error(`item ${item?.key || ''} cannot be reloaded: this Zotero offers no reload or change-flag clearing`);
      }
      await item.reload(null, true);
      item._clearChanged();
    }
  },

  /**
   * The top-level collection named `name` in a library, created if the library has none.
   *
   * The preview row says "add to collection <name>, creating it if it does not exist", so this
   * does exactly that and no more: a top-level collection, matched by its exact name, outside the
   * trash -- what Zotero.Collections.getByLibrary returns (xpcom/data/collections.js:72, 10.0.6).
   * Two such collections leave nothing honest to choose between, so that is refused rather than
   * guessed.
   *
   * Called inside the action's transaction, so a created collection is saved with the item's
   * membership and rolls back with it: Zotero unloads a new object whose transaction rolls back
   * (dataObject.js:1162). Nothing is cached here for that reason -- the next action asks Zotero
   * again, and finds the collection only if it was committed. Zotero's Undo records only changes
   * to objects that existed before (undoHistory.js:26-43, 10.0.10), so a created collection's
   * creation is staged with the action (stageUndoOfCreation): Undo of the action that created it
   * puts it in the Trash with the item's filing taken back, and Redo takes it out.
   *
   * @param {number} libraryID the item's library
   * @param {string} name the collection name the preview showed
   * @returns {Promise<object>} the Zotero collection
   */
  async findOrCreateCollection(libraryID, name) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('a review collection name is required');
    if (typeof Zotero.Collections?.getByLibrary !== 'function' || typeof Zotero.Collection !== 'function') {
      throw new Error('this Zotero cannot look up or create collections');
    }
    const matches = Zotero.Collections.getByLibrary(libraryID).filter((collection) => collection.name === name);
    if (matches.length > 1) {
      throw new Error(`${matches.length} collections named "${name}" in library ${libraryID}; rename one and scan again`);
    }
    if (matches.length === 1) return matches[0];
    const collection = new Zotero.Collection({ name, libraryID });
    await collection.save();
    this.stageUndoOfCreation(collection);
    return collection;
  },

  async loadItemsByIDBatches(ids, options = {}) {
    const batchSize = Math.max(1, Number(options.batchSize || 500));
    const items = [];
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batchIDs = ids.slice(offset, offset + batchSize);
      const batch = typeof Zotero.Items?.getAsync === 'function'
        ? await Zotero.Items.getAsync(batchIDs)
        : batchIDs.map((id) => Zotero.Items?.get?.(id));
      items.push(...(batch || []).filter(Boolean));
      if (typeof options.onYield === 'function') await options.onYield();
    }
    return items;
  },

  async hydrateHealthItemIDs(ids, options = {}) {
    const batchSize = Math.max(1, Number(options.batchSize || 500));
    const itemByRef = new Map();
    const snapshots = [];
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const batchIDs = ids.slice(offset, offset + batchSize);
      const batch = typeof Zotero.Items?.getAsync === 'function'
        ? await Zotero.Items.getAsync(batchIDs)
        : batchIDs.map((id) => Zotero.Items?.get?.(id));
      // The inner loop counts within its batch; the offset makes its report a count of the run.
      const hydrated = await this.hydrateHealthItems((batch || []).filter(Boolean), {
        ...options,
        storeLiveItems: false,
        onYield: typeof options.onYield === 'function' ? (index) => options.onYield(offset + index, 'load') : undefined
      });
      snapshots.push(...hydrated.snapshots);
      for (const [key, value] of hydrated.itemByRef.entries()) itemByRef.set(key, value);
      if (typeof options.onYield === 'function') await options.onYield(Math.min(offset + batchSize, ids.length), 'load');
    }
    return { snapshots, itemByRef };
  },

  async hydrateHealthItems(items, options = {}) {
    const itemByRef = new Map();
    const snapshots = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item?.key) continue;
      itemByRef.set(
        this.PaperReconcilerCore.itemRefKey(this.PaperReconcilerCore.itemRef(item)),
        options.storeLiveItems === false ? item.id : item
      );
      const snapshot = await this.zoteroItemToHealthSnapshot(item, itemByRef, options);
      snapshots.push(snapshot);
      // Says how many records are loaded, as a scan phase does, so a progress window can count them.
      if (typeof options.onYield === 'function' && index > 0 && index % (options.yieldEvery || 10) === 0) await options.onYield(index, 'load');
    }
    return { snapshots, itemByRef };
  },

  async zoteroItemToHealthSnapshot(item, itemByRef, options = {}) {
    const snapshot = {
      key: item.key,
      id: item.id,
      libraryID: item.libraryID ?? null,
      itemTypeID: item.itemTypeID,
      itemType: this.safeGetItemTypeName(item),
      parentItemID: item.parentItemID,
      deleted: Boolean(item.deleted),
      title: this.safeGetField(item, 'title'),
      url: this.safeGetField(item, 'url'),
      DOI: this.safeGetField(item, 'DOI'),
      date: this.safeGetField(item, 'date'),
      publicationTitle: this.safeGetVenue(item),
      venueField: this.venueFieldFor(item),
      abstractNote: this.safeGetField(item, 'abstractNote'),
      extra: this.safeGetField(item, 'extra'),
      // Zotero 10's native field, which the citation-key rule judges before Extra (core/health.js,
      // citationKeyOf). safeGetField reads '' for a type that lacks it.
      citationKey: this.safeGetField(item, 'citationKey'),
      tags: this.safeGetTags(item),
      collections: this.safeGetCollections(item),
      // What the scan decides on authors reads this: the title route's shared author, the
      // registrar's author correction before a merge, and a patent's inventor. Left undefined when
      // the creators could not be read, so none of them takes "unread" for "none" (creatorsRead,
      // core/health.js).
      creators: this.safeGetCreators(item),
      // A merge keeps the earliest date added of its records, as Zotero's does (mergeItems.mjs).
      dateAdded: item.dateAdded || '',
      // Read by the kept-record preferences Latest Modified and Most Detailed (core/duplicates.js).
      dateModified: item.dateModified || '',
      usedFieldCount: this.safeUsedFieldCount(item),
      // The date as Zotero stores it, which a merge compares (core/duplicates.js droppedValues).
      dateSQL: this.safeDateSQL(item),
      // What a reference cites for this type beyond the merge's own fields, which a merge keeps
      // (core/duplicates.js citedFieldsBeyondMerge).
      citedFields: this.safeCitedFields(item),
      attachments: []
    };
    // Derived, like `publicationTitle` and `venueField` above, and for the same reason: the
    // consumer cannot compute it. `comparableFromItem` takes `extractArxivId` as an INJECTED
    // option and otherwise falls back to `item.arxivId` -- and the health scan's two call sites,
    // `duplicateBucketKeys` and `mergeGroupEntry`, inject nothing. So without this field the
    // `arxiv:` bucket key was unreachable in the scan and `similarityScore`'s arxivId term, weight
    // 9 against a threshold of 10, was always 0 there, while the standalone duplicates command --
    // which does inject the reader -- saw all of it. Two commands disagreeing about one library.
    //
    // Measured on the library copy at `08fb641`: **6,845** groups before this field, **6,999**
    // after. **159** gained, **0** genuinely lost (4 absorbed whole into a larger group, 1 split
    // across several), records covered **13,411 -> 13,627**. Of the 159, **90** are mergeable; the
    // other 69 are report-only.
    //
    // Instrument, so this can be re-derived rather than trusted: `findDuplicateCandidateGroups`
    // over every `isDuplicateMergeCandidate` in this snapshot shape -- 184,802 rows, 184,534
    // candidates, 53,199 of them carrying an id. "Before" is NOT an earlier commit: it is this
    // same tree with this one assignment removed, so the pair isolates the field rather than a
    // release. A group counts as gained when its sorted member keys match no before-group; lost
    // only when a member lands in no after-group at all, which is not the same as losing its
    // first member's host group; and mergeable by `classifyDuplicateGroup(group).mergeable`.
    //
    // It read 7,302 / 462 / 14,232 / 95 / 367 until `e36a293` stopped reading ids from prose, and
    // those figures were right about the tree that measured them -- the same extract gives 54,967
    // ids under the earlier reader and 53,211 under this one, a difference of 1,756 prose-derived
    // ids. Four fifths of the old gain was 295 `distinctArtifact` groups, all of them one
    // bibliography's stamped records, and they are gone: the gain is now 90 `sameType`, 26
    // `preprintAndPublished`, 22 `unclassified`, 20 `wrongType` and 1 `dataDefect`.
    //
    // Read off the snapshot's own url and extra rather than from the item, so it inherits the
    // safeGetField reads above instead of calling getField twice more and throwing where they
    // would not.
    snapshot.arxivId = this.PaperReconcilerCore.extractArxivId({
      url: snapshot.url || '',
      extra: snapshot.extra || ''
    }) || '';
    await addAttachmentSnapshots(this, snapshot, item, itemByRef, options);
    return snapshot;
  },

  // An attachment has no child attachments, and Zotero says so by throwing: getAttachments() raises
  // "getAttachments() cannot be called on attachment items" for any item whose isAttachment() is
  // true (xpcom/data/item.js:4257, Zotero 10.0.6). Scan Current Library meets attachments as items
  // in their own right, because its search returns every item level, and a selection or a
  // collection can hold a standalone one. So the item's own type is asked first.
  childAttachmentIDs(item) {
    if (typeof item.isAttachment === 'function' && item.isAttachment()) return [];
    return typeof item.getAttachments === 'function' ? item.getAttachments() || [] : [];
  },

  // Zotero defines `attachmentText` as an async getter, so reading it yields a Promise. Stored
  // unresolved it stringifies to "[object Promise]", which is long enough to look like indexed
  // text and short enough to look truncated: every PDF reported "short indexed full-text" and
  // the "missing full-text" check could never fire. The getter can also extract PDF text on
  // demand, so the read is bounded by the attachmentTextTimeoutMs preference.
  async safeGetAttachmentText(attachment, options = {}) {
    try {
      const value = attachment.attachmentText;
      if (typeof value === 'string') return value;
      if (!value || typeof value.then !== 'function') return '';
      const text = await this.awaitWithTimeout(value, Number(options.attachmentTextTimeoutMs) || 0);
      return typeof text === 'string' ? text : '';
    } catch (error) {
      Zotero.debug(`Paper Reconciler attachment text unavailable for ${attachment?.key}: ${error}`);
      return '';
    }
  },

  // A bounded wait that owns its own timer. core/common.js's withTimeout reads an ambient
  // setTimeout from whichever scope that file was loaded into, which is not guaranteed to be
  // this one; a missing timer there surfaced as every attachment reporting empty text.
  awaitWithTimeout(promise, timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0 || typeof setTimeout !== 'function') return promise;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const timer = setTimeout(() => finish(''), timeoutMs);
      const clear = () => {
        if (typeof clearTimeout === 'function') clearTimeout(timer);
      };
      promise.then(
        (value) => { clear(); finish(value); },
        (error) => {
          clear();
          Zotero.debug(`Paper Reconciler bounded wait rejected: ${error}`);
          finish('');
        }
      );
    });
  },

  // Whether the attachment's file is on this machine: true, false, or undefined when it cannot be
  // known. Only a definite false reports "Missing file" (core/health.js), so an attachment that
  // offers no check, a linked URL, or a check that throws can never raise a false alarm.
  //
  // Until this was set here, nothing in the plugin set `fileExists`: only test fixtures did, so the
  // rule passed every test and never fired on a real library. Zotero 10.0.6's fileExists()
  // (data/item.js:3183) is a stat through getFilePathAsync plus in-memory state updates
  // (_updateAttachmentStates, item.js:3128): no database write and no notifier event. It throws for
  // a linked-URL attachment, which has no file, so those are not asked.
  async safeAttachmentFileExists(attachment) {
    if (typeof attachment?.fileExists !== 'function') return undefined;
    const linkedURL = Zotero?.Attachments?.LINK_MODE_LINKED_URL;
    if (linkedURL !== undefined && attachment.attachmentLinkMode === linkedURL) return undefined;
    try {
      return Boolean(await attachment.fileExists());
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not check the file of ${attachment?.key}: ${error}`);
      return undefined;
    }
  },

  // The file's size in bytes, or undefined when it cannot be known. Read the way Zotero's own
  // getFileSize does in toResponseJSONAsync (data/item.js:6199-6212, the same lines in 10.0.6 and
  // 10.0.9): the synchronous getFilePath() (item.js:2899), then IOUtils.stat(path).size. Zotero.Item has no size property of any spelling,
  // so until this was set the snapshot said 0 for every real attachment and the "keep the larger
  // copy" tie-break in preferredAttachmentKeep (core/health.js) compared 0 with 0.
  //
  // Only a file fileExists() has just found is asked, so a linked URL (which has no file), a missing
  // file and an unknown state never cost a stat. A stat that throws -- the file went between the
  // two calls, or the path is unreadable -- leaves the size unknown rather than 0 as if measured.
  async safeAttachmentFileSize(attachment, fileExists) {
    const io = this.attachmentStatter(attachment, fileExists);
    if (!io) return undefined;
    try {
      const path = attachment.getFilePath();
      if (!path) return undefined;
      const { size } = await io.stat(path);
      return Number.isFinite(size) && size >= 0 ? size : undefined;
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not read the size of ${attachment?.key}: ${error}`);
      return undefined;
    }
  },

  // IOUtils, when this attachment's file is one to stat: found present a moment ago, with a path
  // getter, on a host that has IOUtils. Null otherwise, and then no stat is made.
  attachmentStatter(attachment, fileExists) {
    if (fileExists !== true || typeof attachment?.getFilePath !== 'function') return null;
    const io = typeof IOUtils !== 'undefined' ? IOUtils : null;
    return typeof io?.stat === 'function' ? io : null;
  },

  async zoteroAttachmentToHealthSnapshot(attachment, options = {}) {
    const attachmentText = await this.safeGetAttachmentText(attachment, options);
    const fileExists = await this.safeAttachmentFileExists(attachment);
    const size = await this.safeAttachmentFileSize(attachment, fileExists);
    return {
      key: attachment.key,
      id: attachment.id,
      libraryID: attachment.libraryID ?? null,
      parentItemID: attachment.parentItemID,
      itemType: 'attachment',
      itemTypeID: attachment.itemTypeID,
      fileExists,
      attachmentContentType: attachment.attachmentContentType || this.safeGetField(attachment, 'contentType'),
      contentType: attachment.contentType || attachment.attachmentContentType || this.safeGetField(attachment, 'contentType'),
      // The text itself is deliberately NOT carried: a scan holds every snapshot at once, and on a
      // 390,000-record library that was 25.25 GiB of strings. Its consumers want a fingerprint and
      // a length, so hydration derives both here and drops the text.
      textSignals: this.PaperReconcilerCore.attachmentTextSignals(attachmentText),
      // The supplementary recogniser reads `_suppN` and the media extensions off the filename, and
      // without this the snapshot had none -- so those two signals would have been dead on a real
      // library while passing against any fixture that set the field itself.
      filename: this.safeGetAttachmentFilename(attachment),
      size,
      fields: {
        title: this.safeGetField(attachment, 'title'),
        url: this.safeGetField(attachment, 'url'),
        accessDate: this.safeGetField(attachment, 'accessDate'),
        note: this.safeGetField(attachment, 'note')
      },
      tags: this.safeGetTags(attachment)
    };
  },

  // Zotero's attachmentFilename returns undefined for a non-attachment and '' when there is no
  // stored path, which is every linked URL (xpcom/data/item.js:3601). For a linked file it ends in
  // PathUtils.filename(), which throws on the relative paths some ancient libraries still carry --
  // Zotero's own comment there says so -- hence the guard rather than a bare read.
  safeGetAttachmentFilename(attachment) {
    try {
      const value = attachment?.attachmentFilename;
      return typeof value === 'string' ? value : '';
    } catch (_error) {
      return '';
    }
  },

  safeGetField(item, field) {
    try {
      return typeof item.getField === 'function' ? item.getField(field) || '' : item[field] || '';
    } catch (_error) {
      return '';
    }
  },

  // Zotero's getField base-maps only when asked for it: without the third argument it looks up
  // the bare `publicationTitle` id and returns '' when the item's type does not hold that exact
  // field (xpcom/data/item.js:272-287). Measured against schema version 44, that is 37 of 40 item
  // types -- ten of which DO have a venue, under another name (proceedingsTitle, bookTitle,
  // websiteTitle, programTitle, ...). So the scan was reading '' for a conferencePaper that has a
  // venue and reporting it missing. Ask for the mapping.
  safeGetVenue(item) {
    try {
      if (typeof item.getField !== 'function') return item.publicationTitle || '';
      return item.getField('publicationTitle', false, true) || '';
    } catch (_error) {
      return '';
    }
  },

  // The name this item's type gives its venue, or '' for a type that has none -- 27 of the 40.
  // This is what stops the scan asking a book, a patent or a thesis for a journal name, and it
  // keeps Zotero's type table in Zotero rather than copying it into the core.
  venueFieldFor(item) {
    try {
      const itemFields = Zotero.ItemFields;
      if (!itemFields?.getFieldIDFromTypeAndBase || !itemFields?.getName) return '';
      const fieldID = itemFields.getFieldIDFromTypeAndBase(item.itemTypeID, 'publicationTitle');
      return fieldID ? itemFields.getName(fieldID) || '' : '';
    } catch (error) {
      Zotero.debug(`Paper Reconciler venue field lookup failed for ${item?.key}: ${error}`);
      return '';
    }
  },

  safeGetItemTypeName(item) {
    try {
      if (typeof item.itemType === 'string' && item.itemType) return item.itemType;
      return Zotero.ItemTypes?.getName?.(item.itemTypeID) || '';
    } catch (_error) {
      return '';
    }
  },

  safeGetTags(item) {
    try {
      return typeof item.getTags === 'function' ? item.getTags() || [] : item.tags || [];
    } catch (_error) {
      return [];
    }
  },

  // Each creator as Zotero 10 stores it -- getCreators returns firstName, lastName, fieldMode and
  // creatorTypeID (xpcom/data/item.js:1361) -- with the type's name in place of its id, because
  // core reads `creatorType` and cannot look an id up. The stored shape rather than getCreatorsJSON
  // is kept on purpose: core's title route reads lastName and fieldMode, which is what a live item
  // hands Reconcile Duplicates, so the scan and that command read one shape.
  //
  // Every failure is caught, as the getters above catch theirs: one record whose creators cannot
  // be read must not abort a scan of the library. It is logged and reported as unread.
  // Most Detailed counts the fields an item uses, as zoplicate counts them: Zotero's getUsedFields
  // (item.js:321-326 at 10.0.9), which needs the item's data loaded. 0 when it cannot be read, so an
  // unread item is never the most detailed.
  safeUsedFieldCount(item) {
    if (typeof item.getUsedFields !== 'function') return 0;
    try {
      return item.getUsedFields(false).length;
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not count the fields of ${item?.key}: ${error}`);
      return 0;
    }
  },

  // The SQL part of the stored multipart date, read unformatted (getField(field, true),
  // xpcom/data/item.js:300-305) through Zotero's own Zotero.Date.multipartToSQL (zotero/utilities
  // 1dd38e27, date.js:690-700): "2026-05-00" for May 2026. '' when it cannot be read, which a
  // merge then compares as typed.
  safeDateSQL(item) {
    try {
      return Zotero.Date.multipartToSQL(item.getField('date', true));
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not read the stored date of ${item?.key}: ${error}`);
      return '';
    }
  },

  // Each cited field of the item's type beyond the merge's own, under the type's own name, as
  // safeGetField reads a field: '' for one that cannot be read.
  safeCitedFields(item) {
    const fields = this.PaperReconcilerCore.citedFieldsBeyondMerge(this.safeGetItemTypeName(item));
    return Object.fromEntries(fields.map((field) => [field, this.safeGetField(item, field)]));
  },

  safeGetCreators(item) {
    if (typeof item.getCreators !== 'function') return Array.isArray(item.creators) ? item.creators : undefined;
    let creators;
    try {
      creators = item.getCreators() || [];
    } catch (error) {
      Zotero.debug(`Paper Reconciler could not read the creators of ${item?.key}: ${error}`);
      return undefined;
    }
    return creators.map((creator) => ({
      creatorType: Zotero.CreatorTypes?.getName?.(creator.creatorTypeID) || '',
      firstName: creator.firstName || '',
      lastName: creator.lastName || '',
      fieldMode: Number(creator.fieldMode) || 0
    }));
  },

  safeGetCollections(item) {
    try {
      return typeof item.getCollections === 'function' ? item.getCollections() || [] : item.collections || [];
    } catch (_error) {
      return [];
    }
  }
};

// Helpers the plugin object's methods call; declared here, below it, and hoisted.
// The shared namespace's missing members, or the namespace itself when there is none.
function missingCoreMembers(core, requiredCoreMembers) {
  // Report the namespace once rather than every member of it.
  if (!core || typeof core !== 'object') return ['PaperReconcilerCore'];
  // Presence, not function-ness. The criterion is that a module destructured the name off this
  // namespace at load time, and a missing CONSTANT is just as fatal as a missing function --
  // `new Set(MERGE_UPDATE_FIELDS)` on undefined throws exactly as calling an absent function does.
  // Testing for a function could never be satisfied by the three constants the list carries, so
  // the test disagreed with the criterion it enforced.
  return requiredCoreMembers.filter((name) => core[name] === undefined).map((name) => `PaperReconcilerCore.${name}`);
}

// The undo record of an object's creation: one change of `deleted` from true to false, under the
// object's own type (stageUndoOfCreation says why). An object naming no type is refused, since Undo
// could not find it again.
function creationUndoRecord(object) {
  if (typeof object?.objectType !== 'string' || !object.objectType) {
    throw new Error(`cannot stage the creation of ${object?.key || 'an object'} for Undo: it names no object type`);
  }
  return {
    objectType: object.objectType,
    id: object.id,
    libraryID: object.libraryID,
    key: object.key,
    fields: { deleted: { old: true, new: false } }
  };
}

// The add-on manager's startup service, through whichever component globals the host defines.
function addonManagerStartup() {
  const componentClasses = typeof Components !== 'undefined' ? Components.classes : (typeof Cc !== 'undefined' ? Cc : null);
  const componentInterfaces = typeof Components !== 'undefined' ? Components.interfaces : (typeof Ci !== 'undefined' ? Ci : null);
  return componentClasses?.['@mozilla.org/addons/addon-manager-startup;1']
    ?.getService?.(componentInterfaces?.amIAddonManagerStartup);
}

/**
 * The apply progress window's bars: one per rule among the selected actions, in the order the
 * selection first reaches each rule, each keyed as the preview keys its rules and labelled by the
 * rule's label alone.
 *
 * @param {object} plan the repair plan
 * @param {string[]} selectedActionIDs the actions about to be applied
 * @param {function(object): string} ruleOf an action's rule, `ruleNameOf`
 * @returns {{id: string, label: string, total: number}[]}
 */
function progressGroups(plan, selectedActionIDs, ruleOf) {
  const actions = new Map((plan.actions || []).map((action) => [action.id, action]));
  const groups = new Map();
  for (const id of selectedActionIDs) {
    const action = actions.get(id);
    if (!action) continue;
    const group = groups.get(ruleOf(action)) || { id: ruleOf(action), label: action.label || 'Repair', total: 0 };
    group.total += 1;
    groups.set(group.id, group);
  }
  return [...groups.values()];
}

/**
 * An apply's outcomes, onto its progress window: a change started, a change finished, and -- once
 * the apply is over -- each file rename a change listed that was not made, with why. A change is
 * named by its first record; a rename by the record whose file it is, which for a merge is the
 * record kept, and need not be the first. That change was counted when it finished; a rename is
 * listed, never counted.
 *
 * @param {object} progress openRunProgressWindow's handle
 * @param {object} describers ruleOf(action), recordTitle(itemRef), describeRename(rename)
 * @returns {function(object): void} the runtime's reportProgress
 */
function applyProgressReporter(progress, { ruleOf, recordTitle, describeRename }) {
  return ({ phase, action, result }) => {
    if (phase === 'started') progress.started(ruleOf(action));
    if (phase === 'finished') {
      progress.finished(ruleOf(action), { status: result.status, title: recordTitle(action?.itemRefs?.[0]), reason: result.error || result.reason || '' });
    }
    if (phase !== 'renamed') return;
    for (const rename of (result.fileRenames || []).filter((made) => !made.renamed)) {
      progress.renameNotMade({ title: recordTitle(rename.recordRef), reason: describeRename(rename) });
    }
  };
}

/**
 * What a run's last line adds about the file renames the preview listed and the apply did not
 * make: how many, and each reason once, with how many it held when more than one. Nothing when
 * every listed rename was made.
 *
 * @param {object} summary applyRepairPlan's summary
 * @returns {string}
 */
function renamesNotMadeLine(summary) {
  const notMade = summary.renamesNotMade || [];
  if (!notMade.length) return '';
  const byReason = new Map();
  for (const { reason } of notMade) byReason.set(reason, (byReason.get(reason) || 0) + 1);
  const reasons = [...byReason].map(([reason, n]) => (n > 1 ? `${reason}: ${n}` : reason));
  return ` Files not renamed: ${notMade.length} (${reasons.join('; ')}).`;
}

function promptPreviewLine(view, index) {
  const finding = view.findings?.[0];
  const parts = [`${index + 1}. [${view.risk}] ${view.label}`, `   ${view.refSummary}`, `   ${view.changeSummary}`];
  if (finding?.detail) parts.push(`   why: ${finding.detail}`);
  return parts.join('\n');
}

// What the prompt could not show: the actions past its limit, and a scan that was cut short.
function promptPreviewNotes(plan, views) {
  const notes = [];
  if (plan.actions.length > views.length) {
    notes.push(`${plan.actions.length - views.length} more actions not shown.`);
  }
  if (plan.summary?.truncated || plan.truncated) {
    notes.push('Scan results were truncated. Narrow the scope or raise the scan limits in preferences.');
  }
  return notes;
}

function promptPreviewHeader(plan) {
  return `Paper Reconciler repair preview\nIssues: ${plan.summary?.issueCount ?? 0}; Actions: ${plan.summary?.actionCount ?? 0}`;
}

// The prompt's answer as action ids, resolved against exactly the list it showed: numbers name the
// actions printed with them, "all" or "*" every one, and a blank answer none.
function actionsNamedInAnswer(answer, shown) {
  const raw = `${answer || ''}`.trim();
  if (!raw) return [];
  if (raw.toLowerCase() === 'all' || raw === '*') return shown;
  const indexes = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isInteger(value) && value >= 1 && value <= shown.length);
  return [...new Set(indexes)].map((index) => shown[index - 1]);
}

// The preview dialog's answer, or null when there is none to use -- no dialog, one that failed, or
// one that never opened -- so the caller falls back to the prompt.
async function repairDialogAnswer(host, plan, dismissed) {
  if (typeof host.openRepairPlanDialog !== 'function') return null;
  try {
    const selected = await host.openRepairPlanDialog(plan, {
      rootURI: host.rootURI,
      chromeURI: host.chromeURI,
      dismissed,
      windowServices: hostWindowServices()
    });
    // A cancel arrives here as an answer with nothing selected and is returned as one. Only a
    // null -- a dialog that never opened -- reaches the prompt, which is a second preview and must
    // never follow a preview the user has just cancelled.
    if (selected?.cancelled) return { selected: [], dismissed: [], restored: [] };
    if (selected && Array.isArray(selected.selected)) {
      return { selected: selected.selected, dismissed: selected.dismissed || [], restored: selected.restored || [] };
    }
  } catch (error) {
    Zotero.debug(`Paper Reconciler repair dialog failed; falling back to prompt: ${error}`);
  }
  return null;
}

function hostWindowServices() {
  return {
    Services: typeof Services !== 'undefined' ? Services : null,
    Zotero
  };
}

function hasItemSchemaApi(itemTypes, itemFields) {
  return Boolean(itemTypes?.getID && itemFields?.getItemTypeFields && itemFields?.getName);
}

// Zotero's item-type and field tables, answering in field names.
function zoteroTypeSchema(itemTypes, itemFields) {
  const fieldName = (fieldID) => (fieldID ? itemFields.getName(fieldID) : null);
  return {
    itemTypeFields: (type) => {
      const typeID = itemTypes.getID(type);
      if (!typeID) return [];
      return (itemFields.getItemTypeFields(typeID) || []).map(fieldName).filter(Boolean);
    },
    baseIDFromTypeAndField: (type, field) => fieldName(
      itemFields.getBaseIDFromTypeAndField?.(itemTypes.getID(type), field)
    ),
    fieldIDFromTypeAndBase: (type, base) => fieldName(
      itemFields.getFieldIDFromTypeAndBase?.(itemTypes.getID(type), base)
    )
  };
}

// The items selected in the active pane, or null -- after saying so when the pane has none.
function selectedItemsOrAlert() {
  const pane = Zotero.getActiveZoteroPane();
  if (!pane) return null;
  const items = pane.getSelectedItems();
  if (!items?.length) {
    Zotero.alert(null, 'Paper Reconciler', 'Select at least one item first.');
    return null;
  }
  return items;
}

// Zotero's own rename module, read when a rename is made (renameFiles.mjs, Zotero 10.0.6). A plugin
// scope may lack ChromeUtils, so the main window's is the fallback, as Zotero's own windows have it.
function zoteroRenameFiles() {
  const chromeUtils = typeof ChromeUtils !== 'undefined' ? ChromeUtils : Zotero.getMainWindow()?.ChromeUtils;
  return chromeUtils.importESModule('chrome://zotero/content/renameFiles.mjs');
}

function selectionScope(items) {
  return { kind: 'selection', libraryID: items[0]?.libraryID ?? null, itemCount: items.length };
}

// The update's runtime: its lookups, the host's schema and field resolution, and the hooks the
// apply writes through.
function openAlexUpdateRuntime(host) {
  return {
    ...host.readApplyYieldOptions(),
    overwrite: true,
    showReplacements: host.readHealthOptions().showReplacements,
    // A free OpenAlex key raises the daily budget tenfold and the rate limit from 10 to 30
    // requests a second; blank is still a working, slower request.
    fetchOpenAlexMetadataForItem: (metadata) => host.PaperReconcilerCore.fetchOpenAlexMetadataForItem(metadata, {
      apiKey: host.getPref('openAlexApiKey', ''),
      timeoutMs: host.readRequestTimeoutMs()
    }),
    // Only supplied when there is a USPTO key, so without one a patent takes the OpenAlex path
    // exactly as it did before: no request to USPTO, and no finding implying one failed.
    ...(host.getPref('usptoApiKey', '')
      ? {
        fetchPatentMetadataForItem: (item) => host.PaperReconcilerCore.fetchUsptoPatentMetadata(
          host.PaperReconcilerCore.getField(item, 'patentNumber') || host.PaperReconcilerCore.patentNumberFrom(item),
          { apiKey: host.getPref('usptoApiKey', ''), timeoutMs: host.readRequestTimeoutMs() }
        )
      }
      : {}),
    // What a preprint cannot hold and a journal article can, read from the host. Without it the
    // preview has no honest wording for a type change, so none is offered -- which is the
    // product rule, not a degradation.
    itemTypeSchema: host.itemTypeSchema(),
    resolveField: (item, field) => host.resolveZoteroField(item, field),
    resolveItemTypeID: (typeName) => host.resolveZoteroItemTypeID(typeName),
    runTx: (fn) => host.runZoteroTransaction(fn),
    stageUndoAction: (action, actionArgs) => host.stageUndoAction(action, actionArgs),
    discardUnsavedChanges: (items) => host.discardUnsavedChanges(items),
    ...host.noticeDeliveryRuntime()
  };
}

// A lookup command's progress window: one bar per outcome, each out of every item looked up, and
// the failed lookups listed with their message. Its Stop is the lookups' cancel.
function lookupProgressWindow(host, items, { title, outcomes, describe }) {
  return typeof host.openRunProgressWindow === 'function'
    ? host.openRunProgressWindow({
      title,
      groups: outcomes.map(({ id, label }) => ({ id, label, total: items.length })),
      total: items.length,
      estimate: false,
      describe,
      rootURI: host.rootURI,
      chromeURI: host.chromeURI,
      windowServices: hostWindowServices()
    })
    : null;
}

// A lookup's outcome, onto the progress window when there is one.
function lookupProgressReporter(progress, outcomes) {
  return ({ item, status, message } = {}) => {
    if (!progress) return;
    if (status === 'checking') {
      progress.setMessage(message || '');
      return;
    }
    const outcome = outcomes.find((candidate) => candidate.id === status);
    progress.finished(outcome ? outcome.id : null, { status, title: openAlexItemTitle(item), reason: message || '' });
  };
}

// The item's attachments, each indexed for the apply and snapshotted onto the item's snapshot.
async function addAttachmentSnapshots(host, snapshot, item, itemByRef, options) {
  for (const attachmentID of host.childAttachmentIDs(item)) {
    const attachment = Zotero.Items?.get?.(attachmentID);
    if (!attachment?.key) continue;
    itemByRef.set(
      host.PaperReconcilerCore.itemRefKey(host.PaperReconcilerCore.itemRef(attachment)),
      options.storeLiveItems === false ? attachment.id : attachment
    );
    snapshot.attachments.push(await host.zoteroAttachmentToHealthSnapshot(attachment, options));
  }
}

function install() { }
function uninstall() { }
function startup(data, reason) { return PaperReconciler.startup(data, reason); }
function onMainWindowLoad(data, reason) { return PaperReconciler.onMainWindowLoad(data, reason); }
function onMainWindowUnload(data, reason) { return PaperReconciler.onMainWindowUnload(data, reason); }
function shutdown(data, reason) { PaperReconciler.shutdown(data, reason); }
