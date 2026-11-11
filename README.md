# Paper Reconciler

Paper Reconciler is a Zotero 10 plugin for keeping large research libraries clean without unsafe automatic writes. It uses a preview-first repair pipeline:

```text
scan -> build repair plan -> select actions -> apply selected repairs -> report results
```

## Guides

- [Setting up Paper Reconciler](docs/guides/setup.md): build the XPI, install it in Zotero, and find its settings.
- [Using Paper Reconciler](docs/guides/usage.md): what each command does, and the preview where you choose what is written.

The plugin currently includes:

- multi-source preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, SSRN)
- metadata enrichment through preprint resolvers, Crossref, and OpenAlex fallback/update flows
- preview-first selected-item OpenAlex metadata refresh, including high-confidence DOI discovery for records missing DOIs
- duplicate detection and reconciliation primitives (fingerprinting, scoring, transitive grouping, merge plans, duplicate PDF cleanup)
- preview-first library hygiene scans for selected items, current collections, and batched current-library scans
- attachment, tag, citation-key, and organization hygiene checks

## Architecture

- `plugin/core/` — pure, testable domain logic (runtime-agnostic)
- `plugin/modules/` — Zotero adapters wrapping core logic
- `plugin/bootstrap.js` — plugin lifecycle and reconciliation orchestration
- `plugin/prefs.js` and `plugin/preferences.xhtml` — Zotero preference defaults and preference pane
- `plugin/chrome/content/` — registered Zotero chrome XHTML dialogs for progress and selectable repair-plan previews
- `scripts/package-xpi.sh` — installable XPI, checksum, and Zotero update-manifest packaging
- `scripts/smoke-zotero.sh` — bounded startup smoke test for a disposable Zotero profile
- `scripts/run-zotero-e2e.sh` — bounded seeded e2e test for a disposable Zotero profile
- `.github/workflows/` — CI and tag-based release automation
- `tests/` — Node test suite for core behavior

## Safety Model

The plugin is designed for libraries with 100K+ records and assumes Zotero Desktop must stay responsive:

- Normal CI and local Node tests never launch Zotero Desktop.
- Metadata and hygiene changes are previewed as repair actions before writes.
- Writes are per-action, transaction-wrapped, and failure-isolated.
- Duplicate handling is non-destructive: duplicate parent items and duplicate PDF attachments are moved to Trash, not permanently erased.
- Whole-library scans enumerate item IDs with `Zotero.Search`, hydrate items in bounded batches, and avoid broad live-item loading APIs.
- Duplicate detection uses DOI, arXiv, title/year, and sufficiently long abstract-fingerprint buckets instead of all-pairs comparison.
- Preview output is capped for noisy libraries, with preferences for thresholds, score weights, timeouts, batch size, yield interval, and preview limits.

Never point smoke or e2e scripts at a real Zotero profile or real Zotero data directory. The scripts are intentionally strict: they reject non-empty profiles, require the data directory to live inside the disposable profile, and the seeded e2e script requires a `paper-reconciler-e2e.*` or `paper-reconciler-e2e-*` profile name.

## Development

```bash
npm test
npm run package:xpi
bash scripts/verify-xpi.sh
```

`npm run package:xpi` builds `dist/paper-reconciler-<version>.xpi` from the
contents of `plugin/`, writes a matching SHA-256 checksum, and generates the
Zotero update manifest at `dist/update.json`.

Do not run the Zotero smoke or e2e scripts against your everyday Zotero install or library. They are meant for a throwaway runner and disposable profiles created specifically for each run; the hosted workflows below do exactly that.

## CI/CD

- `.github/workflows/ci.yml` runs on pushes to `main` and all pull requests.
  It tests against Node 22 and 24, then packages the Zotero XPI, checksum, and
  update manifest as short-lived workflow artifacts. Normal CI never launches
  Zotero Desktop.
- `.github/workflows/release.yml` runs only for `v*` tags. It verifies that the
  tag, `package.json`, and `plugin/manifest.json` versions match before
  verifying and publishing the XPI, checksum, and update manifest to a GitHub
  Release.
- `.github/workflows/zotero-smoke.yml` is a manual workflow on a GitHub-hosted Linux
  runner. It downloads Zotero from the release channel, then launches it only with an
  empty disposable profile and a data directory inside that profile.
- `.github/workflows/zotero-e2e.yml` is a manual workflow on the same hosted runner.
  It seeds a disposable Zotero profile, runs a bounded preview-first metadata repair,
  and checks a JSON result file written by the plugin.

Both are `workflow_dispatch` only, so normal CI never launches Zotero. Neither needs a
self-hosted runner or a `ZOTERO_BIN` repository variable: the job resolves the current
release itself and records the version it exercised in the log. Run them from the Actions
tab, or with `gh workflow run "Zotero Smoke"`.

The workflows create fresh temporary profiles. They should not reuse a human profile or a persistent Zotero data directory.

## User-Facing Workflows

- `Update Metadata from OpenAlex` builds a selected-item repair plan, opens the repair-plan selector, and only applies selected actions.
- `Reconcile Duplicates` preserves child attachments and notes, merges safe metadata into the survivor, moves duplicate parents to Trash, and dedupes content-equivalent PDFs.
- `Scan with Paper Reconciler`, `Scan Current Collection with Paper Reconciler`, and `Scan Current Library with Paper Reconciler` run library hygiene scans and preview repair actions before writes.
- Library hygiene scans hold correction notices and supplementary deposits out of duplicate
  merging, and report them instead; both share a title with the record they belong to.
- Zotero 10 allows several collections or libraries to be selected at once. The collection and
  library scans each preview one scope, so a wider selection is refused with a message rather
  than silently narrowed to the first row or widened across libraries.
- The repair-plan preview groups findings by rule, with the selected row's detail beside it. Safe changes that write something arrive ticked; review changes are ticked row by row; report-only findings have no tick and cannot be applied.

## Changelog

Project history is tracked in [CHANGELOG.md](CHANGELOG.md). Keep the README focused on current usage, architecture, and operational safety.

## Operational Follow-ups

1. Run the manual Zotero smoke and seeded e2e workflows; they provision Zotero themselves.
2. Expand the seeded e2e driver with duplicate-merge and duplicate-PDF cleanup scenarios, still only against disposable profiles.
3. Add filters by category and risk to the preview, which filters by text today.
