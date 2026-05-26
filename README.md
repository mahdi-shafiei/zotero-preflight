# Paper Reconciler (Zotero Plugin)

A Zotero plugin foundation that combines:

- multi-source preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, SSRN)
- metadata enrichment through preprint resolvers, Crossref, and OpenAlex fallback/update flows
- selected-item OpenAlex metadata refresh, including high-confidence DOI discovery for records missing DOIs
- duplicate detection and reconciliation primitives (fingerprinting, scoring, transitive grouping, merge plans)

## Architecture

- `plugin/core/` — pure, testable domain logic (runtime-agnostic)
- `plugin/modules/` — Zotero adapters wrapping core logic
- `plugin/bootstrap.js` — plugin lifecycle and reconciliation orchestration
- `tests/` — Node test suite for core behavior

## Development

```bash
npm test
```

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

## Next Milestones

1. Add attachment/child-note migration before any irreversible duplicate cleanup.
2. Add scoring-weight and threshold preferences UI.
3. Add end-to-end tests against a dedicated Zotero development profile.
4. Add packaging/release workflow for installable `.xpi` artifacts.
