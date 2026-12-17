# Menu labels, registered on each main window by insertFTLIfNeeded.

preflight-menu-root =
    .label = Preflight

preflight-menu-update-openalex =
    .label = Update Metadata from OpenAlex

preflight-menu-check-doi-registration =
    .label = Check DOI Registration

preflight-menu-reconcile-duplicates =
    .label = Reconcile Duplicates

preflight-menu-scan-selection =
    .label = Scan Selected Items

preflight-menu-scan-collection =
    .label = Scan Current Collection

preflight-menu-scan-library =
    .label = Scan Current Library

# Undo labels for repairs this plugin applies. These are formatted through the
# Zotero.ftl bundle rather than a window, because that is where Zotero builds
# the Edit menu's "Undo <action>" entry, so the file is registered on both.
# The message ids here must match the ones staged by the repair runtimes.

preflight-undo-repair-metadata = { $count ->
    [one] Preflight Repair
   *[other] Preflight Repair of { $count } Items
}

preflight-undo-merge-duplicates = { $count ->
    [one] Preflight Duplicate Merge
   *[other] Preflight Duplicate Merge of { $count } Items
}
