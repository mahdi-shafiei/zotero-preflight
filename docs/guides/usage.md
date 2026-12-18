# Using Preflight

Every command works the same way: it scans, opens a **preview**, and waits. **Nothing is written
to your library until you select changes in the preview and press Apply Selected.** Cancel, or close
the preview, and nothing changes. Some findings only report a problem; those have no checkbox at all
and can never be applied.

To install the plugin first, see the [setup guide](setup.md).

![A scan turns records into findings. A finding either proposes a change or only reports. Each rule lists its first rows. The preview shows changes to review, report-only findings, and previously dismissed findings. Only selected changes are written, when you press Apply Selected.](images/how-a-scan-decides.svg)

## The six commands

Right-click any record and open **Preflight**:

| command | what it looks at |
| --- | --- |
| [Scan Selected Items](#scan-selected-items) | the records you selected |
| [Scan Current Collection](#scan-current-collection) | every record in the selected collection |
| [Scan Current Library](#scan-current-library) | every record in the selected library |
| [Reconcile Duplicates](#reconcile-duplicates) | duplicate groups among the records you selected |
| [Update Metadata from OpenAlex](#update-metadata-from-openalex) | what OpenAlex holds for the records you selected |
| [Check DOI Registration](#check-doi-registration) | whether doi.org knows the DOIs of the records you selected |

https://github.com/user-attachments/assets/fe2ad261-8584-42b7-a546-e718423ad930

*Reconcile Duplicates asks arXiv, Update Metadata from OpenAlex asks OpenAlex, and Check DOI
Registration only reports; each ends in the same preview. GitHub plays the recordings in this guide
in place; elsewhere the link opens them.*

The screenshots come from a throwaway library of ten well-known papers, so every preview here is
short. A real library is far larger. Scanning one of 184,802 records found 599,304 actions, which
is why the preview groups them and lists each rule a page at a time.

## The preview

https://github.com/user-attachments/assets/a1f71725-6045-4e1e-a6c3-9e7c7b8ae688

*Each row says what it would write and why the change is safe; a merge names the record it keeps and
the values it fills in, and review rows start unticked.*

![The preview: filters by category, risk and text above a tree of rules on the left, and the selected row's detail on the right](images/usage-preview.png)

- **Changes to review** come first. Each line is a rule, with how many of its rows you have
  selected. Open a rule to list its rows, then select a row to see what it would write.
- **safe** and **review** describe each change. Safe changes that write something arrive selected,
  and **Select Safe** selects them again; review changes never do. A merge is safe only when the
  DOI's registrar shows the records are one paper and nothing identifying disagrees; the detail pane
  says why it is safe, or what leaves it for review. Only a rule whose every row is safe offers one checkbox
  for the whole rule. A review rule is selected row by row.
- **Reported only, nothing to apply** holds findings to fix by hand. Its rows have no checkbox.
- **Previously dismissed** appears when you have dismissed findings before. Select **Restore** in
  the detail pane to have scans report one again; a restored finding is never applied from here.
- The **detail pane** shows the record, what the change would write, why the scan proposes it,
  and a checkbox to dismiss the finding.
- The **filters** above the tree narrow it by category, by risk, and by text in a row's title,
  values or rule. **Report only** shows the findings with nothing to apply. A filter only hides
  rows: a selected row it hides stays selected, is counted in the line above the buttons, and is
  written by **Apply Selected**. Choose **All categories** and **All risks** and clear the text to
  see every row again.
- The line above the buttons always says how many changes are selected, and that nothing is written
  until you press **Apply Selected**.

https://github.com/user-attachments/assets/0cedc42c-c117-471b-9937-e25f800d91f4

*Narrowing the preview to merges, ticking one, and going back to all categories: the merge is still
selected.*

The buttons:

| button | what it does |
| --- | --- |
| Select Safe | selects the safe changes that write something |
| Deselect All | clears every selection |
| Cancel | closes the preview. Nothing is written, dismissed or restored |
| Dismiss Selected | records the findings you selected to dismiss, and applies nothing |
| Apply Selected | writes the selected changes. Any dismissals and restores you selected are recorded with them |

https://github.com/user-attachments/assets/d5918387-3d40-4089-9c65-6d71d45e8c9d

*Apply Selected writes only the selected changes: three copies become one complete record, and the
others go to the Trash.*

https://github.com/user-attachments/assets/0eaf2ed6-494f-4c42-a820-35ab6a5157ed

*Edit, Undo takes the merge back, and the three records return.*

Each applied change is its own entry in Zotero's **Undo**. Zotero keeps the last 100 entries by
default (its `undoHistory.steps` preference, in the Config Editor), so after an apply of more
changes than that, the earliest of them can no longer be undone.

The first change that files a record into the review collection, "Preflight Review", creates
the collection when the library has none. While that change can still be undone, undoing it puts the
collection in the Trash, since Zotero can undo a change to a collection but not its creation, and the
Trash empties it after 30 days unless you changed that setting. A subcollection you made inside it
goes to the Trash with it, and **Redo** does not take that subcollection out: restore it from the
Trash. A record you created while the collection was selected is filed into it with no Undo entry of
its own; the record stays in your library, but that filing is lost when the Trash empties. If a later
scan creates the collection again before you restore the first one, the library holds two of that
name, and the review change then asks you to rename one.

Applying renames only the files the preview lists. By default Zotero renames a record's file when
the record's metadata changes and the file is still named from that metadata. Where a change would
do that, its row says so: *rename the file "Smith - 2024 - Title - ProQuest.pdf" to "Smith - 2024 -
Title.pdf" as Zotero names files*. The plugin makes that rename with Zotero's own file rename after
the change is written, and Zotero's **Undo** for the change renames the file back. Where the rename
also gives the file Zotero's automatic title, because its title was its old name, the row says so,
and Undo keeps that title. A file you named yourself is never renamed, and nothing is renamed when **Automatically rename
files** is off in Zotero's file renaming settings, or when Zotero's hidden
`autoRenameFiles.onMetadataChange` preference is.

A rename Zotero would make is held back, and the row says why, when:

- the change moves, merges or edits attachments, so which file is the record's main one is only
  known once the change is applied (most merges of a record that has its own files);
- the file is not on this computer, or cannot be edited in its library;
- another file of the new name is already in its folder, where Zotero would add " 2" to the name
  (a new name that differs from the file's own only in capital letters is not another file);
- more than one change in the preview would rename the same file, whether or not you tick both.

A listed rename is checked again just before it is made, after its change is written. If it can
no longer be made -- the file has gone, a file of the new name has appeared, or the file's title has
changed so that the rename would give or withhold the automatic title differently from the row -- or Zotero renames
the file to another name, the change stays applied and the rename is reported: the progress window
lists it under *N files not renamed* with the record and why, and the run's last line ends *Files not
renamed: N* with each reason. A file is never given a name the row did not show, and a record never
names a file that is not there. One race is Zotero's own: a rename that changes only capital
letters replaces a file spelled exactly so if one appears in the moment between the check and the
move, because Zotero's rename overwrites for such a change. Pressing **Stop** also stops the renames:
those not yet made are reported the same way, including those of the change that was running when
you pressed it. So does an apply that stops because a failed change could not be put back.

Use **Rename File from Parent Metadata** to rename such a file yourself. Undo is Zotero's: it
holds the last 100 changes and is cleared when a sync brings in changes from elsewhere. **Redo** is
Zotero's too, and it applies Zotero's own renaming rule, not the preview's: redoing a change whose
rename was held back can rename the file, and where the new name is taken Zotero adds " 2" to it. Other
add-ons that rename files when a record changes are not covered by this.

A rule the scan cut lists its first rows and says *"The scan found 14,286; the preview lists the
first 5,000"*. The setting that sets that number is in the [setup guide](setup.md#scan-limits).

## Scan Selected Items

1. Select the records to check, right-click one, and choose
   **Preflight → Scan Selected Items**.

   ![The item context menu with Scan Selected Items highlighted](images/usage-menu.png)

2. The preview opens. Nothing has been written. Open a rule, select a row, and read the detail
   pane. Here the merge keeps one copy of a paper and moves the other to the Trash.

3. Select the changes you want. The two safe changes arrived selected; the merge is selected by hand.

   ![The merge row selected, with the detail pane showing which record is kept and which is trashed](images/usage-merge-ticked.png)

4. Press **Apply Selected**. Only the selected changes are written, each on its own, and a summary
   says how many were updated, skipped or failed. A merged duplicate goes to the Trash, not away.

   ![The summary after applying: three updated, none skipped, none failed](images/usage-applied.png)

### Findings that only report

Open **Reported only, nothing to apply** to see what the scan found and cannot fix for you, such as
a record with no DOI. These rows have no checkbox, so selecting everything else still cannot apply them.
Fix the record by hand, or dismiss the finding so the next scan stops reporting it.

![A report-only row selected: no checkbox on any of its rows, and the detail pane says nothing is to apply](images/usage-report-only.png)

https://github.com/user-attachments/assets/934568e6-68ac-4fea-a3bf-aac5bbd9bbb5

*Dismissing a report-only finding: the next scan keeps it apart, under Previously dismissed, with
Restore.*

## Scan Current Collection

https://github.com/user-attachments/assets/b4fa7dbf-3bff-4422-b297-c40158fa93e7

*Scan Current Collection from the right-click menu: the scan only reads, and its findings land in
one preview, with report-only findings listed and never written.*

Select a collection in the left pane, right-click any record in it, and choose
**Scan Current Collection**. The preview is the same as above, over every record in the
collection.

![The context menu with Scan Current Collection highlighted](images/usage-menu-collection.png)

![The preview for a collection scan](images/usage-collection-preview.png)

Zotero 10 lets you select several collections at once. A scan covers one, so with more than one
selected it stops and says so rather than guessing which you meant.

## Scan Current Library

Select a library in the left pane, right-click any record, and choose **Scan Current Library**.
It loads the library in batches so Zotero stays responsive, then opens the same preview. As with
collections, select one library at a time.

![The context menu with Scan Current Library highlighted](images/usage-menu-library.png)

This is the scan where the per-rule caps matter: a large library finds more than any preview could
list, so each rule lists its first rows and says how many it found.

A scan that finds nothing says so rather than ending silently.

## Reconcile Duplicates

Select the records you suspect are duplicates and choose **Reconcile Duplicates**. It looks the
records up at arXiv one at a time, then previews what it would merge.

![The context menu with Reconcile Duplicates highlighted](images/usage-menu-reconcile.png)

Not every group of look-alike records is a plain merge. Here an arXiv preprint and its conference
version share a title and an arXiv id. A preprint beside its published version is offered in its
own category, **Merges**, as *Merge the preprint into its published version*:

- the published record is kept, and keeps its item type;
- the preprint goes to the Trash;
- the preprint's DOI, repository and archive ID go into the merge's note, "Values from merged
  records", under a "Preprint version" heading, since the published record has its own DOI and no
  field for the others;
- the published record gains Zotero's own `arXiv:` line in Extra, if it has none;
- in a library scan, a preprint PDF titled just "PDF" that moves beside the published record's own
  PDF is titled "Submitted Version", so the two can be told apart.

Zotero's **Undo** takes a merge back. A note the merge wrote goes to the Trash rather than away,
since Zotero can undo a change to an item but not its creation; the Trash empties it after 30 days
unless you changed that setting. It goes there even if you edited it after the merge, since Zotero
saves a note's edits outside its Undo history; restore it from the Trash to keep your edits.

The offer is safe only when a registrar states that the preprint is a version of the published
record and each record is its own DOI's paper. Otherwise it is for review, and says why. Here the
two records share one arXiv id rather than holding a DOI each, so the offer is for review:

![The preprint offered as a merge into its conference version, for review, with the values the note keeps](images/usage-reconcile-preview.png)

A health scan offers the same merge, under its own rule:

![The same pair in a scan's preview, under Merge the preprint into its published version](images/usage-withheld.png)

Two merge offers that share a record are joined into one group and judged as one, since two
offers over one record cannot both apply. When only part of that group is safe, the safe part is
offered first and the whole group is listed under **Reported only**, as *Duplicate records needing
review*; apply the safe merge and scan again, and the records left are checked again.

How the scan decides:

![The four checks a group of duplicates goes through before it is offered as a merge](images/why-a-merge-is-withheld.svg)

## Update Metadata from OpenAlex

Select records and choose **Update Metadata from OpenAlex**. A progress window lists each record as
it is looked up, grouped by what happened, with the selected record's full message beside it.
**Cancel** stops the lookups; whatever was not checked is left alone.

![The context menu with Update Metadata from OpenAlex highlighted](images/usage-menu-openalex.png)

![The progress window: a progress bar, the records grouped by status, and the selected record's message](images/usage-openalex-progress.png)

When the lookups finish, the preview opens with the field changes OpenAlex suggests. By default
it fills blank fields, and replaces a value only in three cases: a title OpenAlex has in full where
the record holds a shortened one, a venue that still reads as a placeholder such as "arXiv", and an
author list OpenAlex has longer. The setup guide shows the setting that proposes every
replacement. Each is still a row you select.

A change arrives selected only when OpenAlex's record is plainly the record's own paper. A record
found by searching its title arrives unselected, and so does one whose title is too short to confirm
its DOI, such as a tool name. A title too short to identify a paper is not matched at all unless an
author agrees. When the record's DOI leads to a work with a different title, nothing is offered from
it: the row reports "DOI record has a different title", because the DOI or the title belongs to
another paper.

These screenshots were taken without an OpenAlex API key, and OpenAlex rate-limited every lookup
(HTTP 429). The preview reports each failed lookup and writes nothing.

![The preview after rate-limited lookups: each one reported, nothing to apply](images/usage-openalex-preview.png)

## Check DOI Registration

Select records and choose **Check DOI Registration**. Each record's DOI is asked about at doi.org,
one at a time and a DOI shared by several records once, and a progress window counts the records
registered, registered nowhere, not checked, and without a DOI.

A DOI can look right and still name nothing: a DOI cut short (`10.1038/nmeth`), an id a site prints
in a DOI's place, or a DOI announced and never deposited. No pattern can tell these from a real DOI,
so the check asks the registry. The preview then reports each record whose DOI doi.org has no
record of, as "DOI is registered nowhere". A lookup that fails, because doi.org was busy or out of
reach, is reported as "DOI registration could not be checked" and says nothing about the DOI.

Every row is report-only: fix the record by hand, or dismiss the finding.
