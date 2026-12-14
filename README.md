# Paper Reconciler

A Zotero 10 plugin that finds what is wrong in a research library — stale or missing metadata,
duplicate records, duplicate PDFs, messy tags and citation keys — and repairs it only after you have
seen each change and selected it.

https://github.com/user-attachments/assets/e6aa9766-6843-483a-a761-a0b7c7b35af3

*A scan of ten records in a real Zotero 10: the preview opens with nothing written, is narrowed to
duplicates, one merge is selected, and Apply Selected writes the three selected changes.*

## Nothing is written until you select it

Every command ends in the same preview, and only what you select there is written:

```text
scan -> repair plan -> preview: you select changes -> apply the selected ones -> summary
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
- **Cancel** writes nothing. **Dismiss Selected** stops the selected findings being reported again;
  dismissals are kept in a file in Zotero's data directory and are not synced.
- Each applied change is its own entry in Zotero's **Edit → Undo**; a duplicate merge is one entry.
  Undoing a duplicate merge moves its "Values from merged records" note to the Trash, and undoing
  the filing that created the "Paper Reconciler Review" collection moves that collection to the
  Trash; Redo restores either.
- Merged duplicate records and duplicate PDFs go to the Trash. Nothing is erased.

## Compatibility and installation

Paper Reconciler supports **Zotero 10.0** (`strict_min_version` 10.0, `strict_max_version`
10.0.\*). Zotero 9 is not supported; [v0.1.1](https://github.com/mahdi-shafiei/paper-reconciler/releases/tag/v0.1.1)
is the last release built for it.

To install:

1. Download `paper-reconciler.xpi` from the
   [latest release](https://github.com/mahdi-shafiei/paper-reconciler/releases/latest/download/paper-reconciler.xpi).
   While this repository is private, downloading release assets requires repository access (signed
   in to GitHub in your browser, or via `gh release download`). In Firefox, right-click the link
   and choose **Save Link As…**, or Firefox tries to install it.
2. In Zotero, open **Tools → Plugins**, then the gear menu → **Install Plugin From File…**, and pick
   that file.
3. Right-click any record and open **Paper Reconciler**.

To build the file locally from a checkout instead (no release download required), run
`npm run package:xpi`; it writes the plugin to `dist/`.

The [setup guide](docs/guides/setup.md) walks through each step with screenshots and explains every
setting.

## Commands

Right-click records in the item list and open **Paper Reconciler**:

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
  types that carry one, `doi.org` links to an arXiv DOI (repaired to the arXiv page), and preprints
  that have a published version. Reported only: DOIs that carry the tail of a publisher URL, DOIs
  that disagree with the record's own link (a Nature article link included), DOIs under Crossref's
  test prefix `10.5555`, which name no real work, records that share one link but carry DOIs of
  different works, and titles that start with a year left by a list ("2017. ...").
- **Duplicates:** records that share a DOI, an arXiv id, a title and year, or a long abstract,
  scored and grouped. Correction notices and supplementary deposits share a title with their
  article, so they are reported and never merged, and so is a group in which a record's own link
  names a different work than its DOI.
- **Merges:** a preprint beside its published version, offered as the preprint merged into the
  published record, which keeps its type. It is safe only when a registrar states the preprint is
  a version of the published record and each record is its own DOI's paper.
- **Attachments:** missing files, missing or short full-text indexes, and duplicate PDFs.
- **Tags:** tags that differ only in case or spacing, and noisy tags.
- **Citation keys:** missing keys, and records whose Citation Key field and `Citation Key:` line
  in Extra disagree. Keys are read from and written to Zotero 10's native Citation Key field.
- **Organization:** unfiled items, import-inbox candidates and standalone attachments.

Preprints are recognised from 15 servers: arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research
Square, Authorea, HAL, Zenodo, OSF, SSRN, Preprints.org, Qeios, PeerJ Preprints and SciELO
Preprints. Metadata comes from the arXiv API, Crossref and OpenAlex, and from USPTO for US patents
when its API key is set.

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
**Edit → Settings → Paper Reconciler**. The
[setup guide](docs/guides/setup.md#3-find-its-settings) describes each one.

## Guides

- [Setting up Paper Reconciler](docs/guides/setup.md): build the plugin, install it, and find its
  settings.
- [Using Paper Reconciler](docs/guides/usage.md): what each command does, and the preview where you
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
library.** They refuse a profile that is not empty and a data directory outside it, and the e2e
script also requires a profile named `paper-reconciler-e2e.*` or `paper-reconciler-e2e-*`. The
hosted workflows below run them on a throwaway runner.

Layout:

- `plugin/core/` — pure, testable domain logic, independent of Zotero
- `plugin/modules/` — Zotero adapters around the core logic, including the e2e driver
- `plugin/bootstrap.js` — plugin lifecycle, menus and command orchestration
- `plugin/prefs.js` and `plugin/preferences.xhtml` — setting defaults and the settings pane
- `plugin/chrome/content/` — the progress and repair-plan preview dialogs
- `plugin/locale/` — Fluent strings for menus and undo labels
- `scripts/` — packaging, XPI verification, smoke and e2e drivers
- `tests/` — the Node test suite
- `docs/guides/` — the setup and usage guides

## CI/CD

- `.github/workflows/ci.yml` runs on pull requests and on pushes to `main`. It tests on Node 22 and
  24, runs the `lint` job (`npm run lint`, enforcing function complexity and length limits on Node
  24 via `tools/lint`), then builds and verifies the XPI (`scripts/verify-xpi.sh`) and keeps it, its
  checksum and the update manifest as workflow artifacts for 14 days. It never launches Zotero.
- `.github/workflows/release.yml` runs only for `v*` tags. It checks that the tag, `package.json`
  and `plugin/manifest.json` versions match, builds and verifies the XPI, and publishes it with its
  checksum and update manifest as a GitHub Release. The XPI is attached twice: under its versioned
  name, which `update.json` points at, and as `paper-reconciler.xpi`, which the download link above
  uses. A hyphenated version such as `v0.2.0-beta.1` is published as a prerelease, which keeps it
  out of `releases/latest`, so neither the download link nor Zotero's update check offers it.
  It also refuses a version that `CHANGELOG.md` does not describe. [RELEASING.md](RELEASING.md)
  lists the steps before and after the tag.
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
