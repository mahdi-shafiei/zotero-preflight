# Preflight for Zotero

A Zotero 10 plugin that finds what is wrong in a research library — stale or missing metadata,
duplicate records, duplicate PDFs, messy tags and citation keys — and repairs it only after you have
seen each change and selected it.

https://github.com/user-attachments/assets/03c3165a-bbee-4f48-82be-f239f03cffd4

*A walkthrough in a real Zotero 10 with a disposable library: a scan from the right-click menu, the
preview with nothing written, narrowing it to merges, applying one, taking it back with Undo,
dismissing a finding, and the three lookup commands. The [usage guide](docs/guides/usage.md) has
each part on its own.*

## Nothing is written until you select it

Every command ends in the same preview, and only what you select there is written:

```mermaid
flowchart LR
    scan[Scan] --> plan[Repair plan]
    plan --> preview["Preview: you select changes"]
    preview --> apply["Apply the selected ones"]
    apply --> summary[Summary]
```

- Each row shows the record, what the change would write, any attachment file rename it would
  trigger (or why a rename is held back, such as a merge that moves attachments, a missing or
  non-editable file, a target name already on disk, or two changes targeting the same file), and
  why the scan proposes it. Applying never performs a rename the preview did not list; any listed
  rename refused at apply time is reported against its record in the progress window.
- **safe** changes that write something arrive selected, and **Select Safe** selects them again.
  **review** changes are selected one by one. A merge is safe only when the DOI's registrar shows
  the records are one paper and nothing identifying disagrees; every other merge is for review, and
  says why.
- **Report-only** findings, such as a record with no DOI to recover, have no checkbox and cannot be
  applied. Fix them by hand, or dismiss them.
- Filters by category, risk and text narrow the list. A filter only hides rows: a selected row it
  hides stays selected, is counted, and is applied.
- **Cancel** writes nothing. To stop a finding being proposed again, select a row and tick
  **Dismiss this finding** in its detail pane; **Dismiss Selected** records those dismissals and
  applies nothing, and **Apply Selected** records them along with the changes. Dismissed findings
  reappear under **Previously dismissed**, where **Restore this finding** brings one back.
  Dismissals are kept in a file in Zotero's data directory and are not synced.
- Each applied change is its own entry in Zotero's **Edit → Undo**; a duplicate merge is one entry.
  Undoing a duplicate merge moves its "Values from merged records" note to the Trash, and undoing
  the filing that created the "Preflight Review" collection moves that collection to the
  Trash; Redo restores either.
- Merged duplicate records and duplicate PDFs go to the Trash. Nothing is erased.

Preflight changes a library only through Zotero's own item API (`item.save()`,
`Zotero.Items.moveChildItems` and the like, inside Zotero's transactions). It never writes to
`zotero.sqlite` directly, so its changes sync like edits made in Zotero itself.

## Compatibility and installation

Preflight supports **Zotero 10.0** (`strict_min_version` 10.0, `strict_max_version`
10.0.\*). Zotero 9 is not supported; [v0.1.1](https://github.com/mahdi-shafiei/zotero-preflight/tree/v0.1.1)
is the last version built for it.

To install:

1. Download `zotero-preflight.xpi` from the
   [latest release](https://github.com/mahdi-shafiei/zotero-preflight/releases/latest/download/zotero-preflight.xpi).
   In Firefox, right-click the link and choose **Save Link As…**, or Firefox tries to install it.
   The **Source code** archives on the release page are not the plugin.
2. In Zotero, open **Tools → Plugins**, then the gear menu → **Install Plugin From File…**, and pick
   that file.
3. Right-click any record and open **Preflight**.

Every release XPI is built by CI from the tagged commit and checked against that source before it
is published ([CI/CD](#cicd)).

To build the file locally from a checkout instead (no release download required), run
`npm run package:xpi`; it writes the plugin to `dist/`.

The [setup guide](docs/guides/setup.md) walks through each step with screenshots and explains every
setting.

## Commands

Right-click records in the item list and open **Preflight**:

| Command | What it does |
| --- | --- |
| **Scan Selected Items** | A health scan of the selected records. |
| **Scan Current Collection** | The same scan over the selected collection. |
| **Scan Current Library** | The same scan over the selected library, loaded in batches so Zotero stays responsive. |
| **Reconcile Duplicates** | Looks the selected records up at arXiv, groups duplicates and previews the merges. Before a merge, the kept record is checked against its DOI's registrar and corrected where the registrar shows it is wrong. A merge moves child attachments and notes to the record it keeps, fills its blank fields from the others, keeps in a note, "Values from merged records", the values the others hold differently, and moves the other records to the Trash. A library scan also collapses content-equivalent PDFs. |
| **Update Metadata from OpenAlex** | Looks each selected record up at OpenAlex and previews field changes. It fills blank fields, replaces a value only in a few narrow cases, and finds a missing DOI through a high-confidence title match, which arrives unselected. It offers nothing from a DOI whose record has a different title, and reports it instead. With a USPTO API key set, US patents are looked up at USPTO instead. |
| **Check DOI Registration** | Asks doi.org whether each selected record's DOI is registered, one at a time, and reports every DOI it has no record of: cut, mistyped or never deposited. A lookup that fails is reported as unchecked, never as unregistered. Nothing is written. |

Zotero 10 lets you select several collections or libraries at once. A scan covers one, so with more
than one selected it stops and says so rather than guessing which you meant.

The [usage guide](docs/guides/usage.md) shows each command and the preview.

## What a scan checks

A health scan reports findings in seven categories, and proposes a repair where one is safe to offer:

- **Metadata:** DOIs that need normalising or can be recovered from a URL, missing DOIs for item
  types that carry one, an ISBN or patent number that can be recovered from the record, a site
  name left at the end of a title, and `doi.org` links to an arXiv DOI (repaired to the arXiv
  page). Reported only: malformed DOIs and ISBNs; DOIs that carry the tail of a publisher URL;
  DOIs that disagree with the record's own link (a Nature article link included); DOIs under
  Crossref's test prefix `10.5555`, which name no real work; records that share one link but carry
  DOIs of different works; a stored OpenAlex DOI that differs from the record's; missing titles,
  dates and venues; incomplete patent records; titles that start with a year left by a list
  ("2017. ..."); and a published record whose URL or DOI still points at a preprint server.
- **Duplicates:** records that share a DOI, an arXiv id, a title and year, or a long abstract,
  scored and grouped. Some records share a title or abstract with another work without being a
  copy of it, so they are reported and never merged: correction notices, supplementary deposits,
  and records about another work, such as a review report or a comment. A group is also reported
  instead of offered as a merge when its records are different artifacts of one work (a paper and
  its software or dataset), when one record's item type is wrong or the types differ, when one
  identifier is shared by more records than any set of duplicates could hold, when the groups that
  share records add up to more than one merge can hold, or when a record's own link names a
  different work than its DOI. **Reconcile Duplicates** offers to correct an item type that a
  record's own identifier contradicts, so the group can be merged on the next run.
- **Merges:** a preprint beside its published version, offered as the preprint merged into the
  published record, which keeps its type. It is safe only when a registrar states the preprint is
  a version of the published record and each record is its own DOI's paper.
- **Attachments:** missing files, missing or short full-text indexes, duplicate PDFs, records with
  no PDF, and records with several PDFs that are not duplicates.
- **Tags:** empty tags, tags that differ only in case or spacing, near-duplicate variants that
  differ in punctuation, tags that look like a URL or DOI, and automatic tags.
- **Citation keys:** missing, malformed and duplicate keys, and records whose Citation Key field
  and `Citation Key:` line in Extra disagree or repeat each other. Keys are read from and written
  to Zotero 10's native Citation Key field.
- **Organization:** unfiled items, import-inbox candidates, standalone PDFs and other standalone
  attachments.

Preprints are recognised from 15 servers: arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research
Square, Authorea, HAL, Zenodo, OSF, SSRN, Preprints.org, Qeios, PeerJ Preprints and SciELO
Preprints. Metadata comes from the arXiv API, Crossref, DataCite and OpenAlex, and from USPTO for
US patents when its API key is set.

## What leaves your computer

There is no telemetry. The plugin sends a request only to the services below, and only to look a
record up:

| Service | What is sent | When |
| --- | --- | --- |
| Crossref and DataCite | the DOIs of the records in each duplicate group offered as a merge | a scan or **Reconcile Duplicates**, to decide which record a merge keeps and whether it is safe |
| arXiv API, Crossref and OpenAlex | each selected record's arXiv id or DOI | **Reconcile Duplicates**, before grouping |
| OpenAlex | each selected record's DOI, or its title and year when it has none | **Update Metadata from OpenAlex** |
| USPTO | a US patent's number | **Update Metadata from OpenAlex**, only when a USPTO API key is set |
| doi.org | each selected record's DOI | **Check DOI Registration** |

The OpenAlex and USPTO API keys are stored in Zotero's settings and sent only to their own service,
in a request header.

## Built for large libraries

The plugin is designed for libraries with 100,000 records or more, and Zotero must stay usable
while it runs:

- Whole-library scans enumerate item IDs with `Zotero.Search` and load items in bounded batches,
  yielding to Zotero between them, rather than loading the library at once.
- Duplicate detection compares records only within DOI, arXiv, title-and-year and long-abstract
  buckets, never every pair.
- Each repair runs in its own transaction, so one failure does not stop the rest; the summary
  counts what was updated, skipped and failed.
- The preview lists at most a set number of rows per rule, and says how many the scan found.

Thresholds, score weights, which record a duplicate merge keeps (**Merging** / `keptRecord`:
**Latest Correct Version** by default, or **Earliest Added**, **Latest Added**, **Latest Modified**,
and **Most Detailed**; preprint-into-published merges always keep the published record), timeouts,
batch size, yield interval, preview limits and API keys are settings, under
**Edit → Settings → Preflight**. The
[setup guide](docs/guides/setup.md#3-find-its-settings) describes each one.

## Guides

- [Setting up Preflight](docs/guides/setup.md): build the plugin, install it, and find its
  settings.
- [Using Preflight](docs/guides/usage.md): what each command does, and the preview where you
  choose what is written.

## Development

```bash
npm ci --prefix tools/lint      # once: installs the pinned linter outside the root package
npm run lint                    # checks function complexity (<= 10) and length (<= 50 lines)
npm test                        # Node test suite; never launches Zotero
npm run package:xpi             # dist/: the XPI (versioned and fixed-name), .sha256, update.json
bash scripts/verify-xpi.sh      # checks the built XPI, not just the source
bash scripts/smoke-zotero.sh    # starts a real Zotero with the plugin (disposable profile only)
bash scripts/run-zotero-e2e.sh  # seeded end-to-end run in a real Zotero (disposable profile only)
```

The smoke and e2e scripts launch Zotero Desktop. **Never point them at your own profile or
library.** Before launching, each refuses a profile that is not empty or not named for it
(`preflight-smoke.*` or `preflight-e2e.*`, with `-` also accepted after the prefix),
a data directory outside that profile, and any running Zotero from the same installation, so
close Zotero first. They run headless under `xvfb-run` when it is installed. The hosted workflows
below run them on a throwaway runner.

Layout:

- `plugin/manifest.json` — the add-on id, version and supported Zotero versions
- `plugin/core/` — pure, testable domain logic, independent of Zotero
- `plugin/modules/` — Zotero adapters around the core logic, including the e2e driver
- `plugin/bootstrap.js` — plugin lifecycle, menus and command orchestration
- `plugin/prefs.js` and `plugin/preferences.xhtml` — setting defaults and the settings pane
- `plugin/chrome/content/` — the progress and repair-plan preview dialogs
- `plugin/locale/` — Fluent strings for menus and undo labels
- `plugin/icons/` — the plugin icon
- `scripts/` — packaging, XPI verification, smoke and e2e drivers; `scripts/lib/` holds the
  disposable-profile checks they share
- `tests/` — the Node test suite
- `tools/lint/` — the pinned linter, kept outside the root package so nothing reaches the XPI
- `.github/workflows/` — the CI, release, smoke and e2e workflows below
- `docs/guides/` — the setup and usage guides

## CI/CD

- `.github/workflows/ci.yml` runs on pull requests and on pushes to `main`. It tests on Node 22 and
  24, runs the `lint` job (`npm run lint`, enforcing function complexity and length limits on Node
  24 via `tools/lint`), then builds and verifies the XPI (`scripts/verify-xpi.sh`) and keeps it, its
  checksum and the update manifest as workflow artifacts for 14 days. A separate job, with no token
  permissions, runs the [zoteroplugins.org](https://zoteroplugins.org/how-we-grade) plugin check on
  a downloaded copy of that XPI and fails on a grade of B or C. The workflow never launches Zotero.
  Its last job, `required`, passes only when every other job did, and it is the one check `main`
  requires: `main` changes only through a pull request, merged by rebase. A push to `main` that
  carries exactly the tree its pull request tested skips the jobs it would repeat.
- `.github/workflows/release.yml` runs only when started by hand from a `v*` tag; pushing a tag
  publishes nothing. It runs the whole of `ci.yml` on the tagged commit, checks that the tag,
  `package.json` and `plugin/manifest.json` versions match, verifies the XPI that CI built, and
  publishes it with its checksum and update manifest as a GitHub Release. The XPI is attached
  twice: under its versioned name, which `update.json` points at, and as `zotero-preflight.xpi`,
  which the download link above uses. A hyphenated version such as `v0.2.0-beta.1` is published as
  a prerelease, which keeps it out of `releases/latest`, so neither the download link nor Zotero's
  update check offers it. It also refuses a version that `CHANGELOG.md` does not describe.
  [RELEASING.md](RELEASING.md) lists the steps before and after the tag.
- `.github/workflows/zotero-smoke.yml` (**Zotero Smoke**) and `.github/workflows/zotero-e2e.yml`
  (**Zotero E2E**) run only when started by hand. Each downloads the current Zotero release onto a
  GitHub-hosted Linux runner, records the version, and runs the matching script against a fresh
  disposable profile. The e2e run (`scripts/run-zotero-e2e.sh` driving `plugin/modules/e2e-driver.js`)
  seeds a library and checks the top-level metadata repair and duplicate merge plus all 22
  host-enforced legs (`pdfMerge` duplicate-PDF cleanup, `recordMerge`, `crossTypeMerge`,
  `fileRename`, `listedRename`, `attachmentSize`, `preprintConversion`, `venue`, `titleCreator`,
  `sharedValue`, `contradiction`, `publishedLinkage`, `citationKey`, `reviewCollection`, `rollback`,
  `noticeBatching`, `extraMigration`, `undo`, `previewDialog`, `applyProgress`, `scanProgress`, and
  `preferencesPane`), refusing any host result where a required leg did not run. Start them from
  the Actions tab, or with `gh workflow run "Zotero Smoke"` and `gh workflow run "Zotero E2E"`.

## Changelog

Project history is in [CHANGELOG.md](CHANGELOG.md). This README describes the plugin as it is now.

## Reporting a problem

Open an [issue](https://github.com/mahdi-shafiei/zotero-preflight/issues) with your Zotero version,
the plugin version, the command you ran, and what the preview or progress window showed. A Zotero
debug log (**Help → Debug Output Logging**) helps; check it for anything private before attaching
it. Report a suspected security problem privately instead, as [SECURITY.md](SECURITY.md) describes.

## License

Copyright © 2026 Mahdi Shafiei.

Preflight is free software: you can redistribute it and/or modify it under the terms of the
[GNU Affero General Public License](LICENSE), version 3 or (at your option) any later version.

Two functions are derived from Zotero, which is Copyright © Corporation for Digital Scholarship
and distributed under the same license: the ISBN check in `plugin/core/health.js` (from
`Zotero.Utilities.cleanISBN`) and `moveRelations` in `plugin/bootstrap.js` (from Zotero's
`mergeItems.mjs`). Each carries a notice where it is defined.
