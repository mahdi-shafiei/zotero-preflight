# Paper Reconciler (Zotero Plugin)

A Zotero plugin foundation that combines:

- multi-source preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, SSRN)
- metadata enrichment through preprint resolvers, Crossref, and OpenAlex fallback/update flows
- selected-item OpenAlex metadata refresh, including high-confidence DOI discovery for records missing DOIs
- duplicate detection and reconciliation primitives (fingerprinting, scoring, transitive grouping, merge plans, duplicate PDF cleanup)

## Architecture

- `plugin/core/` — pure, testable domain logic (runtime-agnostic)
- `plugin/modules/` — Zotero adapters wrapping core logic
- `plugin/bootstrap.js` — plugin lifecycle and reconciliation orchestration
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
  update manifest as short-lived workflow artifacts.
- `.github/workflows/release.yml` runs only for `v*` tags. It verifies that the
  tag, `package.json`, and `plugin/manifest.json` versions match before
  publishing the XPI, checksum, and update manifest to a GitHub Release.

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

## Next Milestones

1. Add scoring-weight and threshold preferences UI.
2. Add end-to-end tests against a dedicated Zotero development profile.
3. Add a release smoke test that installs the packaged XPI in a disposable Zotero 9 profile.
4. Add resolver confidence scoring for deterministic metadata precedence.
