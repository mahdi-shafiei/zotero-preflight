# Menu labels, registered on each main window by insertFTLIfNeeded.

paper-reconciler-menu-root =
    .label = Paper Reconciler

paper-reconciler-menu-update-openalex =
    .label = Update Metadata from OpenAlex

paper-reconciler-menu-check-doi-registration =
    .label = Check DOI Registration

paper-reconciler-menu-reconcile-duplicates =
    .label = Reconcile Duplicates

paper-reconciler-menu-scan-selection =
    .label = Scan Selected Items

paper-reconciler-menu-scan-collection =
    .label = Scan Current Collection

paper-reconciler-menu-scan-library =
    .label = Scan Current Library

# Undo labels for repairs this plugin applies. These are formatted through the
# Zotero.ftl bundle rather than a window, because that is where Zotero builds
# the Edit menu's "Undo <action>" entry, so the file is registered on both.
# The message ids here must match the ones staged by the repair runtimes.

paper-reconciler-undo-repair-metadata = { $count ->
    [one] Paper Reconciler Repair
   *[other] Paper Reconciler Repair of { $count } Items
}

paper-reconciler-undo-merge-duplicates = { $count ->
    [one] Paper Reconciler Duplicate Merge
   *[other] Paper Reconciler Duplicate Merge of { $count } Items
}
