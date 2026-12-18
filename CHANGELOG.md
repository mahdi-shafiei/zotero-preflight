# Changelog

All notable project changes are tracked here. The project is still pre-release and targets Zotero 10 only.

## Unreleased

## 0.5.2 - 2026-12-17

### Added

- **Preflight is licensed under the GNU Affero General Public License, version 3 or (at your
  option) any later version.** The full text is in `LICENSE`.

### Changed

- **The plugin is now Preflight for Zotero, formerly Paper Reconciler.** The menus, windows,
  settings pane and review collection carry the new name, and releases are published as
  `zotero-preflight.xpi` from the `zotero-preflight` repository. The add-on ID is now
  `zotero-preflight@mahdi-shafiei.github.io`, so Zotero treats Preflight as a different plugin: an
  installed Paper Reconciler does not update to it. Remove Paper Reconciler, install Preflight, and
  enter the OpenAlex and USPTO API keys again in its settings, which are kept under
  `extensions.preflight.*`. A "Paper Reconciler Review" collection is no longer used; rename it to
  "Preflight Review" to keep filing into it.
- **A release is started by hand from its tag, and publishes the XPI that CI built.** Pushing a
  tag no longer publishes anything. `gh workflow run Release --ref v<version>` runs the whole of CI
  on the tagged commit, checks the version, tag and changelog, and attaches the XPI, checksum and
  `update.json` from CI's Package XPI job; `RELEASING.md` lists the steps. CI ends in one
  `required` check, every workflow pins its actions by commit, and the repository has a security
  policy (`SECURITY.md`) and issue and pull request templates.

## 0.5.1 - 2026-12-17

### Fixed

- **A scan's "Checking for duplicates" bar no longer moves before that check starts.** The check has
  no count, so its bar moves rather than fills; it moved from the moment the window opened, which
  read as duplicates being checked while records were still loading. It is now empty until the check
  starts, moves while it runs, and is full once it is over (it used to empty again then).

## 0.5.0 - 2026-12-11

### Added

- **The preview lists the file renames a fix causes, and the apply makes them.** Zotero renames a
  record's file when its metadata changes and the file is still named from that metadata; since the
  plugin tells Zotero not to do that for its own writes, a fixed title left the file under the old
  name. Each such rename is now on the change's row, made after the change is written with Zotero's
  own rename, and read back; Zotero's Undo for the change renames the file back, and keeps an
  automatic title the rename gave it, as the row says. A rename never uses a name the row did not
  show: a file of the new name that appears before the rename, or a file that goes missing, stops
  it rather than making a " 2" file or a record naming no file. (One race is Zotero's own: a rename
  that changes only capital letters replaces a file spelled exactly so that appears in the moment
  between the check and the move, because Zotero's rename overwrites for such a change.) Nor does a
  rename give or withhold a title other than the row said: a file whose title changed since the
  preview, which changes whether the rename gives it Zotero's automatic title, is not renamed. A
  listed rename the apply could not make -- refused when it is checked again or by Zotero's rename,
  renamed to another name, or left when Stop was pressed or the apply stopped on a failed change it
  could not put back -- is listed in the progress window against the record whose file it is
  (for a merge, the record kept), with why, and the run's last line counts it with each reason; a
  Stop during the renames ends the run as stopped. A rename is held back, with the reason on the
  row, when the change moves or merges attachments, the file is missing or not editable, another
  file already has the new name (a change of capital letters alone does not count), or two changes
  in the preview would rename the same file. A scratch probe of these rules (not this code) over a full library copy, with each file
  checked on disk, counted 146 renames Zotero's rule would make across every change the scan offers:
  24 would be listed (23 title-site-name fixes, 1 merge) and 122 held back because their merge moves
  attachments.

- **A merge corrects the kept record from its DOI's registrar first.** Before a merge offer is
  shown, the scan and Reconcile Duplicates look up the kept record's DOI (or arXiv id) at Crossref
  and DataCite, in batches, a second apart, with no contact details sent. Where that record is
  confirmed to be the paper:
  - a garbled author list (a PDF import's shifted initials) is replaced with the registered one;
  - a placeholder title is replaced with the paper's title;
  - a truncated title is completed;
  - blank journal, volume, issue, pages and date are filled.

  Author lists are compared by surname, so a list written with initials ("Smith, J.") counts as
  the same people, and a surname written in capitals ("WANG") counts as a surname. What is an
  initial follows Zotero's own rule, so an author list written in capitals ("SNOW, TEAM") is not
  mistaken for a garbled one. A correct list is only ever extended with the authors it lacks, never
  re-spelt, so a name the registrar has misspelt or swapped is not written over one the record
  holds correctly.

  A record is corrected only from its own version's registration: a published record holding only
  an arXiv id is not corrected from the preprint's record, whose date is the posting year, and a
  record typed preprint is not corrected from a journal's. The offer then says that the
  registration is another version's, rather than that there was nothing to correct.

  The preview names the registrar each correction comes from, and the offer says what was checked.
  A record holding another version's title takes nothing from the registrar. A registrar that cannot
  be reached corrects nothing, and the offer says so.

- **You choose which record a merge keeps.** A new Merging section in Settings offers the
  choices zoplicate offers, Earliest Added, Latest Added, Latest Modified and Most Detailed, and a
  new default, Latest Correct Version:
  - the record its DOI's registrar confirms field by field (title, authors, year, journal, volume,
    issue and pages, where the record holds them);
  - of those, the one holding the registrar's title, which is the latest version's;
  - then a published record over its preprint;
  - then the most recently added.

  Over a collection of 5,891 records Zotero flags as duplicates, this keeps a different record in
  27 of 269 merge offers: a confirmed record over one with a garbled author list, a wrong year or
  an earlier version's title, and the more recently added of two confirmed records. Whatever is
  kept, the other records' fields, tags, collections, notes and attachments are carried onto it, and
  a record carrying an identifier found on more records than one work can have is never kept. The
  preview says which rule chose the record. A merge you declined whose kept record changes is
  offered again.

- **A merge the DOI's registrar confirms is offered as safe.** Every merge used to be left for
  review. A merge is now marked safe, so it is ticked when the preview opens and by Select Safe,
  when the registrar's record shows the records are one paper and nothing identifying disagrees:
  - no record carries an identifier shared by more records than one work can have;
  - every record holds the same DOI (or arXiv id), and the registrar answered for it;
  - every record is that paper by its own title or authors, not only through another record;
  - no record's authors disagree with the registrar's, and at least one record's agree;
  - every record's year is within one of the registrar's;
  - at least one record matches the registrar's record field by field;
  - the merge drops no citation key, and it does not also merge two copies of a PDF.

  Any condition that fails leaves the offer for review, and the offer says which. Safe and review
  merges stay together under Merge duplicate records. Nothing is written until you apply. Over a
  collection of 5,891 records Zotero flags as duplicates, 126 of 269 merge offers are safe, and
  each was read before this shipped.

- **A preprint beside its published version is offered as a merge, in a new category, Merges.**
  Such a pair used to be reported, and Reconcile Duplicates offered to convert the preprint to the
  published type once arXiv tied the two, leaving a second published record to merge on the next
  scan. Now both the scan and Reconcile Duplicates offer *Merge the preprint into its published
  version*:
  - the published record is kept, whatever the kept-record preference, and keeps its item type
    and its DOI. Two records typed alike are told apart by their DOIs, so a record typed preprint
    that holds a journal's DOI is the one kept;
  - the preprint goes to the Trash, with its tags, collections, notes, attachments and relations
    carried as in any merge;
  - the preprint's DOI, link, date and Extra, and its repository and archive ID, go into the note
    "Values from merged records", under their own heading, "Preprint version";
  - the kept record gains Zotero's own `arXiv: <id> [<category>]` line in Extra, as Zotero's arXiv
    translator writes it on a journal article, unless it already has one;
  - in a library scan, where the preview sees attachments, a preprint PDF moved beside the published
    record's own PDF is titled Zotero's "Submitted Version" when its title is a generic one ("PDF",
    "Full Text", "Full Text PDF"), so the two can be told apart. Each of these is in the preview, and
    one undo takes the merge back with all of them, its note going to the Trash.

  The offer is safe only when both DOIs are registered and a registrar (Crossref or DataCite)
  states that the preprint is a version of the published record, each record's type agrees with its
  DOI and its title or authors show it is that DOI's paper, the published records are of one item
  type, the published record matches its registrar's record, and nothing identifying disagrees.
  Otherwise it is for review, and says which condition failed. In a scan, a pair that shares a
  record with another merge offer is still reported, and says so, because two offers over one
  record cannot both apply. A preprint pair you dismissed while it was reported as *Duplicate
  records needing review* is offered again, as a Merges offer: it is a different finding now.

### Changed

- **Reconcile Duplicates no longer offers to convert a preprint to its published version's type.**
  The merge above replaces it. A record typed wrongly for its own DOI, such as a conference paper
  holding an arXiv DOI, is still offered its type correction.

### Removed

- **The OpenAlex updater that wrote without a preview.** `updateItemsFromOpenAlex` looked records up
  and wrote each one directly, with no plan and nothing shown first. No command called it -- Update
  from OpenAlex goes through the previewed plan -- but it was still loaded and exported. It is gone,
  with the helpers only it used, and a test now fails if any module other than the plan appliers
  (and the harnesses that seed disposable test libraries) calls Zotero's write methods.

### Fixed

- **Undo of "Add to review collection" puts a collection the filing created in the Trash.** The
  first filing creates the review collection ("Paper Reconciler Review") when the library has none,
  and Zotero's Undo records only changes to objects that existed before, so undoing that filing took
  the record out of the collection and left the collection in place. The filing now records the
  collection's creation as a change of its place in the Trash, as Zotero records a trashing: Undo of
  the filing that created it puts it in the Trash, which empties it after 30 days unless that
  setting was changed, and Redo takes it out. A collection that already existed stays where it is.

- **The Zotero end-to-end test refuses every leg that did not run, and no longer counts checks
  that could not fail.** A leg the node tests cannot run passes there, and the host script insisted
  on each one from its own list; the venue, citation-key, preprint-conversion and Undo legs were
  never on it. The driver now names every leg that did not run, and every reading only a host can
  make that a leg went without, and the script refuses a result that names any. Each leg's section
  says whether it ran in one place, and the tests read results in the shape the driver writes. Three checks that held whatever the plugin did are gone: the rolled-back
  record's change flag (a successful save clears it), the stopped scan's empty result (also empty
  when the preview opens and is closed), and "no conversion planned" where Zotero offers no item-type
  schema. The Settings leg now also requires the preference to read as changed once set, which is
  what lets "Restore defaults left no value" fail, and reads the Merging section only once Zotero
  has shown the pane: the controls exist, still hidden and 0 wide, before that.

- **Applying a fix no longer lets Zotero rename a file the preview did not list.** Zotero renames a
  record's PDF when the record's metadata changes, unless the change says skipRenameFile; only an
  item-type change said so, and a later change to the same record in the same apply dropped it.
  Every save the plugin makes now says so. Measured before: applying every Duplicates, Merges and
  title-strip change over a full library copy let Zotero rename 23 files. Zotero's own
  **Rename File from Parent Metadata** still renames them on request.

- **Two merge offers that share a record are offered as one.** The library scan compares records
  within groups that share one value -- a title, a DOI -- so a record in two such groups could be in
  two merge offers, and accepting both merged it in the first and failed the second ("duplicate is
  already deleted"), leaving the third record unmerged. Such offers are now joined into one group, as
  Reconcile Duplicates and Zotero itself group duplicates, and that group is judged like any other:
  offered for review, safe only when every record is confirmed by the registrar, and never offered at
  more than ten records. A preprint beside its published version that shares a record with a
  duplicate offer is now offered with it, where it was reported. Where a joined group can only be
  reviewed, or is refused, but part of it is safe on its own, that part is offered first and the
  group is reported, so joining never turns a safe merge into one left for review; once that merge
  is applied, the next scan checks the records left. Each report says what was offered, and no
  longer that a record "is also in another offer". Over a collection of 5,891 records Zotero
  flags as duplicates, with one set of registrar answers, merge offers go from 1,642 to 1,656: 3
  offers for review are replaced by the joined groups that hold them, 16 joined offers appear, a
  safe merge not offered before is now offered, and no safe offer is lost. Applying every
  Duplicates and Merges change over a full library copy in Zotero 10.0.6, where one merge had
  failed with "duplicate is already deleted", applied 5,242 changes with none failed.

- **Only a record's link and DOI mark it as a preprint, and both are read against the plugin's
  list of preprint servers.** The marker matched server names in the link, the DOI and Extra with a
  regex of its own. Extra is free text -- curation notes, citation-count lines, and the `arXiv:
  <id> [<category>]` line Zotero's arXiv translator writes on the journal article itself -- and
  none of it leads to the preprint, so it is no longer read. The link and the DOI are now asked of
  the same list every other preprint question asks, whose DOI prefixes were each checked against
  the server's registrar: a bioRxiv, openRxiv or Research Square DOI is seen (it names no server),
  researchsquare.com and preprints.org links are seen, and a Zenodo or OSF project DOI is no
  longer taken for a preprint. A link that carries a DOI is judged by that DOI. The marker decides
  the "Published record with preprint provenance" report, and which record a merge keeps when the
  records are otherwise equal. Over a collection of 5,891 records Zotero flags as duplicates,
  the report goes from 788 records to 340: 339 records whose only mention of a preprint server was
  in Extra (333 of them a repair's own log line) and 149 preprints typed as articles (next entry)
  are no longer reported, and 40 records with a real venue whose DOI is the preprint's are
  reported for the first time. No merge offer changes the record it keeps.
- **A preprint server's name, or bioRxiv's publisher, in the venue field is not a venue.** Records
  naming "Cold Spring Harbor Laboratory" as their journal are bioRxiv preprints captured with the
  publisher's name where the journal goes, as "arXiv" is; they are now read as preprints when
  duplicates are classified, and are not reported as published records with preprint provenance.
  Its journals and symposia are still venues. On the collection above, 61 merge offers called such
  a record "the published version" of a preprint of the same work; the record holds the preprint's
  own DOI, and in 9 of them the preprint holds it too. The library scan now reports each as
  duplicate records needing review. Reconcile Duplicates, over the same records, forms 64 such
  groups; where it offered each as a merge, it now offers to correct the record's type from journal
  article to preprint, left for review.
- **A value a registrar's correction replaces is kept.** Before a merge, the registrar's record
  may replace a value of the kept record, such as a placeholder title. The old value was kept
  nowhere; it is now kept in the merge's note, as the record's own value before the correction.
- **A merge no longer loses what the trashed record held.** It kept the survivor's fields and moved
  the attachments and notes, and dropped everything else: the trashed record's tags, its
  collections, its relations, its citation key and the earliest date added. A merge now carries all
  of them, as Zotero's own merge does: it adds the tags (a manual tag on the kept record stays
  manual), files the kept record in the trashed record's collections, keeps the earliest date added
  and the citation key, gives it the trashed record's relations, and records the merge so that
  links and Word, LibreOffice and note citations of the trashed record lead to the kept one. Notes
  move even if they are in the Trash, with their links to the trashed record rewritten. The preview
  says each of these before anything is written, and names any second citation key a merge cannot
  keep.
- **A merge keeps what the trashed record cites.** Where the two records held a field differently,
  the kept record's value survived and the other went to the Trash with its record. A merge now
  keeps every such value in one note on the kept record, "Values from merged records", each under
  its field's name with the record it came from. One undo takes the merge back and puts the note in
  the Trash, and Redo takes it out again: Zotero's Undo records only changes to items that existed
  before, so the merge records the note's creation as a change of its place in the Trash, as Zotero
  records a trashing. The fields are those a reference to a record's type usually cites: printed by
  most of 17 citation styles (Zotero's 15 bundled styles and ISO 690) or required by most citation
  standards (NISO Z39.29, ISO 690, NLM, APA, Chicago, MLA, IEEE, Cite Them Right, DataCite and
  FORCE11) for that type, such as a thesis's university and type, a book's edition, publisher and
  place, a preprint's repository and identifier, and a conference paper's conference name, and an
  editor or translator the kept record lacks. A blank on the kept record is filled from a record of
  the same type instead, as is a date the kept record holds less precisely ("2026" becomes
  "2026-05-14"). Only a real difference is kept: the same title, journal, abstract or date written
  another way is not. The preview lists each value before anything is written. Over a collection
  of 5,891 records Zotero flags as duplicates, 260 of 269 merge offers keep at least one value
  (375 in all, most of them another link or lines of Extra), and 112 fill a blank. Fields no
  reference cites, such as the library catalog, language and rights, still go to the Trash with
  the record.
- **The library scan now reads each record's authors.** It never had, so it disagreed with
  Reconcile Duplicates about the same records:
  - two records with one title and a shared author, and no identifier, were offered for merging by
    Reconcile Duplicates only (109 more offers in a collection of 5,891 records Zotero flags as
    duplicates, every one marked for review);
  - a kept record's garbled author list was not corrected before a merge;
  - every patent was reported as missing its inventor. A patent whose authors could not be read
    is now not reported as missing one either.
- **A few merges you declined are offered again.** Where a merge now carries a citation key, or a
  record holding one is now the one kept, the offer has changed, so it is asked again.

## 0.4.5 - 2026-11-30

### Changed

- **A merge offer says why.** Its Why named only the group's size ("Duplicate group with 2
  records."). It now says what the records share -- the DOI, with its value, the arXiv id, the
  title, the year, the abstract, an author -- and why the kept record is the one kept: it is the
  published one, it carries the DOI, it holds more of the fields a merge keeps, or the records are
  equally complete. Reconcile Duplicates says the same.
- **Each record in the preview says what tells it apart.** Beneath its title: whether a merge keeps
  it or sends it to the Trash, its item type, DOI, the site its link is on, and how many attachments
  it has. A merge's records usually share a title, so before this they read identically.

### Fixed

- **An attachment is named by its file, not its database key.** A merge that keeps one PDF of two
  read "keep attachment 1:2QNFAKE2; trash 1:XYDFAKE2", because the scan keeps an attachment's title
  where the preview did not look. It now reads its file name and size.
- **Two different bioRxiv deposits are no longer offered as one record.** Records titled with a
  placeholder ("bioRxiv", "Preprint") and sharing a landing-page abstract were merged on that
  abstract, because the check that two deposits at one registrar are two works only ran when both
  titles could tell papers apart. It now runs whatever the titles are.
- **A merge never keeps the record carrying an impossible identifier.** When a DOI or arXiv id is
  carried by more records than one work can have, the scan already reports it; a merge still kept
  the record carrying it and sent its clean twin to the Trash, because any DOI outranked none. Such
  a record is now compared without that value, kept last, and never has it carried onto the record
  kept.
- **A preprint beside its published version is no longer a plain merge when both share one type.**
  Two records both typed "preprint", one with an arXiv DOI and one with a journal's, were offered as
  a merge that could trash the published one. They are now reported as a preprint beside a published
  version; when the arXiv-DOI record is typed as a published paper, its type correction is offered.

## 0.4.4 - 2026-11-30

### Changed

- **The preview says "select", as Zotero does.** Its buttons are now **Select Safe**, **Deselect
  All** and **Dismiss Selected** (were Tick Safe, Untick All and Dismiss Ticked), a rule's
  checkbox selects all of it, and the counts read "n of N selected". Zotero's own checkbox lists
  use Select All and Deselect All, and the preview's Apply button already said "Selected". The
  README and the usage guide use the same words.

### Fixed

- **A type correction is no longer titled "Correct the item type of [object Object]".** Its label
  printed an object, so every correction showed that text in the preview's rule list, its detail
  pane and the progress window. The rule is now "Correct the item type"; each row already names its
  record.
- **The preview lists OpenAlex updates as one rule.** Each update's label carried its record's item
  key, so every record was a rule of its own in the preview, with its own bar in the progress window.
  They are now one rule, "Update metadata from OpenAlex", with a row per record.
- **A type correction's Why names its records.** It named each record by database key
  ("FJUFAKE2: journalArticle -> preprint"); it now gives the title and year, as the rows do.

## 0.4.3 - 2026-11-30

### Fixed

- **The benchmark's stall readings no longer miss a stall at the end of a window.** The benchmark
  (run only with `PAPER_RECONCILER_BENCH=1`) measures how long Zotero stays unresponsive by how
  late its timer ticks run. A stall that ended a measuring window, or a notice delivery whose last
  work was the stall, was read before the late tick ran, so it was recorded as 0 ms. Both readings
  now count a tick that is already overdue. Nothing outside the benchmark changes.

## 0.4.2 - 2026-11-29

### Added

- **Check DOI Registration.** A new command asks doi.org's handle API whether each selected
  record's DOI is registered, and reports every DOI it has no record of as "DOI is registered
  nowhere": a DOI cut short, an id a site prints in a DOI's place, or one never deposited, none of
  which a DOI pattern can tell from a real DOI. A failed lookup (a busy or unreachable doi.org) is
  reported as "DOI registration could not be checked", never as unregistered. The verdict follows
  Zotero DOI Manager's reading of the API's answers. Nothing is written.

### Fixed

- **A DOI under Crossref's test prefix is reported.** Crossref keeps `10.5555` for testing, and
  ACM's Digital Library prints `10.5555/<id>` for papers it cross-lists from other publishers. Such
  a value names no real work, yet it passed the DOI pattern and the scan said nothing. It is now
  reported as "DOI uses a test prefix" and never normalized.
- **A title that starts with a year is reported.** A list that numbers its entries by year
  ("2017. Differential analysis of RNA-seq...") leaves the year in the title of each record imported
  from it. Such a title is now reported as "Title starts with a year", naming the title without it.
- **Records that share one link but carry different DOIs are reported.** A list that reused one
  entry's link for the next left two records pointing at one paper, which nothing compared, since a
  url is not a duplicate key. Such records are now reported together as "Records share one link but
  carry different DOIs". A preprint beside its published version, a supplement beside its article,
  and a version of one DOI are not reported, and nothing is grouped or merged on a shared link.
- **A Nature article link is compared with the record's DOI.** A `nature.com/articles/...` link
  spells no DOI, so the check that compares a record's own link with its DOI passed it by, including
  for records holding another paper's DOI beside the link of their own article. The link's path is
  now compared with the DOI's suffix, and a disagreement is reported as "DOI and its own link
  disagree"; a duplicate group holding such a record is refused, as for any other link conflict.

## 0.4.1 - 2026-11-29

### Fixed

- **A record holding another paper's DOI is no longer merged into that paper.** A shared DOI groups
  two records on its own, and a record whose DOI belonged to a different paper was offered for
  merging into the genuine record of that paper, in a row identical to a real duplicate's. A group is
  now reported instead, under "Duplicate records whose own links disagree", when one of its records'
  own links (its url, or a `Paper(s):` or `Paper URL:` line in Extra) names a different DOI or arXiv
  id than its DOI, or when records sharing one published DOI are dated two or more years apart. A
  scan also reports each record whose link disagrees with its DOI on its own, as "DOI and its own
  link disagree", without saying which of the two is wrong.
- **Update Metadata from OpenAlex no longer pre-ticks another paper's metadata.** A record found by
  searching its title arrived ticked, and a record with no authors matched any work sharing its
  title, so a tool name such as "SPADE" took the DOI, authors and abstract of an unrelated paper. A
  title match now always arrives unticked, and a title too short to identify a paper needs an author
  in common. When a record's DOI leads to a work with a different title, nothing is offered from that
  work and the record is reported; a DOI the title is too short to confirm is offered unticked.
- **Normalize DOI no longer writes the tail of a publisher URL into the DOI field.** A DOI field
  holding a URL was normalized, safe and pre-ticked, to the DOI plus whatever followed it: an OUP
  article number (`.../btx196/3611270/...`), a PLOS `&type=printable`, or an ACS supporting-file path
  (`.../suppl_file/..._si_001`). None of these is a registered DOI. The OUP and PLOS tails are now
  reported, naming the DOI before the tail, and an ACS supporting-file path is reported as a
  supplementary record naming its article and kept out of merging; neither is written. These rules
  are anchored to the publishers that produce the shapes, so DOIs of other publishers are read as
  before.

## 0.4.0 - 2026-11-29

### Fixed

- **Normalize DOI no longer cuts a DOI short.** The rule read a DOI field through a character
  class, so it cut a DOI at the first character outside it: Wiley's SICI DOIs and AMS DOIs at their
  first `<`, ACS DOIs ending in `+` lost the `+`, and a DOI ending in its own `)` lost it.
  `.full.pdf` was reduced only to `.full`, and `.full.pdf+html` kept all three. The repair is safe
  and pre-ticked and overwrites the field, so applying a plan wrote the shortened value over the
  real one. A DOI field is now read the way Zotero's own `cleanDOI` reads it, a closing bracket is
  dropped only when the DOI never opened it, and a chain of url artifacts is stripped whole. A DOI
  recovered from a url or `extra` keeps its `<` and `>`, and an encoded `%3C`/`%3E` is decoded.
  A DOI an earlier version left ending in `.full` is now offered a Normalize DOI that writes the
  right one. A DOI it cut at `<`, `+` or `)` still reads as a valid DOI and is not flagged; restore
  it from a backup or the publisher.
- **Merging duplicates that hold the same PDF keeps the copy the preview showed, and its
  annotations.** The preview and the apply each chose which copy to keep, the apply by a file size
  that read 0 on every live item, so when they differed both copies were trashed. The choice is now
  made once, in the preview. Before trashing a copy the apply re-reads its fingerprint and refuses
  when it has drifted or when no copy would survive. A trashed copy's annotations and relations move
  to the kept copy first, as Zotero's own merge does, and the kept copy records it as replaced.
  Reconcile Duplicates now moves PDFs and trashes none.
- The "Missing file" report fires on a real library. Nothing set the field it reads, so it fired
  only in tests; an attachment's file is now checked through Zotero, and only a definite "missing"
  is reported.
- The size tie-break between duplicate attachments can decide. Every attachment's size read 0;
  the size is now read from the file, as Zotero does.

### Changed

- A library scan no longer holds every attachment's extracted text in memory. Each attachment keeps
  the two values its rules use, a fingerprint and the length of its normalized text. On one library
  of 390,000 records the scanning process had reached a 26.87 GiB heap, 25.25 GiB of it strings.

## 0.3.3 - 2026-11-24

### Added

- The settings pane explains itself. Each section has an "Explain these settings" toggle that
  reveals a one-line description under every field along with the default it would return to, and a
  "Restore defaults" button for that section. Both are off and out of the way until asked for, so
  the pane is no denser than before for someone who already knows what the settings do.
- Duplicate detection shows what the weights currently mean: a line under the scoring fields that
  recomputes as they are edited, listing the smallest sets of matching signals that reach the
  threshold -- "DOI (10) · Abstract (10) · arXiv ID + Year (11)" at the shipped values. It reports
  the score route only, because the rest of the rule is not a function of those numbers: titles and
  abstracts score only when long enough to tell records apart, an abstract-only match is withheld
  when the titles and identifiers contradict, and a matching title and creator offer a pair the
  score never reaches.

## 0.3.2 - 2026-11-24

### Fixed

- The repair-plan preview window no longer carries a size in its markup that nothing honoured. Its
  opener asks for 900x620 and the markup asked for 1040x680; the opener wins, so the markup's pair
  had never had any effect. The window opens at the same size as before.
- The repair-plan preview's three tooltips appear. They used the XUL attribute Zotero 7 stopped
  honouring, and the dialog is a top-level window, where the replacement renders only if the window
  carries a tooltip element and points at it. It now does, in the form Zotero's own dialogs use, so
  "Tick Safe", "Dismiss Ticked" and a rule's tick-all checkbox explain themselves on hover. Nothing
  was displayed before and nothing said so.

## 0.3.1 - 2026-11-24

### Changed

- The add-on ID is `paper-reconciler@mahdi-shafiei.github.io`, replacing the placeholder
  `paper-reconciler@example.com` that 0.1.0 through 0.3.0 were published under. Zotero matches an
  installed plugin to its update manifest by the ID the install was made under, so installs of those
  releases cannot be updated to this one and have to be reinstalled. The ID now follows Zotero's
  documented convention of a name at a domain the author controls.
- The plugin reads its ID from the value Zotero passes into `startup()` instead of repeating the
  literal beside the manifest's copy, and the disposable-profile install path is derived from the
  manifest. Both were literals that would have kept working while naming the old identity: a
  profile extension has to be in a file named after the add-on ID, so a stale name there means the
  plugin does not load at all, with nothing saying why.

## 0.3.0 - 2026-11-24

### Added

- Applying a health scan's or the duplicate command's repairs opens a progress window. It shows
  one bar for the whole apply with a count of what was applied, failed and skipped, one bar per
  repair rule, the time left once every remaining rule has a measured change, and only the
  repairs that failed, each with its reason. "Stop after this change" lets the repair in progress
  finish, with its own undo entry, and applies nothing after it; those are reported as not
  applied, never as failed. The apply used to show nothing until its closing alert.
- A health scan opens the same progress window: one bar per phase, from loading the records to
  checking collections, the phase under way marked, and the duplicate check as a moving bar with
  no count, since it counts buckets and pairs rather than records. A scan shows no time left. Stop
  ends the scan at its next step; no preview opens and nothing is written. The scan used to show
  nothing until its preview.
- Update Metadata from OpenAlex shows its lookups in that window too: one bar per outcome
  (updates found, unchanged, not supported, failed), each out of every item looked up, and the
  failed lookups with their message. Stop cancels the remaining lookups, as Cancel did. The old
  per-item list window, and the small Zotero progress popup it opened beside it, are gone.
- A health scan now offers "Remove redundant Citation Key line" for a record whose `Citation Key:`
  line in Extra repeats the key already in its Citation Key field. Zotero reads the field and
  leaves the line behind, so the line says nothing the field does not. The action is previewed
  line by line (`remove "Citation Key: ..." from extra`) and removes only the named lines from
  Extra as it is when the repair is applied, keeping every other line and anything written since
  the scan; if a named line has gone, the action fails rather than reporting a write. On the
  maintainer's library copy, 55 of the 109 records holding both keys hold the same one twice. A
  line holding a different, well-formed key is still reported as a conflict and never removed.
- A registry that stops answering is left alone until it recovers, instead of being asked once per
  record. After five consecutive failures against one host - arXiv, Crossref, OpenAlex or the
  USPTO, each counted separately - calls to that host fail immediately for thirty seconds, then one
  trial call decides whether to resume or wait another thirty. Before this, a host that hung rather
  than refusing cost about thirty seconds per record, so a hundred selected records spent roughly
  fifty minutes waiting on a service that was never going to answer. Two things it deliberately
  does not do: a refused key or an exhausted budget (HTTP 401, 402, 403) never counts, because that
  is one account's problem and not the host's, so an expired USPTO key cannot make every patent
  look unreachable; and a host that is being left alone is reported as a failed lookup, never as
  "nothing found", so a preview never says a record is absent because the plugin had stopped
  asking.

### Changed

- Applying a repair plan tells Zotero's window about its changes in batches instead of after
  every repair. Each repair still commits in its own transaction, with its own undo entry, and
  fails on its own; only when the item list and tag selector hear about it moves. Every commit
  used to make the tag selector search the whole library again, so on a large library most of an
  apply's time went to refreshing the window rather than to the repairs. A batch is sent once the
  work since the last one reaches nine times what that last one cost, and at least every 10 s.
  Changed records are announced one at a time, each when Zotero is idle, because the item list
  re-sorts every row when told about several at once; collection and tag changes go out together.
  Nothing is announced while a repair's transaction is open, so the window never shows a change
  that later rolls back.
- An apply, and OpenAlex's lookups when they find nothing or are stopped, end on the progress
  window's last line, with no alert repeating it. The alert still appears, with the same words,
  when no window is on screen to say it: one that could not open, or one closed before the run
  ended.

### Fixed

- `verify-xpi.sh` compares every file in the packaged XPI against `plugin/` byte for byte, in both
  directions, and refuses a build that disagrees with the tree. Every reference it checked before
  was written by the build itself -- `package-xpi.sh` regenerates the checksum, the fixed-name copy
  and `update.json` around whatever it has just packaged -- so each check held by construction and
  an XPI built from a different tree satisfied all of them. The leg scripts repackage the XPI from
  the tree before every run, so a run on an edited tree leaves `dist/` holding that edit; restoring
  the source does not rebuild the artefact, and `dist/` is gitignored, so a clean `git status` does
  not show it either. The check refuses an entry whose content differs from its source file, an
  entry with no source file, a source file with no entry, and an archive it compared nothing in.
- "Add to review collection" no longer changes the filed item's Date Modified. Zotero's own add
  to collection leaves it alone, so filing 5,000 unfiled items moved 5,000 records to the top of
  a list sorted by Date Modified for a change to their collections alone. The item is still
  marked as changed for sync, so its new collection syncs. A repair that also edits one of the
  item's fields still updates its Date Modified.
- A repair that fails no longer leaves its change behind for a later repair to write. Zotero
  rolls back a failed repair's database writes but not the items it had already changed in
  memory, so the next repair that saved the same record wrote the failed change with its own,
  while the summary reported it as failed. A failed repair's records are now reloaded from the
  database, as Zotero does after a failed save, merge children included. If a record cannot be
  reloaded, the apply stops there and reports every repair after it as skipped, with the reason.
- A health scan no longer treats notes and annotations as bibliographic records. Scan Current
  Library reads every item in the library, and each note and annotation was reported as missing
  a title, a date, a PDF and a citation key, and as unfiled. They are now judged as Zotero
  judges them: not regular items. Their tags are still checked.

- "Add replacement citation key" for a malformed key held in Extra now also removes the line that
  held it. In 0.2.0 the new key went into the Citation Key field and the old line stayed, so the
  next scan reported the record as holding two conflicting keys. The end-to-end citation-key leg
  now seeds a redundant and a malformed record in a real Zotero, applies both removals, and checks
  that the other Extra line survives and a second scan offers nothing.
- Records 0.2.0 already rewrote that way are no longer reported as conflicting. A `Citation Key:`
  line in Extra holding a key outside the plugin's alphabet, beside a well-formed key in the
  Citation Key field, is now treated as superseded: the scan offers "Remove malformed Citation Key
  line", previewed with the exact line, instead of "Conflicting citation keys". On the
  maintainer's library copy no record is in this state today (all 54 conflicts are between two
  well-formed keys); two hold a malformed key only in Extra, and a 0.2.0 replacement of either
  would have produced it. One of them, `doi:10.1137/...`, is a key biblatex accepts, so check the
  preview before applying if old manuscripts may cite such a key. The end-to-end citation-key leg
  seeds such a record in a real Zotero and checks that it is not reported as a conflict, that only
  the malformed line is removed, and that a second scan offers nothing.

- A health scan no longer fails on attachment items with `getAttachments() cannot be called on
  attachment items`. Scan Current Library reads every item in the library, attachments
  included, and Zotero refuses to list an attachment's own attachments. A selection or a
  collection holding a standalone attachment failed the same way.
- Scan Current Library and Scan Current Collection wait for Zotero to finish loading the
  library's items before reading them. Zotero loads item data in the background after startup,
  and on a library of 100,000 records or more a scan started in the first seconds failed with
  `'childItems' not loaded for item (...)`. Scan Selected Items needed no change: Zotero shows
  a library's items only once they have loaded, so a selection cannot be ahead of the load.
- Scan Current Library no longer freezes Zotero while it looks for duplicates. Before the
  duplicate phase handed control back once, it bucketed every record twice, normalizing and
  hashing each abstract both times, without yielding. On 50,000 synthetic records that was one
  stall of about 20 s in Zotero 10.0.6 and 9.7 s in Node. The bucket map is now built once, and
  bucketing, scoring and classification all yield every `scanYieldEvery` records. The plan the
  scan produces is unchanged.
- A release's `.sha256` file names the XPI alone, so `sha256sum -c` works on a downloaded copy.
  It recorded the build path (`dist/paper-reconciler-<version>.xpi`), and the check failed on
  every download of v0.1.1 and v0.2.0 although the hash itself, and the `update_hash` Zotero
  checks, were right.
- A health scan no longer reports "Report invalid DOI" / "Malformed DOI" for a record with no
  DOI whose type does not normally carry one (software, webpage, blog post, document,
  presentation, ...). The blank DOI skipped the missing-DOI check and fell through to the
  malformed-DOI check, which an empty string fails. A 1,000-record test library with no
  malformed DOIs reported 64 such rows, one for each of its DOI-less records of those types. A
  DOI that is present and malformed is still reported on every type, and a missing DOI on a type
  that expects one is still reported as missing.
- `verify-xpi.sh` names each required file a build is missing, one line per file, before it
  fails. It used to stop at the first missing file and exit 1 with no output, so a broken
  packaging rule read as a broken check.
- The request timeout setting now governs the registry lookups it names. It was declared, given
  a number input in Settings, and read into the scan's options, but no network call ever received
  it: every lookup used the fetch layer's own 10-second default, so raising the setting for a slow
  connection or lowering it to fail faster changed nothing. Nothing misbehaved while the setting
  sat at its default, because that default was the same 10 seconds. It now reaches all six
  lookups - arXiv, Crossref, the two OpenAlex queries and the USPTO patent search - and a value of
  zero or less still means no timeout, as it always did at the fetch layer.

## 0.2.0 - 2026-11-11

### Added

- `RELEASING.md` writes down the release process: choosing the version, preparing it in a pull
  request, running the hosted Zotero workflows on `main`, tagging, checking what was published,
  and what to do when a release fails.
- A release is refused unless `CHANGELOG.md` has exactly one `## <version> - YYYY-MM-DD` section
  for its version and nothing is left under Unreleased (`scripts/check-changelog.sh`, run by
  `release.yml` before it builds). The version is matched exactly, so `10.2.0` does not satisfy
  `0.2.0`.
- Each release attaches the plugin a second time as `paper-reconciler.xpi`, so
  `releases/latest/download/paper-reconciler.xpi` always downloads the newest build without
  cloning or building. `update.json` still points at the versioned file. `verify-xpi.sh` checks
  that the two are the same file. The README and setup guide now lead with that download.
- A release tag with a hyphen (`v0.2.0-beta.1`) is published as a GitHub prerelease. GitHub's
  `releases/latest` skips prereleases, so a beta is never offered by the download link or by
  Zotero's update check, which both resolve through it.
- The repair-plan preview filters by category and by risk, beside the text filter. The category
  list offers only the categories the plan holds; the risk list offers safe, review and report
  only, where safe means a safe change and never a report-only row. Filters only hide rows: a
  ticked row they hide stays ticked, the footer still counts it, and Apply Selected still writes
  it. When the selected row is hidden the detail pane moves to the first row still shown, and
  when nothing passes the filters the tree says so. Both lists are XUL menulists, as in Zotero's
  own dialogs; an `html:select` there drew its value but its popup never opened on a mouse click.
- A health scan now reports a record whose Citation Key field and `Citation Key:` line in Extra
  hold different keys. Zotero uses the field and leaves the line in place, so anything still
  reading the line cites the record under a key Zotero no longer answers to. Which key is right
  is the user's call, so the finding is report-only. Keys are compared exactly, since BibTeX keys
  are case-sensitive, and the Extra key does not join duplicate detection. On the maintainer's
  library copy, 54 of the 109 records holding both keys hold two different ones. The end-to-end
  citation-key leg now seeds such a record in a real Zotero and checks that it is reported and
  offered no write.
- The plugin now checks its own wiring at startup and reports what is missing. Every defect that
  reached review in this release was a contract asserted on only one side — module exports
  landing on an object nothing read, a collaborator omitted from a runtime so an optional call
  became a silent no-op, a namespace capture frozen before a later module loaded. Each left
  startup succeeding and every command failing on first use, with a green test suite. The check
  names the missing collaborators in the debug log and continues: whether to run degraded or
  refuse to work is a decision about someone's library, so it is not made here. The smoke test
  now asserts that report is absent, which is the one further thing it can honestly check.

- Library hygiene now reports correction notices (`Correction`, `Erratum`, `Retraction`,
  `Addendum`) and supplementary deposits (`<doi>.s001`, `<doi>/mm1`) and holds both out of
  duplicate merging. Each shares its title with the article it belongs to, so at a lowered
  duplicate threshold they were merge candidates for a record that is not a duplicate.
- A URL that resolves an arXiv DOI through `doi.org` is repaired to the arXiv page
  (`https://arxiv.org/abs/<id>`), leaving the DOI field untouched. Candidates are matched as a
  whole URL rather than on a `48550` substring, which also matches innocent identifiers such as
  the PubMed id `24855027`; the arXiv id is validated, versions resolve to the latest, and a
  URL whose id does not validate is reported rather than guessed at.
- Health snapshots now carry the item type and URL, which the checks above read.
- One-step undo for applied repairs. Zotero 10 commits one undo entry per database transaction,
  so each repair transaction now stages a single labelled entry through
  `Zotero.UndoHistory.stageAction`; a save with no action label is never added to the undo stack
  at all, so a batch of item writes previously left nothing to undo. A duplicate merge runs all
  of its plans in one transaction and yields one entry counting every item it wrote. A repair
  plan keeps its one-transaction-per-action isolation, so each applied action is separately
  undoable, and an action that writes nothing locally is left unlabelled, which leaves a
  delegated merge to be labelled by the merge path alone.
- The undo label for an action that delegates a merge no longer depends on module load order.
  `applyRepairPlan` read the merge message id off the duplicates runtime via the shared plugin
  object, which resolved only because `bootstrap.js` loads that module first. An undefined id
  would have been worse than a missing label: staging it overwrites the label `applyMergePlans`
  already staged in the same transaction, and Zotero drops an entry whose action is falsy at
  commit, so a merge applied from a health scan would lose its undo entry with no error. Both ids
  are now declared where they are staged, with a test pinning them equal across the two modules.
- The undo label's item count no longer double-counts. It summed the items a repair action wrote
  with the count reported by the merge it delegated, but a duplicates action carries a
  `mergeAttachmentMetadata` change alongside the merge whenever the group has content-equivalent
  PDFs, and both paths write those same attachments. A group of two records sharing one PDF
  reported six items where four were written. `applyMergePlans` now reports the identities of
  what it wrote and the count is taken over one set.
- The disposable e2e driver now exercises the duplicate-merge path as well as the metadata path,
  and wires undo into both. It previously passed `getItemByRef` and `runTx` but no
  `stageUndoAction`, so a repair applied and staged nothing: measured against Zotero 10.0.1,
  `stageAction` was never called and the undo stack stayed empty while the plan applied cleanly.
  The driver now records the undo entry for each scenario and resolves its label through
  `Zotero.ftl`, which is the only way to prove a Fluent message exists without building the Edit
  menu. The leg fails unless both entries carry the expected action *and* a label that resolved:
  asserting the action alone would record an unresolved label and still pass, so a renamed FTL
  key, a locale left out of the XPI, or `addResourceIds` never being called would go unnoticed.
- Undo labels are this plugin's own Fluent strings, distinguishing a repair from a duplicate
  merge and selecting on the number of items affected. They are registered on the `Zotero.ftl`
  bundle as well as on each main window, because Zotero formats the Edit menu's undo entry
  through that bundle rather than through window localization.

### Changed

- DOI normalization strips what URLs bolt onto a DOI: query strings, fragments, viewer path
  segments (`/full`, `/abstract`, `/supplemental`), file extensions (`.pdf`, `.xml`, `.epub`)
  and the bioRxiv dated version suffix. Multi-segment DOIs keep every segment.
- A missing DOI is reported only for the item types where a DOI is expected, so webpages,
  software and presentations no longer fill a preview a human has to read. An unrecognized
  item type still reports, rather than dropping the finding silently.
- Duplicate scoring awards title weight only to titles of three or more content words. Two
  unrelated items can both be titled `Preface` in the same year, which at a lowered threshold
  was enough to propose a merge.

- Retargeted the plugin at Zotero 10 (`strict_min_version` `10.0`, `strict_max_version` `10.0.*`).
  Zotero 10 enables a plugin only inside its declared range, so the previous `9.*` ceiling
  disabled the plugin on upgrade before any of its code ran. Zotero 9 is no longer supported.
- Replaced the singular collection and library selection getters with the plural ones Zotero 10
  requires. `getSelectedCollection()` and `getSelectedLibraryID()` were not removed in Zotero 10;
  they throw, which broke `Scan Current Collection` and `Scan Current Library` outright.
- `Scan Current Collection` and `Scan Current Library` now refuse a multi-row selection with a
  message instead of scanning an unstated scope, keeping the preview honest about what it covered.
- The Zotero smoke and e2e workflows now run on a GitHub-hosted Linux runner that downloads
  Zotero from the release channel and records the version it exercised. They no longer need
  a self-hosted runner or a `ZOTERO_BIN` repository variable, so the only thing that was
  blocking Zotero-level verification is gone. Both remain `workflow_dispatch` only, so
  normal CI still never launches Zotero.

### Removed

- Removed the unreferenced `collectCurrentLibraryItems()` and `collectCurrentCollectionItems()`
  bootstrap helpers; the collection scan now calls `collectCollectionItems()` with the one
  selected collection.

### Fixed

- The citation-key rule now reads Zotero 10's native Citation Key field and writes new keys into
  it. It read only a `Citation Key:` line in Extra, so every record keyed natively was offered
  "Add citation key", and the write it offered put a second, different key into Extra. Zotero's
  bundled schema has the field on every regular item type and moves such Extra lines into it on
  a schema update, so the field wins when both are set and Extra is still read when the field is
  empty. A replacement for a malformed key held in the field is previewed as a replacement. On the
  maintainer's library copy, 12,430 of 184,924 records carry the field, 155 an Extra line, and 54
  already hold two different keys. A new end-to-end leg sets the field in a real Zotero, applies
  the proposed write and reads it back. The `appendExtraLine` change kind had no other producer
  and is removed; a plan carrying one is refused at validation.
- Core modules now extend the shared `PaperReconcilerCore` namespace in place instead of
  rebuilding it. Each of the seven replaced the object with a fresh spread, while ten files read
  it once into a `const` at load time (twelve sites), so a capture taken before a later core
  module loaded was frozen and could never gain anything added afterwards. The final namespace was
  always complete, which is why nothing failed: bootstrap's load order happens to be
  dependency-correct, and no core module currently needs an api from one loaded after it. A
  reorder, or one new backwards dependency, would have produced a stale object with no error and a
  symptom far from the cause. The node tests could not see it either, because they `require()`
  each module and bypass the shared object entirely.
- Two tests cover it: a capture taken before `core/duplicates` loads must gain that module's api
  (identity is the mechanism), and no two core modules may export the same name, which keeps the
  mutable-shared-state trade explicit rather than discovered later.

- Module exports now reach the plugin object, so the plugin does something past startup. Every
  module resolved its export target as `globalThis`, but a script loaded with
  `Services.scriptloader.loadSubScript(url, target)` sees `target` as its top-level `this` while
  `globalThis` remains the plugin's own sandbox global -- a different object. The modules wrote
  their exports to the sandbox global and `bootstrap.js` read them off the plugin object, so
  `PaperReconcilerCore`, `applyMergePlans`, `applyRepairPlan`, `updateItemsFromOpenAlex`,
  `openProgressDialog` and `startDisposableE2E` were all undefined at use. Startup, menu
  registration and preference-pane registration did not touch them and so succeeded, while every
  menu command failed on first use and the disposable e2e driver was never entered. The tails now
  resolve to `this`, which is correct both as the load target in Zotero and as the global in a
  plain script.
- The bootstrap test harness aliased `globalThis` to the load target, making the two objects
  identical in tests -- the one dimension in which they differ in Zotero. Modules therefore
  resolved correctly under test and incorrectly in production, with a fully green suite and a
  passing smoke run. The harness now evaluates a module with the target as its `this` inside a
  context whose global is the bootstrap scope, as Zotero does, so this class of defect fails the
  suite instead of shipping.

- The disposable end-to-end driver never started. It was the only module that reached for
  `Services` as a property of the global, which does not resolve from a loaded sub-script, so
  its `PAPER_RECONCILER_E2E` check always read an empty value and returned before logging
  anything. `Services` is now handed in, as it already is for the dialog modules. No test
  caught this because they all inject `options.env` and bypass the lookup entirely.

- A library scan no longer freezes Zotero. Five of the six per-item scan phases already handed
  control back to the event loop, but the metadata phase did not, and it is the heaviest: on a
  whole-library scan it ran to completion without yielding once. The yield callback now carries
  the phase name, so "the scan yields" can no longer be true overall while one phase starves
  the UI for its entire pass.
- Applying a repair plan no longer blocks the UI for its whole run. It opens one transaction
  per action, so a large plan was hundreds of them back to back with no yield between; the
  apply loop now yields on the same preference a scan uses.
- A failing item-menu command is reported instead of escaping. Zotero 10 invokes menu hooks
  with no `try`/`catch` of its own (`pluginAPI/menuManager.js`), so an uncaught error surfaces
  inside menu construction rather than as a failed command. The menu is now built from one
  table, so a new entry cannot be added without the guard.
- Shutdown removes every localization link rather than only the first. A stale link breaks
  `translateFragment` and with it the item context menu, and `insertFTLIfNeeded` appends to the
  document, so one left behind by a disable/re-enable cycle stayed broken until restart.

- Merging duplicates from a library health scan stalled Zotero for 30 seconds and then failed.
  `Zotero.DB.executeTransaction` does not nest — it waits on its own transaction id and rejects
  with a `TimeoutError` after 30 seconds — and a `mergeDuplicateItems` change reaches
  `applyMergePlans`, which opened a transaction through the same helper from inside the outer
  one. `runZoteroTransaction` now reuses an already-open transaction, matching Zotero's own
  guard pattern.

- Attachment full-text checks read a Promise as if it were a string. Zotero defines
  `attachmentText` as an async getter, so the unresolved value stringified to
  `[object Promise]` — long enough to look like indexed text and short enough to look
  truncated. Every PDF therefore reported "short indexed full-text", the "missing indexed
  full-text" check could never fire, and the PDF text fingerprint always fell through to a
  hash the snapshot does not carry, so text-based PDF dedupe never ran. No incorrect write
  resulted: the fingerprint fell back to empty and the dedupe was skipped.
  The read is now awaited and bounded by `extensions.paperReconciler.attachmentTextTimeoutMs`,
  which until now had no consumer, because the getter can extract PDF text on demand.

## 0.1.2 - 2026-05-27

### Fixed

- Fixed Zotero item context-menu entries rendering as blank rows by switching to Zotero 9 Fluent localization IDs.
- Grouped item context-menu actions under a visible `Paper Reconciler` submenu.
- Added user feedback when OpenAlex finds no metadata updates for the selected items.
- Added a modeless OpenAlex progress window with per-item status, aggregate counts, capped visible rows, and cancellation support.
- Registered plugin XHTML dialogs as Zotero chrome content and open them from the main Zotero window so progress and repair-plan windows appear reliably.
- Added native Zotero progress-window feedback alongside the richer modeless dialog.
- Bundled and verified the English Fluent localization file in the XPI.

## 0.1.1 - 2026-05-27

### Fixed

- Fixed Zotero 9 preference pane registration by awaiting `Zotero.PreferencePanes.register`.
- Replaced the preferences document with a Zotero 9-compatible XHTML fragment using direct preference bindings.
- Added a bundled plugin icon for Zotero settings and add-on metadata.
- Updated the installed add-on description to reflect preview-first library hygiene, OpenAlex metadata refresh, duplicate reconciliation, PDF cleanup, tags, citation keys, and large-library safety.

## 0.1.0 - 2026-05-27

### Added

- Multi-source preprint source registry, normalization, and resolver dispatch for arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, and SSRN.
- Production arXiv Atom, Crossref Works, and OpenAlex metadata fallback pipeline with retries and request timeouts.
- OpenAlex selected-item metadata refresh with preview-first repair plans, safe field allowlists, exact-title missing DOI discovery, per-item transactions, and per-item failure isolation.
- Duplicate detection with scoring, connected components, library-scoped merge plans, and transaction-wrapped duplicate reconciliation.
- Duplicate child attachment and note preservation by reparenting children to the survivor before trashing duplicate parent items.
- Duplicate PDF cleanup after merges: content-equivalent PDFs are collapsed to the largest file, attachment metadata and tags are merged into the kept PDF, and duplicate PDF attachment items are moved to Trash.
- Library hygiene repair plans for metadata, duplicates, attachments, tags, citation keys, and organization issues.
- Report-only checks for OpenAlex mismatches, preprint-to-published candidates, missing files, missing or short PDF indexes, noisy tags, citation-key issues, unfiled items, import-inbox candidates, and standalone attachments.
- Large-library guardrails: indexed duplicate candidate buckets, abstract fingerprint buckets, scan yielding, retained issue and action caps, bounded task execution, capped prompt previews, and preference controls for thresholds, duplicate score weights, timeouts, scan batch size, yield interval, and preview limits.
- Zotero 9 bootstrap loading, `Zotero.MenuManager` menu registration, and preference pane registration.
- Selectable repair-plan preview dialog with prompt fallback.
- XPI packaging, checksum generation, `update.json`, CI workflow, release workflow, and XPI verifier.
- Manual Zotero 9 smoke workflow for a dedicated self-hosted runner using an empty disposable profile.
- Manual seeded disposable-profile Zotero e2e workflow and driver.

### Changed

- Normal CI no longer launches Zotero Desktop. Zotero GUI checks are manual workflows for a dedicated runner labeled `zotero-9`.
- README now focuses on current usage, architecture, safety model, and operational guidance. Historical change tracking moved to this changelog.

### Safety

- Smoke and e2e scripts reject non-empty profiles before launching Zotero.
- Smoke and e2e scripts require the Zotero data directory to live inside the disposable profile.
- The seeded e2e script requires a `paper-reconciler-e2e.*` or `paper-reconciler-e2e-*` profile name.
- No local Zotero profile or real Zotero library should be used for smoke or e2e runs.
