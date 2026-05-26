# Paper Reconciler (Zotero Plugin)

A Zotero plugin foundation that combines:

- multi-source preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, TechRxiv, Research Square, Authorea, HAL, Zenodo, OSF, SSRN)
- metadata enrichment through preprint resolvers, Crossref, and OpenAlex fallback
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
2. Crossref and OpenAlex DOI metadata fallback pipeline.
3. Duplicate grouping via connected components.
4. Merge-plan generation and deterministic plan application.
5. Validation/error contracts and failure-tolerant resolver execution.

## Next Milestones

1. Replace placeholder arXiv/Crossref endpoints with production response adapters + retries.
2. Add Zotero transaction-safe merge apply (field updates + attachment/child-note migration).
3. Add scoring-weight and threshold preferences UI.
4. Add end-to-end tests for adapter + bootstrap orchestration paths.
