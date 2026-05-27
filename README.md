# Paper Reconciler (Zotero Plugin)

A Zotero plugin foundation that combines:

- multi-source preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, SSRN)
- metadata enrichment through preprint resolvers, Crossref, and OpenAlex fallback/update flows
- preview-first selected-item OpenAlex metadata refresh, including high-confidence DOI discovery for records missing DOIs
- duplicate detection and reconciliation primitives (fingerprinting, scoring, transitive grouping, merge plans, duplicate PDF cleanup)
- preview-first library hygiene scans for selected items, current collections, and batched current-library scans

## Architecture

- `plugin/core/` — pure, testable domain logic (runtime-agnostic)
- `plugin/modules/` — Zotero adapters wrapping core logic
- `plugin/bootstrap.js` — plugin lifecycle and reconciliation orchestration
- `plugin/prefs.js` and `plugin/preferences.xhtml` — Zotero preference defaults and preference pane
- `scripts/package-xpi.sh` — installable XPI, checksum, and Zotero update-manifest packaging
- `.github/workflows/` — CI and tag-based release automation
- `tests/` — Node test suite for core behavior

## Development

```bash
npm test
npm run package:xpi
```

`npm run package:xpi` builds `dist/paper-reconciler-<version>.xpi` from the
contents of `plugin/`, writes a matching SHA-256 checksum, and generates the
Zotero update manifest at `dist/update.json`.

## CI/CD

- `.github/workflows/ci.yml` runs on pushes to `main` and all pull requests.
  It tests against Node 22 and 24, then packages the Zotero XPI, checksum, and
  update manifest as short-lived workflow artifacts. A disposable Zotero profile
  smoke launch is available only when `ZOTERO_BIN` and `ZOTERO_PROFILE` are
  supplied by repository variables.
- `.github/workflows/release.yml` runs only for `v*` tags. It verifies that the
  tag, `package.json`, and `plugin/manifest.json` versions match before
  verifying and publishing the XPI, checksum, and update manifest to a GitHub
  Release.

## Current Status

Implemented:

1. Preprint source registry + normalization and resolver dispatch.
2. Production arXiv Atom, Crossref Works, and OpenAlex DOI metadata fallback pipeline with retries.
3. Duplicate grouping via connected components.
4. Merge-plan generation and transaction-wrapped runtime application.
5. Validation/error contracts and failure-tolerant resolver execution.
6. Zotero bootstrap loading for runtime-agnostic core modules without CommonJS globals.
7. Safety-hardened duplicate reconciliation: library-scoped refs, safe field allowlist, non-destructive trashing, and no nested transaction APIs.
8. OpenAlex context-menu metadata update for selected regular top-level items, with safe field allowlist, exact-title missing DOI discovery, per-item transactions, and per-item failure isolation.
9. CI/CD packaging for installable Zotero XPI artifacts, SHA-256 checksums, and `update.json` release metadata.
10. Duplicate child attachment/note preservation by reparenting children to the survivor before trashing duplicate parent items.
11. Duplicate PDF attachment cleanup after item merges: PDFs with matching normalized content fingerprints are collapsed to the largest file, attachment metadata/tags are merged into the kept PDF, and duplicate PDF attachment items are moved to Trash.
12. Preview-first repair plans for metadata, duplicate, attachment, tag, citation-key, and organization hygiene, including report-only checks for OpenAlex mismatches, preprint-to-published candidates, missing files, missing/short PDF indexes, noisy tags, citation-key issues, unfiled items, import-inbox candidates, and standalone attachments.
13. Large-library safety guardrails: indexed duplicate candidate buckets instead of all-pairs scanning, periodic scan yielding, retained issue/action caps, bounded task execution, capped prompt previews, and preference controls for thresholds, duplicate score weights, timeouts, scan batch size, yield interval, and preview limits.

## Large Library Safety

Paper Reconciler is designed for large Zotero libraries, including libraries with 100K+ records. Scans avoid all-pairs duplicate comparison by indexing DOI, arXiv, title/year, and sufficiently long abstract-fingerprint buckets; noisy scans retain a bounded number of preview actions; and runtime writes remain per-action, transaction-wrapped, and failure-isolated.

Selected-item, current-collection, and current-library scans are enabled. Whole-library scanning enumerates IDs with `Zotero.Search`, hydrates items in bounded batches, snapshots the fields needed by the pure health scanner, and avoids broad live-item loading APIs that could freeze Zotero Desktop.

## Next Milestones

1. Exercise the opt-in Zotero smoke script in a dedicated CI runner with Zotero 9 installed.
2. Add deeper end-to-end tests against a seeded disposable Zotero development profile.
3. Replace prompt-based previews with a richer selectable repair-plan dialog.
